import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("Portal i18n: system language, persistence, auth, subscription import, single-node configs and mobile", { skip: !process.env.VEILBIRD_TEST_PLAYWRIGHT }, async () => {
  const { chromium } = await import(process.env.VEILBIRD_TEST_PLAYWRIGHT);
  const port = 3394, base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ["frontend-server.mjs"], { env: { ...process.env, STATIC_DIR: path.resolve("dist/portal-web"), PORT: String(port) }, stdio: "ignore" });
  let browser;
  try {
    for (let attempt = 0; attempt < 60; attempt++) {
      if (await fetch(`${base}/health`).then((r) => r.ok).catch(() => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    browser = await chromium.launch({ headless: true, ...(process.env.VEILBIRD_TEST_BROWSER ? { executablePath: process.env.VEILBIRD_TEST_BROWSER } : {}) });
    const context = await browser.newContext({ locale: "ru-RU", viewport: { width: 1440, height: 1000 } });
    context.setDefaultTimeout(10000);
    const page = await context.newPage(), errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    let signedIn = false, badLogin = true, firstRun = false, subscription = null, created, profileCreated;
    const now = new Date().toISOString();
    const user = { id: "user", displayName: "Test User", email: "test@example.com", status: "active", role: "user" };
    const credential = { id: "sub-credential", name: "Personal", protocol: "wireguard", subscriptionId: "sub", status: "active", state: "online", userDisabled: false, adminDisabled: false, accountStatus: "active", online: true, connectionCount: 1, syncStatus: "applied", totalBytes: 2048, uploadBytes: 1024, downloadBytes: 1024, createdAt: now, expiresAt: "2027-10-06T12:00:00Z", lastActivityAt: now };
    await page.route("**/api/**", async (route) => {
      const url = new URL(route.request().url()), pathname = url.pathname, method = route.request().method();
      let status = 200, body = {};
      if (pathname === "/api/v1/auth/me") { if (signedIn) body = { user }; else { status = 401; body = { error: "Authentication required" }; } }
      else if (pathname === "/api/v1/auth/web-login") { if (badLogin) { status = 401; body = { error: "Invalid email or password" }; } else { signedIn = true; body = { user }; } }
      else if (pathname === "/api/v1/auth/register") { status = 202; body = { status: "received" }; }
      else if (pathname === "/api/v1/availability") body = { regions: [{ id: "sg", name: "Singapore", code: "SG", country: "Singapore", protocols: ["wireguard", "vless", "openvpn"], status: "available" }], nodes: [{ id: "node", name: "Node 1", regionId: "sg", regionName: "Singapore", protocols: ["wireguard", "vless", "openvpn"] }] };
      else if (pathname === "/api/v1/credentials") {
        if (method === "POST") created = route.request().postDataJSON();
        // "sub-credential" is an earlier subscription (not the account's), "single" a single-node config.
        body = method === "POST" ? { credential: { ...credential, id: "single", subscriptionId: null } } : { credentials: firstRun ? [] : [credential, { ...credential, id: "single", name: "Office", subscriptionId: null }] };
      }
      else if (pathname === "/api/v1/profiles") {
        if (method === "POST") profileCreated = route.request().postDataJSON();
        const profile = { id: "profile", credentialId: "single", protocol: "wireguard", status: "active", regionCode: "SG", regionName: "Singapore", nodeName: "Node 1", issuedAt: now, expiresAt: credential.expiresAt };
        body = method === "POST" ? { profile } : { profiles: [profile] };
      }
      else if (pathname.endsWith("/activate")) body = { profile: { id: "profile", protocol: "wireguard", status: "active" } };
      else if (pathname.endsWith("/download")) { await route.fulfill({ contentType: "text/plain", body: "# Test configuration" }); return; }
      else if (pathname === "/api/v1/account") body = { expiresAt: null, deviceLimit: 3, deviceCount: 2, online: { apps: 1, subscription: 2, total: 3 }, devices: [{ id: "enr", name: "Pixel 8", platform: "android", lastSeenAt: now, connected: true, region: "Singapore" }] };
      else if (pathname === "/api/v1/usage/summary") body = { totals: { totalBytes: 4096, uploadBytes: 2048, downloadBytes: 2048 }, daily: [] };
      else if (pathname === "/api/v1/subscriptions") {
        if (method === "POST") subscription = { id: "account-sub", token: "t".repeat(43), usable: true, lastFetchedAt: now, lastFetchClient: "Hiddify" };
        if (method === "PATCH") { status = 403; body = { error: "登录密码不正确" }; }
        else body = { subscription: firstRun ? null : subscription };
      }
      await route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    });
    // The globe menu lists "System" first, then each language in its own script.
    const languageOrder = ["system", "en", "zh", "ru"];
    const chooseLanguage = async (value) => { await page.locator(".portal-language-trigger").click(); await page.locator(".portal-language-list [role=menuitemradio]").nth(languageOrder.indexOf(value)).click(); };
    const languagePreference = async () => { await page.locator(".portal-language-trigger").click(); const checked = await page.locator(".portal-language-list [role=menuitemradio]").evaluateAll((items) => items.findIndex((item) => item.getAttribute("aria-checked") === "true")); await page.keyboard.press("Escape"); return languageOrder[checked]; };
    // The language picker (now inside the dashboard header) lists each language in its own script.
    const noChinese = async () => assert.doesNotMatch(await page.locator("main").evaluate((main) => { const copy = main.cloneNode(true); copy.querySelectorAll(".portal-language-menu").forEach((node) => node.remove()); document.body.append(copy); const text = copy.innerText; copy.remove(); return text; }), /[\u3400-\u9fff]/u);
    const noOverflow = async () => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.goto(base);
    await page.getByRole("heading", { name: "Вход в TrackNothing" }).waitFor();
    assert.equal(await languagePreference(), "system");
    assert.equal(await page.locator("html").getAttribute("lang"), "ru-RU");
    await noChinese();
    await page.getByLabel("Электронная почта").fill("test@example.com");
    await page.getByLabel("Пароль", { exact: true }).fill("test-password-123");
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    await page.getByText("Неверная почта или пароль", { exact: true }).waitFor();
    await chooseLanguage("en");
    await page.getByText("Invalid email or password", { exact: true }).waitFor();
    await page.reload();
    await page.getByRole("heading", { name: "Sign in to TrackNothing" }).waitFor();
    assert.equal(await languagePreference(), "en");
    await page.getByRole("button", { name: "New here? Request access" }).click();
    await page.getByLabel("Name", { exact: true }).fill("Test User");
    await page.getByLabel("Email", { exact: true }).fill("test@example.com");
    await page.getByLabel("Password", { exact: true }).fill("test-password-123");
    await page.getByRole("button", { name: "Submit request" }).click();
    await page.getByRole("heading", { name: "Awaiting approval" }).waitFor();
    await noChinese();
    await chooseLanguage("zh");
    await page.getByRole("heading", { name: "等待管理员审核" }).waitFor();
    await chooseLanguage("system");
    await page.getByRole("heading", { name: "Ожидание одобрения" }).waitFor();
    await page.getByRole("button", { name: "Назад", exact: true }).click();
    badLogin = false;
    await page.getByLabel("Электронная почта").fill("test@example.com");
    await page.getByLabel("Пароль", { exact: true }).fill("test-password-123");
    await page.getByRole("button", { name: "Войти", exact: true }).click();
    // Home leads with our own app; third-party apps import the account's one subscription beside it.
    await page.getByRole("heading", { name: "Скачайте приложение и войдите", level: 1 }).waitFor();
    await page.getByRole("heading", { name: "Уже пользуетесь другим приложением?", level: 2 }).waitFor();
    await page.getByRole("heading", { name: "Мои устройства", level: 2 }).waitFor();
    await noChinese();
    const apps = page.locator(".import-apps button");
    const localCount = await apps.count();
    assert.ok(localCount > 1 && localCount < 8);
    await page.locator(".home-third > button[aria-expanded=false]").click();
    assert.equal(await apps.count(), 8);
    await page.locator(".home-third > button[aria-expanded=true]").click();
    assert.equal(await apps.count(), localCount);
    assert.equal(subscription, null, "the subscription is made on first use, not on sign-in");
    await page.locator(".import-qr").click();
    await page.getByRole("dialog").getByRole("heading", { name: "Отсканируйте телефоном" }).waitFor();
    assert.match(await page.getByLabel("Ссылка подписки", { exact: true }).inputValue(), /\/api\/subscription\?token=t{43}$/);
    assert.equal(subscription.id, "account-sub");
    await page.getByText("Используется в местах: 2", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Ссылка утекла? Сбросьте её" }).click();
    await page.getByLabel("Пароль аккаунта").fill("incorrect");
    await page.getByRole("button", { name: "Проверить и сбросить" }).click();
    await page.getByText("Неверный пароль аккаунта", { exact: true }).waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Отмена", exact: true }).click();
    await page.getByRole("dialog").getByLabel("Ссылка подписки", { exact: true }).waitFor();
    await noChinese();
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".import-qr").getByText("Импорт на другом устройстве", { exact: true }).waitFor();
    await noOverflow();
    await noChinese();
    await page.locator(".home-manual").click();
    await page.getByRole("heading", { name: "Конфигурации для одного сервера", level: 1 }).waitFor();
    await noChinese();
    await noOverflow();
    await chooseLanguage("en");
    await page.getByLabel("Name (to tell them apart)").fill("My laptop");
    await page.getByRole("button", { name: "Create config", exact: true }).click();
    await page.getByText("Config created. Download or copy it under Your configs below.", { exact: true }).waitFor();
    assert.equal(created.name, "My laptop");
    assert.equal(created.protocol, "wireguard");
    assert.equal(profileCreated.nodeId, "node");
    await page.getByRole("heading", { name: "Earlier subscriptions", level: 2 }).waitFor();
    const office = page.locator(".home-list li").filter({ hasText: "Office" });
    const downloadResponse = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/download"));
    await office.getByRole("button", { name: "Download", exact: true }).click();
    await downloadResponse;
    await noChinese();
    await chooseLanguage("ru");
    await noOverflow();
    await office.getByRole("button", { name: "Другие действия", exact: true }).click();
    await page.getByRole("menuitem", { name: "Удалить", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Отмена", exact: true }).click();
    await noChinese();
    await noOverflow();
    await page.setViewportSize({ width: 320, height: 844 });
    await noOverflow();
    await page.setViewportSize({ width: 390, height: 844 });
    const directory = await mkdtemp(path.join(tmpdir(), "northstar-i18n-ui-"));
    await page.screenshot({ path: path.join(directory, "ru-mobile.png"), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await chooseLanguage("en");
    await page.screenshot({ path: path.join(directory, "en-desktop.png"), fullPage: true });
    await page.evaluate(() => {
      Object.defineProperty(navigator, "languages", { configurable: true, value: ["zh-CN"] });
      window.dispatchEvent(new Event("languagechange"));
    });
    assert.equal(await page.locator("html").getAttribute("lang"), "en-US", "manual preference wins over system changes");
    await chooseLanguage("system");
    await page.getByRole("heading", { name: "单个节点配置", level: 1 }).waitFor();
    // A second same-origin tab updates the stored preference; the first tab follows.
    const secondPage = await context.newPage();
    await secondPage.goto(`${base}/health`);
    await secondPage.evaluate(() => localStorage.setItem("veilbird.portal.language", "ru"));
    await page.getByRole("heading", { name: "Конфигурации для одного сервера", level: 1 }).waitFor();
    await secondPage.close();
    await chooseLanguage("en");
    // Own apps come first: one row per platform, unreleased ones say so; versions behind one disclosure.
    await page.getByRole("button", { name: "Back to home", exact: true }).click();
    await page.getByRole("heading", { name: "Get the app and sign in", level: 1 }).waitFor();
    await page.getByRole("heading", { name: "Already use another app?", level: 2 }).waitFor();
    await page.getByText("Coming soon", { exact: true }).first().waitFor();
    assert.equal(await page.getByText("Coming soon", { exact: true }).count(), 4);
    await page.getByText("In use · Singapore", { exact: true }).waitFor();
    let catalogUnavailable = true;
    await page.route("**/api/v1/client-releases?**", (route) => route.fulfill({
      status: catalogUnavailable ? 503 : 200, contentType: "application/json",
      body: JSON.stringify(catalogUnavailable ? { code: "CLIENT_RELEASES_UNAVAILABLE" } : { releases: [{ platform: "windows", arch: "x64", version: "1.0.0", build: 10, distribution: "direct", url: "https://downloads.example.com/veilbird.exe", sha256: "a".repeat(64), minOs: "Windows 10", publishedAt: "2026-10-01T00:00:00Z" }],
        history: [{ platform: "windows", arch: "x64", version: "0.9.0", build: 9, distribution: "direct", url: "https://downloads.example.com/veilbird-0.9.exe", sha256: "b".repeat(64), minOs: "Windows 10", publishedAt: "2026-09-01T00:00:00Z" }] }),
    }));
    await page.reload();
    await page.getByText("Could not load client releases. Please try again later.", { exact: true }).waitFor();
    catalogUnavailable = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await page.locator(".home-app li").filter({ hasText: "Windows" }).getByRole("link", { name: "Download", exact: true }).waitFor();
    assert.equal(await page.locator(".home-app li").filter({ hasText: "Windows" }).getByRole("link").getAttribute("href"), "/download/windows/x64", "permanent link, so a cached page never serves a stale installer");
    await page.locator("summary").filter({ hasText: "Version details and earlier versions" }).click();
    assert.equal(await page.locator(".home-versions a").nth(1).getAttribute("href"), "https://downloads.example.com/veilbird-0.9.exe", "earlier versions link to their own immutable file");
    await page.setViewportSize({ width: 390, height: 844 });
    await noOverflow();
    await chooseLanguage("ru");
    await page.getByRole("heading", { name: "Мои устройства", level: 2 }).waitFor();
    await noChinese();
    await page.screenshot({ path: path.join(directory, "home-ru-mobile.png"), fullPage: true });
    // A new account: no subscription yet and no configs.
    firstRun = true;
    await page.goto(`${base}/#manual`);
    await page.reload();
    await page.getByRole("heading", { name: "Конфигурации для одного сервера", level: 1 }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "Ваши конфигурации" }).count(), 0);
    await noChinese();
    await noOverflow();
    await chooseLanguage("en");
    await page.getByRole("button", { name: "Back to home", exact: true }).click();
    await page.getByRole("heading", { name: "Get the app and sign in", level: 1 }).waitFor();
    await noChinese();
    assert.deepEqual(errors, []);
    console.log(`Portal i18n screenshots: ${directory}`);
    const blocked = await browser.newContext({ locale: "fr-FR" });
    const blockedPage = await blocked.newPage();
    await blockedPage.addInitScript(() => { Object.defineProperty(window, "localStorage", { get() { throw new Error("Storage blocked"); } }); });
    await blockedPage.route("**/api/**", (route) => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
    await blockedPage.goto(base);
    await blockedPage.getByRole("heading", { name: "Sign in to TrackNothing" }).waitFor();
    await blockedPage.getByRole("button", { name: "Language", exact: true }).click();
    await blockedPage.getByRole("menuitemradio", { name: "Русский" }).click();
    await blockedPage.getByRole("heading", { name: "Вход в TrackNothing" }).waitFor();
  } finally { await browser?.close(); child.kill("SIGTERM"); }
});
