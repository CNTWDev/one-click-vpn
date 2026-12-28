import assert from "node:assert/strict";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readdirSync, readFileSync } from "node:fs";
import { createHash, X509Certificate } from "node:crypto";
import { promisify } from "node:util";
import pg from "pg";
import { x25519 } from "@noble/curves/ed25519.js";
import test, { after, before } from "node:test";

const root = fileURLToPath(new URL("..", import.meta.url));
const port = 3187;
const base = `http://127.0.0.1:${port}`;
let server;
const databaseUrl = process.env.VEILBIRD_TEST_DATABASE_URL;
const integrationOptions = databaseUrl
  ? {}
  : { skip: "Set VEILBIRD_TEST_DATABASE_URL to a disposable PostgreSQL database to run integration tests." };
const execFileAsync = promisify(execFile);

// Admin pages live in one file per page; source assertions search all of them.
function adminPagesSource() {
  const directory = path.join(root, "admin-web/src/pages");
  return readdirSync(directory).filter((name) => name.endsWith(".tsx")).sort().map((name) => readFileSync(path.join(directory, name), "utf8")).join("\n");
}

test("VPN service lifecycle is represented in schema and Agent tasks", () => {
  const migration = readFileSync(path.join(root, "scripts/migrate.mjs"), "utf8");
  const agent = readFileSync(path.join(root, "agent/agent.py"), "utf8");
  const bootstrap = readFileSync(path.join(root, "server/bootstrap.ts"), "utf8");
  const openVpnPki = readFileSync(path.join(root, "server/openvpn-pki.ts"), "utf8");
  const traffic = readFileSync(path.join(root, "server/traffic.ts"), "utf8");
  assert.match(migration, /CREATE TABLE IF NOT EXISTS vpn_services/);
  assert.match(migration, /deployment_policy TEXT NOT NULL DEFAULT 'standard'/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS policy_rollouts/);
  assert.match(agent, /DisableWireGuard/);
  assert.match(agent, /DisableOpenVpn/);
  assert.match(agent, /RestartWireGuard/);
  assert.match(agent, /RestartOpenVpn/);
  assert.match(agent, /restart_and_verify\("northstar-openvpn"\)/);
  assert.match(agent, /add\[add\.index\("-C"\)\] = operation/);
  assert.doesNotMatch(agent, /add\[1\] = operation/);
  assert.match(agent, /\/etc\/wireguard\/northstar\.conf/);
  assert.match(agent, /"version": "agent 2\.\d+\.\d+"/);
  assert.match(agent, /status-version 3/);
  assert.match(agent, /def openvpn_usage_snapshots/);
  assert.match(agent, /wireguard_usage_snapshots\(\) \+ openvpn_usage_snapshots\(\)/);
  assert.doesNotMatch(bootstrap, /CapabilityBoundingSet=CAP_NET_ADMIN/);
  assert.doesNotMatch(bootstrap, /AmbientCapabilities=CAP_NET_ADMIN/);
  assert.match(bootstrap, /ProtectSystem=strict/);
  assert.match(bootstrap, /ReadWritePaths=\/opt\/northstar-agent \/etc\/wireguard \/etc\/systemd\/system/);
  assert.match(openVpnPki, /safeCommonName\(`northstar-\$\{credentialId\}`\)/);
  assert.doesNotMatch(openVpnPki, /commonName: `northstar-device-\$\{deviceName\}`/);
  assert.match(readFileSync(path.join(root, "server/control-plane.ts"), "utf8"), /displayName: device\?\.display_name \|\| null/);
  assert.match(traffic, /snapshot\.protocol !== "openvpn"/);
  assert.match(traffic, /certificate_issuances c/);
  assert.match(traffic, /export async function usageByCredentials/);
});

test("regional profiles provide protocol-appropriate multi-node behavior", async () => {
  const controlPlane = readFileSync(path.join(root, "server/control-plane.ts"), "utf8");
  const openVpnPki = readFileSync(path.join(root, "server/openvpn-pki.ts"), "utf8");
  const heartbeat = readFileSync(path.join(root, "app/api/v1/agent/heartbeat/route.ts"), "utf8");
  const portal = readFileSync(path.join(root, "portal-web/src/single-node.tsx"), "utf8");
  assert.match(controlPlane, /export async function issueRegionalConnectionProfiles/);
  assert.match(controlPlane, /input\.protocol === "wireguard"/);
  assert.match(controlPlane, /regionalEndpoints: regionalCandidates\.map/);
  assert.match(controlPlane, /reconcileAllOpenVpnNodes/);
  assert.match(openVpnPki, /remote-random/);
  assert.match(openVpnPki, /regionalEndpoints/);
  assert.match(openVpnPki, /endpoint\.transport === "tcp" \? "tcp-client" : "udp"/);
  assert.match(heartbeat, /activeSessionCount/);
  assert.match(portal, /saveFiles/);
  assert.match(readFileSync(path.join(root, "portal-web/src/files.ts"), "utf8"), /createZipBlob/);
  const { createZipBlob } = await import("../portal-web/src/zip.ts");
  const archive = new Uint8Array(await createZipBlob([
    { name: "SG-node-1.conf", text: "[Interface]\nPrivateKey = one\n" },
    { name: "SG-node-2.conf", text: "[Interface]\nPrivateKey = two\n" },
  ]).arrayBuffer());
  assert.deepEqual([...archive.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  assert.match(new TextDecoder().decode(archive), /SG-node-1\.conf/);
  assert.match(new TextDecoder().decode(archive), /SG-node-2\.conf/);
});

test("SSH access supports parsed private keys and a shared privilege boundary", async () => {
  const migration = readFileSync(path.join(root, "scripts/migrate.mjs"), "utf8");
  const bootstrap = readFileSync(path.join(root, "server/bootstrap.ts"), "utf8");
  const admin = adminPagesSource();
  assert.match(migration, /ssh_privilege_mode TEXT NOT NULL DEFAULT 'auto'/);
  assert.match(bootstrap, /executeRemoteCommand/);
  assert.doesNotMatch(bootstrap, /privateKey: secret/);
  assert.match(admin, /测试 SSH 连接/);
  assert.match(admin, /选择 \.pem \/ \.key 文件/);
  const [{ default: ssh2 }, remoteSsh] = await Promise.all([import("ssh2"), import("../server/remote-ssh.ts")]);
  const privateKey = ssh2.utils.generateKeyPairSync("ed25519").private;
  const normalized = remoteSsh.validateSshCredential("private_key", privateKey);
  const parsed = ssh2.utils.parseKey(normalized);
  assert.equal(parsed.isPrivateKey(), true);
  const publicKey = `${parsed.type} ${parsed.getPublicSSH().toString("base64")}`;
  assert.throws(() => remoteSsh.validateSshCredential("private_key", publicKey), /private key is required/i);
  assert.equal(remoteSsh.privilegeMode(undefined, "root"), "root");
  assert.equal(remoteSsh.privilegeMode(undefined, "ubuntu"), "sudo");
});

test("node onboarding discovers persistent identity and preserves canonical SSH fingerprints", async () => {
  const migration = readFileSync(path.join(root, "scripts/migrate.mjs"), "utf8");
  const bootstrap = readFileSync(path.join(root, "server/bootstrap.ts"), "utf8");
  const createRoute = readFileSync(path.join(root, "app/api/nodes/route.ts"), "utf8");
  const admin = adminPagesSource();
  const fingerprint = await import("../server/ssh-fingerprint.js");
  const key = Buffer.from("case-sensitive-host-key");
  const expected = createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
  assert.equal(fingerprint.fingerprintForms(key).standard, expected);
  assert.equal(fingerprint.normalizeFingerprint("SHA256:AbCDef012+/="), "AbCDef012+/");
  assert.equal(fingerprint.fingerprintsEqual("SHA256:AbCDef", "SHA256:aBcDef"), false);
  assert.match(migration, /node_identity TEXT/);
  assert.match(migration, /nodes_node_identity_unique_idx/);
  assert.match(createRoute, /discoverRemoteNode/);
  // The SSH path discovers the host before it creates the record (the install-command path has no SSH).
  assert.ok(createRoute.indexOf("await discoverRemoteNode") < createRoute.lastIndexOf("await insertNode"));
  assert.match(bootstrap, /bindNodeIdentity/);
  assert.match(readFileSync(path.join(root, "server/remote-ssh.ts"), "utf8"), /\/var\/lib\/northstar\/node-id/);
  assert.match(admin, /无需手工生成或填写指纹/);
  assert.doesNotMatch(admin, /SSH 主机指纹（生产环境必填）/);
});

test("administrator account access exposes certificates, traffic attribution, and revocation controls", () => {
  const traffic = readFileSync(path.join(root, "server/traffic.ts"), "utf8");
  const usersRoute = readFileSync(path.join(root, "app/api/v1/admin/users/route.ts"), "utf8");
  const credentialsRoute = readFileSync(path.join(root, "app/api/v1/admin/users/[id]/credentials/route.ts"), "utf8");
  const statusRoute = readFileSync(path.join(root, "app/api/v1/admin/users/[id]/status/route.ts"), "utf8");
  const admin = adminPagesSource();
  assert.match(traffic, /export async function adminUserAccessSummaries/);
  assert.match(traffic, /export async function adminUserAccessOverview/);
  assert.match(traffic, /certificate_pem/);
  assert.match(traffic, /certificate-validity-window/);
  assert.match(traffic, /profile-validity-window/);
  assert.match(usersRoute, /accessSummary/);
  assert.match(credentialsRoute, /revoke-credential/);
  assert.match(credentialsRoute, /revoke-all-credentials/);
  assert.match(statusRoute, /revokeApiSessionsForUser/);
  assert.match(statusRoute, /deleteSessionsForUser/);
  assert.match(statusRoute, /reconcileUserAccess/);
  assert.match(admin, /OpenVPN 公开证书/);
  assert.match(admin, /撤销全部凭据/);
  assert.match(admin, /凭据窗口流量/);
});

test("user access is credential-first and shared OpenVPN sessions remain separately metered", () => {
  const migration = readFileSync(path.join(root, "scripts/migrate.mjs"), "utf8");
  const credentialRoute = readFileSync(path.join(root, "app/api/v1/credentials/route.ts"), "utf8");
  const portal = readFileSync(path.join(root, "portal-web/src/single-node.tsx"), "utf8");
  const agent = readFileSync(path.join(root, "agent/agent.py"), "utf8");
  const traffic = readFileSync(path.join(root, "server/traffic.ts"), "utf8");
  assert.match(migration, /CREATE TABLE IF NOT EXISTS access_credentials/);
  assert.match(migration, /session_key TEXT NOT NULL DEFAULT ''/);
  assert.match(credentialRoute, /createAccessCredential/);
  assert.match(portal, /单个节点配置/);
  assert.match(agent, /"duplicate-cn"/);
  assert.match(agent, /"sessionKey": f"\{connected_since\}:\{client_id\}"/);
  assert.match(traffic, /export async function credentialAccessOverview/);
  assert.match(traffic, /last_traffic_at/);
  assert.match(traffic, /telemetry-delayed/);
});

async function waitForServer() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return;
    } catch {
      // Next is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("Next production server did not start in time");
}

before(async () => {
  if (!databaseUrl) {
    return;
  }
  const testEnv = {
    ...process.env,
    NODE_ENV: "production",
    VEILBIRD_DATABASE_URL: databaseUrl,
    VEILBIRD_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    VEILBIRD_ADMIN_EMAIL: "owner@example.com",
    VEILBIRD_ADMIN_PASSWORD: "test-password-123",
    VEILBIRD_PUBLIC_ORIGIN: base,
  };
  // Exercise upgrades from the legacy country-code uniqueness constraint.
  const legacyPool = new pg.Pool({ connectionString: databaseUrl });
  try {
    await legacyPool.query(`CREATE TABLE IF NOT EXISTS regions (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL, code TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (name, country), UNIQUE (code)
    )`);
  } finally { await legacyPool.end(); }
  await execFileAsync(process.execPath, [path.join(root, "scripts/migrate.mjs")], { cwd: root, env: testEnv });
  await execFileAsync(process.execPath, [path.join(root, "scripts/migrate.mjs")], { cwd: root, env: testEnv });
  server = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: root,
    env: testEnv,
    stdio: "ignore",
  });
  await waitForServer();
});

after(async () => {
  server?.kill("SIGTERM");
});

async function userIdFor(email, adminToken) {
  const response = await fetch(`${base}/api/v1/admin/users?q=${encodeURIComponent(email)}`, { headers: { Authorization: `Bearer ${adminToken}` } });
  assert.equal(response.status, 200);
  const user = (await response.json()).users.find((item) => item.email === email);
  assert.ok(user, `registered user ${email} not found`);
  return user.id;
}

test("Agent operations expose release, recover expired tasks and preserve live tasks", integrationOptions, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const nodeId = `ops_${Date.now()}`;
  const json = { "Content-Type": "application/json" };
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }) });
  assert.equal(login.status, 200);
  const headers = { ...json, Cookie: login.headers.get("set-cookie").split(";")[0] };
  try {
    assert.equal((await fetch(`${base}/api/nodes/agent-release`)).status, 401);
    const release = await fetch(`${base}/api/nodes/agent-release`, { headers });
    assert.equal(release.status, 200);
    assert.equal((await release.json()).version, readFileSync(path.join(root, "agent/agent.py"), "utf8").match(/"version": "(agent [\d.]+)"/)[1], "the release served is the bundled Agent");
    const timestamp = new Date().toISOString();
    await pool.query(`INSERT INTO nodes (id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,created_at,updated_at)
      VALUES ($1,'Operations','Test','127.0.0.9','root','password','','','',$2,$2)`, [nodeId,timestamp]);
    await pool.query(`INSERT INTO node_actions (id,node_id,action,status,created_at) VALUES ($1,$2,'bootstrap','running',$3)`, [`${nodeId}_expired`,nodeId,new Date(Date.now()-61*60_000).toISOString()]);
    const detail = await fetch(`${base}/api/nodes/${nodeId}`, { headers });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).actions[0].status, "failed");
    await pool.query(`INSERT INTO node_actions (id,node_id,action,status,created_at,lease_updated_at) VALUES ($1,$2,'upgrade-agent','running',$3,$4)`, [`${nodeId}_live`,nodeId,new Date(Date.now()-120*60_000).toISOString(),timestamp]);
    await execFileAsync(process.execPath, [path.join(root, "scripts/migrate.mjs")], { cwd: root, env: { ...process.env, VEILBIRD_DATABASE_URL: databaseUrl } });
    const upgrade = await fetch(`${base}/api/nodes/${nodeId}/actions`, { method: "POST", headers, body: JSON.stringify({ action: "upgrade-agent" }) });
    assert.equal(upgrade.status, 409);
    const batch = await fetch(`${base}/api/nodes/batch-actions`, { method: "POST", headers, body: JSON.stringify({ action: "upgrade-agent", nodeIds: [nodeId,"missing-ops-node",nodeId] }) });
    assert.equal(batch.status, 200);
    const result = await batch.json();
    assert.equal(result.queued, 0);
    assert.equal(result.results.length, 2);
    const progressUrl = `${base}/api/nodes/batch-actions?id=${nodeId}_live`;
    assert.equal((await fetch(progressUrl)).status, 401);
    const progress = await fetch(progressUrl, { headers });
    assert.equal(progress.status, 200);
    const { actions } = await progress.json();
    assert.equal(actions.length, 1);
    assert.equal(actions[0].status, "running");
    assert.deepEqual(Object.keys(actions[0]).sort(), ["id", "progress", "status"]);
    assert.equal(result.results[0].status, "busy");
    assert.equal(result.results[1].status, "failed");
    assert.equal((await pool.query("SELECT status FROM node_actions WHERE id=$1", [`${nodeId}_live`])).rows[0].status, "running");
  } finally {
    await pool.query("DELETE FROM nodes WHERE id=$1", [nodeId]);
    await pool.end();
  }
});

test("Console account list pages, filters, searches and sorts in the database", integrationOptions, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const day = 86_400_000, tag = `pg${Date.now()}`;
  const owner = `list-owner-${tag}`, stamp = new Date().toISOString(), later = new Date(Date.now() + day).toISOString();
  await pool.query(`INSERT INTO device_sessions (id,user_id,access_token_hash,refresh_token_hash,access_expires_at,refresh_expires_at,created_at)
    SELECT $1,id,$2,$3,$4,$4,$5 FROM users WHERE email='owner@example.com'`, [owner, createHash("sha256").update(owner).digest("hex"), createHash("sha256").update(`${owner}-r`).digest("hex"), later, stamp]);
  const list = async (query) => {
    const response = await fetch(`${base}/api/v1/admin/users?${new URLSearchParams({ q: tag, ...query })}`, { headers: { Authorization: `Bearer ${owner}` } });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  // 7 accounts: 3 pending, an active one ending in 2 days, one whose metered grant is 95% used, one without access, one suspended.
  const accounts = [["a", "pending"], ["b", "pending"], ["c", "pending"], ["d", "active", 2], ["e", "active"], ["f", "active", -1], ["g", "suspended"]];
  const ids = accounts.map(([name]) => `${tag}_${name}`);
  try {
    for (const [index, [name, status, days]] of accounts.entries()) {
      const id = `${tag}_${name}`;
      await pool.query(`INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at,access_ok,access_until)
        VALUES ($1,$2,$3,'x','member',$4,$5,$5,$6,$7)`, [id, `${id}@example.com`, `${name.toUpperCase()} ${tag}`, status, new Date(Date.now() - index * 60_000).toISOString(),
        days === undefined || days > 0, days === undefined ? null : new Date(Date.now() + days * day).toISOString()]);
    }
    await pool.query(`INSERT INTO access_grants (id,user_id,source,starts_at,quota_bytes,used_bytes) VALUES ($1,$2,'admin',now() - interval '1 day',1000,950)`, [`grant_${tag}`, `${tag}_e`]);
    const first = await list({ limit: "2" });
    assert.equal(first.total, 7);
    assert.deepEqual(first.users.map((user) => user.id), [ids[0], ids[1]], "newest first by default");
    assert.ok(first.counts.all >= 7 && first.counts.pending >= 3, "chips count every account");
    const third = await list({ limit: "2", offset: "6" });
    assert.deepEqual([third.total, third.users.map((user) => user.id)], [7, [ids[6]]]);
    assert.deepEqual([(await list({ limit: "2", offset: "40" })).total, (await list({ limit: "2", offset: "40" })).users.length], [7, 0], "past the end still reports the total");
    assert.deepEqual((await list({ filter: "pending" })).users.map((user) => user.id), ids.slice(0, 3));
    assert.deepEqual((await list({ status: "suspended" })).users.map((user) => user.id), [ids[6]], "the older status parameter still filters");
    assert.deepEqual((await list({ filter: "ending" })).users.map((user) => user.id).sort(), [ids[3], ids[4]], "ending soon: 2 days left, or 5% of the data left");
    assert.deepEqual((await list({ filter: "ended" })).users.map((user) => user.id), [ids[5]]);
    assert.deepEqual((await list({ sort: "name", limit: "3" })).users.map((user) => user.id), ids.slice(0, 3));
    const until = (await list({ sort: "until", filter: "active" })).users.map((user) => user.id);
    assert.deepEqual(until, [ids[5], ids[3], ids[4]], "no access first, then the soonest end, unlimited last");
    assert.deepEqual((await list({ q: `${tag}_d@` })).users.map((user) => user.id), [ids[3]], "search matches the email");
    assert.equal((await list({ q: `${tag}%` })).total, 0, "wildcards in the search are literal");
    const page = await list({ limit: "1", filter: "ending", sort: "name" });
    assert.equal(page.users[0].accessSummary.totalBytes, 0);
    assert.equal(page.users[0].access, null, "access is described per page; no grants means none");
    assert.equal((await list({ q: `${tag}_e@` })).users[0].access.quotaBytes, 1000);
  } finally {
    await pool.query("DELETE FROM access_grants WHERE user_id = ANY($1)", [ids]);
    await pool.query("DELETE FROM users WHERE id = ANY($1)", [ids]);
    await pool.query("DELETE FROM device_sessions WHERE id=$1", [owner]);
    await pool.end();
  }
});

test("account access: welcome traffic, metering, exhaustion, stacked grants and plans", integrationOptions, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const json = { "Content-Type": "application/json" };
  const GB = 1024 ** 3, day = 86_400_000;
  // An owner bearer session written directly; signing in again would spend the owner's login rate limit.
  const owner = `quota-owner-${Date.now()}`, stamp = new Date().toISOString(), later = new Date(Date.now() + day).toISOString();
  await pool.query(`INSERT INTO device_sessions (id,user_id,access_token_hash,refresh_token_hash,access_expires_at,refresh_expires_at,created_at)
    SELECT $1,id,$2,$3,$4,$4,$5 FROM users WHERE email='owner@example.com'`, [owner, createHash("sha256").update(owner).digest("hex"), createHash("sha256").update(`${owner}-r`).digest("hex"), later, stamp]);
  const admin = { ...json, Authorization: `Bearer ${owner}` };
  const email = `metered-${Date.now()}@example.com`;
  assert.equal((await fetch(`${base}/api/v1/auth/register`, { method: "POST", headers: json, body: JSON.stringify({ email, password: "test-password-123", displayName: "Metered" }) })).status, 202);
  const userId = await userIdFor(email, owner);
  const access = async () => (await (await fetch(`${base}/api/v1/admin/users/${userId}/access`, { headers: admin })).json());
  const act = async (body) => { const response = await fetch(`${base}/api/v1/admin/users/${userId}/access`, { method: "POST", headers: admin, body: JSON.stringify(body) }); assert.equal(response.status, 200, await response.clone().text()); return response.json(); };
  const nodeId = `node_quota_${Date.now()}`, agentToken = `agent-quota-${Date.now()}`;
  let credentialId;
  try {
    let view = await access();
    assert.equal(view.access.state, "active");
    assert.equal(view.access.until, null, "the welcome gift has no end date");
    assert.equal(view.access.quotaBytes, 10 * GB);
    assert.equal(view.grants[0].source, "welcome");
    assert.equal(view.access.deviceLimit, 2, "new accounts start with two devices");
    assert.equal((await fetch(`${base}/api/v1/admin/users/${userId}/status`, { method: "POST", headers: admin, body: JSON.stringify({ status: "active" }) })).status, 200);
    // A WireGuard credential of this account, written directly: another sign-in would run into the login rate limit.
    const identityKey = Buffer.from(x25519.getPublicKey(x25519.utils.randomSecretKey())).toString("base64");
    const timestamp = new Date().toISOString();
    credentialId = `cred_quota_${Date.now()}`;
    await pool.query("INSERT INTO devices (id,user_id,display_name,platform,app_version,public_key,status,created_at,updated_at) VALUES ($1,$2,'Phone','web','credential-1.0.0',$3,'active',$4,$4)", [`dev_${credentialId}`, userId, identityKey, timestamp]);
    await pool.query("INSERT INTO access_credentials (id,user_id,device_id,display_name,protocol,identity_key,status,created_at,updated_at) VALUES ($1,$2,$3,'Phone','wireguard',$4,'active',$5,$5)", [credentialId, userId, `dev_${credentialId}`, identityKey, timestamp]);
    await pool.query(`INSERT INTO nodes (id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,created_at,updated_at,agent_token_hash)
      VALUES ($1,'Quota','Test','127.0.0.3','root','password','','','',$2,$2,$3)`, [nodeId, timestamp, createHash("sha256").update(agentToken).digest("hex")]);
    const beat = (rxBytes, txBytes) => fetch(`${base}/api/v1/agent/heartbeat`, { method: "POST", headers: json, body: JSON.stringify({ nodeId, token: agentToken, version: "agent test",
      usageSnapshots: [{ protocol: "wireguard", identityKey, rxBytes, txBytes, lastHandshakeAt: new Date().toISOString(), counterEpoch: "boot-1" }] }) });
    assert.equal((await beat(1000, 4000)).status, 200);
    view = await access();
    assert.equal(view.access.usedBytes, 5000, "both directions count against the quota");
    // Leave 1 KB of the 10 GB and send 2 KB: the account runs out and the overrun stays recorded.
    await pool.query("UPDATE access_grants SET used_bytes=quota_bytes-1024 WHERE user_id=$1 AND source='welcome'", [userId]);
    const overview = async () => (await (await fetch(`${base}/api/v1/admin/overview-stats?fresh=1`, { headers: admin })).json());
    let stats = await overview();
    assert.ok(stats.online.users >= 1 && stats.online.devices >= 1, "a fresh WireGuard handshake counts as online");
    assert.equal(stats.nearQuota.find((item) => item.userId === userId)?.quotaBytes, 10 * GB, "an account with 1 KB left is listed as nearly used up");
    assert.equal(stats.expiring.some((item) => item.userId === userId), false, "the welcome gift never expires");
    assert.equal((await beat(2000, 5048)).status, 200);
    view = await access();
    assert.equal(view.access.state, "exhausted");
    assert.equal(view.access.remainingBytes, 0);
    assert.equal((await pool.query("SELECT access_ok FROM users WHERE id=$1", [userId])).rows[0].access_ok, false);
    const month = await act({ action: "grant", planId: "month" });
    assert.equal(month.access.state, "active");
    assert.equal(month.access.quotaBytes, null, "an unlimited grant in force means no quota");
    assert.equal(month.access.deviceLimit, 3, "the starter plans keep the old default of 3 devices");
    assert.ok(Math.abs(Date.parse(month.access.until) - Date.now() - 30 * day) < 60_000);
    const stacked = await act({ action: "grant", planId: "month" });
    assert.ok(Math.abs(Date.parse(stacked.access.until) - Date.now() - 60 * day) < 60_000, "a renewal starts where the current month ends");
    assert.equal(stacked.access.upcoming, 1);
    // Unlimited grants absorb traffic first, the welcome quota is left alone.
    assert.equal((await beat(3000, 6048)).status, 200);
    const firstMonth = stacked.grants.find((grant) => grant.planId === "month" && grant.state === "active");
    assert.equal((await access()).grants.find((grant) => grant.id === firstMonth.id).usedBytes, 2000);
    const pulled = await act({ action: "revoke", grantId: firstMonth.id });
    assert.ok(Math.abs(Date.parse(pulled.access.until) - Date.now() - 30 * day) < 60_000, "revoking pulls the next month forward");
    const gift = await act({ action: "grant", days: 7, quotaGb: 2, gift: true, note: "活动" });
    assert.equal(gift.grants[0].source, "gift");
    assert.equal(gift.grants[0].quotaBytes, 2 * GB);
    assert.equal((await fetch(`${base}/api/v1/admin/users/${userId}/access`, { method: "POST", headers: admin, body: JSON.stringify({ action: "grant", days: 0 }) })).status, 400);
    // Plans: a new welcome plan replaces the old one; the list shows access per account.
    const plans = await fetch(`${base}/api/v1/admin/plans`, { method: "POST", headers: admin, body: JSON.stringify({ name: "Trial 5 GB", durationDays: 3, quotaBytes: 5 * GB, isWelcome: true }) });
    assert.equal(plans.status, 200);
    const list = (await plans.json()).plans;
    assert.equal(list.filter((plan) => plan.isWelcome).length, 1);
    assert.equal(list.find((plan) => plan.isWelcome).name, "Trial 5 GB");
    assert.equal(list.find((plan) => plan.isWelcome).deviceLimit, null, "an empty device limit is unlimited");
    const unlimited = await act({ action: "grant", note: "permanent" });
    assert.equal(unlimited.access.deviceLimit, null, "any grant in force without a device limit lifts it");
    // Changing plans ends everything in force or queued, so the account holds the new plan alone.
    const switched = await act({ action: "switch", planId: "month" });
    assert.deepEqual(switched.grants.filter((grant) => grant.state === "active" || grant.state === "upcoming").map((grant) => grant.planId), ["month"]);
    assert.equal(switched.access.deviceLimit, 3);
    assert.ok(Math.abs(Date.parse(switched.access.until) - Date.now() - 30 * day) < 60_000, "the new plan starts now");
    assert.equal((await overview()).expiring.some((item) => item.userId === userId), false, "30 days left is not soon");
    await pool.query("UPDATE users SET access_until = now() + interval '2 days' WHERE id=$1", [userId]);
    stats = await overview();
    assert.ok(stats.expiring.find((item) => item.userId === userId)?.expiresAt, "2 days left is listed as expiring");
    assert.equal(stats.nearQuota.some((item) => item.userId === userId), false, "an unlimited month is never nearly used up");
    const legacy = await act({ action: "switch", planId: "legacy" });
    assert.deepEqual([legacy.access.until, legacy.access.quotaBytes, legacy.access.deviceLimit], [null, null, null], "the legacy plan has no limits");
    await fetch(`${base}/api/v1/admin/plans`, { method: "POST", headers: admin, body: JSON.stringify({ id: "welcome", name: "新用户赠送", quotaBytes: 10 * GB, deviceLimit: 2, isWelcome: true }) });
    const users = [...(await (await fetch(`${base}/api/v1/admin/users?q=${encodeURIComponent(email)}`, { headers: admin })).json()).users,
      ...(await (await fetch(`${base}/api/v1/admin/users?q=owner%40example.com`, { headers: admin })).json()).users];
    assert.equal(users.find((user) => user.id === userId).access.state, "active");
    assert.equal(users.find((user) => user.email === "owner@example.com").access.until, null);
    const ownerId = users.find((user) => user.email === "owner@example.com").id;
    assert.equal((await pool.query("SELECT plan_id FROM access_grants WHERE user_id=$1 AND source='migration'", [ownerId])).rows[0]?.plan_id, "legacy", "accounts from before plans hold the legacy plan");
  } finally {
    await pool.query("DELETE FROM traffic_daily WHERE node_id = $1", [nodeId]);
    await pool.query("DELETE FROM nodes WHERE id = $1", [nodeId]);
    const deviceId = credentialId && (await pool.query("DELETE FROM access_credentials WHERE id = $1 RETURNING device_id", [credentialId])).rows[0]?.device_id;
    if (deviceId) await pool.query("DELETE FROM devices WHERE id = $1", [deviceId]);
    await pool.query("DELETE FROM access_plans WHERE name = 'Trial 5 GB'");
    await pool.query("DELETE FROM device_sessions WHERE id = $1", [owner]);
    await pool.end();
  }
});

test("registration does not reveal whether an email is already registered", integrationOptions, async () => {
  const json = { "Content-Type": "application/json" };
  const register = (email) => fetch(`${base}/api/v1/auth/register`, { method: "POST", headers: json, body: JSON.stringify({ email, password: "test-password-123", displayName: "Probe" }) });
  const fresh = await register(`probe-${Date.now()}@example.com`);
  const existing = await register("owner@example.com");
  assert.equal(fresh.status, 202);
  assert.equal(existing.status, 202);
  const freshBody = await fresh.json();
  const existingBody = await existing.json();
  assert.deepEqual(Object.keys(freshBody).sort(), Object.keys(existingBody).sort());
  assert.equal(freshBody.user, undefined);
});

test("health endpoint is public", integrationOptions, async () => {
  const ready = await fetch(`${base}/api/ready`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: "ready" });
  const response = await fetch(`${base}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json().then((body) => body.status), "ok");
});

test("node API requires an authenticated session", integrationOptions, async () => {
  const response = await fetch(`${base}/api/nodes`);
  assert.equal(response.status, 401);
});

test("regions allow multiple US locations and report duplicate names clearly", integrationOptions, async () => {
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }),
  });
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  const call = (url, method, body) => fetch(`${base}${url}`, {
    method, headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ohio = { name: "Ohio", country: "United States", code: "US" };
  const first = await call("/api/regions", "POST", ohio);
  assert.equal(first.status, 201);
  const { region } = await first.json();
  const second = await call("/api/regions", "POST", { ...ohio, name: "Oregon" });
  assert.equal(second.status, 201);
  const other = (await second.json()).region;
  assert.equal((await call(`/api/regions/${other.id}`, "PATCH", { ...ohio, name: "Virginia" })).status, 200);
  const duplicate = await call("/api/regions", "POST", { ...ohio, id: "another-ohio" });
  assert.equal(duplicate.status, 409);
  assert.doesNotMatch(await duplicate.text(), /regions_.*_key|duplicate key/);
  assert.equal((await call(`/api/regions/${other.id}`, "PATCH", ohio)).status, 409);
  for (const id of [region.id, other.id]) assert.equal((await call(`/api/regions/${id}`, "DELETE")).status, 200);
});

test("owner can sign in and read an empty fleet", integrationOptions, async () => {
  const response = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);

  const me = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.email, "owner@example.com");

  const nodes = await fetch(`${base}/api/nodes`, { headers: { Cookie: cookie } });
  assert.equal(nodes.status, 200);
  assert.deepEqual((await nodes.json()).nodes, []);
});

test("portal sessions cannot be replayed against administrator routes", integrationOptions, async () => {
  const json = { "Content-Type": "application/json" };
  const ownerLogin = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }) });
  const adminToken = (await ownerLogin.json()).accessToken;
  const email = `portal-${Date.now()}@example.com`;
  const registration = await fetch(`${base}/api/v1/auth/register`, { method: "POST", headers: json, body: JSON.stringify({ email, password: "test-password-123", displayName: "Portal user" }) });
  assert.equal(registration.status, 202);
  const userId = await userIdFor(email, adminToken);
  const approved = await fetch(`${base}/api/v1/admin/users/${userId}/status`, { method: "POST", headers: { ...json, Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ status: "active" }) });
  assert.equal(approved.status, 200);
  const portalLogin = await fetch(`${base}/api/v1/auth/web-login`, { method: "POST", headers: json, body: JSON.stringify({ email, password: "test-password-123" }) });
  assert.equal(portalLogin.status, 200);
  const portalSession = portalLogin.headers.get("set-cookie")?.split(";", 1)[0].split("=")[1];
  assert.ok(portalSession);
  const portalMe = await fetch(`${base}/api/v1/auth/me`, { headers: { Cookie: `veilbird_portal_session=${portalSession}` } });
  assert.equal(portalMe.status, 200);
  const replayed = await fetch(`${base}/api/nodes`, { headers: { Cookie: `veilbird_session=${portalSession}` } });
  assert.equal(replayed.status, 401);
});

test("agent heartbeats attribute traffic deltas to the owning credential", integrationOptions, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const json = { "Content-Type": "application/json" };
  const login = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }) });
  const token = (await login.json()).accessToken;
  const identityKey = Buffer.from(x25519.getPublicKey(x25519.utils.randomSecretKey())).toString("base64");
  const created = await fetch(`${base}/api/v1/credentials`, { method: "POST", headers: { ...json, Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: "Metered", protocol: "wireguard", publicKey: identityKey }) });
  assert.equal(created.status, 201);
  const credentialId = (await created.json()).credential.id;
  const duplicate = await fetch(`${base}/api/v1/credentials`, { method: "POST", headers: { ...json, Authorization: `Bearer ${token}` }, body: JSON.stringify({ name: "Copy", protocol: "wireguard", publicKey: identityKey }) });
  assert.equal(duplicate.status, 409);
  const nodeId = `node_traffic_${Date.now()}`;
  const agentToken = `agent-${Date.now()}`;
  const timestamp = new Date().toISOString();
  try {
    await pool.query(`INSERT INTO nodes (id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,created_at,updated_at,agent_token_hash)
      VALUES ($1,'Traffic','Test','127.0.0.2','root','password','','','',$2,$2,$3)`, [nodeId, timestamp, createHash("sha256").update(agentToken).digest("hex")]);
    const beat = (rxBytes, txBytes, address) => fetch(`${base}/api/v1/agent/heartbeat`, { method: "POST", headers: json, body: JSON.stringify({
      nodeId, token: agentToken, version: "agent test",
      usageSnapshots: [
        { protocol: "wireguard", identityKey, rxBytes, txBytes, lastHandshakeAt: new Date().toISOString(), counterEpoch: "boot-1" },
        { protocol: "wireguard", identityKey: "unknown-peer", rxBytes: 5, txBytes: 5, counterEpoch: "boot-1" },
        // Agents before 2.22 end an OpenVPN session's key with the client's address.
        { protocol: "openvpn", identityKey: "unknown-client", sessionKey: `1766900000:7:${address}`, rxBytes, txBytes, counterEpoch: "boot-1" },
      ],
    }) });
    assert.equal((await beat(100, 1000, "203.0.113.7:51234")).status, 200);
    assert.equal((await beat(250, 1600, "198.51.100.9:40000")).status, 200);
    const daily = (await pool.query("SELECT upload_bytes::text, download_bytes::text FROM traffic_daily WHERE credential_id = $1 AND node_id = $2", [credentialId, nodeId])).rows;
    assert.deepEqual(daily, [{ upload_bytes: "250", download_bytes: "1600" }]);
    const counters = (await pool.query("SELECT identity_key, session_key, credential_id FROM traffic_counters WHERE node_id = $1 ORDER BY identity_key", [nodeId])).rows;
    assert.equal(counters.length, 3);
    assert.equal(counters.find((row) => row.identity_key === "unknown-client").session_key, "1766900000:7", "one session, no address, also after a change of network");
    assert.equal(counters.find((row) => row.identity_key === identityKey).credential_id, credentialId);
    const seen = (await pool.query("SELECT last_seen_at FROM access_credentials WHERE id = $1", [credentialId])).rows[0];
    assert.ok(seen.last_seen_at);
  } finally {
    await pool.query("DELETE FROM traffic_daily WHERE node_id = $1", [nodeId]);
    await pool.query("DELETE FROM nodes WHERE id = $1", [nodeId]);
    // Later tests count the owner's credentials, so leave none behind.
    const deviceId = (await pool.query("DELETE FROM access_credentials WHERE id = $1 RETURNING device_id", [credentialId])).rows[0]?.device_id;
    if (deviceId) await pool.query("DELETE FROM devices WHERE id = $1", [deviceId]);
    await pool.end();
  }
});

test("node heartbeats accumulate public-interface traffic per UTC month", integrationOptions, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const json = { "Content-Type": "application/json" };
  const nodeId = `node_month_${Date.now()}`;
  const agentToken = `agent-month-${Date.now()}`;
  const timestamp = new Date().toISOString();
  const metrics = (network) => ({ collectedAt: new Date().toISOString(), cpuPercent: 1, load1: 0, memory: {}, disk: {}, network });
  const beat = (network) => fetch(`${base}/api/v1/agent/heartbeat`, { method: "POST", headers: json, body: JSON.stringify({ nodeId, token: agentToken, version: "agent test", metrics: metrics(network) }) });
  const wan = (wanRxBytes, wanTxBytes, counterEpoch = "boot-1") => ({ rxBytes: 1, txBytes: 1, wanInterface: "eth0", wanRxBytes, wanTxBytes, counterEpoch });
  try {
    await pool.query(`INSERT INTO nodes (id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,created_at,updated_at,agent_token_hash)
      VALUES ($1,'Monthly','Test','127.0.0.3','root','password','','','',$2,$2,$3)`, [nodeId, timestamp, createHash("sha256").update(agentToken).digest("hex")]);
    assert.equal((await beat({ rxBytes: 5e9, txBytes: 5e9 })).status, 200); // Agent < 2.11: no public-interface counters, nothing recorded.
    assert.equal((await pool.query("SELECT 1 FROM node_traffic_monthly WHERE node_id = $1", [nodeId])).rowCount, 0);
    assert.equal((await beat(wan(9_000, 50_000))).status, 200); // Baseline only: bytes since boot are not attributed to this month.
    assert.equal((await beat(wan(10_000, 80_000))).status, 200);
    assert.equal((await beat(wan(400, 700, "boot-2"))).status, 200); // Reboot: counters restart from zero.
    assert.equal((await beat(wan(100, 200, "boot-2"))).status, 200); // Counter reset without reboot.
    const month = new Date().toISOString().slice(0, 7);
    const rows = (await pool.query("SELECT month, rx_bytes::text, tx_bytes::text FROM node_traffic_monthly WHERE node_id = $1", [nodeId])).rows;
    assert.deepEqual(rows, [{ month, rx_bytes: String(1_000 + 400 + 100), tx_bytes: String(30_000 + 700 + 200) }]);
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }) });
    const listed = await fetch(`${base}/api/nodes`, { headers: { Cookie: login.headers.get("set-cookie").split(";")[0] } });
    const node = (await listed.json()).nodes.find((item) => item.id === nodeId);
    assert.equal(node.monthlyTraffic.month, month);
    assert.equal(node.monthlyTraffic.rxBytes, 1_500);
    assert.equal(node.monthlyTraffic.txBytes, 30_900);
    assert.equal(node.metrics.network.wanTxBytesPerSecond, undefined); // Back-to-back beats are too close for a meaningful rate.
    await pool.query("UPDATE node_network_counters SET observed_at = now() - interval '30 seconds' WHERE node_id = $1", [nodeId]);
    assert.equal((await beat(wan(30_100, 3_000_200, "boot-2"))).status, 200);
    const rated = (await (await fetch(`${base}/api/nodes`, { headers: { Cookie: login.headers.get("set-cookie").split(";")[0] } })).json()).nodes.find((item) => item.id === nodeId);
    assert.ok(Math.abs(rated.metrics.network.wanRxBytesPerSecond - 1_000) <= 40);
    assert.ok(Math.abs(rated.metrics.network.wanTxBytesPerSecond - 100_000) <= 4_000);
  } finally {
    await pool.query("DELETE FROM nodes WHERE id = $1", [nodeId]);
    await pool.end();
  }
});

test("node speed tests: tuning state, a Console request, the Agent's result and the before/after pair", integrationOptions, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const json = { "Content-Type": "application/json" };
  const nodeId = `node_speed_${Date.now()}`;
  const agentToken = `agent-speed-${Date.now()}`;
  const timestamp = new Date().toISOString();
  const agent = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: json, body: JSON.stringify({ nodeId, token: agentToken, ...body }) });
  const pull = async () => (await agent("/api/v1/agent/tasks/pull", { speedTest: true })).json();
  try {
    await pool.query(`INSERT INTO nodes (id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,created_at,updated_at,agent_token_hash)
      VALUES ($1,'Speed','Test','127.0.0.4','root','password','','','',$2,$2,$3)`, [nodeId, timestamp, createHash("sha256").update(agentToken).digest("hex")]);
    const tuning = { state: "tuned", congestion: "bbr", qdisc: "fq", udpBuffer: 16777216 };
    assert.equal((await agent("/api/v1/agent/heartbeat", { version: "agent 2.20.0", metrics: { cpuPercent: 1, memory: {}, disk: {}, network: {}, tuning } })).status, 200);
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }) });
    const headers = { ...json, Cookie: login.headers.get("set-cookie").split(";")[0] };
    const node = (await (await fetch(`${base}/api/nodes`, { headers })).json()).nodes.find((item) => item.id === nodeId);
    assert.deepEqual(node.metrics.tuning, tuning);
    assert.equal((await pull()).speedTest, undefined, "a new node waits ten minutes before its first baseline");
    const requested = await (await fetch(`${base}/api/nodes/${nodeId}/speed-test`, { method: "POST", headers })).json();
    assert.equal(requested.pending.status, "waiting");
    const taken = (await pull()).speedTest;
    assert.deepEqual(taken, { id: requested.pending.id, kind: "manual" });
    assert.equal((await pull()).speedTest, undefined, "handed out once");
    for (const result of [{ kind: "before", downMbps: 410.26, upMbps: 380, latencyMs: 2, congestion: "cubic" }, { kind: "after", downMbps: 912, upMbps: 870, latencyMs: 2, congestion: "bbr" },
      { id: taken.id, kind: "manual", downMbps: 905, upMbps: 860, latencyMs: 3, congestion: "bbr; rm -rf" }]) {
      assert.equal((await agent("/api/v1/agent/speed-test", result)).status, 200);
    }
    assert.equal((await (await agent("/api/v1/agent/speed-test", { kind: "manual", error: "busy" })).json()).ok, true);
    const listed = await (await fetch(`${base}/api/nodes/${nodeId}/speed-test`, { headers })).json();
    assert.equal(listed.pending, null);
    assert.deepEqual(listed.tests.map((test) => [test.kind, test.downMbps, test.congestion]), [["manual", 905, "bbrrm-rf"], ["after", 912, "bbr"], ["before", 410.3, "cubic"]]);
    assert.equal((await fetch(`${base}/api/nodes/${nodeId}/speed-test`)).status, 401);
    await pool.query("UPDATE nodes SET version = 'agent 2.19.0' WHERE id = $1", [nodeId]);
    assert.equal((await (await fetch(`${base}/api/nodes/${nodeId}/speed-test`, { method: "POST", headers })).json()).agent, "outdated");
  } finally {
    await pool.query("DELETE FROM nodes WHERE id = $1", [nodeId]);
    await pool.end();
  }
});

test("v1 bearer session can manage a device", integrationOptions, async () => {
  const login = await fetch(`${base}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }),
  });
  assert.equal(login.status, 200);
  const session = await login.json();
  assert.ok(session.accessToken);
  assert.ok(session.refreshToken);

  const device = await fetch(`${base}/api/v1/devices`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.accessToken}`,
    },
    body: JSON.stringify({
      displayName: "Test Mac",
      platform: "macos",
      appVersion: "0.1.0",
      publicKey: "test-public-key",
    }),
  });
  assert.equal(device.status, 201);
  const deviceBody = await device.json();
  assert.equal(deviceBody.device.platform, "macos");

  const devices = await fetch(`${base}/api/v1/devices`, {
    headers: { Authorization: `Bearer ${session.accessToken}` },
  });
  assert.equal(devices.status, 200);
  // The owner keeps devices from earlier tests and earlier runs on the same database; look for this one.
  assert.equal((await devices.json()).devices.filter((item) => item.id === deviceBody.device.id).length, 1);

  const credential = await fetch(`${base}/api/v1/credentials`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.accessToken}` },
    body: JSON.stringify({ name: "Shared WireGuard", protocol: "wireguard", publicKey: Buffer.alloc(32, 3).toString("base64") }),
  });
  assert.equal(credential.status, 201);
  const credentialBody = await credential.json();
  assert.equal(credentialBody.credential.name, "Shared WireGuard");
  const credentialId = credentialBody.credential.id;

  const credentials = await fetch(`${base}/api/v1/credentials`, { headers: { Authorization: `Bearer ${session.accessToken}` } });
  assert.equal(credentials.status, 200);
  assert.equal((await credentials.json()).credentials.some((item) => item.id === credentialId), true);

  const renamed = await fetch(`${base}/api/v1/credentials/${credentialId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.accessToken}` },
    body: JSON.stringify({ name: "Renamed Credential" }),
  });
  assert.equal(renamed.status, 200);

  const revoked = await fetch(`${base}/api/v1/credentials/${credentialId}/revoke`, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.accessToken}` },
  });
  assert.equal(revoked.status, 200);

  const me = await fetch(`${base}/api/v1/auth/me`, {
    headers: { Authorization: `Bearer ${session.accessToken}` },
  });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).user.email, "owner@example.com");

  const refresh = await fetch(`${base}/api/v1/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: session.refreshToken }),
  });
  assert.equal(refresh.status, 200);
  assert.ok((await refresh.json()).accessToken);
});

test("the account subscription is made on first use, takes no device and provisions stable VLESS profiles", integrationOptions, async () => {
  const parseConfig = (text) => Object.fromEntries(text.trim().split("\n").map((line) => [line.slice(0,line.indexOf(":")),JSON.parse(line.slice(line.indexOf(":")+1))]));
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const json = { "Content-Type": "application/json" };
  const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email: "owner@example.com", password: "test-password-123" }) });
  const cookie = login.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  const userId = `sub-user-${Date.now()}`, email = `${userId}@example.com`, timestamp = new Date().toISOString();
  await pool.query(`INSERT INTO users (id,email,display_name,password_hash,role,status,created_at,updated_at)
    SELECT $1,$2,'Subscription user',password_hash,'member','active',$3,$3 FROM users WHERE email='owner@example.com'`, [userId,email,timestamp]);
  const userLogin = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: json, body: JSON.stringify({ email, password: "test-password-123" }) });
  const token = (await userLogin.json()).accessToken;
  assert.ok(token);
  const call = (path, body, admin = false) => fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { ...json, ...(admin ? { Cookie: cookie } : { Authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  const patch = (id, action, admin = false, password = "test-password-123") => fetch(`${base}/api/v1/${admin ? "admin/" : ""}subscriptions`, { method: "PATCH", headers: { ...json, ...(admin ? { Cookie: cookie } : { Authorization: `Bearer ${token}` }) }, body: JSON.stringify({ id, action, password }) });
  const nodes = [`sub-node-a-${Date.now()}`, `sub-node-b-${Date.now()}`];
  const addNode = async (id) => {
    await pool.query(`INSERT INTO nodes (id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,created_at,updated_at,server_public_key,status,last_heartbeat_at,agent_capabilities_json)
      VALUES ($1,$1,'Test','192.0.2.10','root','password','','','',$2,$2,$3,'online',$2,$4)`, [id,timestamp,Buffer.alloc(32,9).toString("base64"),JSON.stringify({ connectivity: { protocols: { wireguard: { runtimeActive: true, listening: true }, vless: { runtimeActive: true, listening: true } } } })]);
    await pool.query(`INSERT INTO vpn_services (node_id,protocol,enabled,transport,listen_port,subnet,dns_json,status,created_at,updated_at)
      VALUES ($1,'wireguard',1,'udp',51820,'10.70.0.0/24','["1.1.1.1"]','healthy',$2,$2)`, [id,timestamp]);
    await pool.query(`INSERT INTO node_protocols (node_id,protocol,status,updated_at) VALUES ($1,'wireguard','enabled',$2),($1,'vless','enabled',$2)`, [id,timestamp]);
    await pool.query("UPDATE nodes SET region_id=(SELECT id FROM regions ORDER BY id LIMIT 1) WHERE id=$1",[id]);
  };
  const ack = async () => {
    await pool.query(`INSERT INTO observed_configs (node_id,protocol,applied_revision,observed_hash,status,last_error,updated_at)
      SELECT node_id,protocol,revision,'python-json-hash','applied','',$1 FROM desired_configs WHERE node_id=ANY($2::text[])
      ON CONFLICT(node_id,protocol) DO UPDATE SET applied_revision=excluded.applied_revision,status='applied'`, [timestamp,nodes]);
    await pool.query("UPDATE vpn_services SET status='healthy' WHERE node_id=ANY($1::text[])", [nodes]);
  };
  try {
    await addNode(nodes[0]);
    const availability = await (await call("/api/v1/availability")).json();
    assert.ok(availability.nodes.some((n) => n.id===nodes[0] && n.protocols.includes("wireguard")));
    assert.doesNotMatch(JSON.stringify(availability),/credential_ciphertext|agent_token_hash/);
    const enableVless = async (node) => {
      const service = await call(`/api/nodes/${node}/services`, { protocol: "vless", action: "enable", serverName: "www.example.com" },true);
      assert.equal(service.status,200,await service.text());
    };
    await enableVless(nodes[0]);
    assert.equal((await call(`/api/nodes/${nodes[0]}/services`, { protocol: "vless", action: "redeploy", serverName: "www.cloudflare.com" },true)).status,200,"initial target can be corrected before issuing profiles");
    assert.equal((await call(`/api/nodes/${nodes[0]}/services`, { protocol: "vless", action: "redeploy", serverName: "www.example.com" },true)).status,200);
    await ack();
    // One subscription per account, made on first use; the signed-in owner sees its link without a password.
    assert.equal((await (await call("/api/v1/subscriptions")).json()).subscription,null,"accounts that never import get no subscription");
    const created = await call("/api/v1/subscriptions", {});
    assert.equal(created.status,200);
    let sub = (await created.json()).subscription;
    assert.ok(sub.token);
    const again = (await (await call("/api/v1/subscriptions", {})).json()).subscription;
    assert.deepEqual([again.id,again.token],[sub.id,sub.token],"asking again returns the same subscription and link");
    assert.equal((await (await call("/api/v1/subscriptions")).json()).subscription.token,sub.token);
    const subCredentialId = (await pool.query("SELECT credential_id FROM subscriptions WHERE id=$1",[sub.id])).rows[0].credential_id;
    const slots = async () => Number((await pool.query("SELECT count(*) FROM account_slots WHERE user_id=$1",[userId])).rows[0].count);
    assert.equal(await slots(),0,"the subscription takes no device");
    assert.equal((await patch(sub.id,"reveal-link")).status,400,"links are no longer revealed by password");
    assert.equal((await patch(sub.id,"reset-link",false,"wrong-password")).status,403);
    const encryptedLink = (await pool.query("SELECT k.ciphertext FROM subscriptions s JOIN secret_materials k ON k.id=s.token_secret_id WHERE s.id=$1",[sub.id])).rows[0];
    assert.ok(encryptedLink.ciphertext);
    assert.notEqual(encryptedLink.ciphertext,sub.token);
    let url = `${base}/api/subscription?token=${sub.token}`;
    assert.equal((await fetch(url)).status,503, "never publish unacknowledged peers");
    await ack();
    let response = await fetch(url, { headers: { "User-Agent": "Shadowrocket/2070 CFNetwork/1568.100.1 Darwin/24.0.0" } });
    assert.equal(response.status,200);
    assert.match(response.headers.get("cache-control"),/no-store/);
    const fetched = (await pool.query("SELECT last_fetch_client FROM subscriptions WHERE id=$1",[sub.id])).rows[0];
    assert.equal(fetched.last_fetch_client,"Shadowrocket","the owner sees which app refreshed last");
    response = await fetch(url);
    assert.equal(response.status,200);
    let config = parseConfig(await response.text());
    assert.equal(config.proxies.length,1);
    assert.equal(config.proxies[0].type,"vless");
    assert.match(config.proxies[0].uuid,/^[a-f0-9-]{36}$/);
    assert.equal(config.proxies[0].servername,"www.example.com");
    assert.ok(config.proxies[0]["reality-opts"]["public-key"]);
    const uuid = config.proxies[0].uuid;
    const count = async () => Number((await pool.query("SELECT COUNT(*) FROM connection_profiles WHERE credential_id=$1", [subCredentialId])).rows[0].count);
    assert.equal(await count(),1);
    await fetch(url); assert.equal(await count(),1, "refresh must not rotate identity or append duplicate profiles");
    await addNode(nodes[1]);
    await enableVless(nodes[1]);
    assert.equal((await fetch(url)).status,200, "retain ready node while new node synchronizes");
    // The new node takes the user once its REALITY service is up; each refresh picks up what the node has applied.
    for (let attempt = 0; attempt < 5; attempt++) {
      await ack();
      config = parseConfig(await (await fetch(url)).text());
      if (config.proxies.length === 2) break;
    }
    assert.equal(config.proxies.length,2);
    assert.ok(config.proxies.every((p) => p.uuid === uuid));
    const reset = await patch(undefined,"reset-link");
    assert.equal(reset.status,200);
    assert.equal((await fetch(url)).status,503);
    sub = (await reset.json()).subscription;
    url = `${base}/api/subscription?token=${sub.token}`;
    assert.equal((await fetch(url)).status,200);
    assert.equal((await call("/api/v1/admin/subscriptions")).status,403);
    assert.equal((await patch(sub.id,"disable",true)).status,200);
    assert.equal((await fetch(url)).status,503);
    assert.notEqual((await patch(sub.id,"enable")).status,200,"only administrators lift their own lock");
    assert.equal((await patch(sub.id,"enable",true)).status,200);
    await ack();
    const fixedKey = x25519.utils.randomSecretKey();
    const fixed = await call("/api/v1/credentials",{name:"Fixed node",protocol:"wireguard",publicKey:Buffer.from(x25519.getPublicKey(fixedKey)).toString("base64")});
    const fixedCredential = (await fixed.json()).credential;
    const single = await call("/api/v1/profiles",{credentialId:fixedCredential.id,nodeId:nodes[1],protocol:"wireguard",clientPrivateKey:Buffer.from(fixedKey).toString("base64")});
    assert.equal(single.status,201, single.status === 201 ? "" : await single.text());
    const fixedProfiles = (await single.json()).profiles;
    assert.equal(fixedProfiles.length,1);
    assert.equal(fixedProfiles[0].nodeId,nodes[1]);
    assert.equal((await call("/api/v1/profiles",{credentialId:fixedCredential.id,nodeId:"missing-node",protocol:"wireguard"})).status,409);
    // Changing the target is a smooth switch: keys stay, the old SNI stays accepted, issued profiles move to the new SNI.
    assert.equal((await call(`/api/nodes/${nodes[0]}/services`, { protocol: "vless", action: "redeploy", serverName: "www.cloudflare.com" },true)).status,200);
    let switched = (await pool.query("SELECT server_name,previous_server_names FROM reality_settings WHERE node_id=$1",[nodes[0]])).rows[0];
    assert.equal(switched.server_name,"www.cloudflare.com");
    assert.deepEqual(JSON.parse(switched.previous_server_names),["www.example.com"]);
    assert.equal((await pool.query("SELECT protocol_payload_json FROM connection_profiles WHERE credential_id=$1 AND node_id=$2",[subCredentialId,nodes[0]])).rows.map((row) => JSON.parse(row.protocol_payload_json).serverName).join(),"www.cloudflare.com");
    assert.equal((await call(`/api/nodes/${nodes[0]}/services`, { protocol: "vless", action: "redeploy", serverName: "www.example.com" },true)).status,200);
    switched = (await pool.query("SELECT server_name,previous_server_names FROM reality_settings WHERE node_id=$1",[nodes[0]])).rows[0];
    assert.deepEqual([switched.server_name,JSON.parse(switched.previous_server_names)],["www.example.com",["www.cloudflare.com"]]);
    await ack();
    assert.doesNotMatch(JSON.stringify(config),/serverBundleSecretId|privateKey|secret_/);
    const agentToken = "subscription-test-agent";
    const telemetryId = (await pool.query("SELECT identity_key FROM access_credentials WHERE id=$1", [subCredentialId])).rows[0].identity_key;
    assert.notEqual(telemetryId,uuid,"telemetry must not reveal the VLESS authorization secret");
    await pool.query("UPDATE nodes SET agent_token_hash=$1 WHERE id=$2", [createHash("sha256").update(agentToken).digest("hex"),nodes[0]]);
    const beat = await fetch(`${base}/api/v1/agent/heartbeat`, { method: "POST", headers: json, body: JSON.stringify({
      nodeId: nodes[0], token: agentToken, version: "agent 2.19.0",
      capabilities: { protocols: ["wireguard", "vless"], connectivity: { protocols: { wireguard: { runtimeActive: true, listening: true }, vless: { runtimeActive: true, listening: true } } } },
      usageSnapshots: [{ protocol: "vless", identityKey: telemetryId, rxBytes: 123, txBytes: 456, counterEpoch: "process-1" }],
      // Two places use the subscription now; malformed entries are ignored.
      onlineClients: [{ identityKey: telemetryId, clients: ["0123456789abcdef", "fedcba9876543210", "not-a-hash"] }, { identityKey: "bad", clients: ["0123456789abcdef"] }],
    }) });
    assert.equal(beat.status,200);
    const account = await (await call("/api/v1/account")).json();
    assert.deepEqual(account.online,{ apps: 0, subscription: 2, total: 2 },"places using the subscription are counted, not stored");
    const heartbeatAgain = () => fetch(`${base}/api/v1/agent/heartbeat`, { method: "POST", headers: json, body: JSON.stringify({
      nodeId: nodes[0], token: agentToken, version: "agent 2.19.0",
      capabilities: { protocols: ["wireguard", "vless"], connectivity: { protocols: { wireguard: { runtimeActive: true, listening: true }, vless: { runtimeActive: true, listening: true } } } },
    }) });
    const originalSecret = (await pool.query("SELECT ciphertext,id FROM secret_materials WHERE id=(SELECT private_key_secret_id FROM subscriptions WHERE id=$1)", [sub.id])).rows[0];
    const bundleCount = async () => Number((await pool.query("SELECT COUNT(*) FROM secret_materials WHERE kind='vless_users_bundle' AND owner_node_id=$1", [nodes[0]])).rows[0].count);
    const initialBundleCount = await bundleCount();
    // Unchanged fingerprints avoid decrypting every client UUID on every heartbeat.
    await pool.query("UPDATE secret_materials SET ciphertext='invalid' WHERE id=$1", [originalSecret.id]);
    try {
      await pool.query("UPDATE vpn_services SET status='attention' WHERE node_id=$1 AND protocol='vless'", [nodes[0]]);
      assert.equal((await heartbeatAgain()).status,200);
      const state = (await pool.query("SELECT status FROM vpn_services WHERE node_id=$1 AND protocol='vless'", [nodes[0]])).rows[0];
      assert.equal(state.status,"healthy", "acknowledged runtime recovers after controller-side contention");
      assert.equal(await bundleCount(),initialBundleCount);
    } finally { await pool.query("UPDATE secret_materials SET ciphertext=$1 WHERE id=$2", [originalSecret.ciphertext,originalSecret.id]); }
    const oldBundleId = `secret_old_${nodes[0]}`;
    await pool.query(`INSERT INTO secret_materials (id,kind,owner_node_id,ciphertext,iv,tag,fingerprint,created_at,updated_at)
      SELECT $1,kind,owner_node_id,ciphertext,iv,tag,fingerprint,'2000-01-01T00:00:00.000Z',updated_at
      FROM secret_materials WHERE owner_node_id=$2 AND kind='vless_users_bundle' LIMIT 1`, [oldBundleId,nodes[0]]);
    const protectedTask = `task_bundle_${nodes[0]}`;
    await pool.query(`INSERT INTO reconcile_tasks (id,node_id,protocol,task_type,desired_revision,payload_json,status,created_at)
      VALUES ($1,$2,'vless','ApplyVlessServer',1,$3,'pending',$4)`, [protectedTask,nodes[0],JSON.stringify({usersSecretId:oldBundleId}),timestamp]);
    await heartbeatAgain();
    assert.equal((await pool.query("SELECT id FROM secret_materials WHERE id=$1", [oldBundleId])).rowCount,1,"queued tasks keep their bundles");
    await pool.query("UPDATE reconcile_tasks SET status='succeeded' WHERE id=$1", [protectedTask]);
    await heartbeatAgain();
    assert.equal((await pool.query("SELECT id FROM secret_materials WHERE id=$1", [oldBundleId])).rowCount,0,"unreferenced old bundles are collected");
    const overview = await (await call("/api/v1/credentials")).json();
    const usage = overview.credentials.find((c) => c.id === subCredentialId);
    assert.equal(usage.totalBytes,579);
    assert.equal(usage.subscriptionId,sub.id);
    assert.equal(usage.online,true);
    await pool.query("UPDATE users SET status='suspended' WHERE id=$1", [userId]);
    assert.equal((await fetch(url)).status,503);
    await pool.query("UPDATE users SET status='active' WHERE id=$1", [userId]);
    const desiredUsers = async () => {
      const payload = JSON.parse((await pool.query("SELECT payload_json FROM desired_configs WHERE node_id=$1 AND protocol='vless'", [nodes[0]])).rows[0].payload_json);
      assert.equal(payload.users,undefined,"task payload must not store plaintext authorization UUIDs");
      const response = await fetch(`${base}/api/v1/agent/secrets/pull`, { method: "POST", headers: json, body: JSON.stringify({ nodeId: nodes[0], token: agentToken, secretId: payload.usersSecretId }) });
      assert.equal(response.status,200);
      return JSON.parse((await response.json()).value);
    };
    assert.equal((await desiredUsers()).length,1);
    assert.equal((await patch(sub.id,"revoke",true)).status,200);
    assert.equal((await desiredUsers()).length,0, "revocation removes server authorization");
    assert.equal((await fetch(url)).status,503);
    const afterRevoke = await (await call("/api/v1/subscriptions")).json();
    assert.equal(afterRevoke.subscription,null,"a revoked subscription is no longer the account's");
    await ack();
    const standalone = await call("/api/v1/credentials",{name:"Fixed REALITY",protocol:"vless"});
    assert.equal(standalone.status,201);
    const vc = (await standalone.json()).credential;
    const vpResponse = await call("/api/v1/profiles",{credentialId:vc.id,nodeId:nodes[0],protocol:"vless"});
    assert.equal(vpResponse.status,201);
    const vp = (await vpResponse.json()).profile;
    assert.equal((await call(`/api/v1/profiles/${vp.id}/activate`,{})).status,200);
    const exported = await call(`/api/v1/profiles/${vp.id}/download?format=mihomo`);
    assert.equal(exported.status,200);
    const singleConfig = parseConfig(await exported.text());
    assert.equal(singleConfig.proxies.length,1);
    assert.equal(singleConfig.proxies[0].type,"vless");
    assert.equal((await desiredUsers()).length,1,"standalone VLESS authorizes on the selected node");
    assert.equal((await call(`/api/v1/profiles/${vp.id}/download?format=mihomo`,undefined,true)).status,404);
    assert.equal((await call(`/api/v1/credentials/${vc.id}/revoke`,{})).status,200);
    assert.equal((await desiredUsers()).length,0);
    assert.equal((await call(`/api/v1/profiles/${vp.id}/download?format=mihomo`)).status,409);
    // Exhaust the legacy /24, then verify the Agent version gate and expanded allocator.
    await pool.query("UPDATE vpn_services SET subnet='10.70.0.0/20' WHERE node_id=$1 AND protocol='wireguard'", [nodes[0]]);
    await pool.query(`INSERT INTO devices (id,user_id,display_name,platform,app_version,public_key,created_at,updated_at)
      SELECT $1 || '-pool-' || i,$2,'Pool test','web','1.0','unused',$3,$3 FROM generate_series(2,254) i
      WHERE NOT EXISTS (SELECT 1 FROM ip_leases WHERE node_id=$1 AND protocol='wireguard' AND address='10.70.0.' || i || '/32')`, [nodes[0],userId,timestamp]);
    await pool.query(`INSERT INTO ip_leases (id,node_id,protocol,device_id,address,status,created_at)
      SELECT id,$1,'wireguard',id,'10.70.0.' || split_part(id,'-pool-',2) || '/32','active',$2
      FROM devices WHERE id LIKE $1 || '-pool-%'`, [nodes[0],timestamp]);
    const expandedKey = Buffer.from(x25519.utils.randomSecretKey());
    const expandedCredentialResponse = await call("/api/v1/credentials", {name:"Expanded pool",protocol:"wireguard",publicKey:Buffer.from(x25519.getPublicKey(expandedKey)).toString("base64")});
    assert.equal(expandedCredentialResponse.status,201);
    const expandedCredential = (await expandedCredentialResponse.json()).credential;
    const expandedRequest = {credentialId:expandedCredential.id,nodeId:nodes[0],protocol:"wireguard",clientPrivateKey:expandedKey.toString("base64")};
    await pool.query("UPDATE nodes SET version='agent 2.7.0' WHERE id=$1", [nodes[0]]);
    assert.equal((await call("/api/v1/profiles",expandedRequest)).status,409,"old Agent cannot allocate outside its /24");
    await pool.query("UPDATE nodes SET version='agent 2.8.0' WHERE id=$1", [nodes[0]]);
    const expandedProfile = await call("/api/v1/profiles",expandedRequest);
    assert.equal(expandedProfile.status,201);
    assert.equal((await expandedProfile.json()).profile.clientAddress,"10.70.0.255/32");
    await pool.query("DELETE FROM devices WHERE id LIKE $1 || '-pool-%'", [nodes[0]]);
    // A subscription from before links were stored keeps working, but its link can only be replaced.
    const second = (await (await call("/api/v1/subscriptions", {})).json()).subscription;
    assert.notEqual(second.id,sub.id);
    url = `${base}/api/subscription?token=${second.token}`;
    await pool.query("UPDATE subscriptions SET token_secret_id=NULL WHERE id=$1",[second.id]);
    assert.equal((await (await call("/api/v1/subscriptions")).json()).subscription.token,null);
    const secondCredential = (await pool.query("SELECT credential_id FROM subscriptions WHERE id=$1",[second.id])).rows[0].credential_id;
    await pool.query("UPDATE access_credentials SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=$1", [secondCredential]);
    assert.equal((await fetch(url)).status,503,"expired subscriptions cannot download cached keys");
    assert.equal((await patch(second.id,"delete")).status,200);
    assert.equal((await fetch(url)).status,503);
  } finally {
    await pool.query("DELETE FROM nodes WHERE id=ANY($1::text[])", [nodes]);
    await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    await pool.end();
  }
});

test("v1 agent tasks reject invalid credentials", integrationOptions, async () => {
  const response = await fetch(`${base}/api/v1/agent/tasks/pull`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nodeId: "missing", token: "invalid" }),
  });
  assert.equal(response.status, 401);
});

test("credential controls preserve independent user/admin locks and recoverable account suspension", integrationOptions, async () => {
  const pool = new pg.Pool({ connectionString: databaseUrl });
  const login = async (email) => {
    const response = await fetch(`${base}/api/v1/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "test-password-123" }) });
    assert.equal(response.status, 200);
    return (await response.json()).accessToken;
  };
  const adminToken = await login("owner@example.com");
  const call = async (path, token, body, method = "POST") => fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const email = `controls-${Date.now()}@example.com`;
  const registration = await call("/api/v1/auth/register", adminToken, { email, password: "test-password-123", displayName: "Access test" });
  assert.equal(registration.status, 202);
  const userId = await userIdFor(email, adminToken);
  const statusPath = `/api/v1/admin/users/${userId}/status`;
  assert.equal((await call(statusPath, adminToken, { status: "active" })).status, 200);
  // New accounts get two devices; this account needs several credentials.
  assert.equal((await call(`/api/v1/admin/users/${userId}/access`, adminToken, { action: "grant", note: "test" })).status, 200);
  let token = await login(email);
  const clientPrivateKey = Buffer.from(x25519.utils.randomSecretKey());
  const created = await call("/api/v1/credentials", token, { name: "Reusable", protocol: "wireguard", publicKey: Buffer.from(x25519.getPublicKey(clientPrivateKey)).toString("base64") });
  assert.equal(created.status, 201);
  const id = (await created.json()).credential.id;
  const path = `/api/v1/credentials/${id}`;
  const adminPath = `/api/v1/admin/users/${userId}/credentials`;
  const state = async () => (await (await call("/api/v1/credentials", token, undefined, "GET")).json()).credentials.find((item) => item.id === id);
  const nodeId = `node_controls_${Date.now()}`;
  const timestamp = new Date().toISOString();
  try {
    const deviceId = (await pool.query("SELECT device_id FROM access_credentials WHERE id=$1", [id])).rows[0].device_id;
    await pool.query(`INSERT INTO nodes (id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,created_at,updated_at,server_public_key)
      VALUES ($1,'Controls','Test','127.0.0.1','root','password','','','',$2,$2,'server-key')`, [nodeId, timestamp]);
    await pool.query(`INSERT INTO vpn_services (node_id,protocol,enabled,transport,listen_port,subnet,dns_json,status,created_at,updated_at)
      VALUES ($1,'wireguard',1,'udp',51820,'10.70.0.0/24','[]','healthy',$2,$2)`, [nodeId, timestamp]);
    await pool.query(`INSERT INTO ip_leases (id,node_id,protocol,device_id,address,status,created_at)
      VALUES ($1,$2,'wireguard',$3,'10.70.0.2/32','active',$4)`, [`lease_${nodeId}`, nodeId, deviceId, timestamp]);
    await pool.query(`INSERT INTO connection_profiles (id,device_id,credential_id,node_id,protocol,transport,revision,status,endpoint_json,issued_at,expires_at,updated_at)
      VALUES ($1,$2,$3,$4,'wireguard','udp',1,'active','{}',$5,'2099-01-01T00:00:00.000Z',$5)`, [`profile_${nodeId}`, deviceId, id, nodeId, timestamp]);
    await pool.query(`UPDATE nodes SET status='online', last_heartbeat_at=$2, agent_capabilities_json=$3 WHERE id=$1`, [nodeId, timestamp, JSON.stringify({ connectivity: { protocols: { wireguard: { runtimeActive: true, listening: true }, openvpn: { runtimeActive: true, listening: true } } } })]);
    await pool.query(`INSERT INTO node_protocols (node_id,protocol,updated_at) VALUES ($1,'wireguard',$2),($1,'openvpn',$2)`, [nodeId, timestamp]);
    const wgIssued = await call("/api/v1/profiles", token, { credentialId: id, protocol: "wireguard", clientPrivateKey: clientPrivateKey.toString("base64") });
    assert.equal(wgIssued.status, 201);
    const wgProfile = (await wgIssued.json()).profile;
    const exportPath = `/api/v1/profiles/${wgProfile.id}/download?format=mihomo`;
    assert.equal((await call(exportPath, adminToken, undefined, "GET")).status, 404);
    assert.equal((await call(exportPath, token, undefined, "GET")).status, 409);
    await pool.query("UPDATE connection_profiles SET status='active', protocol_payload_json=$2 WHERE id=$1", [wgProfile.id, JSON.stringify({
      ...JSON.parse((await pool.query("SELECT protocol_payload_json FROM connection_profiles WHERE id=$1", [wgProfile.id])).rows[0].protocol_payload_json),
      serverPublicKey: Buffer.alloc(32, 9).toString("base64"),
    })]);
    const exported = await call(exportPath, token, undefined, "GET");
    assert.equal(exported.status, 200);
    assert.match(exported.headers.get("content-type"), /application\/yaml/);
    assert.match(exported.headers.get("cache-control"), /no-store/);
    assert.match(exported.headers.get("content-disposition"), /\.yaml/);
    assert.match(await exported.text(), /"type":"wireguard"/);
    assert.equal((await call(`/api/v1/profiles/${wgProfile.id}/download`, token, undefined, "GET")).status, 200);
    await pool.query("UPDATE connection_profiles SET expires_at='2000-01-01T00:00:00.000Z' WHERE id=$1", [wgProfile.id]);
    assert.equal((await call(exportPath, token, undefined, "GET")).status, 409);
    await pool.query("UPDATE connection_profiles SET status='active', expires_at=$2 WHERE id=$1", [wgProfile.id, wgProfile.expiresAt]);
    assert.equal((await call(`/api/v1/profiles/${wgProfile.id}/download?format=invalid`, token, undefined, "GET")).status, 400);
    const wgCredential = (await pool.query("SELECT * FROM access_credentials WHERE id=$1", [id])).rows[0];
    assert.equal(wgProfile.expiresAt, wgCredential.expires_at);
    assert.equal(new Date(wgCredential.expires_at) - new Date(wgCredential.created_at), 365 * 86_400_000);
    // The legacy profile correction lives in the baseline, which runs once per database; forget it to replay it here.
    const migrate = async () => {
      await pool.query("DELETE FROM schema_migrations WHERE id='001-baseline'");
      return execFileAsync(process.execPath, [fileURLToPath(new URL("../scripts/migrate.mjs", import.meta.url))], { cwd: root, env: { ...process.env, VEILBIRD_DATABASE_URL: databaseUrl } });
    };
    await pool.query("UPDATE connection_profiles SET expires_at=$2 WHERE id=$1", [wgProfile.id, new Date(new Date(wgProfile.issuedAt).getTime() + 86_400_000).toISOString()]);
    await migrate();
    await migrate();
    assert.equal((await pool.query("SELECT expires_at FROM connection_profiles WHERE id=$1", [wgProfile.id])).rows[0].expires_at, wgCredential.expires_at);
    await pool.query("UPDATE connection_profiles SET status='expired' WHERE id=$1", [wgProfile.id]);
    await migrate();
    assert.equal((await pool.query("SELECT status FROM connection_profiles WHERE id=$1", [wgProfile.id])).rows[0].status, "expired");
    assert.equal((await call(exportPath, token, undefined, "GET")).status, 409);
    await pool.query("UPDATE connection_profiles SET status='active' WHERE id=$1", [wgProfile.id]);
    await pool.query("UPDATE access_credentials SET expires_at=$2 WHERE id=$1", [id, new Date(Date.now() + 20 * 86_400_000).toISOString()]);
    assert.equal((await state()).expiringSoon, true);
    assert.equal((await state()).daysRemaining, 20);
    await pool.query("UPDATE access_credentials SET expires_at=$2 WHERE id=$1", [id, wgCredential.expires_at]);
    const peers = async () => JSON.parse((await pool.query("SELECT payload_json FROM desired_configs WHERE node_id=$1 AND protocol='wireguard'", [nodeId])).rows[0].payload_json).peers;
    assert.equal((await call(path, token, { action: "disable" }, "PATCH")).status, 200);
    assert.equal((await state()).state, "disabled");
    assert.equal((await call(exportPath, token, undefined, "GET")).status, 409);
    assert.equal((await peers()).length, 0);
    assert.equal((await state()).syncStatus, "pending");
    await pool.query("UPDATE reconcile_tasks SET status='succeeded' WHERE node_id=$1", [nodeId]);
    assert.equal((await state()).syncStatus, "applied");
    await pool.query("UPDATE reconcile_tasks SET status='failed' WHERE node_id=$1", [nodeId]);
    assert.equal((await state()).syncStatus, "failed");
    assert.equal((await call(path, adminToken, { action: "enable" }, "PATCH")).status, 404);
    assert.equal((await call(adminPath, adminToken, { action: "disable-credential", credentialId: id })).status, 200);
    assert.equal((await call(path, token, { action: "enable" }, "PATCH")).status, 409);
    assert.equal((await call(adminPath, adminToken, { action: "enable-credential", credentialId: id })).status, 200);
    assert.equal((await state()).state, "disabled");
    assert.equal((await call(path, token, { action: "enable" }, "PATCH")).status, 200);
    assert.equal((await peers()).length, 1);
    assert.equal((await call(statusPath, adminToken, { status: "suspended" })).status, 200);
    assert.equal((await peers()).length, 0);
    assert.equal((await call("/api/v1/credentials", token, undefined, "GET")).status, 401);
    assert.equal((await call(statusPath, adminToken, { status: "active" })).status, 200);
    token = await login(email);
    assert.equal((await peers()).length, 1);
    assert.equal((await state()).status, "active");
    // Exercise OpenVPN's reversible serial deny list through the same real API/service path.
    const ovCreated = await call("/api/v1/credentials", token, { name: "OpenVPN shared", protocol: "openvpn" });
    assert.equal(ovCreated.status, 201);
    const ovId = (await ovCreated.json()).credential.id;
    await pool.query(`INSERT INTO vpn_services (node_id,protocol,enabled,transport,listen_port,subnet,dns_json,status,created_at,updated_at)
      VALUES ($1,'openvpn',1,'udp',1194,'10.71.0.0/24','[]','healthy',$2,$2)
      ON CONFLICT (node_id,protocol) DO UPDATE SET status='healthy'`, [nodeId, timestamp]);
    const ovIssued = await call("/api/v1/profiles", token, { credentialId: ovId, protocol: "openvpn" });
    assert.equal(ovIssued.status, 201);
    const ovProfile = (await ovIssued.json()).profile;
    const cert = (await pool.query("SELECT * FROM certificate_issuances WHERE credential_id=$1 AND purpose='client'", [ovId])).rows[0];
    const parsedCert = new X509Certificate(cert.certificate_pem);
    assert.equal(new Date(parsedCert.validTo) - new Date(parsedCert.validFrom), 365 * 86_400_000);
    assert.equal(ovProfile.expiresAt, new Date(parsedCert.validTo).toISOString());
    assert.equal(ovProfile.expiresAt, (await pool.query("SELECT expires_at FROM access_credentials WHERE id=$1", [ovId])).rows[0].expires_at);
    const ovAction = async (action) => {
      const response = await call(adminPath, adminToken, { action: `${action}-credential`, credentialId: ovId });
      assert.equal(response.status, 200);
      return response.json();
    };
    await ovAction("disable");
    const deniedSerials = async () => JSON.parse((await pool.query("SELECT payload_json FROM desired_configs WHERE node_id=$1 AND protocol='openvpn'", [nodeId])).rows[0].payload_json).revokedSerials;
    await ovAction("disable");
    assert.ok((await deniedSerials()).includes(cert.serial));
    await ovAction("enable");
    assert.ok(!(await deniedSerials()).includes(cert.serial));
    assert.equal((await pool.query("SELECT status FROM certificate_issuances WHERE id=$1", [cert.id])).rows[0].status, "active");
    await ovAction("revoke");
    assert.ok((await deniedSerials()).includes(cert.serial));
    assert.equal((await call(adminPath, adminToken, { action: "revoke-credential", credentialId: id })).status, 200);
    assert.equal((await peers()).length, 0);
    assert.equal((await call(adminPath, adminToken, { action: "enable-credential", credentialId: id })).status, 400);
    assert.equal((await call(path, token, { action: "delete" }, "PATCH")).status, 200);
    assert.equal(await state(), undefined);
    assert.ok((await pool.query("SELECT deleted_at FROM access_credentials WHERE id=$1", [id])).rows[0].deleted_at);
    assert.ok((await pool.query("SELECT id FROM audit_logs WHERE target_id=$1", [id])).rowCount > 0);
  } finally {
    await pool.query("DELETE FROM nodes WHERE id=$1", [nodeId]);
    await pool.end();
  }
});
