import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";
import test from "node:test";
import { mailText, smtpSink } from "./fixtures/smtp-sink.mjs";

test("Contact and approval: users can reach the administrator, and an applicant hears about the approval", { skip: !process.env.VEILBIRD_TEST_DATABASE_URL }, async () => {
  // Its own database: other test files change the sites and the mail settings while this one runs.
  const databaseUrl = new URL(process.env.VEILBIRD_TEST_DATABASE_URL);
  const main = new pg.Client({ connectionString: databaseUrl.href });
  await main.connect();
  await main.query("DROP DATABASE IF EXISTS veilbird_contact WITH (FORCE)");
  await main.query("CREATE DATABASE veilbird_contact");
  await main.end();
  databaseUrl.pathname = "/veilbird_contact";
  const base = "http://127.0.0.1:3195", json = { "Content-Type": "application/json" };
  const env = { ...process.env, NODE_ENV: "production", VEILBIRD_DATABASE_URL: databaseUrl.href, VEILBIRD_MASTER_KEY: Buffer.alloc(32, 9).toString("base64"),
    VEILBIRD_ADMIN_EMAIL: "owner@example.com", VEILBIRD_ADMIN_PASSWORD: "test-password-123", VEILBIRD_PUBLIC_ORIGIN: "https://app.example.com",
    VEILBIRD_PORTAL_DOMAIN: "app.example.com", VEILBIRD_ADMIN_DOMAIN: "console.example.com", VEILBIRD_API_DOMAIN: "api.example.com" };
  const sink = await smtpSink();
  await promisify(execFile)(process.execPath, ["scripts/migrate.mjs"], { env });
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "3195"], { env, stdio: "ignore" });
  const pool = new pg.Pool({ connectionString: databaseUrl.href });
  try {
    for (let attempt = 0; attempt < 100 && !await fetch(base + "/api/health").then((r) => r.ok).catch(() => false); attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
    const send = (method, path, body, headers = json) => fetch(base + path, { method, headers, body: JSON.stringify(body) });
    const admin = { ...json, Cookie: (await send("POST", "/api/auth/login", { email: "owner@example.com", password: "test-password-123" })).headers.get("set-cookie").split(";")[0] };
    const contactUrls = () => Promise.all(["/api/v1/site", "/api/v1/client-releases/latest?platform=android"].map((path) => fetch(base + path, { headers: { "X-Forwarded-Host": "api.example.com" } }).then((r) => r.json()).then((body) => body.contactUrl)));
    const register = async (name) => {
      const email = `${name}@example.com`;
      const answer = await (await send("POST", "/api/v1/auth/register", { email, displayName: name, password: "first-password-1" })).json();
      return { email, mail: answer.mail, id: (await pool.query("SELECT id FROM users WHERE email=$1", [email])).rows[0].id };
    };
    const setStatus = async (id, status) => (await send("POST", `/api/v1/admin/users/${id}/status`, { status }, admin)).json();

    // Nothing set up yet: no link anywhere, and the administrator learns that nobody told the applicant.
    assert.deepEqual(await contactUrls(), ["", ""]);
    const first = await register("first");
    assert.equal(first.mail, false);
    assert.equal((await setStatus(first.id, "active")).mailed, false);

    // The contact is an email address, a Telegram name with its @ or an https link. Anything else is refused: a name
    // without the @ may be a WeChat ID, and on Telegram it would lead to a stranger.
    const { sites: [site] } = await (await fetch(base + "/api/v1/admin/sites", { headers: admin })).json();
    const save = (contact) => send("PUT", `/api/v1/admin/sites/${site.id}`, { ...site, contact }, admin);
    for (const contact of ["wechat_name", "t.me/owner_name", "http://example.com", "javascript:alert(1)", "@me", "a b@example.com", "me@example.com?bcc=other@example.com"]) {
      const refused = await save(contact);
      assert.equal(refused.status, 400, contact);
      assert.match((await refused.json()).error, /Contact must be/);
    }
    for (const [contact, url] of [["@owner_name", "https://t.me/owner_name"], ["https://t.me/owner_name", "https://t.me/owner_name"], [" admin@example.com ", "mailto:admin@example.com"]]) {
      assert.equal((await save(contact)).status, 200, contact);
      assert.deepEqual(await contactUrls(), [url, url]);
    }

    // With mail set up the applicant is told to wait for it, and gets it once the account is approved.
    assert.equal((await send("PUT", "/api/v1/admin/mail-settings", { provider: "smtp", host: "127.0.0.1", port: sink.port, username: "no-reply@example.com", fromName: "TrackNothing", password: "smtp-secret" }, admin)).status, 200);
    const second = await register("second");
    assert.equal(second.mail, true);
    const waiting = await send("POST", "/api/v1/auth/web-login", { email: second.email, password: "first-password-1" });
    assert.equal(waiting.status, 403);
    assert.equal((await waiting.json()).mail, true);
    assert.equal((await setStatus(second.id, "active")).mailed, true);
    for (let attempt = 0; attempt < 50 && !sink.messages.length; attempt++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(sink.messages.length, 1);
    assert.match(sink.messages[0], new RegExp(`To: ${second.email}`));
    const text = mailText(sink.messages[0]);
    for (const expected of ["已通过审核", "is approved", "одобрен", ": admin@example.com", "https://app.example.com"]) assert.ok(text.includes(expected), `${expected} in\n${text}`);

    // Only an approval is news: a declined request and an account that is switched off and on again send nothing.
    const third = await register("third");
    assert.equal((await setStatus(third.id, "rejected")).mailed, undefined);
    assert.equal((await setStatus(second.id, "suspended")).mailed, undefined);
    assert.equal((await setStatus(second.id, "active")).mailed, undefined);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(sink.messages.length, 1);
  } finally {
    server.kill(); await pool.end(); sink.server.close();
  }
});
