import importlib.util
import json
import os
import subprocess
from pathlib import Path
import tempfile
import unittest
import unittest.mock

os.environ.update(NORTHSTAR_CONTROLLER_URL="http://127.0.0.1", NORTHSTAR_NODE_ID="test", NORTHSTAR_AGENT_TOKEN="test")
spec = importlib.util.spec_from_file_location("agent", Path(__file__).resolve().parents[1] / "agent/agent.py")
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)

STATUS = "\t".join(["HEADER", "CLIENT_LIST", "Common Name", "Real Address", "Virtual Address", "Bytes Received", "Bytes Sent",
                    "Connected Since", "Connected Since (time_t)", "Username", "Client ID", "Peer ID", "Data Channel Cipher"]) + "\n"


def client(address, since="1766900000", client_id="7"):
    return "\t".join(["CLIENT_LIST", "cred-1", address, "10.71.0.2", "100", "200", "2026-12-28 05:33:20", since, "UNDEF", client_id, "0", "AES-256-GCM"]) + "\n"


class QuietLogTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        root = Path(self.directory.name)
        self.openvpn, self.stealth, self.journal = root / "server.conf", root / "config.yaml", root / "run/journald.conf.d/60-northstar.conf"
        self.commands, self.active = [], {"northstar-openvpn", "northstar-stealth"}
        for name, value in (("OPENVPN_CONFIG", self.openvpn), ("STEALTH_CONFIG", self.stealth), ("JOURNAL_CONF", self.journal),
                            ("OPENVPN_STATUS", root / "status.tsv"), ("run_fixed", self.run_command), ("run_optional", self.run_command)):
            patcher = unittest.mock.patch.object(agent, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.addCleanup(self.directory.cleanup)

    def run_command(self, command):
        self.commands.append(command)
        if command[1] == "is-active" and command[-1] not in self.active:
            raise subprocess.CalledProcessError(3, command)
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    def restarted(self):
        return [command[-1] for command in self.commands if command[1] == "restart"]

    def test_running_services_are_quieted_once(self):
        self.openvpn.write_text("port 1194\nstatus-version 3\nverb 3\npush \"x\"\n")
        self.stealth.write_text(json.dumps({"log-level": "warning", "ipv6": True}))
        agent.quiet_service_logs()
        self.assertIn("\nverb 0\n", self.openvpn.read_text())
        self.assertEqual(json.loads(self.stealth.read_text()), {"log-level": "error", "ipv6": True})
        self.assertEqual(self.restarted(), ["northstar-openvpn", "northstar-stealth"])
        self.commands.clear()
        agent.quiet_service_logs()
        self.assertEqual(self.commands, [], "nothing to change: nobody is disconnected again")

    def test_a_stopped_or_missing_service_stays_as_it_is(self):
        self.active.clear()
        self.stealth.write_text(json.dumps({"log-level": "warning"}))
        agent.quiet_service_logs()
        self.assertEqual(json.loads(self.stealth.read_text()), {"log-level": "error"})
        self.assertEqual(self.restarted(), [])
        self.assertFalse(self.openvpn.exists())

    def test_system_log_keeps_a_week(self):
        agent.limit_journal()
        self.assertEqual(self.journal.read_text().splitlines()[1:], ["[Journal]", "MaxRetentionSec=7day", "MaxFileSec=1day"])
        agent.limit_journal()
        self.assertEqual(self.restarted(), ["systemd-journald"], "restarted only when the file changed")

    def test_openvpn_session_is_reported_without_the_address(self):
        agent.OPENVPN_STATUS.write_text(STATUS + client("203.0.113.7:51234"))
        first = agent.openvpn_usage_snapshots()
        self.assertEqual(first[0]["sessionKey"], "1766900000:7")
        self.assertNotIn("203.0.113.7", json.dumps(first))
        # A phone that moves to another network keeps its session, so its traffic is not counted a second time.
        agent.OPENVPN_STATUS.write_text(STATUS + client("198.51.100.9:40000"))
        self.assertEqual(agent.openvpn_usage_snapshots()[0]["sessionKey"], first[0]["sessionKey"])


if __name__ == "__main__":
    unittest.main()
