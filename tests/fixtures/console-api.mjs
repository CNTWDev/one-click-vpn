// Realistic Console API responses for browser tests: real-looking fleets, long names and every page populated,
// so layout checks see the same density operators do (empty tables hide most layout bugs).
const now = new Date().toISOString();
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const GB = 1073741824;

const user = { id: "owner", displayName: "Owner", email: "owner@example.com", role: "admin", status: "active", createdAt: "2026-10-01T00:00:00Z" };
const days = (n) => new Date(Date.now() + n * 86400000).toISOString();
const users = [
  { ...user, access: { state: "active", until: null, endedAt: null, quotaBytes: null, usedBytes: 0, remainingBytes: null, deviceLimit: null, upcoming: 0 }, accessSummary: { deviceCount: 3, activeDeviceCount: 2, credentialCount: 4, activeCredentialCount: 3, profileCount: 5, activeProfileCount: 4, certificateCount: 1, activeCertificateCount: 1, uploadBytes: 3.2 * GB, downloadBytes: 41.7 * GB, totalBytes: 44.9 * GB, lastActivityAt: ago(3) } },
  { id: "u2", displayName: "Aleksandra Konstantinopolskaya", email: "aleksandra.konstantinopolskaya@very-long-company-domain.example", role: "user", status: "pending", createdAt: "2026-10-05T00:00:00Z" },
  { id: "u3", displayName: "李明", email: "liming@example.cn", role: "user", status: "active", createdAt: "2026-10-02T00:00:00Z", access: { state: "active", until: days(5), endedAt: null, quotaBytes: 100 * GB, usedBytes: 93.4 * GB, remainingBytes: 6.6 * GB, deviceLimit: 3, upcoming: 1 }, accessSummary: { deviceCount: 1, activeDeviceCount: 1, credentialCount: 1, activeCredentialCount: 1, profileCount: 1, activeProfileCount: 1, certificateCount: 0, activeCertificateCount: 0, uploadBytes: 120e6, downloadBytes: 2.1 * GB, totalBytes: 2.2 * GB, lastActivityAt: ago(60) } },
  { id: "u4", displayName: "Disabled User", email: "disabled@example.com", role: "user", status: "disabled", createdAt: "2026-09-02T00:00:00Z" },
];

const plans = [
  { id: "plan_welcome", name: "新用户赠送", durationDays: null, quotaBytes: 10 * GB, deviceLimit: 2, isWelcome: true, enabled: true, sortOrder: 0 },
  { id: "plan_day", name: "1 天体验", durationDays: 1, quotaBytes: null, deviceLimit: 3, isWelcome: false, enabled: true, sortOrder: 1 },
  { id: "plan_month", name: "Monthly unlimited for families and small teams", durationDays: 30, quotaBytes: 300 * GB, deviceLimit: 5, isWelcome: false, enabled: true, sortOrder: 2 },
  { id: "plan_year", name: "年卡", durationDays: 365, quotaBytes: null, deviceLimit: 10, isWelcome: false, enabled: false, sortOrder: 3 },
];
const grant = (id, source, state, extra) => ({ id, source, planId: null, planName: "", state, startsAt: "2026-09-25T00:00:00Z", endsAt: null, quotaBytes: null, usedBytes: 0, deviceLimit: null, reference: null, note: "", createdAt: "2026-09-25T00:00:00Z", revokedAt: null, ...extra });
const accountAccess = { access: { state: "active", until: days(5), endedAt: null, quotaBytes: 100 * GB, usedBytes: 93.4 * GB, remainingBytes: 6.6 * GB, deviceLimit: 5, upcoming: 1 }, devices: { limit: 5, used: 6 }, online: { apps: 2, subscription: 4, total: 6 }, grants: [
  grant("g4", "order", "upcoming", { planId: "plan_month", planName: "Monthly unlimited for families and small teams", startsAt: days(5), endsAt: days(35), quotaBytes: 300 * GB, deviceLimit: 5, reference: "order_9f8e7d6c5b4a", note: "Renewal paid by bank transfer, reference 2026-10-24-000173" }),
  grant("g3", "admin", "active", { planId: "plan_month", planName: "月卡", startsAt: days(-25), endsAt: days(5), quotaBytes: 100 * GB, usedBytes: 93.4 * GB, deviceLimit: 5 }),
  grant("g2", "welcome", "exhausted", { planId: "plan_welcome", planName: "新用户赠送", quotaBytes: 10 * GB, usedBytes: 10 * GB }),
  grant("g1", "migration", "revoked", { revokedAt: days(-26) }),
] };

const regions = [
  { id: "r1", name: "Cape Town", country: "South Africa", code: "ZA" },
  { id: "r2", name: "Singapore", country: "Singapore", code: "SG" },
  { id: "r3", name: "Ohio", country: "United States", code: "US" },
  { id: "r4", name: "Malaysia", country: "Malaysia", code: "MY" },
  { id: "r5", name: "São Paulo Metropolitan Area", country: "Brazil", code: "BR" },
];
const metrics = (cpu, mem, disk, wanTx = 1.6e6, wanRx = 1.4e6) => ({ collectedAt: now, cpuPercent: cpu, load1: cpu / 25, memory: { usedBytes: mem * 0.08 * GB, totalBytes: 8 * GB, percent: mem }, disk: { usedBytes: disk * 0.4 * GB, totalBytes: 40 * GB, percent: disk }, network: { rxBytes: 9e9, txBytes: 7e9, rxBytesPerSecond: 120000, txBytesPerSecond: 98000, wanRxBytesPerSecond: wanRx, wanTxBytesPerSecond: wanTx } });
const monthly = (rxGb, txGb) => ({ month: now.slice(0, 7), rxBytes: rxGb * GB, txBytes: txGb * GB, trackedSince: now.slice(0, 8) + "01T00:00:04Z" });
const node = (id, name, region, ip, user, port, extra = {}) => ({ id, name, place: regions.find((r) => r.id === region).name, region_id: region, ip, ssh_user: user, ssh_port: port, ssh_privilege_mode: "auto", credential_type: "private_key", status: "online", latency: "38 ms", users: 3, traffic: "12.4 GB", version: "agent 2.10.0", last_seen: "now", host_fingerprint: "SHA256:" + "x".repeat(43), host_fingerprint_source: "ssh_tofu", node_identity: "node-" + id, identity_verified_at: now, deployment_policy: "standard", policy_version: 2, metrics: metrics(2, 17, 3), monthlyTraffic: monthly(412.6, 438.9), ...extra });
const nodes = [
  node("n1", "13.245.35.167@Cape Town", "r1", "13.245.35.167", "root", 10022, { metrics: metrics(2, 17, 3), drained_at: now }),
  node("n2", "190.92.202.34@Singapore", "r2", "190.92.202.34", "root", 22, { metrics: metrics(3, 16, 18, 117.6e6, 112.9e6), monthlyTraffic: monthly(1843.2, 1907.5) }),
  node("n3", "3.139.105.5(US)", "r3", "3.139.105.5", "ubuntu", 22, { metrics: metrics(2, 48, 3, 90, 40), monthlyTraffic: monthly(0.004, 0.006), paused_at: now }),
  node("n4", "Johor-bytedance", "r4", "101.47.28.201", "root", 22, { metrics: metrics(100, 94, 71), has_ssh_credential: true }),
  node("n5", "sao-paulo-edge-gateway-primary-with-a-very-long-hostname", "r5", "2001:db8:85a3::8a2e:370:7334", "administrator", 65022, { status: "offline", last_seen: "2 days ago", metrics: null, monthlyTraffic: null, deployment_policy: "custom", policy_version: 1, version: "agent 2.9.4" }),
];

const services = nodes.slice(0, 4).flatMap((n) => [
  { node_id: n.id, protocol: "wireguard", enabled: true, transport: "udp", listen_port: 51820, subnet: "10.66.0.0/24", dns: ["1.1.1.1", "8.8.8.8"], status: "running", last_error: "", updated_at: now },
  { node_id: n.id, protocol: "vless", enabled: true, transport: "tcp", listen_port: 443, subnet: "", dns: [], status: n.id === "n4" ? "error" : "running", last_error: n.id === "n4" ? "xray: failed to bind 0.0.0.0:443: address already in use by another long-running process (nginx)" : "", updated_at: now },
  { node_id: n.id, protocol: "openvpn", enabled: n.id !== "n2", transport: "udp", listen_port: 1194, subnet: "10.8.0.0/24", dns: ["1.1.1.1"], status: n.id !== "n2" ? "running" : "stopped", last_error: "", updated_at: now },
]);

const credential = (id, name, protocol, extra = {}) => ({ subscriptionId: null, expiringSoon: false, daysRemaining: 28, userDisabled: false, adminDisabled: false, accountStatus: "active", syncStatus: "synced", id, name, protocol, status: "active", state: "active", identitySuffix: id.slice(-6), online: true, connectionCount: 2, lastActivityAt: ago(2), lastObservedAt: now, profileCount: 2, activeProfileCount: 2, expiresAt: "2026-11-04T00:00:00Z", revokedAt: null, createdAt: "2026-10-01T00:00:00Z", updatedAt: now, uploadBytes: 1.2 * GB, downloadBytes: 18.4 * GB, totalBytes: 19.6 * GB, ...extra });
const access = {
  from: ago(43200), to: now, updatedAt: now, totals: { uploadBytes: 3.2 * GB, downloadBytes: 41.7 * GB, totalBytes: 44.9 * GB },
  summary: { deviceCount: 3, activeDeviceCount: 2, credentialCount: 3, activeCredentialCount: 2, profileCount: 4, activeProfileCount: 3, certificateCount: 1, activeCertificateCount: 1 },
  credentials: [credential("cred_aaaaaa111111", "iPhone 16 Pro Max · Shadowrocket", "vless", { subscriptionId: "sub_1" }), credential("cred_bbbbbb222222", "MacBook", "wireguard"), credential("cred_cccccc333333", "Old laptop", "openvpn", { status: "revoked", state: "revoked", online: false, revokedAt: ago(9000), connectionCount: 0 })],
  devices: [{ deviceId: "dev_1", displayName: "Pixel 9 Pro", platform: "android", appVersion: "1.2.0 (12)", publicKey: "k".repeat(44), status: "active", createdAt: now, updatedAt: now, lastSeenAt: ago(1), lastActivityAt: ago(1), uploadBytes: 1e9, downloadBytes: 9e9, totalBytes: 1e10 }],
  profiles: [{ profileId: "prof_1", deviceId: "dev_1", credentialId: "cred_bbbbbb222222", protocol: "wireguard", nodeId: "n2", nodeName: "190.92.202.34@Singapore", regionName: "Singapore", regionCode: "SG", transport: "udp", revision: 3, status: "active", clientAddress: "10.66.0.12", issuedAt: now, expiresAt: "2026-11-04T00:00:00Z", updatedAt: now, credentialIdentity: "wg-bbbbbb222222", lastActivityAt: ago(1), trafficAttribution: "exact", uploadBytes: 1e9, downloadBytes: 9e9, totalBytes: 1e10 }],
  certificates: [{ certificateId: "cert_1", authorityId: "ca_1", deviceId: "dev_1", credentialId: "cred_cccccc333333", serial: "4F:2A:91:0C:7B:33:12:EE", subject: "CN=owner-old-laptop", certificatePem: "", fingerprint: "SHA256:" + "f".repeat(43), status: "active", notBefore: "2026-10-01T00:00:00Z", notAfter: "2027-10-01T00:00:00Z", revokedAt: null, createdAt: now, updatedAt: now, authorityRealm: "veilbird", authorityStatus: "active", lastActivityAt: ago(500), trafficAttribution: "estimated", uploadBytes: 2e8, downloadBytes: 1e9, totalBytes: 1.2e9 }],
};

const actions = [
  { id: "act_1", action: "upgrade-agent", status: "succeeded", output: "agent 2.10.0 installed", error: "", created_at: ago(30), started_at: ago(30), finished_at: ago(29), current_phase: "complete", progress: 100 },
  { id: "act_2", action: "repair", status: "failed", output: "", error: "Failed to stop northstar-agent-upgrade-rollback.service: Unit northstar-agent-upgrade-rollback.service not loaded.", created_at: ago(300), started_at: ago(300), finished_at: ago(298), current_phase: "verify", progress: 80 },
];
const actionEvents = [
  ["info", "complete", "Operation completed successfully"], ["info", "verify", "Waiting for authenticated version heartbeat"],
  ["warning", "output", "Failed to reset failed state of unit northstar-agent-upgrade-rollback.service: Unit northstar-agent-upgrade-rollback.service not loaded."],
  ["error", "output", "Job for northstar-agent.service failed because the control process exited with error code."],
  ["info", "upgrade", "Uploading Controller Agent release"], ["info", "connecting", "Worker accepted the operation and is connecting to the node"],
].map(([level, phase, message], i) => ({ id: `ev_${i}`, action_id: "act_1", sequence: 10 - i, level, phase, message, created_at: ago(30 + i) }));
const connectivity = { status: "degraded", agentChannel: "connected", lastAuthenticatedHeartbeat: now, firewall: { manager: "ufw", inputPolicy: "drop" },
  protocols: [{ protocol: "wireguard", state: "ready", configured: true, taskStatus: null, lastError: "", transport: "udp", port: 51820, installed: true, runtimeActive: true, listening: true, hostFirewall: "open", cloudFirewall: "unknown",
      ports: [{ transport: "udp", port: 51820, hostFirewall: "managed", cloudFirewall: "reachable", checkedAt: ago(12) }] },
    { protocol: "stealth", state: "ready", configured: true, taskStatus: null, lastError: "", transport: "udp", port: 8443, installed: true, runtimeActive: true, listening: true, hostFirewall: "managed", cloudFirewall: "unreachable",
      ports: [{ transport: "udp", port: 8443, hostFirewall: "managed", cloudFirewall: "unreachable", checkedAt: ago(12) }, { transport: "tcp", port: 8443, hostFirewall: "managed", cloudFirewall: "reachable", checkedAt: null }] },
    { protocol: "vless", state: "error", configured: true, taskStatus: "failed", lastError: "address already in use", transport: "tcp", port: 443, installed: true, runtimeActive: false, listening: false, hostFirewall: "open", cloudFirewall: "unknown" }],
  note: "Cloud firewall rules cannot be inspected from the node; confirm the provider security group allows these ports." };

const subscriptions = [
  { id: "sub_1", credential_id: "cred_aaaaaa111111", display_name: "我的订阅", email: "owner@example.com", protocol: "vless", status: "active", user_disabled: false, admin_disabled: false, account_status: "active", expires_at: "2026-11-04T00:00:00Z", last_fetched_at: ago(5), total_bytes: String(19.6 * GB), synced_nodes: 4 },
  { id: "sub_2", credential_id: "cred_dddddd444444", display_name: "Family router — living room (long name)", email: "aleksandra.konstantinopolskaya@very-long-company-domain.example", protocol: "wireguard", status: "active", user_disabled: false, admin_disabled: true, account_status: "active", expires_at: "2026-10-09T00:00:00Z", last_fetched_at: null, total_bytes: "0", synced_nodes: 0 },
];

const logs = [
  { timestamp: ago(1), labels: { node: "n4", level: "info", component: "audit", source: "user" }, message: "node.upgrade-agent.queued", action: "node.upgrade-agent.queued", traceId: "5708c90d6f874045", actor: { id: "u2", email: "aleksandra.konstantinopolskaya@very-long-company-domain.example", role: "admin" }, target: { type: "node", id: "n4" }, ip: "2001:db8:85a3::8a2e:370:7334", request: "POST /api/nodes/n4/actions" },
  { timestamp: ago(2), labels: { node: "n4", level: "info", component: "bootstrap", source: "system" }, message: "Uploading Agent 2.11.0 and verifying checksum", traceId: "5708c90d6f874045", actionId: "3f1c2a9e-7b44-4d0e-9a51-0c8e2f6d1b7a", details: { phase: "upload", action: "upgrade-agent" } },
  { timestamp: ago(3), labels: { node: "n4", level: "error", component: "reconcile", source: "system" }, message: "failed to bind 0.0.0.0:443: address already in use; a very long log line continues here with stack details /usr/local/bin/xray run -config /etc/northstar/xray/config.json", traceId: "a7dece2875fe4cfd", details: { taskId: "task_1", status: "failed" } },
  { timestamp: ago(5), labels: { node: "controller", level: "warning", component: "audit", source: "user" }, message: "auth.login.failed", action: "auth.login.failed", traceId: "e19824c3836d45af", ip: "198.51.100.7", request: "POST /api/auth/login", details: { metadata: { email: "unknown@example.com" } } },
  { timestamp: ago(8), labels: { node: "controller", level: "warning", component: "api", source: "user" }, message: "Region code must contain 2 to 8 letters", traceId: "6f06b16223ac4e00", actor: { id: "owner", email: "owner@example.com", role: "owner" }, ip: "127.0.0.1", request: "POST /api/regions" },
  { timestamp: ago(9), labels: { node: "n2", level: "warning", component: "agent", source: "system" }, message: "disk usage above 80% on /var/lib/docker" },
];

const sites = [
  { id: "default", name: "TrackNothing", portalDomain: "app.tracknothing.com", consoleDomain: "console.tracknothing.com", apiDomain: "api.tracknothing.com", logoSvg: "", mailFromName: "", contact: "", isDefault: true },
  { id: "site_b", name: "Northern Lights Secure Access", portalDomain: "portal.very-long-brand-name.example.net", consoleDomain: "admin.very-long-brand-name.example.net", apiDomain: "subscriptions.very-long-brand-name.example.net", mailFromName: "Northern Lights", contact: "support@very-long-brand-name.example.net", isDefault: false,
    logoSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#6f90ff"/></svg>' },
];
const release = (id, platform, channel, version, build, extra = {}) => ({ id, platform, arch: "universal", channel, version, build, status: "published", distribution: "direct", url: `https://downloads.example.com/veilbird/${platform}/${version}/Veilbird-${version}-${platform}-universal-release.bin`, sha256: "a".repeat(64), sizeBytes: 48234567, minOs: platform === "android" ? "Android 8.0" : platform === "windows" ? "Windows 10 1809" : "13.0", notes: "Fixes reconnect after network change.", publishedAt: "2026-10-06T00:00:00Z", createdAt: "2026-10-06T00:00:00Z", createdBy: "release-token", rolloutPercent: channel === "beta" ? 20 : 100, ...extra });

/** A build in staged rollout against its stable baseline, as server/rollout-health.ts returns it. */
function rolloutHealth(platform, build, baselineBuild, verdict) {
  const bad = verdict === "bad";
  const figures = { users: 412, sessions: 2380, crashUsers: bad ? 33 : 1, okSessions: 2300, failedSessions: 52, connectP50: 1400, connectP90: 3900, drops: 30, connectedSeconds: 3600 * 380, fallbackSessions: 250 };
  const baseline = { ...figures, users: 1206, sessions: 7100, crashUsers: 5, okSessions: 6800, failedSessions: 200, connectP50: 1900, connectP90: 4600, drops: 70, connectedSeconds: 3600 * 1000 };
  const trend = (values) => values;
  return { platform, build, baselineBuild, verdict, figures, baselineFigures: baseline,
    metrics: [
      { key: "crash", current: bad ? 0.081 : 0.0024, baseline: 0.0042, verdict: bad ? "bad" : "ok", trend: trend(bad ? [0, 0, 0.005, 0.022, 0.049, 0.068, 0.081] : [0.004, 0.0035, 0.003, 0.0028, 0.0026, 0.0025, 0.0024]) },
      { key: "success", current: 0.978, baseline: 0.971, verdict: "ok", trend: trend([0.969, 0.972, null, 0.975, 0.979, 0.977, 0.978]) },
      { key: "connectP90", current: 3900, baseline: 4600, verdict: "better", trend: trend([4800, 4500, 4300, 4100, 4000, 3900, 3900]) },
      { key: "drops", current: 0.079, baseline: 0.07, verdict: bad ? "insufficient" : "ok", trend: trend([0.06, 0.07, 0.07, 0.08, 0.08, 0.09, 0.079]) },
    ],
    fallbackRate: 0.11, baselineFallbackRate: 0.12, crashBurst: bad ? { signature: "9f2c4e1a07bd", users: 3 } : null, reasons: bad ? ["crash-burst", "crash"] : [] };
}

export function consoleApi({ signedIn = true } = {}) {
  let session = signedIn;
  return (pathname, method, query = new URLSearchParams()) => {
    if (pathname === "/api/auth/me") return session ? [200, { user }] : [401, { error: "Authentication required" }];
    if (pathname === "/api/auth/login") { session = true; return [200, { user }]; }
    if (pathname === "/api/auth/logout") { session = false; return [200, {}]; }
    if (pathname === "/api/v1/admin/users") {
      // A large deployment: the list shows one page of 1,234 accounts, so the pager is on screen.
      const counts = { all: 1234, pending: 1, active: 1187, rejected: 12, suspended: 33, ending: 41, ended: 96 };
      const filter = query.get("filter") || query.get("status") || "all";
      const matching = users.filter((item) => filter === "all" || item.status === filter || (filter === "ending" && item.id === "u3"));
      return [200, { counts, total: filter === "all" ? counts.all : matching.length, users: matching.slice(0, Number(query.get("limit") || 50)) }];
    }
    if (/^\/api\/v1\/admin\/users\/[^/]+\/credentials$/.test(pathname)) return [200, access];
    if (pathname === "/api/v1/admin/mail-settings") return [200, { settings: { provider: "aliyun", host: "smtpdm-ap-southeast-1.aliyun.com", port: 465, username: "no-reply@notifications.very-long-company-domain.example", fromName: "TrackNothing", passwordSet: true, updatedAt: now } }];
    if (/^\/api\/v1\/admin\/users\/[^/]+\/password-reset$/.test(pathname)) return [200, { url: `https://app.very-long-subdomain.example.com/#reset=usr_6f1c2d3e-4b5a-6978-8a9b-0c1d2e3f4a5b.1792000000.${"x".repeat(43)}`, expiresAt: "2026-10-24T10:00:00Z" }];
    if (/^\/api\/v1\/admin\/users\/[^/]+\/access$/.test(pathname)) return [200, accountAccess];
    if (pathname === "/api/v1/admin/plans") return [200, { plans }];
    if (pathname === "/api/v1/admin/overview-stats") return [200, { online: { users: 37, devices: 52 }, lastMonth: { txBytes: 2.31 * 1024 ** 4, rxBytes: 2.44 * 1024 ** 4 },
      expiring: [{ userId: "u-exp", displayName: "Aleksandra Konstantinopolskaya", email: "aleksandra.konstantinopolskaya@very-long-company-domain.example", expiresAt: new Date(Date.now() + 3 * 86400e3).toISOString(), usedBytes: 0, quotaBytes: 0 }],
      nearQuota: [{ userId: "u-quota", displayName: "Lin Wei", email: "lin.wei@example.com", expiresAt: null, usedBytes: 8.6 * 1024 ** 3, quotaBytes: 10 * 1024 ** 3 }] }];
    if (/^\/api\/v1\/admin\/users\/[^/]+\/native-access$/.test(pathname)) return [200, { enabled: true, devices: [], credentials: [] }];
    if (pathname === "/api/nodes" && method !== "POST") return [200, { nodes }];
    if (pathname === "/api/nodes/agent-release") return [200, { version: "2.10.0", revision: "test" }];
    if (/^\/api\/nodes\/[^/]+\/speed-test$/.test(pathname)) return [200, method === "POST" ? { pending: { id: "speed_1", kind: "manual", status: "waiting" } } : { pending: null, tests: [
      { id: "s3", kind: "baseline", downMbps: 931.2, upMbps: 880.5, latencyMs: 1.8, congestion: "bbr", error: "", createdAt: ago(12) },
      { id: "s2", kind: "after", downMbps: 918.7, upMbps: 874.2, latencyMs: 2, congestion: "bbr", error: "", createdAt: ago(180) },
      { id: "s1", kind: "before", downMbps: 412.4, upMbps: 386, latencyMs: 2.1, congestion: "cubic", error: "", createdAt: ago(181) }] }];
    if (/^\/api\/nodes\/[^/]+\/port-check$/.test(pathname)) return [200, { check: null, udp: "agent-outdated" }];
    if (/^\/api\/nodes\/[^/]+$/.test(pathname) && method === "GET") return [200, { node: nodes.find((n) => pathname.endsWith(n.id)), actions, actionEvents, reconcile: { observed: [{ protocol: "vless", appliedRevision: 14, status: "applied", lastError: "", updatedAt: now }], tasks: [{ id: "task_1", protocol: "vless", taskType: "apply", desiredRevision: 15, status: "failed", attempts: 3, lastError: "xray: failed to bind 0.0.0.0:443", createdAt: ago(20), startedAt: ago(19), finishedAt: ago(18) }] }, connectivity }];
    if (pathname === "/api/regions") return [200, { regions }];
    if (pathname === "/api/v1/site") return [200, { id: "default", name: "TrackNothing", logoSvg: "", isDefault: true, portalOrigin: "https://app.example.com", consoleOrigin: "https://console.example.com", apiOrigin: "https://api.example.com" }];
    if (pathname === "/api/v1/admin/sites") return [200, { sites }];
    if (pathname === "/api/v1/admin/api-origins") return [200, { backupDomains: ["api-backup.very-long-infrastructure-domain.example.net", "api.tracknothing-mirror.org"],
      origins: ["https://api.tracknothing.com", "https://subscriptions.very-long-brand-name.example.net", "https://api-backup.very-long-infrastructure-domain.example.net", "https://api.tracknothing-mirror.org"] }];
    if (pathname.startsWith("/api/v1/admin/telegram")) return [200, {
      bot: { username: "tracknothing_operations_notifications_bot", name: "TrackNothing Ops", updatedAt: now }, receiving: { ok: true, at: now },
      events: [{ key: "alerts", approval: false }, { key: "signups", approval: true }, { key: "releases", approval: true }],
      chats: [
        { chatId: "-1002214567890", title: "TrackNothing operations and on-call engineering team (production)", kind: "supergroup", events: ["alerts", "signups", "releases"] },
        { chatId: "53957246", title: "Owner", kind: "private", events: ["signups"] },
      ],
      approvers: [{ id: "53957246", name: "Aleksandra Konstantinopolskaya (@aleksandra_konstantinopolskaya)" }],
      seen: [{ chatId: "-1001987654321", title: "Ops night shift", kind: "group", userId: "777001", userName: "Lena (@lena_k)", seenAt: now }],
    }];
    if (pathname === "/api/v1/admin/alerts") return [200, { recipients: "ops@example.com, aleksandra.konstantinopolskaya@very-long-company-domain.example", mailConfigured: true, firing: [
      { key: "node-offline:n5", kind: "node-offline", subject: "Frankfurt-Edge-04@Germany (very long node name)", detail: "", since: ago(720), notified: true },
      { key: "service:n2:vless", kind: "service", subject: "Singapore-02 vless", detail: "xray: failed to bind 0.0.0.0:443", since: ago(120), notified: false },
    ] }];
    if (pathname === "/api/nodes" && method === "POST") return [201, { node: nodes[0], install: { command: `curl -fsSL https://agent.very-long-infrastructure-domain.example.net/api/v1/agent/join/${"Ab3-".repeat(8)} | sh`, expiresAt: "2026-10-25T12:00:00Z" } }];
    if (pathname === "/api/v1/admin/agent-domain") return [200, { domain: "", origin: "https://agent.very-long-infrastructure-domain.example.net", source: "environment", environmentOrigin: "https://agent.very-long-infrastructure-domain.example.net",
      nodes: nodes.map((node, index) => ({ id: node.id, name: node.name, status: index === 4 ? "offline" : "online", version: "agent 2.13.0", controllerOrigin: index < 2 ? "https://agent.very-long-infrastructure-domain.example.net" : index === 2 ? "" : "https://api.example.com" })) }];
    if (/^\/api\/v1\/admin\/sites\/[^/]+\/check$/.test(pathname)) return [200, { checks: [
      { role: "portal", domain: sites[1].portalDomain, status: "ok", detail: "" },
      { role: "api", domain: sites[1].apiDomain, status: "unreachable", detail: "getaddrinfo ENOTFOUND subscriptions.very-long-brand-name.example.net" },
      { role: "console", domain: sites[1].consoleDomain, status: "other-site", detail: "TrackNothing" },
    ] }];
    if (pathname === "/api/controller") return [200, { settings: { display_name: "VEILBIRD", location_label: "Frankfurt am Main, Germany", latitude: 50.11, longitude: 8.68, location_source: "manual" }, status: "healthy", publicOrigin: "https://console.very-long-subdomain.example.com", publicHost: "console.very-long-subdomain.example.com", publicIp: "192.0.2.1", build: "9089cc4", runtime: { uptimeSeconds: 450000, nodeVersion: "22.13.0", rssBytes: 183e6, heapUsedBytes: 92e6, load1: 0.25, observedAt: now } }];
    if (pathname === "/api/vpn-services") return [200, { services }];
    if (pathname === "/api/deployment-policy") return [200, { standard: { version: 2, protocols: [{ protocol: "wireguard", transport: "udp", listenPort: 51820, configSchemaVersion: 1 }, { protocol: "vless", transport: "tcp", listenPort: 443, configSchemaVersion: 2 }, { protocol: "openvpn", transport: "udp", listenPort: 1194, configSchemaVersion: 1 }] }, counts: { totalNodes: 5, standardNodes: 4, customNodes: 1, agentOnlyNodes: 0, driftedNodes: 1, eligibleNodes: 1, blockedNodes: 0 }, driftedNodes: [{ id: "n5", name: nodes[4].name, currentVersion: 1, status: "offline", missingProtocols: ["vless"], eligible: false, reason: "Node is offline" }], rollouts: [{ id: "ro_1", fromVersion: 1, toVersion: 2, mode: "auto", status: "completed", totalTargets: 4, queuedTargets: 0, succeededTargets: 4, blockedTargets: 0, failedTargets: 0, createdAt: ago(3000) }] }];
    if (pathname === "/api/reality-defaults") return [200, { mode: "auto", serverName: "www.microsoft.com", candidates: ["www.microsoft.com", "www.apple.com", "dl.google.com"], checkedAt: now, updatedAt: now }];
    if (pathname === "/api/logs") return [200, { logs, available: true, nextCursor: "1792725817388486405", counts: { info: 11804, warning: 427, error: 39 } }];
    if (pathname.endsWith("/subscriptions")) return [200, { subscriptions, nodes: [] }];
    if (pathname === "/api/v1/admin/client-releases") return [200, {
      releases: [release("rel_7", "android", "stable", "1.2.2", 14, { rolloutPercent: 30, rolloutSince: new Date(Date.now() - 5 * 3600_000).toISOString() }), release("rel_8", "windows", "stable", "1.2.2", 14, { rolloutPercent: 10, rolloutSince: new Date(Date.now() - 30 * 3600_000).toISOString(), rolloutFrozenAt: new Date(Date.now() - 3600_000).toISOString(), rolloutFreezeReason: "crash,drops" }), release("rel_6", "android", "stable", "1.2.1", 13, { status: "draft", publishedAt: null }), release("rel_1", "android", "beta", "1.2.0", 12, { mirror: "failed", mirrorError: "Mirror upload failed (HTTP 403, AccessDenied, request 671B4F2E9C3D5A0001)" }), release("rel_2", "android", "stable", "1.1.3", 11, { mirror: "ready" }), release("rel_3", "windows", "stable", "1.1.3", 11, { distribution: "external" }), release("rel_4", "macos", "beta", "1.2.0-rc.1", 12, { status: "withdrawn" }), release("rel_5", "ios", "stable", "1.1.3", 11, { distribution: "app_store", url: "https://apps.apple.com/app/id1234567890" })],
      policies: ["android", "ios", "macos", "windows"].map((platform) => ({ platform, minBuild: platform === "android" ? 10 : 0, announcement: platform === "android" ? "Please update to 1.2 for faster reconnects." : "", downloadPath: `/download/${platform}` })),
      adoption: [{ platform: "android", version: "1.2.0", build: 12, devices: 2 }, { platform: "android", version: "1.1.3", build: 11, devices: 14 }, { platform: "windows", version: null, build: null, devices: 1 }],
      diagnostics: [{ platform: "android", build: 12, code: "HANDSHAKE_TIMEOUT", events: 3, users: 2, lastAt: ago(30) }, { platform: "windows", build: 11, code: "TUN_ADAPTER_CREATE_FAILED_ACCESS_DENIED", events: 41, users: 9, lastAt: ago(90) }],
      health: [rolloutHealth("android", 14, 11, "ok"), rolloutHealth("windows", 14, 11, "bad")], healthError: null,
      storage: { mode: "local", mirror: "https://dl.very-long-subdomain.example.com" }, ciTokenConfigured: true }];
    if (pathname === "/api/v1/admin/client-releases/mirror-test") return [200, { ok: false, steps: [
      { name: "config", ok: true, detail: "https://oss-ap-northeast-1.aliyuncs.com · bucket tracknothing-downloads · region ap-northeast-1 · virtual-hosted · CDN https://dl.very-long-subdomain.example.com" },
      { name: "upload", ok: true, detail: "HTTP 200 · 4352 bytes to clients/.healthcheck/2026-10-25T16-20-00-000Z-3f9a1c2b.txt", answer: { ms: 182, requestId: "671B4F2E9C3D5A0001" } },
      { name: "bucket_read", ok: true, detail: "HTTP 200", answer: { ms: 64, requestId: "671B4F2E9C3D5A0002" } },
      { name: "cdn_head", ok: true, detail: "HTTP 200 · https://dl.very-long-subdomain.example.com/clients/.healthcheck/2026-10-25T16-20-00-000Z-3f9a1c2b.txt · MISS TCP_MISS dirn:-2:-2", answer: { ms: 412, requestId: "2ff6a8a417298790123456789e" } },
      { name: "cdn_range", ok: false, hint: "range_ignored", detail: "the CDN ignored Range (HTTP 200)", answer: { ms: 95 } },
      { name: "delete", ok: true, detail: "HTTP 204", answer: { ms: 71, requestId: "671B4F2E9C3D5A0003" } },
    ] }];
    return [200, {}];
  };
}
