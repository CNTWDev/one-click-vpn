#!/usr/bin/env python3
"""Northstar outbound edge agent.

The agent accepts only structured reconcile tasks. It never executes a command
received from the controller and it never sends a private key to the controller.
Supported data-plane tasks apply or disable a known VPN protocol. Arbitrary
remote command execution is deliberately not part of this channel.
"""

import base64
import fcntl
from contextlib import contextmanager
import hashlib
import ipaddress
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import ast
import shlex
import queue
import ssl
import platform
import threading
import fcntl
import zipfile
import urllib.error
import urllib.request
from pathlib import Path


CONTROLLER = os.environ["NORTHSTAR_CONTROLLER_URL"].rstrip("/")
NODE_ID = os.environ["NORTHSTAR_NODE_ID"]
TOKEN = os.environ["NORTHSTAR_AGENT_TOKEN"]
STATE_DIR = Path(os.environ.get("NORTHSTAR_AGENT_STATE_DIR", "/opt/northstar-agent/state"))
WIREGUARD_DIR = STATE_DIR / "wireguard"
WIREGUARD_KEY = WIREGUARD_DIR / "server.key"
WIREGUARD_CONFIG = Path("/etc/wireguard/northstar.conf")
OPENVPN_DIR = STATE_DIR / "openvpn"
OPENVPN_CONFIG = OPENVPN_DIR / "server.conf"
OPENVPN_STATUS = OPENVPN_DIR / "status.tsv"
OPENVPN_REVOKED_DIR = OPENVPN_DIR / "revoked"
VLESS_CONFIG = STATE_DIR / "vless.json"
XRAY_PATH = Path("/opt/northstar-agent/bin/xray")
MIHOMO_PATH = Path("/opt/northstar-agent/bin/mihomo")
STEALTH_DIR = STATE_DIR / "stealth"
STEALTH_CONFIG = STEALTH_DIR / "config.yaml"
HOP_STATE = STEALTH_DIR / "hop.json"
# mihomo's own API, loopback only: the Agent reads per-device traffic from it.
STEALTH_API = "127.0.0.1:10086"
STEALTH_API_SECRET = STEALTH_DIR / "api.secret"
AGENT_DIR = Path("/opt/northstar-agent")
JOURNAL_CONF = Path("/run/systemd/journald.conf.d/60-northstar.conf")
VLESS_RESTART_DUE = STATE_DIR / "vless-restart-due"
# Default REALITY target pool: large TLS 1.3 + HTTP/2 sites. Each node probes them and the
# Controller picks a fast one per node, so nodes do not share one fingerprintable target.
# Keep in sync with server/reality-candidates.ts (a test enforces it).
REALITY_CANDIDATES = ("www.microsoft.com", "www.apple.com", "www.amazon.com", "www.tesla.com", "www.nvidia.com",
                      "www.amd.com", "www.samsung.com", "www.lovelive-anime.jp", "www.cisco.com", "www.mozilla.org")
KEY_PATTERN = re.compile(r"^[A-Za-z0-9+/]{43}=$")
VPN_PORTS = {
    "wireguard": {"transport": "udp", "port": 51820, "comment": "northstar-wireguard"},
    "openvpn": {"transport": "udp", "port": 1194, "comment": "northstar-openvpn"},
}
last_cpu_sample = None
last_network_sample = None
wan_interface_cache = (0.0, None)
last_errors = {}
native_watchdog_ready = False
# The Controller renews app leases every few minutes. While it cannot be reached (an outage, an upgrade, a
# blocked domain) the node keeps the leases it already has for up to this long, so connected apps stay
# connected; revocations cannot be sent during an outage anyway. An explicit refusal (HTTP 401/403) ends it.
NATIVE_OFFLINE_GRACE = int(os.environ.get("NORTHSTAR_NATIVE_OFFLINE_GRACE") or 43200)
CONTROLLER_CONTACT = STATE_DIR / "controller-contact"
controller_contact = 0.0
controller_rejected = False
# Long-polled task pulls: the Controller holds a pull with nothing to do for up to this many seconds.
TASK_WAIT = 25


@contextmanager
def wireguard_lock():
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE_DIR / "wireguard.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def expire_native_peers():
    """Independent of Controller availability, including across host restarts."""
    with wireguard_lock():
        if not WIREGUARD_CONFIG.exists():
            return
        blocks = re.split(r"(?m)^\[Peer\]\s*$", WIREGUARD_CONFIG.read_text())
        retained = [blocks[0]]
        expired = []
        for block in blocks[1:]:
            stamp = re.search(r"(?m)^# NorthstarExpiresAt=(\S+)$", block)
            # Malformed managed deadlines fail closed, legacy peers have no marker.
            if stamp and (not stamp[1].isdigit() or int(stamp[1]) <= time.time()):
                key = re.search(r"(?m)^PublicKey\s*=\s*(\S+)\s*$", block)
                if key and validate_key(key[1]):
                    expired.append(key[1])
            else:
                retained.append(block)
        if not expired and len(retained) == len(blocks):
            return
        # Remove live peers before losing their keys from the persisted config;
        # command failure preserves the file for the next independent retry.
        if command_succeeds(["wg", "show", "northstar"]):
            for key in expired:
                run_fixed(["wg", "set", "northstar", "peer", key, "remove"])
        atomic_write(WIREGUARD_CONFIG, "[Peer]".join(retained))


def native_kernel_guard(peers):
    """Kernel time matches enforce deadlines even if Python or its lock stalls.

    Once enabled, unknown peers fail closed. Legacy peers in the Controller's
    desired configuration remain explicitly allowed without a deadline.
    """
    marker = STATE_DIR / "native-kernel-guard.enabled"
    if not marker.exists() and not any("expiresAt" in peer for peer in peers):
        return
    lines = ["*filter", ":NS_NATIVE_IN - [0:0]", ":NS_NATIVE_OUT - [0:0]"]
    for peer in peers:
        deadline = peer.get("expiresAt")
        if deadline is not None and deadline <= time.time():
            continue
        match = ""
        if deadline is not None:
            # xt_time uses UTC unless --kerneltz is explicitly supplied.
            match = " -m time --datestop " + time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(deadline))
        for value in peer.get("allowedIps", []):
            network = ipaddress.ip_network(value, strict=False)
            if network.version != 4:
                continue
            if network.prefixlen != 32:
                raise ValueError("native lease enforcement requires unique IPv4 host routes")
            lines.append(f"-A NS_NATIVE_IN -s {network}{match} -j RETURN")
            lines.append(f"-A NS_NATIVE_OUT -d {network}{match} -j RETURN")
    lines.extend(["-A NS_NATIVE_IN -j DROP", "-A NS_NATIVE_OUT -j DROP", "COMMIT", ""])
    # Only these two user-defined chains are replaced, in a single commit.
    run_fixed(["iptables-restore", "--noflush", "--wait", "5"], input_text="\n".join(lines))
    for chain, direction, target in (("INPUT", "-i", "NS_NATIVE_IN"), ("FORWARD", "-i", "NS_NATIVE_IN"), ("OUTPUT", "-o", "NS_NATIVE_OUT"), ("FORWARD", "-o", "NS_NATIVE_OUT")):
        rule = [direction, "northstar", "-j", target]
        if not command_succeeds(["iptables", "-w", "5", "-C", chain, *rule]):
            run_fixed(["iptables", "-w", "5", "-I", chain, "1", *rule])
    atomic_write(marker, "1\n")


def restore_native_kernel_guard():
    if not WIREGUARD_CONFIG.exists():
        return
    peers = []
    for block in re.split(r"(?m)^\[Peer\]\s*$", WIREGUARD_CONFIG.read_text())[1:]:
        allowed = re.search(r"(?m)^AllowedIPs\s*=\s*([^\n]+)$", block)
        stamp = re.search(r"(?m)^# NorthstarExpiresAt=(\S+)$", block)
        peer = {"allowedIps": [v.strip() for v in allowed[1].split(",")] if allowed else []}
        if stamp:
            peer["expiresAt"] = int(stamp[1]) if stamp[1].isdigit() else 0
        peers.append(peer)
    native_kernel_guard(peers)


def refresh_native_peers(peers):
    """Apply renewed native deadlines in place, without a node-wide reconcile.

    Only peers already carrying a deadline marker are touched. A still-valid
    lease whose peer the watchdog removed (e.g. after a missed poll) is restored.
    """
    if not isinstance(peers, list) or not native_watchdog_ready:
        return
    now = time.time()
    wanted = {}
    for peer in peers:
        if not isinstance(peer, dict) or not validate_key(peer.get("publicKey")):
            continue
        deadline, allowed = peer.get("expiresAt"), peer.get("allowedIps")
        if not isinstance(deadline, int) or isinstance(deadline, bool) or deadline <= now or deadline > now + 310:
            continue
        if not isinstance(allowed, list) or len(allowed) != 1 or not valid_network(allowed[0]) or not allowed[0].endswith("/32"):
            continue
        wanted[peer["publicKey"]] = (deadline, allowed[0])
    if not wanted:
        return
    with wireguard_lock():
        if not WIREGUARD_CONFIG.exists():
            return
        text = WIREGUARD_CONFIG.read_text()
        blocks = re.split(r"(?m)^\[Peer\]\s*$", text)
        present, changed, added = set(), False, []
        for index, block in enumerate(blocks[1:], 1):
            key = re.search(r"(?m)^PublicKey\s*=\s*(\S+)\s*$", block)
            if not key:
                continue
            present.add(key[1])
            stamp = re.search(r"(?m)^# NorthstarExpiresAt=(\S+)$", block)
            # Legacy peers (no marker) are never converted into native ones here.
            if key[1] in wanted and stamp and stamp[1] != str(wanted[key[1]][0]):
                blocks[index] = block[:stamp.start(1)] + str(wanted[key[1]][0]) + block[stamp.end(1):]
                changed = True
        for key, (deadline, address) in wanted.items():
            if key in present or re.search(r"(?m)^AllowedIPs\s*=.*(?<![\d.])" + re.escape(address), text):
                continue
            if not blocks[-1].endswith("\n"):
                blocks[-1] += "\n"
            blocks.append(f"\nPublicKey = {key}\nAllowedIPs = {address}\nPersistentKeepalive = 25\n# NorthstarExpiresAt={deadline}\n\n")
            added.append(key)
            changed = True
        if not changed:
            return
        atomic_write(WIREGUARD_CONFIG, "[Peer]".join(blocks))
        # Extend the kernel deadline before a restored peer becomes live.
        restore_native_kernel_guard()
        if added and command_succeeds(["wg", "show", "northstar"]):
            for key in added:
                run_fixed(["wg", "set", "northstar", "peer", key, "allowed-ips", wanted[key][1], "persistent-keepalive", "25"])


def extend_native_leases_offline(now=None):
    """While the Controller is unreachable, keep each still-valid app lease a few minutes ahead of expiry.

    Leases are extended only up to NATIVE_OFFLINE_GRACE after the last successful contact; peers that are
    already expired or removed stay gone. The kernel guard and the expiry watchdog read the same deadlines.
    """
    now = time.time() if now is None else now
    contact = last_controller_contact()
    if controller_rejected or not contact or now - contact < 90 or not WIREGUARD_CONFIG.exists():
        return False
    limit = int(contact + NATIVE_OFFLINE_GRACE)
    with wireguard_lock():
        if not WIREGUARD_CONFIG.exists():
            return False
        text = WIREGUARD_CONFIG.read_text()
        changed = False

        def extend(match):
            nonlocal changed
            deadline = int(match[1])
            target = min(int(now) + 300, limit)
            if deadline <= now or deadline - now > 150 or target <= deadline:
                return match[0]
            changed = True
            return f"# NorthstarExpiresAt={target}"

        updated = re.sub(r"(?m)^# NorthstarExpiresAt=(\d+)$", extend, text)
        if not changed:
            return False
        atomic_write(WIREGUARD_CONFIG, updated)
        restore_native_kernel_guard()
    return True


def install_native_watchdog():
    global native_watchdog_ready
    if Path(__file__).resolve() != Path("/opt/northstar-agent/agent.py"):
        return
    # Keep expiry independent of an Agent rollback to a version that does not
    # recognize --expire-native (which would otherwise start a second Agent).
    atomic_write(Path("/opt/northstar-agent/native-expiry.py"), Path(__file__).read_text(), 0o700)
    unit = Path("/etc/systemd/system")
    service = """[Unit]
Description=NORTHSTAR device lease expiry
Before=wg-quick@northstar.service
[Service]
Type=oneshot
EnvironmentFile=/opt/northstar-agent/config.env
ExecStart=/usr/bin/env python3 /opt/northstar-agent/native-expiry.py --expire-native
TimeoutStartSec=20
"""
    timer = """[Unit]
Description=NORTHSTAR device lease watchdog
[Timer]
OnBootSec=1s
OnUnitActiveSec=2s
AccuracySec=1s
[Install]
WantedBy=timers.target
"""
    atomic_write(unit / "northstar-native-expiry.service", service, 0o644)
    atomic_write(unit / "northstar-native-expiry.timer", timer, 0o644)
    run_fixed(["systemctl", "daemon-reload"])
    run_fixed(["systemctl", "enable", "--now", "northstar-native-expiry.timer"])
    run_fixed(["systemctl", "start", "northstar-native-expiry.service"])
    native_watchdog_ready = command_succeeds(["systemctl", "is-active", "northstar-native-expiry.timer"])


class AgentRequestError(RuntimeError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def request_retry_delay(error, failure_count):
    if isinstance(error, AgentRequestError) and error.status in (401, 429):
        return 60
    return min(5 * (2 ** min(max(failure_count - 1, 0), 4)), 60)


def log_failure(operation, error):
    """Write actionable, rate-limited errors to the systemd journal.

    A node must never silently disappear from the Controller.  The same failure
    is logged at most once a minute, while a changed failure is logged
    immediately so a journal remains useful without becoming noisy.
    """
    message = f"northstar-agent {operation} failed: {error}"
    now = time.time()
    previous_message, previous_time = last_errors.get(operation, ("", 0))
    if message != previous_message or now - previous_time >= 60:
        print(message, file=sys.stderr, flush=True)
        last_errors[operation] = (message, now)
        try:
            request_json("/api/v1/agent/logs", {"nodeId": NODE_ID, "token": TOKEN, "entries": [{"level": "error", "message": message}]})
        except Exception:
            pass


def note_controller_contact(now=None):
    global controller_contact, controller_rejected
    now = now or time.time()
    controller_rejected = False
    if now - controller_contact >= 60:
        try:
            atomic_write(CONTROLLER_CONTACT, f"{int(now)}\n")
        except OSError:
            pass
    controller_contact = now


def last_controller_contact():
    """Survives Agent restarts, so a restart during an outage does not extend the grace period."""
    if controller_contact:
        return controller_contact
    try:
        return float(CONTROLLER_CONTACT.read_text().strip())
    except (OSError, ValueError):
        return 0.0


def request_json(path, payload, timeout=15):
    global controller_rejected
    request_payload = dict(payload)
    request_payload.pop("token", None)
    request = urllib.request.Request(
        CONTROLLER + path,
        data=json.dumps(request_payload).encode(),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {TOKEN}"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read()
            result = json.loads(raw.decode() or "{}")
        note_controller_contact()
        return result
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            controller_rejected = True
        try:
            body = json.loads(error.read().decode() or "{}")
            detail = body.get("error") if isinstance(body, dict) else ""
        except (UnicodeDecodeError, json.JSONDecodeError):
            detail = ""
        if error.code == 401:
            detail = detail or "Agent credentials are no longer accepted; repair the Agent identity from the Controller"
        raise AgentRequestError(error.code, f"HTTP {error.code}: {detail or error.reason}") from error


def request_node_secret(secret_id):
    if not isinstance(secret_id, str) or not re.fullmatch(r"secret_[A-Za-z0-9-]{8,}", secret_id):
        raise ValueError("invalid node secret reference")
    response = request_json("/api/v1/agent/secrets/pull", {"nodeId": NODE_ID, "token": TOKEN, "secretId": secret_id})
    value = response.get("value")
    if not isinstance(value, str) or not value:
        raise RuntimeError("node secret response was empty")
    return value


def atomic_write(path, text, mode=0o600):
    """Replace a file atomically so a crash never leaves a truncated config or key."""
    path = Path(path)
    descriptor, temporary = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.")
    try:
        with os.fdopen(descriptor, "w") as handle:
            os.fchmod(handle.fileno(), mode)
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def has_control_characters(value):
    return any(ord(character) < 32 or ord(character) == 127 for character in value)


def valid_network(value):
    if not isinstance(value, str) or len(value) > 64 or has_control_characters(value):
        return False
    try:
        ipaddress.ip_network(value.strip(), strict=False)
    except ValueError:
        return False
    return value == value.strip()


def valid_address(value):
    if not isinstance(value, str) or len(value) > 64 or has_control_characters(value):
        return False
    try:
        ipaddress.ip_address(value)
    except ValueError:
        return False
    return True


def replace_input_rule(comment, old_listener, new_listener):
    """Keep exactly one managed INPUT rule for the current listener.

    wg-quick PostUp and the OpenVPN setup only add rules, so a listen-port change
    would otherwise leave the old port open and, for WireGuard syncconf, never
    open the new one.
    """
    if shutil.which("iptables") is None:
        return
    def rule(operation, listener):
        transport, port = listener
        return ["iptables", operation, "INPUT", "-p", transport, "--dport", str(port), "-m", "comment", "--comment", comment, "-j", "ACCEPT"]
    if old_listener is not None and old_listener != new_listener:
        while run_optional(rule("-D", old_listener)).returncode == 0:
            pass
        firewall_manager_port("remove", old_listener)
    if new_listener is not None and run_optional(rule("-C", new_listener)).returncode != 0:
        try:
            run_fixed(rule("-I", new_listener))
        except subprocess.CalledProcessError as error:
            raise RuntimeError("firewall configuration failed: " + command_failure_detail(error)) from error
    if new_listener is not None:
        firewall_manager_port("add", new_listener)


def active_firewall_manager():
    """firewalld or ufw when one of them is running, else None (plain iptables)."""
    if shutil.which("firewall-cmd") is not None and run_optional(["firewall-cmd", "--state"]).returncode == 0:
        return "firewalld"
    if shutil.which("ufw") is not None and "Status: active" in run_optional(["ufw", "status"]).stdout:
        return "ufw"
    return None


def firewall_manager_port(operation, listener):
    """Mirror a managed port into firewalld or ufw, runtime and permanent.

    firewalld keeps its own nftables table, so an iptables ACCEPT alone does not open the
    port there; ufw honours the iptables rule but would drop it after a reboot or reload.
    """
    transport, port = listener
    manager = active_firewall_manager()
    spec = f"{port}/{transport}"
    try:
        if manager == "firewalld":
            flag = "--add-port" if operation == "add" else "--remove-port"
            run_fixed(["firewall-cmd", f"{flag}={spec}"])
            run_fixed(["firewall-cmd", "--permanent", f"{flag}={spec}"])
        elif manager == "ufw":
            run_fixed(["ufw", "allow", spec] if operation == "add" else ["ufw", "--force", "delete", "allow", spec])
    except (subprocess.CalledProcessError, OSError) as error:
        if operation == "add":
            raise RuntimeError(f"{manager} could not open {spec}: " + command_failure_detail(error)) from error


WIREGUARD_TCP_MSS = 1240  # 1280-byte client MTU minus IPv4 and TCP headers


def wireguard_mss_rules(operation):
    """Cap TCP MSS through the tunnel so older profiles without an MTU line do not
    push 1420-byte packets into paths that silently drop fragments (common on mobile)."""
    return [
        ["iptables", "-t", "mangle", operation, "FORWARD", direction, "northstar", "-p", "tcp",
         "--tcp-flags", "SYN,RST", "SYN", "-m", "comment", "--comment", "northstar-wireguard-mss",
         "-j", "TCPMSS", "--set-mss", str(WIREGUARD_TCP_MSS)]
        for direction in ("-i", "-o")
    ]


def ensure_wireguard_mss_clamp():
    if shutil.which("iptables") is None:
        return
    for check in wireguard_mss_rules("-C"):
        if run_optional(check).returncode != 0:
            add = check.copy()
            add[add.index("-C")] = "-A"
            # Best effort: a kernel without xt_TCPMSS must not take the tunnel down.
            run_optional(add)


def remove_wireguard_mss_clamp():
    if shutil.which("iptables") is None:
        return
    for rule in wireguard_mss_rules("-D"):
        while run_optional(rule).returncode == 0:
            pass


def run_fixed(command, *, input_text=None):
    return subprocess.run(
        command,
        input=input_text,
        text=True,
        capture_output=True,
        check=True,
        timeout=30,
    )


def run_optional(command):
    return subprocess.run(command, text=True, capture_output=True, check=False, timeout=30)


def command_failure_detail(error):
    if not isinstance(error, subprocess.CalledProcessError):
        return str(error)
    parts = [f"command {' '.join(str(item) for item in error.cmd)} exited with code {error.returncode}"]
    if error.stderr and error.stderr.strip():
        parts.append("stderr: " + error.stderr.strip())
    if error.stdout and error.stdout.strip():
        parts.append("stdout: " + error.stdout.strip())
    return " | ".join(parts)[-4000:]


def wireguard_public_key():
    if shutil.which("wg") is None:
        return ""
    try:
        private_key = ensure_wireguard_key()
        result = run_fixed(["wg", "pubkey"], input_text=private_key + "\n")
        return result.stdout.strip()
    except Exception:
        return ""


def validate_key(value):
    return isinstance(value, str) and bool(KEY_PATTERN.fullmatch(value))


def default_interface():
    if shutil.which("ip") is None:
        raise RuntimeError("iproute2 is not installed")
    result = run_fixed(["ip", "-4", "route", "show", "default"])
    match = re.search(r"(?:^|\s)dev\s+(\S+)", result.stdout)
    if not match:
        raise RuntimeError("default network interface was not found")
    return match.group(1)


def ensure_wireguard_key():
    WIREGUARD_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not WIREGUARD_KEY.exists():
        if shutil.which("wg") is None:
            raise RuntimeError("wireguard-tools is not installed")
        private_key = run_fixed(["wg", "genkey"]).stdout.strip()
        if not validate_key(private_key):
            raise RuntimeError("wg genkey returned an invalid key")
        atomic_write(WIREGUARD_KEY, private_key + "\n")
    return WIREGUARD_KEY.read_text().strip()


def wireguard_sync_config(desired):
    with wireguard_lock():
        return wireguard_sync_config_locked(desired)


def wireguard_sync_config_locked(desired):
    if desired.get("interface") != "northstar":
        raise ValueError("only the northstar interface is allowed")
    if shutil.which("wg") is None or shutil.which("wg-quick") is None:
        raise RuntimeError("wireguard-tools is not installed")
    listen_port = int(desired.get("listenPort", 51820))
    if listen_port < 1 or listen_port > 65535:
        raise ValueError("invalid WireGuard listen port")
    subnet = ipaddress.ip_network(desired.get("subnet", "10.70.0.0/24"), strict=True)
    if subnet.version != 4 or not 20 <= subnet.prefixlen <= 24 or not any(subnet.subnet_of(ipaddress.ip_network(pool)) for pool in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
        raise ValueError("WireGuard requires a private IPv4 /20 through /24 pool")
    server_address = f"{subnet.network_address + 1}/{subnet.prefixlen}"
    private_key = ensure_wireguard_key()
    WIREGUARD_CONFIG.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    peers = desired.get("peers", [])
    if not isinstance(peers, list) or len(peers) > 4096:
        raise ValueError("invalid WireGuard peer list")
    egress_interface = default_interface()

    input_rule = f"iptables -C INPUT -p udp --dport {listen_port} -m comment --comment northstar-wireguard -j ACCEPT 2>/dev/null || iptables -I INPUT -p udp --dport {listen_port} -m comment --comment northstar-wireguard -j ACCEPT"
    remove_input_rule = f"iptables -D INPUT -p udp --dport {listen_port} -m comment --comment northstar-wireguard -j ACCEPT 2>/dev/null || true"
    full_lines = [
        "[Interface]",
        f"PrivateKey = {private_key}",
        f"Address = {server_address}",
        f"ListenPort = {listen_port}",
        "SaveConfig = false",
        "PostUp = " + input_rule + "; iptables -A FORWARD -i %i -j ACCEPT; iptables -A FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; iptables -t nat -A POSTROUTING -o " + egress_interface + " -j MASQUERADE",
        "PostDown = " + remove_input_rule + "; iptables -D FORWARD -i %i -j ACCEPT; iptables -D FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT; iptables -t nat -D POSTROUTING -o " + egress_interface + " -j MASQUERADE",
        "",
    ]
    sync_lines = [
        "[Interface]",
        f"PrivateKey = {private_key}",
        f"ListenPort = {listen_port}",
        "",
    ]
    for peer in peers:
        if not isinstance(peer, dict) or not validate_key(peer.get("publicKey")):
            raise ValueError("invalid WireGuard peer public key")
        deadline = peer.get("expiresAt")
        if deadline is not None:
            if not isinstance(deadline, int) or isinstance(deadline, bool) or deadline > time.time() + 310:
                raise ValueError("invalid native lease expiry")
            if deadline <= time.time():
                continue
            if not native_watchdog_ready:
                raise RuntimeError("native lease watchdog is unavailable")
        allowed_ips = peer.get("allowedIps", [])
        if not isinstance(allowed_ips, list) or not allowed_ips or len(allowed_ips) > 64 or not all(valid_network(item) for item in allowed_ips):
            raise ValueError("invalid WireGuard peer allowed IPs")
        keepalive = int(peer.get("persistentKeepaliveSeconds", 25))
        if keepalive < 0 or keepalive > 65535:
            raise ValueError("invalid WireGuard keepalive")
        peer_lines = [
            "[Peer]",
            f"PublicKey = {peer['publicKey']}",
            f"AllowedIPs = {', '.join(allowed_ips)}",
        ]
        if keepalive:
            peer_lines.append(f"PersistentKeepalive = {keepalive}")
        if deadline is not None:
            peer_lines.append(f"# NorthstarExpiresAt={deadline}")
        full_lines.extend(peer_lines + [""])
        sync_lines.extend(peer_lines + [""])

    previous_listener = configured_listener(WIREGUARD_CONFIG, 51820, "udp") if WIREGUARD_CONFIG.exists() else None
    # Never activate a native peer before its kernel-side expiry guard exists.
    native_kernel_guard(peers)
    atomic_write(WIREGUARD_CONFIG, "\n".join(full_lines))
    try:
        run_fixed(["wg", "show", "northstar"])
        run_fixed(["ip", "address", "replace", server_address, "dev", "northstar"])
        for stale in stale_interface_addresses("northstar", server_address):
            run_optional(["ip", "address", "del", stale, "dev", "northstar"])
        run_fixed(["wg", "syncconf", "northstar", "/dev/stdin"], input_text="\n".join(sync_lines))
        # syncconf never runs PostUp/PostDown, so move the managed INPUT rule here.
        replace_input_rule("northstar-wireguard", previous_listener, ("udp", listen_port))
    except subprocess.CalledProcessError:
        if previous_listener is not None and previous_listener != ("udp", listen_port):
            replace_input_rule("northstar-wireguard", previous_listener, ("udp", listen_port))
        try:
            run_fixed(["wg-quick", "up", str(WIREGUARD_CONFIG)])
        except subprocess.CalledProcessError as error:
            raise RuntimeError("WireGuard activation failed: " + command_failure_detail(error)) from error
    ensure_wireguard_mss_clamp()
    digest = hashlib.sha256(json.dumps(desired, sort_keys=True).encode()).hexdigest()
    return {"observedHash": digest, "observedStatus": "applied", "serverPublicKey": wireguard_public_key()}


def disable_wireguard():
    with wireguard_lock():
        return disable_wireguard_locked()


def disable_wireguard_locked():
    if WIREGUARD_CONFIG.exists() and shutil.which("wg-quick") is not None:
        run_optional(["wg-quick", "down", str(WIREGUARD_CONFIG)])
    remove_wireguard_mss_clamp()
    WIREGUARD_CONFIG.unlink(missing_ok=True)
    return {"observedHash": hashlib.sha256(b"wireguard-disabled").hexdigest(), "observedStatus": "disabled"}


def restart_wireguard(desired):
    if not WIREGUARD_CONFIG.exists() or shutil.which("wg-quick") is None:
        raise RuntimeError("WireGuard is not configured")
    run_optional(["wg-quick", "down", str(WIREGUARD_CONFIG)])
    try:
        run_fixed(["wg-quick", "up", str(WIREGUARD_CONFIG)])
    except subprocess.CalledProcessError as error:
        raise RuntimeError("WireGuard restart failed: " + command_failure_detail(error)) from error
    ensure_wireguard_mss_clamp()
    digest = hashlib.sha256(json.dumps(desired, sort_keys=True).encode()).hexdigest()
    return {"observedHash": digest, "observedStatus": "applied", "serverPublicKey": wireguard_public_key()}


def safe_revocation_serial(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-F0-9]{1,128}", value):
        raise ValueError("invalid OpenVPN revoked certificate serial")
    return value


def stale_interface_addresses(interface, keep):
    output = run_optional(["ip", "-4", "-o", "address", "show", "dev", interface]).stdout or ""
    return [address for address in re.findall(r"\binet (\d+\.\d+\.\d+\.\d+/\d+)", output) if address != keep]


def openvpn_sync_config(desired):
    bundle_raw = request_node_secret(desired.get("serverBundleSecretId"))
    try:
        bundle = json.loads(bundle_raw)
    except json.JSONDecodeError as error:
        raise ValueError("OpenVPN server bundle is invalid") from error
    required = ("caCertificate", "serverCertificate", "serverPrivateKey", "tlsCryptKey")
    if not all(isinstance(bundle.get(key), str) and bundle[key] for key in required):
        raise ValueError("OpenVPN server bundle is incomplete")
    if any(re.search(r"[^\x20-\x7e\r\n\t]", bundle[key]) for key in required):
        raise ValueError("OpenVPN server bundle contains unexpected characters")
    if shutil.which("openvpn") is None:
        raise RuntimeError("openvpn is not installed")
    transport = desired.get("transport", "udp")
    if transport not in ("udp", "tcp"):
        raise ValueError("invalid OpenVPN transport")
    listen_port = int(desired.get("listenPort", 1194))
    if listen_port < 1 or listen_port > 65535:
        raise ValueError("invalid OpenVPN listen port")
    if desired.get("subnet", "10.71.0.0/24") != "10.71.0.0/24":
        raise ValueError("unsupported OpenVPN subnet")
    dns = desired.get("dns", ["1.1.1.1"])
    if not isinstance(dns, list) or len(dns) > 8 or not all(valid_address(item) for item in dns):
        raise ValueError("invalid OpenVPN DNS configuration")
    revoked = desired.get("revokedSerials", [])
    if not isinstance(revoked, list) or len(revoked) > 100000:
        raise ValueError("invalid OpenVPN revocation list")
    serials = {safe_revocation_serial(item) for item in revoked}
    egress_interface = default_interface()
    OPENVPN_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    OPENVPN_REVOKED_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    for item in OPENVPN_REVOKED_DIR.iterdir():
        if item.is_file() and re.fullmatch(r"[A-F0-9]{1,128}", item.name) and item.name not in serials:
            item.unlink()
    for serial in serials:
        (OPENVPN_REVOKED_DIR / serial).touch(mode=0o600, exist_ok=True)
    previous_listener = configured_listener(OPENVPN_CONFIG, 1194, "udp") if OPENVPN_CONFIG.exists() else None
    replace_input_rule("northstar-openvpn", previous_listener, (transport, listen_port))
    firewall_rules = [
        ["iptables", "-C", "FORWARD", "-s", "10.71.0.0/24", "-j", "ACCEPT"],
        ["iptables", "-C", "FORWARD", "-d", "10.71.0.0/24", "-m", "conntrack", "--ctstate", "RELATED,ESTABLISHED", "-j", "ACCEPT"],
        ["iptables", "-t", "nat", "-C", "POSTROUTING", "-s", "10.71.0.0/24", "-o", egress_interface, "-j", "MASQUERADE"],
    ]
    firewall_rules = [(rule, "-A") if isinstance(rule, list) else rule for rule in firewall_rules]
    for check, operation in firewall_rules:
        try:
            run_fixed(check)
        except subprocess.CalledProcessError:
            add = check.copy()
            add[add.index("-C")] = operation
            try:
                run_fixed(add)
            except subprocess.CalledProcessError as error:
                raise RuntimeError("OpenVPN firewall configuration failed: " + command_failure_detail(error)) from error
    for name, value in {
        "ca.crt": bundle["caCertificate"], "server.crt": bundle["serverCertificate"],
        "server.key": bundle["serverPrivateKey"], "tls-crypt.key": bundle["tlsCryptKey"],
    }.items():
        atomic_write(OPENVPN_DIR / name, value if value.endswith("\n") else value + "\n")
    proto = "tcp-server" if transport == "tcp" else "udp"
    push_lines = ["push \"redirect-gateway def1 ipv6 bypass-dhcp\""] + [f"push \"dhcp-option DNS {item}\"" for item in dns]
    config_lines = [
        f"port {listen_port}", f"proto {proto}", "dev tun", "topology subnet", "server 10.71.0.0 255.255.255.0",
        *openvpn_ipv6_lines(),
        f"ca {OPENVPN_DIR / 'ca.crt'}", f"cert {OPENVPN_DIR / 'server.crt'}", f"key {OPENVPN_DIR / 'server.key'}",
        f"crl-verify {OPENVPN_REVOKED_DIR} dir", f"tls-crypt {OPENVPN_DIR / 'tls-crypt.key'}", "dh none", "ecdh-curve prime256v1",
        "auth SHA256", "data-ciphers AES-256-GCM:CHACHA20-POLY1305", "data-ciphers-fallback AES-256-GCM", "keepalive 10 120",
        "persist-key", "persist-tun", "duplicate-cn", "explicit-exit-notify 1", f"status {OPENVPN_STATUS} 30", "status-version 3",
        # From verb 1 on, OpenVPN prints the address of everyone who connects.
        "verb 0", *push_lines, "",
    ]
    previous_config = OPENVPN_CONFIG.read_text() if OPENVPN_CONFIG.exists() else None
    atomic_write(OPENVPN_CONFIG, "\n".join(config_lines))
    openvpn_path = shutil.which("openvpn")
    unit = f"""[Unit]
Description=Northstar managed OpenVPN server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart={openvpn_path} --config /opt/northstar-agent/state/openvpn/server.conf
Restart=always
RestartSec=5
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_BIND_SERVICE
AmbientCapabilities=CAP_NET_ADMIN CAP_NET_BIND_SERVICE
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
"""
    atomic_write(Path("/etc/systemd/system/northstar-openvpn.service"), unit, 0o644)
    run_fixed(["systemctl", "daemon-reload"])
    run_fixed(["systemctl", "enable", "northstar-openvpn"])
    try:
        restart_and_verify("northstar-openvpn")
    except Exception as error:
        # Keep the last working server instead of a crash loop; the task reports the failure.
        if previous_config is not None:
            atomic_write(OPENVPN_CONFIG, previous_config)
            run_optional(["systemctl", "restart", "northstar-openvpn"])
        raise RuntimeError("OpenVPN rejected the new configuration; previous configuration restored: " + (command_failure_detail(error) if isinstance(error, subprocess.CalledProcessError) else str(error))) from error
    digest = hashlib.sha256(json.dumps(desired, sort_keys=True).encode()).hexdigest()
    return {"observedHash": digest, "observedStatus": "applied"}


def openvpn_version():
    try:
        output = subprocess.run([shutil.which("openvpn") or "openvpn", "--version"], capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.SubprocessError):
        return (0, 0)
    match = re.search(r"OpenVPN (\d+)\.(\d+)", output)
    return (int(match.group(1)), int(match.group(2))) if match else (0, 0)


def kernel_ipv6_enabled():
    try:
        return Path("/proc/sys/net/ipv6/conf/all/disable_ipv6").read_text().strip() == "0"
    except OSError:
        return False


def openvpn_ipv6_lines(version=None, ipv6_enabled=None):
    """Route client IPv6 into the tunnel and reject it there, so dual-stack clients cannot leak.

    Server-side rejection needs OpenVPN 2.5+ and kernel IPv6 (adding an IPv6 address to tun is
    fatal otherwise). Everywhere else push the client-side block; 2.5+ clients honour it and older
    clients ignore unknown pushed options.
    """
    version = openvpn_version() if version is None else version
    ipv6_enabled = kernel_ipv6_enabled() if ipv6_enabled is None else ipv6_enabled
    if version >= (2, 5) and ipv6_enabled:
        # block-ipv6 runs in userspace; do not let DCO bypass the rejection path.
        return ["server-ipv6 fd70:71::/64", "block-ipv6", "setenv opt disable-dco"]
    return ["push \"block-ipv6\""]


def restart_and_verify(unit):
    run_fixed(["systemctl", "restart", unit])
    # Restart=always hides an immediate crash behind "activating"; give it a moment to fail.
    time.sleep(2)
    run_fixed(["systemctl", "is-active", "--quiet", unit])


def disable_openvpn():
    transport, listen_port = configured_listener(OPENVPN_CONFIG, 1194, "udp")
    try:
        egress_interface = default_interface()
    except Exception:
        egress_interface = ""
    run_optional(["systemctl", "disable", "--now", "northstar-openvpn"])
    rules = [
        ["iptables", "-D", "INPUT", "-p", transport, "--dport", str(listen_port), "-m", "comment", "--comment", "northstar-openvpn", "-j", "ACCEPT"],
        ["iptables", "-D", "FORWARD", "-s", "10.71.0.0/24", "-j", "ACCEPT"],
        ["iptables", "-D", "FORWARD", "-d", "10.71.0.0/24", "-m", "conntrack", "--ctstate", "RELATED,ESTABLISHED", "-j", "ACCEPT"],
    ]
    if egress_interface:
        rules.append(["iptables", "-t", "nat", "-D", "POSTROUTING", "-s", "10.71.0.0/24", "-o", egress_interface, "-j", "MASQUERADE"])
    if shutil.which("iptables") is not None:
        for rule in rules:
            while run_optional(rule).returncode == 0:
                pass
    OPENVPN_CONFIG.unlink(missing_ok=True)
    OPENVPN_STATUS.unlink(missing_ok=True)
    return {"observedHash": hashlib.sha256(b"openvpn-disabled").hexdigest(), "observedStatus": "disabled"}


def restart_openvpn(desired):
    if not OPENVPN_CONFIG.exists() or shutil.which("openvpn") is None:
        raise RuntimeError("OpenVPN is not configured")
    try:
        restart_and_verify("northstar-openvpn")
    except subprocess.CalledProcessError as error:
        raise RuntimeError("OpenVPN restart failed: " + command_failure_detail(error)) from error
    digest = hashlib.sha256(json.dumps(desired, sort_keys=True).encode()).hexdigest()
    return {"observedHash": digest, "observedStatus": "applied"}


def ensure_xray():
    if XRAY_PATH.exists():
        return
    releases = {
        "x86_64": ("64", "23cd9af937744d97776ee35ecad4972cf4b2109d1e0fe6be9930467608f7c8ae"),
        "aarch64": ("arm64-v8a", "4d30283ae614e3057f730f67cd088a42be6fdf91f8639d82cb69e48cde80413c"),
        "arm64": ("arm64-v8a", "4d30283ae614e3057f730f67cd088a42be6fdf91f8639d82cb69e48cde80413c"),
    }
    if platform.system() != "Linux" or platform.machine() not in releases:
        raise RuntimeError("VLESS requires Linux amd64 or arm64")
    arch, checksum = releases[platform.machine()]
    url = f"https://github.com/XTLS/Xray-core/releases/download/v26.3.27/Xray-linux-{arch}.zip"
    with urllib.request.urlopen(url, timeout=60) as response:
        archive = response.read(64 * 1024 * 1024 + 1)
    if len(archive) > 64 * 1024 * 1024 or hashlib.sha256(archive).hexdigest() != checksum:
        raise RuntimeError("Xray release checksum verification failed")
    # Extract only the pinned executable, never archive paths or shell installers.
    with zipfile.ZipFile(io.BytesIO(archive)) as package:
        binary = package.read("xray")
    XRAY_PATH.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=XRAY_PATH.parent, delete=False) as temporary:
        temporary.write(binary)
        temp_path = Path(temporary.name)
    temp_path.chmod(0o700)
    temp_path.replace(XRAY_PATH)


def reality_destination(server_name, preferred=None):
    if not isinstance(server_name, str) or len(server_name) > 253 or not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", server_name):
        raise ValueError("invalid REALITY target hostname")
    addresses = [row[4][0] for row in socket.getaddrinfo(server_name, 443, type=socket.SOCK_STREAM)]
    if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
        raise ValueError("REALITY target must resolve exclusively to public addresses")
    # Pin the validated IP in the server config (avoids a later DNS rebinding into private networks).
    if preferred:
        preferred_address = preferred.rsplit(":", 1)[0].strip("[]")
        try:
            pinned_is_public = ipaddress.ip_address(preferred_address).is_global
        except ValueError:
            pinned_is_public = False
        # CDN targets rotate DNS answers; keep a still-working pinned address so Xray is not restarted.
        if pinned_is_public:
            addresses = [preferred_address] + [address for address in addresses if address != preferred_address]
    context = ssl.create_default_context()
    context.minimum_version = ssl.TLSVersion.TLSv1_3
    context.set_alpn_protocols(["h2"])
    failures = []
    for address in list(dict.fromkeys(addresses))[:3]:
        try:
            with socket.create_connection((address, 443), timeout=3) as connection:
                with context.wrap_socket(connection, server_hostname=server_name) as tls:
                    if tls.selected_alpn_protocol() != "h2":
                        raise ValueError("REALITY target must support TLS 1.3 and HTTP/2")
            return f"[{address}]:443" if ":" in address else f"{address}:443"
        except (OSError, ValueError) as error:
            failures.append(str(error))
    raise ValueError("No usable REALITY target: " + "; ".join(failures))


reality_target_cache = {}
reality_probe = {"checkedAt": None, "results": []}


def probe_reality_candidates():
    results = []
    for name in REALITY_CANDIDATES:
        started = time.monotonic()
        try:
            reality_destination(name)
            results.append({"serverName": name, "ok": True, "latencyMs": int((time.monotonic() - started) * 1000)})
        except Exception:
            results.append({"serverName": name, "ok": False, "latencyMs": None})
    reality_probe.update({"checkedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "results": results})


def start_reality_probe():
    thread = threading.Thread(target=lambda: _safe(probe_reality_candidates, "REALITY candidate probe"), daemon=True)
    thread.start()
    return thread


def _safe(work, label):
    try:
        work()
    except Exception as error:
        log_failure(label, error)


def validated_reality_target(server_name, preferred=None):
    cached = reality_target_cache.get(server_name)
    if cached and time.monotonic() - cached[0] < 300:
        return cached[1]
    target = reality_destination(server_name, preferred)
    reality_target_cache[server_name] = (time.monotonic(), target)
    return target


def refresh_reality_target():
    if not VLESS_CONFIG.exists() or not command_succeeds(["systemctl", "is-active", "--quiet", "northstar-vless"]):
        return
    config = json.loads(VLESS_CONFIG.read_text())
    reality = config["inbounds"][0]["streamSettings"]["realitySettings"]
    target = validated_reality_target(reality["serverNames"][0], reality["target"])
    if target == reality["target"]:
        return
    reality["target"] = target
    candidate = STATE_DIR / "vless-target-candidate.json"
    atomic_write(candidate, json.dumps(config))
    try:
        run_fixed([str(XRAY_PATH), "run", "-test", "-config", str(candidate)])
        old_text = VLESS_CONFIG.read_text()
        atomic_write(VLESS_CONFIG, json.dumps(config))
        try:
            run_fixed(["systemctl", "restart", "northstar-vless"])
            run_fixed(["systemctl", "is-active", "--quiet", "northstar-vless"])
        except Exception:
            atomic_write(VLESS_CONFIG, old_text)
            run_optional(["systemctl", "restart", "northstar-vless"])
            raise
    finally:
        candidate.unlink(missing_ok=True)



VLESS_RESTART_DELAY = 60


def vless_apply_user_delta(config, additions, removals):
    """Apply user changes live. Returns False when a full restart is needed instead."""
    try:
        if additions:
            delta = STATE_DIR / "vless-users-add.json"
            inbound = json.loads(json.dumps(config["inbounds"][0]))
            inbound["settings"]["clients"] = additions
            atomic_write(delta, json.dumps({"inbounds": [inbound]}))
            try:
                result = run_fixed([str(XRAY_PATH), "api", "adu", "--server=127.0.0.1:10085", str(delta)])
            finally:
                delta.unlink(missing_ok=True)
            # The pinned CLI exits zero even when individual operations fail.
            if not re.search(rf"Added {len(additions)} user\(s\) in total\.", result.stdout):
                return False
        if removals:
            result = run_fixed([str(XRAY_PATH), "api", "rmu", "--server=127.0.0.1:10085", "-tag=vless", *[client["email"] for client in removals]])
            if not re.search(rf"Removed {len(removals)} user\(s\) in total\.", result.stdout):
                return False
    except subprocess.CalledProcessError:
        return False  # Rebuild from the complete desired list after a partial API failure.
    return True


def schedule_vless_restart(delay=VLESS_RESTART_DELAY):
    if not VLESS_RESTART_DUE.exists():
        atomic_write(VLESS_RESTART_DUE, str(time.time() + delay))


def enable_vless_online_stats():
    """Agents before 2.18 wrote Xray configs without statsUserOnline; add it and pick it up at the next quiet restart."""
    if not VLESS_CONFIG.exists():
        return False
    config = json.loads(VLESS_CONFIG.read_text())
    level = config.setdefault("policy", {}).setdefault("levels", {}).setdefault("0", {})
    if level.get("statsUserOnline"):
        return False
    level["statsUserOnline"] = True
    candidate = STATE_DIR / "vless-online-candidate.json"
    atomic_write(candidate, json.dumps(config))
    try:
        run_fixed([str(XRAY_PATH), "run", "-test", "-config", str(candidate)])
    finally:
        candidate.unlink(missing_ok=True)
    atomic_write(VLESS_CONFIG, json.dumps(config))
    schedule_vless_restart()
    return True


def run_due_vless_restart(now=None):
    try:
        due = float(VLESS_RESTART_DUE.read_text())
    except (OSError, ValueError):
        return False
    if (now or time.time()) < due:
        return False
    VLESS_RESTART_DUE.unlink(missing_ok=True)
    if command_succeeds(["systemctl", "is-active", "--quiet", "northstar-vless"]):
        run_fixed(["systemctl", "restart", "northstar-vless"])
    return True


def reality_server_names(bundle):
    # Previous names stay accepted while clients move to the new target on their next refresh.
    names = [bundle["serverName"]] + [name for name in bundle.get("previousServerNames", []) if isinstance(name, str)]
    if not all(re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", name) for name in names) or len(names) > 4:
        raise ValueError("invalid REALITY server names")
    return list(dict.fromkeys(names))


def vless_config(desired, bundle, target):
    port = desired.get("listenPort", 443)
    users = desired.get("users", [])
    if not isinstance(port, int) or port < 1 or port > 65535 or port == 10085:
        raise ValueError("invalid VLESS listen port")
    if not isinstance(users, list) or len(users) > 4096:
        raise ValueError("invalid VLESS users")
    clients = []
    for user in users:
        identity = user.get("id", "")
        if not isinstance(identity, str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", identity):
            raise ValueError("invalid VLESS user UUID")
        email = user.get("email", identity)
        if not isinstance(email, str) or not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", email):
            raise ValueError("invalid VLESS telemetry identity")
        clients.append({"id": identity, "email": email, "level": 0, "flow": "xtls-rprx-vision"})
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", bundle.get("privateKey", "")) or not re.fullmatch(r"[0-9a-f]{16}", bundle.get("shortId", "")):
        raise ValueError("invalid REALITY server keys")
    return {
        "log": {"loglevel": "warning", "access": "none"},
        "api": {"tag": "api", "services": ["StatsService", "HandlerService"]}, "stats": {},
        # statsUserOnline: which addresses each user is connected from (online_clients), for the account's online count.
        "policy": {"levels": {"0": {"statsUserUplink": True, "statsUserDownlink": True, "statsUserOnline": True}}},
        "inbounds": [
            {"tag": "vless", "listen": "0.0.0.0", "port": port, "protocol": "vless",
             "settings": {"clients": clients, "decryption": "none"},
             "streamSettings": {"network": "tcp", "security": "reality", "realitySettings": {
                 "show": False, "target": target, "xver": 0, "serverNames": reality_server_names(bundle),
                 "privateKey": bundle["privateKey"], "shortIds": [bundle["shortId"]]}}},
            {"tag": "api", "listen": "127.0.0.1", "port": 10085, "protocol": "dokodemo-door", "settings": {"address": "127.0.0.1"}},
        ],
        "outbounds": [{"tag": "direct", "protocol": "freedom"}, {"tag": "blocked", "protocol": "blackhole"}],
        "routing": {"domainStrategy": "IPOnDemand", "rules": [
            {"type": "field", "inboundTag": ["api"], "outboundTag": "api"},
            {"type": "field", "ip": ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "100.64.0.0/10", "0.0.0.0/8", "224.0.0.0/4", "::1/128", "fc00::/7", "fe80::/10"], "outboundTag": "blocked"},
        ]},
    }


def vless_sync_config(desired):
    bundle = json.loads(request_node_secret(desired.get("serverBundleSecretId")))
    ensure_xray()
    old = json.loads(VLESS_CONFIG.read_text()) if VLESS_CONFIG.exists() else None
    # Revalidate periodically while keeping a still-valid destination stable.
    previous_reality = old["inbounds"][0]["streamSettings"]["realitySettings"] if old else None
    same_target = previous_reality and previous_reality["serverNames"][:1] == [bundle.get("serverName")]
    target = validated_reality_target(bundle.get("serverName"), previous_reality["target"] if same_target else None)
    users = json.loads(request_node_secret(desired.get("usersSecretId")))
    config = vless_config({**desired, "users": users}, bundle, target)
    port = config["inbounds"][0]["port"]
    if (not old or old["inbounds"][0]["port"] != port) and socket_listening("tcp", port):
        raise RuntimeError("VLESS port is occupied; choose another port")
    if not old and socket_listening("tcp", 10085):
        raise RuntimeError("VLESS local statistics port 10085 is occupied")
    candidate = STATE_DIR / "vless-candidate.json"
    atomic_write(candidate, json.dumps(config))
    try:
        run_fixed([str(XRAY_PATH), "run", "-test", "-config", str(candidate)])
    finally:
        candidate.unlink(missing_ok=True)
    active = command_succeeds(["systemctl", "is-active", "--quiet", "northstar-vless"])
    if old == config and active:
        return {"observedHash": hashlib.sha256(json.dumps(desired, sort_keys=True).encode()).hexdigest(), "observedStatus": "applied"}
    old_clients = old["inbounds"][0]["settings"]["clients"] if old else []
    new_clients = config["inbounds"][0]["settings"]["clients"]
    old_base = json.loads(json.dumps(old)) if old else None
    new_base = json.loads(json.dumps(config))
    if old_base:
        old_base["inbounds"][0]["settings"]["clients"] = []
    new_base["inbounds"][0]["settings"]["clients"] = []
    additions = [client for client in new_clients if client not in old_clients]
    removals = [client for client in old_clients if client not in new_clients]
    # Access changes go through the HandlerService API so other users stay connected.
    if active and old_base == new_base and (additions or removals) and vless_apply_user_delta(config, additions, removals):
        atomic_write(VLESS_CONFIG, json.dumps(config))
        if removals:
            # Removing an API user rejects new connections at once but keeps established ones.
            # Coalesce revocations into one delayed restart instead of one restart per change.
            schedule_vless_restart()
        return {"observedHash": hashlib.sha256(json.dumps(desired, sort_keys=True).encode()).hexdigest(), "observedStatus": "applied"}
    # Restarting closes sessions removed by disable/revoke as well as removing their credentials.
    atomic_write(VLESS_CONFIG, json.dumps(config))
    VLESS_RESTART_DUE.unlink(missing_ok=True)
    unit = f"""[Unit]
Description=Northstar VLESS REALITY
After=network-online.target
[Service]
ExecStart={XRAY_PATH} run -config {VLESS_CONFIG}
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
[Install]
WantedBy=multi-user.target
"""
    atomic_write(Path("/etc/systemd/system/northstar-vless.service"), unit, 0o644)
    run_fixed(["systemctl", "daemon-reload"])
    run_fixed(["systemctl", "enable", "northstar-vless"])
    run_fixed(["systemctl", "restart", "northstar-vless"])
    run_fixed(["systemctl", "is-active", "--quiet", "northstar-vless"])
    replace_input_rule("northstar-vless", ("tcp", old["inbounds"][0]["port"]) if old else None, ("tcp", port))
    return {"observedHash": hashlib.sha256(json.dumps(desired, sort_keys=True).encode()).hexdigest(), "observedStatus": "applied"}


def vless_usage_snapshots():
    if not XRAY_PATH.exists() or not VLESS_CONFIG.exists():
        return []
    result = run_optional([str(XRAY_PATH), "api", "statsquery", "--server=127.0.0.1:10085", "-pattern", "user>>>"])
    if result.returncode != 0:
        return []
    try:
        stats = json.loads(result.stdout).get("stat", [])
    except (ValueError, TypeError):
        return []
    users = {}
    for item in stats:
        parts = item.get("name", "").split(">>>")
        if len(parts) != 4 or parts[0] != "user" or parts[2] != "traffic" or parts[3] not in ("uplink", "downlink"):
            continue
        user = users.setdefault(parts[1], {"protocol": "vless", "identityKey": parts[1], "rxBytes": 0, "txBytes": 0})
        user["rxBytes" if parts[3] == "uplink" else "txBytes"] = int(item.get("value", 0))
    epoch = run_optional(["systemctl", "show", "northstar-vless", "--property=InvocationID", "--value"]).stdout.strip()
    return [{**user, "counterEpoch": epoch} for user in users.values()]


def online_client_hash(address):
    """Short hash of a source address: the Controller counts distinct places per subscription without storing addresses."""
    return hashlib.sha256(f"tn-online:{address}".encode()).hexdigest()[:16]


def vless_online_clients():
    """Addresses connected to each VLESS user right now, from Xray's online stats (statsUserOnline)."""
    if not XRAY_PATH.exists() or not VLESS_CONFIG.exists():
        return {}
    result = run_optional([str(XRAY_PATH), "api", "statsgetallonlineusers", "--server=127.0.0.1:10085"])
    if result.returncode != 0:
        return {}
    try:
        users = json.loads(result.stdout).get("users") or []
    except (ValueError, TypeError, AttributeError):
        return {}
    clients = {}
    for name in users[:500] if isinstance(users, list) else []:
        match = UUID_PATTERN.search(str(name))
        if not match:
            continue
        listing = run_optional([str(XRAY_PATH), "api", "statsonlineiplist", "--server=127.0.0.1:10085", "-email", match.group(0)])
        try:
            addresses = json.loads(listing.stdout).get("ips") or {} if listing.returncode == 0 else {}
        except (ValueError, TypeError, AttributeError):
            continue
        if isinstance(addresses, dict) and addresses:
            clients.setdefault(match.group(0), set()).update(online_client_hash(address) for address in list(addresses)[:64])
    return clients


def ensure_mihomo():
    if MIHOMO_PATH.exists():
        return
    releases = {
        # "compatible" runs on every x86-64 CPU; the default build needs x86-64-v3.
        "x86_64": ("amd64-compatible", "386508bfb1c72c43b6a0eda73708ecdce82546581b0ebcb16366c53757c622b6"),
        "aarch64": ("arm64", "ba408b317080ee265c46cb923a50018c1b82cbd708551cdd46a1e3e307396187"),
        "arm64": ("arm64", "ba408b317080ee265c46cb923a50018c1b82cbd708551cdd46a1e3e307396187"),
    }
    if platform.system() != "Linux" or platform.machine() not in releases:
        raise RuntimeError("the stealth service requires Linux amd64 or arm64")
    arch, checksum = releases[platform.machine()]
    url = f"https://github.com/MetaCubeX/mihomo/releases/download/v1.19.33/mihomo-linux-{arch}-v1.19.33.gz"
    with urllib.request.urlopen(url, timeout=60) as response:
        archive = response.read(64 * 1024 * 1024 + 1)
    if len(archive) > 64 * 1024 * 1024 or hashlib.sha256(archive).hexdigest() != checksum:
        raise RuntimeError("mihomo release checksum verification failed")
    import gzip
    binary = gzip.decompress(archive)
    MIHOMO_PATH.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile(dir=MIHOMO_PATH.parent, delete=False) as temporary:
        temporary.write(binary)
        temp_path = Path(temporary.name)
    temp_path.chmod(0o700)
    temp_path.replace(MIHOMO_PATH)


UUID_PATTERN = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
PRIVATE_NETWORKS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "100.64.0.0/10", "0.0.0.0/8", "224.0.0.0/4"]


def stealth_config(desired, server, reality, users, target, api_secret=None):
    """mihomo as a server: Hysteria2 (Salamander) on UDP and VLESS REALITY XHTTP on TCP, same port."""
    port = desired.get("listenPort")
    if not isinstance(port, int) or isinstance(port, bool) or port < 1 or port > 65535:
        raise ValueError("invalid stealth listen port")
    if not isinstance(users, list) or len(users) > 4096:
        raise ValueError("invalid stealth users")
    for user in users:
        if not isinstance(user, dict) or not UUID_PATTERN.fullmatch(str(user.get("id", ""))) or not UUID_PATTERN.fullmatch(str(user.get("email", ""))):
            raise ValueError("invalid stealth user")
    if not re.fullmatch(r"[A-Za-z0-9_-]{16,64}", server.get("obfsPassword", "")) or not re.fullmatch(r"/[A-Za-z0-9_-]{8,32}", server.get("xhttpPath", "")):
        raise ValueError("invalid stealth server parameters")
    if "BEGIN CERTIFICATE" not in server.get("certificate", "") or "PRIVATE KEY" not in server.get("privateKey", ""):
        raise ValueError("invalid stealth certificate")
    if not re.fullmatch(r"[A-Za-z0-9_-]{43}", reality.get("privateKey", "")) or not re.fullmatch(r"[0-9a-f]{16}", reality.get("shortId", "")):
        raise ValueError("invalid REALITY server keys")
    if api_secret is not None and not re.fullmatch(r"[A-Za-z0-9_-]{32,64}", api_secret):
        raise ValueError("invalid stealth API secret")
    api = {"external-controller": STEALTH_API, "secret": api_secret} if api_secret else {}
    return {
        # At "warning" mihomo prints who asked for what (source and destination) whenever a dial fails.
        "log-level": "error", "ipv6": True, "mode": "rule", "find-process-mode": "off", **api,
        "listeners": [
            {"name": "hysteria2", "type": "hysteria2", "listen": "0.0.0.0", "port": port,
             "users": {user["email"]: user["id"] for user in users},
             "obfs": "salamander", "obfs-password": server["obfsPassword"],
             "certificate": server["certificate"], "private-key": server["privateKey"], "alpn": ["h3"]},
            {"name": "xhttp", "type": "vless", "listen": "0.0.0.0", "port": port,
             "users": [{"username": user["email"], "uuid": user["id"], "flow": ""} for user in users],
             "xhttp-config": {"path": server["xhttpPath"]},
             "reality-config": {"dest": target, "private-key": reality["privateKey"], "short-id": [reality["shortId"]],
                                "server-names": reality_server_names(reality)}},
        ],
        # Same egress policy as the VLESS node: never into the node's own private networks.
        "rules": [f"IP-CIDR,{network},REJECT,no-resolve" for network in PRIVATE_NETWORKS] + ["IP-CIDR6,fc00::/7,REJECT,no-resolve", "IP-CIDR6,fe80::/10,REJECT,no-resolve", "MATCH,DIRECT"],
    }


def stealth_api_secret():
    STEALTH_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    if STEALTH_API_SECRET.exists():
        value = STEALTH_API_SECRET.read_text().strip()
        if re.fullmatch(r"[A-Za-z0-9_-]{32,64}", value):
            return value
    value = base64.urlsafe_b64encode(os.urandom(24)).decode().rstrip("=")
    atomic_write(STEALTH_API_SECRET, value, 0o600)
    return value


# Per-device stealth traffic since this Agent process started (its counter epoch): mihomo lists
# open connections only, so the Agent adds up how much each one grew between polls. A connection
# that closes between two polls loses at most its last two seconds.
STEALTH_EPOCH = base64.urlsafe_b64encode(os.urandom(9)).decode()
stealth_connections = {}
stealth_totals = {}
# Source addresses per stealth user and when they were last connected (online_clients).
stealth_addresses = {}
LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def poll_stealth_usage():
    global stealth_connections
    if not STEALTH_CONFIG.exists() or not STEALTH_API_SECRET.exists():
        return
    request = urllib.request.Request(f"http://{STEALTH_API}/connections", headers={"Authorization": f"Bearer {STEALTH_API_SECRET.read_text().strip()}"})
    try:
        with LOCAL_OPENER.open(request, timeout=2) as response:
            connections = json.loads(response.read(32 * 1024 * 1024)).get("connections") or []
    except (OSError, ValueError, AttributeError):
        return
    seen = {}
    for connection in connections if isinstance(connections, list) else []:
        if not isinstance(connection, dict):
            continue
        user = str((connection.get("metadata") or {}).get("inboundUser") or "")
        key, upload, download = connection.get("id"), connection.get("upload"), connection.get("download")
        if not UUID_PATTERN.fullmatch(user) or not isinstance(key, str) or not isinstance(upload, int) or not isinstance(download, int):
            continue
        source = (connection.get("metadata") or {}).get("sourceIP")
        if isinstance(source, str) and source:
            stealth_addresses.setdefault(user, {})[source] = time.time()
        _, previous_upload, previous_download = stealth_connections.get(key, (user, 0, 0))
        totals = stealth_totals.setdefault(user, [0, 0])
        totals[0] += max(0, upload - previous_upload)
        totals[1] += max(0, download - previous_download)
        seen[key] = (user, upload, download)
    stealth_connections = seen


def stealth_usage_snapshots():
    return [{"protocol": "stealth", "identityKey": user, "rxBytes": upload, "txBytes": download, "counterEpoch": STEALTH_EPOCH}
            for user, (upload, download) in stealth_totals.items()]


def online_clients():
    """For the heartbeat: per subscription identity, hashes of the addresses connected over REALITY, Hysteria2 or XHTTP."""
    clients = {}
    try:
        clients = vless_online_clients()
    except Exception as error:
        log_failure("VLESS online clients", error)
    cutoff = time.time() - 90
    for user in list(stealth_addresses):
        recent = {address for address, seen in stealth_addresses[user].items() if seen >= cutoff}
        if recent:
            stealth_addresses[user] = {address: seen for address, seen in stealth_addresses[user].items() if seen >= cutoff}
            clients.setdefault(user, set()).update(online_client_hash(address) for address in list(recent)[:64])
        else:
            del stealth_addresses[user]
    return [{"identityKey": user, "clients": sorted(hashes)[:64]} for user, hashes in clients.items()]


def stealth_listen_port():
    try:
        return json.loads(STEALTH_CONFIG.read_text())["listeners"][0]["port"] if STEALTH_CONFIG.exists() else None
    except (ValueError, KeyError, IndexError):
        return None


def stealth_target():
    try:
        return json.loads(STEALTH_CONFIG.read_text())["listeners"][1]["reality-config"]["dest"] if STEALTH_CONFIG.exists() else None
    except (ValueError, KeyError, IndexError):
        return None


def refresh_stealth_target():
    """Follow a REALITY target whose address stopped answering, as refresh_reality_target does for Xray."""
    current = stealth_target()
    if not current or not command_succeeds(["systemctl", "is-active", "--quiet", "northstar-stealth"]):
        return
    config = json.loads(STEALTH_CONFIG.read_text())
    reality = config["listeners"][1]["reality-config"]
    target = validated_reality_target(reality["server-names"][0], current)
    if target == current:
        return
    reality["dest"] = target
    old_text = STEALTH_CONFIG.read_text()
    atomic_write(STEALTH_CONFIG, json.dumps(config))
    try:
        run_fixed(["systemctl", "restart", "northstar-stealth"])
        run_fixed(["systemctl", "is-active", "--quiet", "northstar-stealth"])
    except Exception:
        atomic_write(STEALTH_CONFIG, old_text)
        run_optional(["systemctl", "restart", "northstar-stealth"])
        raise


# Extra ports in front of the stealth and REALITY listeners (port hopping): nat PREROUTING redirects a
# UDP range to Hysteria2 and one TCP port to REALITY. The redirect happens before the host firewall,
# which therefore only sees (and only needs open) the real listener ports. Only the cloud security
# group must let the range through. Rules are re-checked every minute, so a reboot or a firewalld
# reload that drops them is repaired without a new task.
HOP_COMMENT = "northstar-hop"
hop_status = {"udp": None, "tcp": None}


def valid_port(value):
    return isinstance(value, int) and not isinstance(value, bool) and 0 < value < 65536


def hop_wanted(hop):
    """(transport, dport, target) for each redirect the desired state asks for; invalid parts are dropped."""
    wanted = []
    if not isinstance(hop, dict):
        return wanted
    low, high, udp_target = hop.get("udpFrom"), hop.get("udpTo"), hop.get("udpTarget")
    if valid_port(low) and valid_port(high) and valid_port(udp_target) and low <= high and not low <= udp_target <= high:
        wanted.append(("udp", f"{low}:{high}", udp_target))
    tcp, tcp_target = hop.get("tcpPort"), hop.get("tcpTarget")
    if valid_port(tcp) and valid_port(tcp_target) and tcp != tcp_target:
        wanted.append(("tcp", str(tcp), tcp_target))
    return wanted


def hop_rule(transport, dport, target):
    # Only traffic addressed to this machine: forwarded VPN traffic to remote hosts on these ports is untouched.
    return ["PREROUTING", "-p", transport, "-m", "addrtype", "--dst-type", "LOCAL", "-m", transport, "--dport", dport,
            "-m", "comment", "--comment", f"{HOP_COMMENT}-{transport}", "-j", "REDIRECT", "--to-ports", str(target)]


def listening_ports(transport):
    if shutil.which("ss") is None:
        return set()
    output = run_optional(["ss", "-H", "-l", "-n", "-u" if transport == "udp" else "-t"]).stdout
    return {int(match) for match in re.findall(r":(\d+)\s", output + " ")}


def hop_conflict(transport, dport, target):
    """Another program listening inside the range would lose its traffic to the redirect: skip the rule then."""
    low, _, high = dport.partition(":")
    low, high = int(low), int(high or low)
    return any(low <= port <= high and port != target for port in listening_ports(transport))


def listed_hop_rules(tool):
    """Our redirects as `iptables -S` prints them: (transport, dport, target, arguments for -D)."""
    rules = []
    for line in run_optional([tool, "-t", "nat", "-S", "PREROUTING"]).stdout.splitlines():
        if f"{HOP_COMMENT}-" not in line or not line.startswith("-A PREROUTING "):
            continue
        transport = re.search(r" -p (\w+)", line)
        dport = re.search(r" --dport (\S+)", line)
        target = re.search(r" --to-ports (\d+)", line)
        rules.append((transport.group(1) if transport else "", dport.group(1) if dport else "", int(target.group(1)) if target else 0, shlex.split(line)[1:]))
    return rules


def ensure_hop_rules():
    """Make nat PREROUTING hold exactly the redirects in hop.json (none without the file)."""
    global hop_status
    try:
        hop = json.loads(HOP_STATE.read_text()) if HOP_STATE.exists() else None
    except (OSError, ValueError):
        hop = None
    wanted = hop_wanted(hop)
    status = {"udp": None, "tcp": None}
    for tool in ("iptables", "ip6tables"):
        if shutil.which(tool) is None:
            continue
        listed = listed_hop_rules(tool)
        for transport, dport, target, arguments in listed:
            if (transport, dport, target) not in wanted:
                run_optional([tool, "-t", "nat", "-D", *arguments])
        present = {(transport, dport, target) for transport, dport, target, _ in listed}
        for transport, dport, target in wanted:
            # Checked only before adding: a short-lived socket in the range later must not make the rule flap.
            ok = (transport, dport, target) in present or (not hop_conflict(transport, dport, target)
                                                           and run_optional([tool, "-t", "nat", "-I", *hop_rule(transport, dport, target)]).returncode == 0)
            # IPv4 decides what is reported; IPv6 is best effort (some kernels have no IPv6 nat).
            if tool == "iptables" and ok:
                status[transport] = dport.replace(":", "-") if transport == "udp" else int(dport)
    hop_status = status
    return status


def apply_hop(hop):
    if hop_wanted(hop):
        STEALTH_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
        atomic_write(HOP_STATE, json.dumps(hop))
    else:
        HOP_STATE.unlink(missing_ok=True)
    try:
        ensure_hop_rules()
    except Exception as error:
        # Hopping is an extra: the listeners themselves stay up without it.
        log_failure("port hopping", command_failure_detail(error))


def stealth_sync_config(desired):
    server = json.loads(request_node_secret(desired.get("serverSecretId")))
    reality = json.loads(request_node_secret(desired.get("realitySecretId")))
    users = json.loads(request_node_secret(desired.get("usersSecretId")))
    ensure_mihomo()
    target = validated_reality_target(reality.get("serverName"), stealth_target())
    config = stealth_config(desired, server, reality, users, target, stealth_api_secret())
    port = config["listeners"][0]["port"]
    old_port = stealth_listen_port()
    if old_port != port and (socket_listening("tcp", port) or socket_listening("udp", port)):
        raise RuntimeError("stealth port is occupied; choose another port")
    STEALTH_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    text = json.dumps(config)
    candidate = STEALTH_DIR / "candidate.yaml"
    atomic_write(candidate, text)
    try:
        run_fixed([str(MIHOMO_PATH), "-t", "-d", str(STEALTH_DIR), "-f", str(candidate)])
    finally:
        candidate.unlink(missing_ok=True)
    observed = {"observedHash": hashlib.sha256(json.dumps(desired, sort_keys=True).encode()).hexdigest(), "observedStatus": "applied"}
    active = command_succeeds(["systemctl", "is-active", "--quiet", "northstar-stealth"])
    if active and STEALTH_CONFIG.exists() and STEALTH_CONFIG.read_text() == text:
        apply_hop(desired.get("hop"))
        return observed
    atomic_write(STEALTH_CONFIG, text)
    unit = f"""[Unit]
Description=Northstar stealth transports (Hysteria2, VLESS REALITY XHTTP)
After=network-online.target
[Service]
ExecStart={MIHOMO_PATH} -d {STEALTH_DIR} -f {STEALTH_CONFIG}
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths={STEALTH_DIR}
[Install]
WantedBy=multi-user.target
"""
    atomic_write(Path("/etc/systemd/system/northstar-stealth.service"), unit, 0o644)
    run_fixed(["systemctl", "daemon-reload"])
    run_fixed(["systemctl", "enable", "northstar-stealth"])
    # Restarting also closes the sessions of devices whose access was removed.
    run_fixed(["systemctl", "restart", "northstar-stealth"])
    run_fixed(["systemctl", "is-active", "--quiet", "northstar-stealth"])
    for transport in ("tcp", "udp"):
        replace_input_rule(f"northstar-stealth-{transport}", (transport, old_port) if old_port else None, (transport, port))
    apply_hop(desired.get("hop"))
    return observed


def disable_stealth():
    run_optional(["systemctl", "disable", "--now", "northstar-stealth"])
    old_port = stealth_listen_port()
    if old_port:
        for transport in ("tcp", "udp"):
            replace_input_rule(f"northstar-stealth-{transport}", (transport, old_port), None)
    STEALTH_CONFIG.unlink(missing_ok=True)
    apply_hop(None)
    return {"observedHash": hashlib.sha256(b"stealth-disabled").hexdigest(), "observedStatus": "disabled"}


def apply_task(task):
    task_type = task.get("taskType")
    payload = task.get("payload") or {}
    if task_type in ("ApplyVlessServer", "RestartVless"):
        return vless_sync_config(payload)
    if task_type == "DisableVless":
        run_optional(["systemctl", "disable", "--now", "northstar-vless"])
        if VLESS_CONFIG.exists():
            old = json.loads(VLESS_CONFIG.read_text())
            replace_input_rule("northstar-vless", ("tcp", old["inbounds"][0]["port"]), None)
            VLESS_CONFIG.unlink()
        return {"observedHash": hashlib.sha256(b"vless-disabled").hexdigest(), "observedStatus": "disabled"}
    if task_type in ("ApplyStealthServer", "RestartStealth"):
        return stealth_sync_config(payload)
    if task_type == "DisableStealth":
        return disable_stealth()
    if task_type == "ApplyWireGuardPeers":
        return wireguard_sync_config(payload)
    if task_type == "ApplyOpenVpnServer":
        return openvpn_sync_config(payload)
    if task_type == "RestartWireGuard":
        return restart_wireguard(payload)
    if task_type == "RestartOpenVpn":
        return restart_openvpn(payload)
    if task_type == "DisableWireGuard":
        return disable_wireguard()
    if task_type == "DisableOpenVpn":
        return disable_openvpn()
    raise ValueError(f"unsupported structured task: {task_type}")


def capabilities():
    protocols = []
    transports = {}
    if shutil.which("wg") is not None and shutil.which("wg-quick") is not None:
        protocols.append("wireguard")
        transports["wireguard"] = ["udp"]
    if shutil.which("openvpn") is not None:
        protocols.append("openvpn")
        transports["openvpn"] = ["udp", "tcp"]
    # This agent can install its pinned runtime on explicit ApplyVlessServer, even before installation.
    if platform.system() == "Linux" and platform.machine() in ("x86_64", "aarch64", "arm64"):
        protocols.append("vless")
        transports["vless"] = ["tcp"]
        # Installed on explicit ApplyStealthServer, like the VLESS runtime.
        protocols.append("stealth")
        transports["stealth"] = ["udp", "tcp"]
    native_enforcement = 1 if native_watchdog_ready and command_succeeds(["systemctl", "is-active", "northstar-native-expiry.timer"]) and not command_succeeds(["systemctl", "is-failed", "northstar-native-expiry.service"]) else 0
    return {
        "protocols": protocols,
        "transports": transports,
        "routing": ["full", "split"],
        "nativeLeaseEnforcement": native_enforcement,
        # Renewed deadlines arrive with each task poll instead of as reconcile tasks.
        "nativeLeaseRenewal": native_enforcement,
        "runtime": {
            "wireguardTools": "wireguard" in protocols,
            "openvpn": "openvpn" in protocols,
            "python": os.sys.version.split()[0],
        },
        "connectivity": connectivity_snapshot(),
        "upgradePending": upgrade_pending(),
        # 2.17: tasks are long-polled, upgrades arrive over this channel (no SSH), leases survive an outage.
        "longPoll": 1,
        "selfUpgrade": 1,
        "offlineGrace": NATIVE_OFFLINE_GRACE,
        "realityProbe": reality_probe,
        "controllerOrigin": CONTROLLER,
    }


def command_succeeds(command):
    try:
        run_fixed(command)
        return True
    except (subprocess.CalledProcessError, OSError):
        return False


def socket_listening(transport, port):
    if shutil.which("ss") is None:
        return None
    arguments = ["ss", "-H", "-l", "-n", "-u" if transport == "udp" else "-t"]
    try:
        output = run_fixed(arguments).stdout
        return bool(re.search(rf"(?:\[::\]|\*|[0-9a-fA-F:.]+):{port}(?:\s|$)", output))
    except (subprocess.CalledProcessError, OSError):
        return None


def input_policy():
    if shutil.which("iptables") is None:
        return "unknown"
    try:
        output = run_fixed(["iptables", "-S", "INPUT"]).stdout
        match = re.search(r"^-P INPUT (ACCEPT|DROP|REJECT)$", output, re.MULTILINE)
        return match.group(1).lower() if match else "unknown"
    except (subprocess.CalledProcessError, OSError):
        return "unknown"


def configured_listener(config_path, default_port, default_transport):
    """Read the listener selected by Northstar's own generated config.

    The controller may choose a non-default port (and OpenVPN may use TCP), so
    telemetry must describe the live configuration rather than a UI default.
    """
    try:
        contents = config_path.read_text()
    except OSError:
        return default_transport, default_port
    port_match = re.search(r"^ListenPort\s*=\s*(\d+)$|^port\s+(\d+)$", contents, re.MULTILINE)
    port = int(next(value for value in port_match.groups() if value is not None)) if port_match else default_port
    transport_match = re.search(r"^proto\s+(\S+)$", contents, re.MULTILINE)
    transport = "tcp" if transport_match and transport_match.group(1).startswith("tcp") else default_transport
    return transport, port


def firewall_manager_open(manager, transport, port):
    if manager == "firewalld":
        return run_optional(["firewall-cmd", f"--query-port={port}/{transport}"]).returncode == 0
    if manager == "ufw":
        return re.search(rf"^{port}/{transport}\s+ALLOW", run_optional(["ufw", "status"]).stdout, re.MULTILINE) is not None
    return True


def firewall_snapshot(protocol_specs):
    active = active_firewall_manager()
    manager = active or ("iptables" if shutil.which("iptables") else "unknown")
    managed_rules = {}
    for name, spec in protocol_specs.items():
        command = ["iptables", "-C", "INPUT", "-p", spec["transport"], "--dport", str(spec["port"]), "-m", "comment", "--comment", spec["comment"], "-j", "ACCEPT"]
        rule = command_succeeds(command) if shutil.which("iptables") else None
        # Under firewalld the iptables rule is not enough: the port must be open there too.
        managed_rules[f"{spec['transport']}/{spec['port']}"] = (rule and firewall_manager_open(active, spec["transport"], spec["port"])) if rule is not None else None
    return {"manager": manager, "inputPolicy": input_policy(), "managedRules": managed_rules}


def connectivity_snapshot():
    try:
        vless_port = json.loads(VLESS_CONFIG.read_text())["inbounds"][0]["port"] if VLESS_CONFIG.exists() else 443
    except (ValueError, KeyError, IndexError):
        vless_port = 443
    wireguard_ready = shutil.which("wg") is not None and shutil.which("wg-quick") is not None
    openvpn_ready = shutil.which("openvpn") is not None
    wireguard_transport, wireguard_port = configured_listener(WIREGUARD_CONFIG, 51820, "udp")
    openvpn_transport, openvpn_port = configured_listener(OPENVPN_CONFIG, 1194, "udp")
    stealth_port = stealth_listen_port() or 8443
    stealth_udp, stealth_tcp = socket_listening("udp", stealth_port), socket_listening("tcp", stealth_port)
    stealth_listening = None if stealth_udp is None or stealth_tcp is None else stealth_udp and stealth_tcp
    protocol_specs = {
        "vless": {"transport": "tcp", "port": vless_port, "comment": "northstar-vless"},
        "stealth": {"transport": "udp", "port": stealth_port, "comment": "northstar-stealth-udp"},
        "stealth-tcp": {"transport": "tcp", "port": stealth_port, "comment": "northstar-stealth-tcp"},
        "wireguard": {"transport": wireguard_transport, "port": wireguard_port, "comment": VPN_PORTS["wireguard"]["comment"]},
        "openvpn": {"transport": openvpn_transport, "port": openvpn_port, "comment": VPN_PORTS["openvpn"]["comment"]},
    }
    firewall = firewall_snapshot(protocol_specs)
    # The redirects bypass the host firewall rules (see ensure_hop_rules): present means open.
    if hop_status["udp"]:
        firewall["managedRules"][f"udp/{hop_status['udp']}"] = True
    if hop_status["tcp"]:
        firewall["managedRules"][f"tcp/{hop_status['tcp']}"] = True
    return {
        "firewall": firewall,
        # Extra ports that are live (2.19+): the UDP hop range for Hysteria2, the spare TCP port for REALITY.
        "hop": dict(hop_status),
        "protocols": {
            "vless": {"installed": XRAY_PATH.exists(), "runtimeActive": command_succeeds(["systemctl", "is-active", "--quiet", "northstar-vless"]) if XRAY_PATH.exists() else False,
                      "listening": socket_listening("tcp", vless_port), "port": vless_port, "transport": "tcp"},
            "stealth": {"installed": MIHOMO_PATH.exists(),
                        "runtimeActive": command_succeeds(["systemctl", "is-active", "--quiet", "northstar-stealth"]) if MIHOMO_PATH.exists() else False,
                        # Both transports must listen; TCP alone would hide a broken Hysteria2 listener.
                        "listening": stealth_listening,
                        "port": stealth_port, "transport": "udp"},
            "wireguard": {
                "installed": wireguard_ready,
                "interfaceActive": command_succeeds(["wg", "show", "northstar"]) if wireguard_ready else False,
                "runtimeActive": command_succeeds(["wg", "show", "northstar"]) if wireguard_ready else False,
                "listening": socket_listening(wireguard_transport, wireguard_port),
                "port": wireguard_port,
                "transport": wireguard_transport,
            },
            "openvpn": {
                "installed": openvpn_ready,
                "serviceActive": command_succeeds(["systemctl", "is-active", "--quiet", "northstar-openvpn"]) if openvpn_ready else False,
                "runtimeActive": command_succeeds(["systemctl", "is-active", "--quiet", "northstar-openvpn"]) if openvpn_ready else False,
                "listening": socket_listening(openvpn_transport, openvpn_port),
                "port": openvpn_port,
                "transport": openvpn_transport,
            },
        },
    }


def read_memory():
    values = {}
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, raw = line.split(":", 1)
            values[key] = int(raw.strip().split()[0]) * 1024
        total = values.get("MemTotal", 0)
        available = values.get("MemAvailable", values.get("MemFree", 0))
        used = max(total - available, 0)
        return {"usedBytes": used, "totalBytes": total, "percent": round((used / total) * 100, 1) if total else 0}
    except (OSError, ValueError):
        return {"usedBytes": 0, "totalBytes": 0, "percent": 0}


def read_cpu():
    global last_cpu_sample
    try:
        fields = Path("/proc/stat").read_text().splitlines()[0].split()[1:]
        values = [int(value) for value in fields]
        idle = values[3] + (values[4] if len(values) > 4 else 0)
        total = sum(values)
        current = (total, idle)
        if last_cpu_sample is None:
            last_cpu_sample = current
            return 0
        previous_total, previous_idle = last_cpu_sample
        last_cpu_sample = current
        total_delta = total - previous_total
        idle_delta = idle - previous_idle
        return round(max(0, min(100, (1 - idle_delta / total_delta) * 100)), 1) if total_delta else 0
    except (OSError, ValueError, IndexError):
        return 0


def read_network():
    global last_network_sample
    try:
        received = sent = 0
        for line in Path("/proc/net/dev").read_text().splitlines()[2:]:
            interface, data = line.split(":", 1)
            if interface.strip() == "lo":
                continue
            fields = data.split()
            if len(fields) >= 9:
                received += int(fields[0])
                sent += int(fields[8])
        now = time.time()
        rx_rate = tx_rate = 0
        if last_network_sample is not None:
            previous_time, previous_received, previous_sent = last_network_sample
            elapsed = max(now - previous_time, 0.001)
            rx_rate = round(max(0, received - previous_received) / elapsed)
            tx_rate = round(max(0, sent - previous_sent) / elapsed)
        last_network_sample = (now, received, sent)
        result = {"rxBytes": received, "txBytes": sent, "rxBytesPerSecond": rx_rate, "txBytesPerSecond": tx_rate}
        result.update(read_wan_counters())
        return result
    except (OSError, ValueError, IndexError):
        return {"rxBytes": 0, "txBytes": 0, "rxBytesPerSecond": 0, "txBytesPerSecond": 0}


def wan_interface():
    global wan_interface_cache
    checked_at, interface = wan_interface_cache
    if time.time() - checked_at < 300:
        return interface
    try:
        interface = default_interface()
    except Exception:
        interface = None
    wan_interface_cache = (time.time(), interface)
    return interface


def read_wan_counters():
    # Cloud providers bill the public interface; tunnel interfaces would count VPN traffic twice.
    interface = wan_interface()
    if not interface:
        return {}
    try:
        statistics = Path("/sys/class/net") / interface / "statistics"
        return {
            "wanInterface": interface[:32],
            "wanRxBytes": int((statistics / "rx_bytes").read_text().strip()),
            "wanTxBytes": int((statistics / "tx_bytes").read_text().strip()),
            "counterEpoch": counter_epoch(),
        }
    except (OSError, ValueError):
        return {}


def metrics():
    disk = shutil.disk_usage("/")
    used_disk = max(disk.total - disk.free, 0)
    memory = read_memory()
    return {
        "collectedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "cpuPercent": read_cpu(),
        "load1": round(os.getloadavg()[0], 2) if hasattr(os, "getloadavg") else 0,
        "memory": memory,
        "disk": {"usedBytes": used_disk, "totalBytes": disk.total, "percent": round((used_disk / disk.total) * 100, 1) if disk.total else 0},
        "network": read_network(),
        "tuning": network_tuning(),
        "ai": AI_STATE.copy() if AI_STATE else None,
    }


# AI services from this node (Agent 2.21): where OpenAI's edge places the node's exit IP (Cloudflare trace, the same
# check the services make) and whether that country is one ChatGPT, Claude and Gemini refuse. The apps keep users who
# use AI off such nodes in automatic mode. Checked at start and every 6 hours, in the background.
AI_TRACE_URLS = ("https://chatgpt.com/cdn-cgi/trace", "https://claude.ai/cdn-cgi/trace")
AI_BLOCKED_COUNTRIES = {"CN", "HK", "MO", "RU", "BY", "IR", "KP", "SY", "CU"}
AI_STATE = {}


def check_ai_access():
    import urllib.request
    for url in AI_TRACE_URLS:
        try:
            request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(request, timeout=10, context=ssl.create_default_context()) as response:
                text = response.read(4096).decode("utf-8", "replace")
        except Exception:
            continue
        loc = next((line.split("=", 1)[1].strip().upper() for line in text.splitlines() if line.startswith("loc=")), "")
        if re.fullmatch(r"[A-Z]{2}", loc):
            AI_STATE.clear()
            AI_STATE.update({"country": loc, "ok": loc not in AI_BLOCKED_COUNTRIES,
                             "checkedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
            return


# Network tuning (Agent 2.20): BBR with fq for the TCP transports (REALITY, XHTTP) and larger socket buffers,
# which Hysteria2 (quic-go wants 7.5 MB for UDP) needs to fill a long, lossy route. Set in the running kernel on
# every start, with a copy in its own sysctl.d file where the unit allows. Containers (OpenVZ, LXC) often cannot.
SYSCTL_ROOT = Path("/proc/sys")
TUNING_CONF = Path("/etc/sysctl.d/99-northstar-tuning.conf")
TUNING_MARKER = STATE_DIR / "network-tuned"
BUFFER_BYTES = 16 * 1024 * 1024
TUNING_BUFFERS = {
    "net.core.rmem_max": str(BUFFER_BYTES),
    "net.core.wmem_max": str(BUFFER_BYTES),
    "net.ipv4.tcp_rmem": f"4096 131072 {BUFFER_BYTES}",
    "net.ipv4.tcp_wmem": f"4096 131072 {BUFFER_BYTES}",
    "net.ipv4.tcp_slow_start_after_idle": "0",
    "net.ipv4.tcp_mtu_probing": "1",
}
TUNING_BBR = {"net.core.default_qdisc": "fq", "net.ipv4.tcp_congestion_control": "bbr"}
tuning_attempted = False


def read_sysctl(key):
    try:
        return " ".join((SYSCTL_ROOT / key.replace(".", "/")).read_text().split())
    except OSError:
        return ""


def bbr_available():
    if "bbr" in read_sysctl("net.ipv4.tcp_available_congestion_control").split():
        return True
    run_optional(["modprobe", "tcp_bbr"])
    return "bbr" in read_sysctl("net.ipv4.tcp_available_congestion_control").split()


def tuning_wanted(bbr):
    return {**(TUNING_BBR if bbr else {}), **TUNING_BUFFERS}


def tuning_applied(wanted):
    return all(read_sysctl(key) == value for key, value in wanted.items())


def write_sysctl(key, value):
    (SYSCTL_ROOT / key.replace(".", "/")).write_text(value + "\n")


def apply_network_tuning():
    """Sets the values in the running kernel and keeps a copy in sysctl.d; returns the state as network_tuning() reports it.

    The values go straight to /proc/sys: the Agent's unit (ProtectSystem=strict) cannot write /etc/sysctl.d on
    older installs, and the Agent sets them again on every start, so they also survive a reboot that way.
    """
    global tuning_attempted
    tuning_attempted = True
    wanted = tuning_wanted(bbr_available())
    if not tuning_applied(wanted):
        for key, value in wanted.items():
            try:
                write_sysctl(key, value)
            except OSError:
                pass
        text = "# Written by the Northstar Agent (faster VPN transports); the Agent sets these on every start.\n" + "".join(f"{key} = {value}\n" for key, value in wanted.items())
        try:
            atomic_write(TUNING_CONF, text, 0o644)
        except OSError:
            pass
    return network_tuning()


def network_tuning():
    """What the kernel runs now: congestion control, queueing and the UDP receive buffer limit."""
    congestion, qdisc = read_sysctl("net.ipv4.tcp_congestion_control"), read_sysctl("net.core.default_qdisc")
    try:
        buffer = int(read_sysctl("net.core.rmem_max") or 0)
    except ValueError:
        buffer = 0
    bbr = congestion == "bbr" and qdisc == "fq"
    if bbr and buffer >= BUFFER_BYTES:
        state = "tuned"
    elif buffer >= BUFFER_BYTES:
        state = "no-bbr"
    else:
        state = "unsupported" if tuning_attempted else "default"
    return {"state": state, "congestion": congestion[:32], "qdisc": qdisc[:32], "udpBuffer": buffer}


# Speed test from the node itself to Cloudflare's speed test service: the ceiling of this machine's own
# connection, not the speed a user sees. Each direction runs 4 streams for 8 s and stops early at its byte cap.
SPEED_HOST = "speed.cloudflare.com"
SPEED_SECONDS = 8
SPEED_STREAMS = 4
SPEED_DOWN_CAP = 200 * 1024 * 1024
SPEED_UP_CAP = 100 * 1024 * 1024
speed_test_lock = threading.Lock()


def speed_connection(timeout=10):
    import http.client
    return http.client.HTTPSConnection(SPEED_HOST, 443, timeout=timeout, context=ssl.create_default_context())


def speed_latency(samples=5):
    """Median TCP connect time in milliseconds."""
    results = []
    for _ in range(samples):
        started = time.monotonic()
        try:
            with socket.create_connection((SPEED_HOST, 443), timeout=3):
                results.append((time.monotonic() - started) * 1000)
        except OSError:
            continue
    return round(sorted(results)[len(results) // 2], 1) if results else None


def speed_direction(upload, seconds=SPEED_SECONDS, streams=SPEED_STREAMS):
    """Mbps over all streams; None when no stream moved a byte."""
    cap = SPEED_UP_CAP if upload else SPEED_DOWN_CAP
    moved, lock, deadline = [0], threading.Lock(), time.monotonic() + seconds
    chunk = os.urandom(256 * 1024) if upload else b""

    def add(count):
        with lock:
            moved[0] += count
            return moved[0] < cap

    def stream():
        while time.monotonic() < deadline:
            connection = speed_connection()
            try:
                if upload:
                    size = 8 * len(chunk)
                    connection.putrequest("POST", "/__up")
                    connection.putheader("Content-Length", str(size))
                    connection.putheader("Content-Type", "application/octet-stream")
                    connection.endheaders()
                    for _ in range(8):
                        connection.send(chunk)
                        if not add(len(chunk)) or time.monotonic() >= deadline:
                            return
                    connection.getresponse().read()
                else:
                    connection.request("GET", f"/__down?bytes={50 * 1024 * 1024}")
                    response = connection.getresponse()
                    while time.monotonic() < deadline:
                        data = response.read(64 * 1024)
                        if not data:
                            break
                        if not add(len(data)):
                            return
            except OSError:
                return
            finally:
                connection.close()

    started = time.monotonic()
    threads = [threading.Thread(target=stream, daemon=True) for _ in range(streams)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(seconds + 15)
    elapsed = max(time.monotonic() - started, 0.001)
    return round(moved[0] * 8 / elapsed / 1_000_000, 1) if moved[0] else None


def run_speed_test(kind):
    """One measurement; a second request while one runs is answered as busy."""
    if not speed_test_lock.acquire(blocking=False):
        return {"kind": kind, "error": "busy"}
    try:
        latency = speed_latency()
        down = speed_direction(False)
        up = speed_direction(True)
        tuning = network_tuning()
        error = "" if down or up else "no connection to the speed test service"
        return {"kind": kind, "downMbps": down, "upMbps": up, "latencyMs": latency, "congestion": tuning["congestion"], "error": error}
    finally:
        speed_test_lock.release()


def report_speed_test(result, test_id=None):
    try:
        request_json("/api/v1/agent/speed-test", {"nodeId": NODE_ID, "token": TOKEN, "id": test_id, **result})
    except Exception as error:
        log_failure("speed test result", error)


def first_network_tuning():
    """The first time this Agent tunes a node: a speed test before and after, so the Console can show the gain."""
    wanted = tuning_wanted(bbr_available())
    if TUNING_MARKER.exists() or tuning_applied(wanted):
        apply_network_tuning()
        return
    before = run_speed_test("before")
    apply_network_tuning()
    try:
        atomic_write(TUNING_MARKER, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), 0o600)
    except OSError:
        pass
    after = run_speed_test("after")
    for result in (before, after):
        report_speed_test(result)


def start_speed_test(request):
    """A test the Controller asked for (weekly, first online, or the Console button), run off the main loop."""
    kind = request.get("kind") if request.get("kind") in ("baseline", "manual") else "baseline"
    test_id = str(request.get("id") or "")[:64] or None
    threading.Thread(target=lambda: report_speed_test(run_speed_test(kind), test_id), name="speed-test", daemon=True).start()


def counter_epoch():
    try:
        return Path("/proc/sys/kernel/random/boot_id").read_text().strip()[:128]
    except OSError:
        return "agent-" + NODE_ID


def wireguard_usage_snapshots():
    if shutil.which("wg") is None:
        return []
    result = run_optional(["wg", "show", "northstar", "dump"])
    if result.returncode != 0:
        return []
    snapshots = []
    # Suffix resets server-side deltas once, since older agents stored misaligned wg dump columns.
    epoch = counter_epoch() + ":wg2"
    for line in result.stdout.splitlines()[1:]:
        fields = line.split("\t")
        if len(fields) < 8 or not validate_key(fields[0]):
            continue
        # Peer rows: public-key, preshared-key, endpoint, allowed-ips,
        # latest-handshake, transfer-rx, transfer-tx, persistent-keepalive.
        try:
            handshake = int(fields[4] or 0)
            received = max(0, int(fields[5] or 0))
            transmitted = max(0, int(fields[6] or 0))
        except ValueError:
            continue
        snapshots.append({
            "protocol": "wireguard",
            "identityKey": fields[0],
            "rxBytes": received,
            "txBytes": transmitted,
            "lastHandshakeAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(handshake)) if handshake else None,
            "counterEpoch": epoch,
        })
    return snapshots


def openvpn_usage_snapshots():
    """Read per-client cumulative counters from OpenVPN's local status file."""
    try:
        lines = OPENVPN_STATUS.read_text().splitlines()
    except OSError:
        return []
    header = None
    snapshots = []
    observed_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    boot_epoch = counter_epoch()
    for line in lines:
        fields = line.split("\t")
        if len(fields) >= 3 and fields[0] == "HEADER" and fields[1] == "CLIENT_LIST":
            header = fields[2:]
            continue
        if not header or len(fields) < 2 or fields[0] != "CLIENT_LIST":
            continue
        values = dict(zip(header, fields[1:]))
        common_name = values.get("Common Name", "").strip()
        if not common_name or len(common_name) > 128 or not re.fullmatch(r"[A-Za-z0-9_.@-]+", common_name):
            continue
        try:
            received = max(0, int(values.get("Bytes Received", "0")))
            transmitted = max(0, int(values.get("Bytes Sent", "0")))
        except ValueError:
            continue
        connected_since = values.get("Connected Since (time_t)", "") or values.get("Connected Since", "")
        client_id = values.get("Client ID", "")
        snapshots.append({
            "protocol": "openvpn",
            "identityKey": common_name,
            # Start time and client id name the session; the client's address stays on the node.
            "sessionKey": f"{connected_since}:{client_id}"[:512],
            "rxBytes": received,
            "txBytes": transmitted,
            "lastHandshakeAt": observed_at,
            "counterEpoch": f"{boot_epoch}:openvpn:{connected_since}:{client_id}",
        })
    return snapshots


def upgrade_pending():
    return (AGENT_DIR / "upgrade.pending").exists()


def confirm_staged_upgrade():
    """Mirror agentUpgradeFinalizeCommand: this source reached the Controller, so keep it."""
    pending = AGENT_DIR / "upgrade.pending"
    if not pending.exists():
        return False
    with open(AGENT_DIR / "upgrade.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not pending.exists():
            return False
        rollback = AGENT_DIR / "agent.py.rollback"
        if rollback.exists():
            shutil.copy2(rollback, AGENT_DIR / "agent.py.previous")
        (AGENT_DIR / "upgrade.confirmed").write_text(hashlib.sha256((AGENT_DIR / "agent.py").read_bytes()).hexdigest() + "\n")
        pending.unlink()
        run_optional(["systemctl", "stop", "northstar-agent-upgrade-rollback.timer"])
    return True


def node_identity():
    """The host's persistent identity (written by the installer); lets a node added by install command bind it."""
    try:
        value = Path("/var/lib/northstar/node-id").read_text().split("\n", 1)[0].strip()
    except OSError:
        return ""
    return value if re.fullmatch(r"nsn_[0-9a-f-]{36}", value) else ""


ROLLBACK_SCRIPT = """set -eu
exec 9>/opt/northstar-agent/upgrade.lock
flock -x 9
if test -f /opt/northstar-agent/upgrade.pending; then
  cp -p /opt/northstar-agent/agent.py.rollback /opt/northstar-agent/agent.py
  rm -f /opt/northstar-agent/upgrade.pending /opt/northstar-agent/upgrade.confirmed
  systemctl restart northstar-agent
  echo 'Unverified Agent upgrade rolled back'
fi
"""


def self_upgrade(upgrade):
    """An upgrade from the Console without SSH: the same staged upgrade as server/agent-upgrade.ts.

    The source comes over this Agent's authenticated channel and must match the announced SHA-256. A timer
    restores the previous source after 90 s unless the new one confirms itself with a successful heartbeat.
    """
    version, digest = upgrade.get("version"), upgrade.get("sha256")
    if not isinstance(version, str) or not re.fullmatch(r"agent \d+\.\d+\.\d+", version):
        raise ValueError("invalid upgrade version")
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("invalid upgrade digest")
    if upgrade_pending() or not (AGENT_DIR / "config.env").exists():
        return False
    source = request_json("/api/v1/agent/source", {"nodeId": NODE_ID, "token": TOKEN}).get("source")
    if not isinstance(source, str) or hashlib.sha256(source.encode()).hexdigest() != digest:
        raise RuntimeError("Agent source does not match the announced SHA-256")
    ast.parse(source)
    with open(AGENT_DIR / "upgrade.lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        shutil.copy2(AGENT_DIR / "agent.py", AGENT_DIR / "agent.py.rollback")
        atomic_write(AGENT_DIR / "upgrade-rollback.sh", ROLLBACK_SCRIPT, 0o700)
        (AGENT_DIR / "upgrade.confirmed").unlink(missing_ok=True)
        (AGENT_DIR / "upgrade.pending").touch()
        run_optional(["systemctl", "stop", "northstar-agent-upgrade-rollback.timer", "northstar-agent-upgrade-rollback.service"])
        run_optional(["systemctl", "reset-failed", "northstar-agent-upgrade-rollback.service"])
        armed = run_optional(["systemd-run", "--unit=northstar-agent-upgrade-rollback", "--on-active=90s", "--timer-property=AccuracySec=1s",
                              "/bin/sh", str(AGENT_DIR / "upgrade-rollback.sh")])
        if armed.returncode != 0:
            (AGENT_DIR / "upgrade.pending").unlink(missing_ok=True)
            raise RuntimeError("could not arm the Agent rollback timer: " + armed.stderr.strip()[-300:])
        atomic_write(AGENT_DIR / "agent.py", source, 0o700)
    print(f"northstar-agent upgrading itself to {version}", file=sys.stderr, flush=True)
    # --no-block: this process is the one being restarted.
    run_optional(["systemctl", "--no-block", "restart", "northstar-agent"])
    return True


def heartbeat():
    response = request_json("/api/v1/agent/heartbeat", {
        "nodeId": NODE_ID,
        "token": TOKEN,
        "hostname": socket.gethostname(),
        "version": "agent 2.22.0",
        "serverPublicKey": wireguard_public_key(),
        "capabilities": capabilities(),
        "metrics": metrics(),
        "usageSnapshots": wireguard_usage_snapshots() + openvpn_usage_snapshots() + vless_usage_snapshots() + stealth_usage_snapshots(),
        "onlineClients": online_clients(),
        "nodeIdentity": node_identity(),
    })
    try:
        confirm_staged_upgrade()
    except Exception as error:
        log_failure("Agent upgrade confirmation", error)
    try:
        adopt_controller_origin(response.get("controllerOrigin"))
    except Exception as error:
        log_failure("Agent domain switch", error)
    return response


CONTROLLER_ORIGIN_PATTERN = re.compile(r"^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$")
CONFIG_ENV = AGENT_DIR / "config.env"
controller_switch_retry_at = 0


def adopt_controller_origin(target):
    """Move to the Agent domain the Controller announces, only after an authenticated heartbeat there succeeds.

    The old domain stays in config.env until then, so a wrong or unreachable domain never strands the node.
    """
    global CONTROLLER, controller_switch_retry_at
    if not isinstance(target, str):
        return False
    target = target.rstrip("/")
    if target == CONTROLLER or not CONTROLLER_ORIGIN_PATTERN.match(target) or time.time() < controller_switch_retry_at:
        return False
    controller_switch_retry_at = time.time() + 600
    previous = CONTROLLER
    CONTROLLER = target
    try:
        request_json("/api/v1/agent/heartbeat", {"nodeId": NODE_ID, "token": TOKEN, "hostname": socket.gethostname(),
                                                 "version": "agent 2.22.0", "capabilities": capabilities()})
        lines = CONFIG_ENV.read_text().splitlines()
        lines = [f"NORTHSTAR_CONTROLLER_URL={target}" if line.startswith("NORTHSTAR_CONTROLLER_URL=") else line for line in lines]
        if f"NORTHSTAR_CONTROLLER_URL={target}" not in lines:
            lines.insert(0, f"NORTHSTAR_CONTROLLER_URL={target}")
        staged = CONFIG_ENV.with_name("config.env.next")
        staged.write_text("\n".join(lines) + "\n")
        staged.chmod(0o600)
        os.replace(staged, CONFIG_ENV)
    except Exception as error:
        CONTROLLER = previous
        raise RuntimeError(f"staying on {previous}; {target} is not usable yet: {error}") from error
    print(f"northstar-agent moved to Agent domain {target} (was {previous})", file=sys.stderr, flush=True)
    return True


PORT_CHECK_COMMENT = "northstar-portcheck"


def port_check_rules(check):
    """Count-only rules (no target) for the marker packets the Controller sends during a port check.

    They sit in raw PREROUTING, before conntrack and any host firewall, so a non-zero count proves the
    packets got past the cloud security group and reached this machine. The marker is the packet length.
    """
    rules = []
    for item in check.get("ports") or []:
        transport, port = item.get("transport"), item.get("port")
        if transport not in ("udp", "tcp") or not isinstance(port, int) or not 0 < port < 65536:
            continue
        for tool, length in (("iptables", check.get("length4")), ("ip6tables", check.get("length6"))):
            if not isinstance(length, int) or shutil.which(tool) is None:
                continue
            rules.append(((transport, port), tool, ["PREROUTING", "-p", transport, "--dport", str(port), "-m", "length", "--length", str(length),
                                                  "-m", "comment", "--comment", f"{PORT_CHECK_COMMENT}-{transport}-{port}"]))
    return rules


def port_check_count(tool, table, comment):
    listing = run_optional([tool, "-t", table, "-nvxL", "PREROUTING"])
    return sum(int(line.split()[0]) for line in listing.stdout.splitlines() if f"/* {comment} */" in line and line.split()[0].isdigit())


def run_port_check(check, wait=time.sleep):
    rules, installed = port_check_rules(check), []
    try:
        for listener, tool, rule in rules:
            for table in ("raw", "mangle"):
                if run_optional([tool, "-t", table, "-I", *rule]).returncode == 0:
                    installed.append((listener, tool, table, rule))
                    break
        wait(min(max(int(check.get("seconds") or 8), 2), 20))
        packets = {}
        for listener, tool, table, rule in installed:
            packets[listener] = packets.get(listener, 0) + port_check_count(tool, table, rule[-1])
    finally:
        for _, tool, table, rule in installed:
            while run_optional([tool, "-t", table, "-D", *rule]).returncode == 0:
                pass
    results = [{"transport": transport, "port": port, "packets": packets[(transport, port)]} for (transport, port) in packets]
    return {"id": check.get("id"), "results": results, "error": "" if installed or not rules else "could not add counting rules"}


task_responses = queue.Queue(maxsize=1)
task_handled = threading.Event()


def pull_tasks():
    return request_json("/api/v1/agent/tasks/pull", {"nodeId": NODE_ID, "token": TOKEN, "limit": 10, "nativePeers": True, "portCheck": True,
                                                     "selfUpgrade": True, "speedTest": True, "wait": TASK_WAIT}, timeout=TASK_WAIT + 20)


def task_poller():
    """Long-polls the task queue in the background; the main loop applies each response, one at a time.

    A Controller that predates long polling answers at once, so a quick empty answer waits 5 s before the next pull.
    """
    failures = 0
    while True:
        started = time.time()
        try:
            response = pull_tasks()
            failures = 0
        except Exception as error:
            log_failure("task poll", error)
            failures += 1
            time.sleep(request_retry_delay(error, failures))
            continue
        task_handled.clear()
        task_responses.put(response)
        task_handled.wait()
        if time.time() - started < 2 and not response.get("tasks") and not response.get("portCheck") and not response.get("speedTest"):
            time.sleep(5)


def handle_task_response(response):
    upgrade = response.get("upgrade")
    if isinstance(upgrade, dict):
        try:
            self_upgrade(upgrade)
        except Exception as error:
            log_failure("Agent self-upgrade", command_failure_detail(error))
    check = response.get("portCheck")
    if isinstance(check, dict):
        try:
            outcome = run_port_check(check)
        except Exception as error:
            outcome = {"id": check.get("id"), "results": [], "error": command_failure_detail(error)[-500:]}
        try:
            request_json("/api/v1/agent/port-check", {"nodeId": NODE_ID, "token": TOKEN, **outcome})
        except Exception as error:
            log_failure("port check result", error)
    speed = response.get("speedTest")
    if isinstance(speed, dict):
        start_speed_test(speed)
    try:
        apply_pulled_tasks(response.get("tasks", []))
    finally:
        try:
            refresh_native_peers(response.get("nativePeers"))
        except Exception as error:
            log_failure("native lease renewal", error)


def apply_pulled_tasks(tasks):
    for task in tasks:
        try:
            result = apply_task(task)
            outcome = {
                "taskId": task["id"],
                "status": "succeeded",
                "observedRevision": task.get("desiredRevision", 0),
                "observedHash": result.get("observedHash", ""),
                "observedStatus": result.get("observedStatus", "applied"),
            }
        except Exception as error:
            detail = command_failure_detail(error)
            outcome = {"taskId": task.get("id", ""), "status": "failed", "error": detail[-4000:]}
        # Report each task independently so one failed post does not drop the rest.
        try:
            request_json("/api/v1/agent/reconcile-result", {"nodeId": NODE_ID, "token": TOKEN, **outcome})
        except Exception as error:
            log_failure("reconcile result", error)


def restore_wireguard():
    expire_native_peers()
    restore_native_kernel_guard()
    if not WIREGUARD_CONFIG.exists() or shutil.which("wg") is None or shutil.which("wg-quick") is None:
        return
    try:
        run_fixed(["wg", "show", "northstar"])
    except subprocess.CalledProcessError:
        run_fixed(["wg-quick", "up", str(WIREGUARD_CONFIG)])


def restore_openvpn():
    if OPENVPN_CONFIG.exists() and shutil.which("openvpn") is not None:
        run_fixed(["systemctl", "start", "northstar-openvpn"])


def quiet_service_logs():
    """Agents before 2.22 ran OpenVPN and mihomo at log levels that print client addresses: change their files once."""
    for path, old, new, unit in ((OPENVPN_CONFIG, "\nverb 3\n", "\nverb 0\n", "northstar-openvpn"),
                                 (STEALTH_CONFIG, '"log-level": "warning"', '"log-level": "error"', "northstar-stealth")):
        text = path.read_text() if path.exists() else ""
        if old not in text:
            continue
        atomic_write(path, text.replace(old, new, 1))
        if command_succeeds(["systemctl", "is-active", "--quiet", unit]):
            run_fixed(["systemctl", "restart", unit])


def limit_journal():
    """The node's system log keeps a week. The file is under /run, which the Agent's unit may write, so each boot sets it again."""
    text = "# Written by the Northstar Agent.\n[Journal]\nMaxRetentionSec=7day\nMaxFileSec=1day\n"
    if JOURNAL_CONF.exists() and JOURNAL_CONF.read_text() == text:
        return
    JOURNAL_CONF.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(JOURNAL_CONF, text, 0o644)
    run_optional(["systemctl", "restart", "systemd-journald"])


def main():
    STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        install_native_watchdog()
    except Exception as error:
        log_failure("native watchdog", error)
    try:
        restore_wireguard()
    except Exception as error:
        log_failure("WireGuard restore", command_failure_detail(error))
    try:
        restore_openvpn()
    except Exception as error:
        log_failure("OpenVPN restore", command_failure_detail(error))
    try:
        enable_vless_online_stats()
    except Exception as error:
        log_failure("VLESS online stats", error)
    try:
        quiet_service_logs()
    except Exception as error:
        log_failure("service log levels", command_failure_detail(error))
    try:
        limit_journal()
    except Exception as error:
        log_failure("system log limit", error)
    threading.Thread(target=lambda: _safe(first_network_tuning, "network tuning"), name="network-tuning", daemon=True).start()
    last_tuning_check = time.time()
    last_heartbeat_attempt = 0
    last_offline_check = 0
    threading.Thread(target=task_poller, name="task-poller", daemon=True).start()
    last_reality_refresh = 0
    last_reality_probe = 0
    last_stealth_poll = 0
    last_hop_check = 0
    last_ai_check = 0
    request_backoff_until = 0
    consecutive_request_failures = 0
    while True:
        now = time.time()
        if now >= request_backoff_until and now - last_heartbeat_attempt >= 30:
            last_heartbeat_attempt = now
            try:
                heartbeat()
                consecutive_request_failures = 0
            except Exception as error:
                log_failure("heartbeat", error)
                consecutive_request_failures += 1
                request_backoff_until = now + request_retry_delay(error, consecutive_request_failures)
        if now - last_stealth_poll >= 2:
            last_stealth_poll = now
            try:
                poll_stealth_usage()
            except Exception as error:
                log_failure("stealth traffic", error)
        if now - last_hop_check >= 60:
            last_hop_check = now
            try:
                ensure_hop_rules()
            except Exception as error:
                log_failure("port hopping", command_failure_detail(error))
        if now - last_ai_check >= 6 * 3600:
            last_ai_check = now
            threading.Thread(target=lambda: _safe(check_ai_access, "AI access check"), name="ai-check", daemon=True).start()
        if now - last_tuning_check >= 3600:
            last_tuning_check = now
            try:
                apply_network_tuning()
            except Exception as error:
                log_failure("network tuning", command_failure_detail(error))
        if now - last_reality_probe >= 6 * 3600:
            last_reality_probe = now
            start_reality_probe()
        try:
            run_due_vless_restart(now)
        except Exception as error:
            log_failure("VLESS deferred restart", command_failure_detail(error))
        if now - last_reality_refresh >= 300:
            last_reality_refresh = now
            try:
                refresh_reality_target()
            except Exception as error:
                log_failure("REALITY target refresh", error)
            try:
                refresh_stealth_target()
            except Exception as error:
                log_failure("stealth target refresh", error)
        try:
            response = task_responses.get_nowait()
        except queue.Empty:
            response = None
        if response is not None:
            try:
                handle_task_response(response)
            except Exception as error:
                log_failure("task handling", error)
            finally:
                task_handled.set()
        if now - last_offline_check >= 20:
            last_offline_check = now
            try:
                if extend_native_leases_offline(now):
                    log_failure("Controller contact", f"unreachable since {time.strftime('%Y-%m-%d %H:%M:%S', time.gmtime(last_controller_contact()))} UTC; app leases kept alive")
            except Exception as error:
                log_failure("offline lease grace", command_failure_detail(error))
        time.sleep(1)


if __name__ == "__main__":
    if sys.argv[1:] == ["--expire-native"]:
        expire_native_peers()
    else:
        main()
