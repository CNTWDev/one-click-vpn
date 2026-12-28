import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import test from "node:test";
import pg from "pg";
import { hashPassword } from "../server/password.ts";

// Its own database: the native admission test counts on being the only one with a WireGuard node.
const database = process.env.VEILBIRD_LOG_TEST_DATABASE_URL;

/** Collects what the Controller pushes to Loki: each stored line with its labels. */
async function fakeLoki(port) {
  const lines = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; }).on("end", () => {
      for (const { stream, values } of JSON.parse(body).streams) for (const [, raw] of values) lines.push({ labels: stream, raw, ...JSON.parse(raw) });
      response.writeHead(204).end();
    });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { lines, close: () => server.close() };
}

test("logs say which country and network, never an address: connects, renewals, refusals; an administrator's own actions keep it", { skip: !database, timeout: 90000 }, async () => {
  const loki = await fakeLoki(3411), base = "http://127.0.0.1:3410";
  const env = { ...process.env, VEILBIRD_DATABASE_URL: database, VEILBIRD_NATIVE_ACCESS_ENABLED: "1", VEILBIRD_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
    VEILBIRD_GEO_DIR: "tests/fixtures/geo", VEILBIRD_GEO_DOWNLOAD: "off", VEILBIRD_LOKI_URL: "http://127.0.0.1:3411" };
  execFileSync(process.execPath, ["scripts/migrate.mjs"], { env, stdio: "pipe" });
  const pool = new pg.Pool({ connectionString: database });
  const stamp = new Date().toISOString(), user = `quiet_${Date.now()}`, node = `${user}_node`, password = "test-password-123";
  const account = (id, role) => pool.query("INSERT INTO users(id,email,display_name,password_hash,status,role,access_ok,created_at,updated_at) VALUES($1,$2,'Log test',$3,'active',$4,TRUE,$5,$5)", [id, `${id}@example.com`, hashPassword(password), role, stamp]);
  await account(user, "user"); await account(`${user}_admin`, "admin");
  await pool.query(`INSERT INTO nodes(id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,status,last_heartbeat_at,server_public_key,agent_capabilities_json,created_at,updated_at)
    VALUES($1,'Quiet node','Test','192.0.2.1','root','password','','','','online',$2,$3,$4,$2,$2)`, [node, stamp, randomBytes(32).toString("base64"),
    JSON.stringify({ nativeLeaseEnforcement: 1, connectivity: { protocols: { wireguard: { runtimeActive: true, listening: true } } } })]);
  await pool.query("INSERT INTO vpn_services(node_id,protocol,listen_port,subnet,status,created_at,updated_at) VALUES($1,'wireguard',51820,'10.70.0.0/24','healthy',$2,$2)", [node, stamp]);
  await pool.query("INSERT INTO node_protocols(node_id,protocol,updated_at) VALUES($1,'wireguard',$2)", [node, stamp]);
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", "3410", "-H", "127.0.0.1"], { env, stdio: "ignore" });
  // 203.0.113.5 is Chinanet in China in the fixture files, 198.51.100.7 Rostelecom in Russia.
  const phone = { "Content-Type": "application/json", "X-Real-IP": "203.0.113.5", "User-Agent": "TrackNothing-test-agent" };
  const until = async (find) => { for (let i = 0; i < 50; i++) { const found = loki.lines.filter(find); if (found.length) return found; await new Promise((r) => setTimeout(r, 100)); } return []; };
  try {
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) { ready = await fetch(`${base}/api/v1/health`).then((r) => r.ok).catch(() => false); if (!ready) await new Promise((r) => setTimeout(r, 100)); }
    assert.ok(ready);
    const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const call = async (path, body, token, requestId) => {
      const response = await fetch(`${base}/api/v2/native/${path}`, { method: "POST", headers: { ...phone, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(requestId ? { "X-Request-Id": requestId } : {}) }, body: JSON.stringify(body) });
      return { status: response.status, data: await response.json() };
    };
    const { data: { accessToken: token } } = await call("login", { email: `${user}@example.com`, password, identityKey: keys.publicKey.export({ format: "jwk" }), platform: "android", deviceName: "Phone" });
    assert.ok(token);
    const signed = async (action, request, requestId) => {
      const { data } = await call("challenge", { action, request }, token);
      return call(action, { challengeId: data.id, request, signature: sign("sha256", Buffer.from(data.payload, "base64url"), { key: keys.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url") }, token, requestId);
    };
    // The location files load in the background on the first line, so wait for a refusal that has the network.
    for (let i = 0; i < 30 && !loki.lines.some((line) => line.network); i++) { await signed("connect", { nodeId: "missing", publicKey: randomBytes(32).toString("base64") }); await new Promise((r) => setTimeout(r, 100)); }
    const refused = loki.lines.filter((line) => /connect: NODE_UNAVAILABLE/.test(line.message)).at(-1);
    assert.equal(refused.network, "CN · Chinanet");

    // A connection writes one line without the account; the renewals that follow (same key) write none.
    const request = { nodeId: node, publicKey: randomBytes(32).toString("base64") };
    const connected = await signed("connect", request, "attempt-0001");
    assert.equal(connected.status, 200, JSON.stringify(connected.data));
    const [line] = await until((item) => item.action === "native.connect");
    assert.equal(line.traceId, "attempt-0001"); assert.equal(line.labels.node, node); assert.equal(line.network, "CN · Chinanet"); assert.equal(line.actor, undefined);
    for (const secret of [user, connected.data.leaseId, connected.data.enrollmentId]) assert.equal(line.raw.replaceAll(node, "").includes(secret), false, secret);
    for (let i = 0; i < 2; i++) assert.equal((await signed("connect", request, "attempt-0001")).status, 200);
    // A new key is a new connection.
    assert.equal((await signed("connect", { ...request, publicKey: randomBytes(32).toString("base64") }, "attempt-0002")).status, 200);
    await until((item) => item.action === "native.connect" && item.traceId === "attempt-0002");
    assert.deepEqual(loki.lines.filter((item) => item.action === "native.connect").map((item) => item.traceId), ["attempt-0001", "attempt-0002"]);

    // Turning the VPN off leaves no trace; signing the device out does.
    assert.equal((await signed("disconnect", {})).status, 200);
    assert.equal((await signed("revoke", { enrollmentId: connected.data.enrollmentId })).status, 200);
    assert.equal((await until((item) => item.action === "native.revoke"))[0].network, "CN · Chinanet");
    assert.equal(loki.lines.some((item) => item.action === "native.disconnect"), false);
    assert.deepEqual((await pool.query("SELECT action FROM audit_logs WHERE actor_user_id=$1 AND action LIKE 'native.%' ORDER BY created_at", [user])).rows.map((row) => row.action), ["native.login", "native.revoke"]);

    // What an administrator does keeps the address: it shows when somebody else uses the account.
    const admin = { ...phone, "X-Real-IP": "198.51.100.7" };
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: admin, body: JSON.stringify({ email: `${user}_admin@example.com`, password }) });
    assert.equal(login.status, 200);
    await fetch(`${base}/api/regions`, { method: "POST", headers: { ...admin, cookie: login.headers.get("set-cookie").split(";")[0] }, body: JSON.stringify({ name: "X", country: "X", code: "1" }) });
    assert.equal((await until((item) => /^Region code/.test(item.message)))[0].ip, "198.51.100.7");
    const failed = await fetch(`${base}/api/auth/login`, { method: "POST", headers: admin, body: JSON.stringify({ email: `${user}@example.com`, password: "wrong" }) });
    assert.equal(failed.status, 401);
    assert.equal((await until((item) => item.action === "auth.login.failed"))[0].network, "RU · Rostelecom");

    for (const item of loki.lines) {
      if (!["owner", "admin"].includes(item.actor?.role)) assert.doesNotMatch(item.raw, /203\.0\.113\.5|198\.51\.100\.7/);
      assert.doesNotMatch(item.raw, /TrackNothing-test-agent/);
    }
  } finally { server.kill("SIGTERM"); loki.close(); await pool.end(); }
});

test("upgrade: OpenVPN session keys lose the client's address, one row per session", { skip: !database, timeout: 60000 }, async () => {
  const env = { ...process.env, VEILBIRD_DATABASE_URL: database, VEILBIRD_MASTER_KEY: Buffer.alloc(32, 9).toString("base64") };
  const migrate = () => execFileSync(process.execPath, ["scripts/migrate.mjs"], { env, stdio: "pipe" });
  migrate();
  const pool = new pg.Pool({ connectionString: database }), node = `session_${Date.now()}`, stamp = new Date().toISOString();
  try {
    await pool.query(`INSERT INTO nodes(id,name,place,ip,ssh_user,credential_type,credential_ciphertext,credential_iv,credential_tag,created_at,updated_at) VALUES($1,'Sessions','Test','192.0.2.9','root','password','','','',$2,$2)`, [node, stamp]);
    for (const [key, bytes, at] of [["1766900000:7:203.0.113.7:51234", 100, "2026-12-28T01:00:00Z"], ["1766900000:7:198.51.100.9:40000", 900, "2026-12-28T02:00:00Z"], ["1766900000:8:[2001:db8::1]:1194", 5, "2026-12-28T01:00:00Z"]]) {
      await pool.query("INSERT INTO traffic_counters(node_id,protocol,identity_key,session_key,observed_rx_bytes,observed_tx_bytes,connected,counter_epoch,observed_at) VALUES($1,'openvpn','cred',$2,$3,0,1,'boot',$4)", [node, key, bytes, at]);
    }
    await pool.query("DELETE FROM schema_migrations WHERE id='016-openvpn-session-address'");
    migrate();
    const rows = (await pool.query("SELECT session_key,observed_rx_bytes::int AS bytes FROM traffic_counters WHERE node_id=$1 ORDER BY session_key", [node])).rows;
    assert.deepEqual(rows, [{ session_key: "1766900000:7", bytes: 900 }, { session_key: "1766900000:8", bytes: 5 }]);
  } finally { await pool.query("DELETE FROM nodes WHERE id=$1", [node]); await pool.end(); }
});
