// What a web page, a compromised page-side script, or another program on the
// machine can and can't get out of Keying.

import assert from "node:assert/strict";
import http from "node:http";
import { test } from "../lib/registry.mjs";
import { chips, waitChips, chipFor, clickAt, box, menu, banner, sleep, until, ui, SITE, OTHER_SITE } from "../lib/harness.mjs";

const BRIDGE = "http://127.0.0.1:17321";

// Raw request so headers browsers won't let scripts set (Host, Origin) can be forged.
function raw(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: 17321, path, method, headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => {
        let json = {};
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, json });
      });
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}
const token = (b) => b.inWorker(() => getToken());
const authed = async (b, path, opts = {}) => raw(path, { ...opts, headers: { Authorization: "Bearer " + (await token(b)), ...(opts.headers || {}) } });

test("security: a page-side script can't fetch another site's password through the extension", async ({ b }) => {
  const page = await b.open(OTHER_SITE + "/login-plain.html"); // 127.0.0.1 — the saved login is for localhost
  await sleep(500);
  const ask = (msg) => b.asContentScript(page, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);

  let r = await ask({ type: "credentials", id: "e1" });
  assert.equal(r.ok, false, "credentials for an entry of another site are refused");
  assert.equal(r.credentials, undefined);
  r = await ask({ type: "credentials", id: "e1", domain: "localhost" });
  assert.equal(r.ok, false, "naming the other site in the message doesn't help");
  r = await ask({ type: "totp", id: "e1", domain: "localhost" });
  assert.equal(r.ok, false);
  r = await ask({ type: "query", domain: "localhost" });
  assert.deepEqual(r.matches, [], "listing is for the sender's own site only");
  r = await ask({ type: "update-login", id: "e1", domain: "localhost", password: "pwned" });
  assert.equal(r.ok, false, "another site's entry can't be overwritten");

  for (const type of ["pair-start", "unpair", "set-prefs", "has-token", "get-prefs"]) {
    r = await ask({ type, patch: { autofillDisabled: true } });
    assert.equal(r.ok, false, `"${type}" is for the popup only`);
  }
  assert.ok(await token(b), "still paired");

  // On the right site the same request works — the check is about the site, not a blanket block.
  const own = await b.open("/login-plain.html");
  await sleep(500);
  r = await b.asContentScript(own, `chrome.runtime.sendMessage({ type: "credentials", id: "e1" })`);
  assert.equal(r.ok, true);
  assert.equal(r.credentials.password, "hunter2-Correct");
});

test("security: a login waiting to be saved can't be read from another site", async ({ b }) => {
  const page = await b.open("/spa-login.html?fail");
  await page.fill("#user", "me@example.com");
  await page.fill("#pw", "a-typed-secret");
  await page.click("#submit");
  await until(async () => Object.keys(await b.session()).some((k) => k.startsWith("pending")), { what: "the pending login to be stored" });

  const other = await b.open(OTHER_SITE + "/index.html");
  const ask = (msg) => b.asContentScript(other, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
  let r = await ask({ type: "session-get", name: "pending" });
  assert.equal(r.value, null, "another site's content script sees nothing");
  r = await ask({ type: "session-get", name: "pending:localhost" });
  assert.equal(r.ok, false, "and can't name another site's slot");
  const direct = await b.asContentScript(other, `(async () => { try { return Object.keys(await chrome.storage.session.get(null)).length; } catch (e) { return "denied"; } })()`);
  assert.equal(direct, "denied", "session storage is not opened up to content scripts");
  const local = await b.asContentScript(other, `(async () => { try { return JSON.stringify(await chrome.storage.local.get(null)); } catch (e) { return "denied"; } })()`);
  assert.equal(local, "denied", "the pairing token can't be read from inside a web page either");
});

test("security: scripted clicks and keys from the page can't trigger a fill", async ({ b }) => {
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  await sleep(300);
  const chip = await chipFor(page, "#pw");
  await page.evaluate(({ x, y }) => {
    const host = document.querySelector("[data-keying-ui]");
    host.click();
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      host.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true, cancelable: true, clientX: x, clientY: y, detail: 1 }));
    }
    const pw = document.getElementById("pw");
    pw.focus();
    pw.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, cancelable: true }));
    pw.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  }, { x: chip.cx, y: chip.cy });
  await sleep(700);
  assert.equal(await page.inputValue("#pw"), "", "only a real user action fills a password");
  assert.equal(await page.inputValue("#user"), "");
  assert.equal(await menu(page), null);
});

test("security: usernames in the dropdown are not readable by the page", async ({ b, app }) => {
  app.state.entries.push({ id: "e2", title: "Private title", username: "secret-user@example.com", password: "x", url: SITE, notes: "", folder: "" });
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  await page.focus("#user");
  await page.keyboard.press("Alt+ArrowDown");
  await until(() => menu(page), { what: "the dropdown" });
  const leaked = await page.evaluate(() => {
    const html = document.documentElement.outerHTML + document.documentElement.innerText;
    return ["secret-user@example.com", "Private title", "me@example.com", "hunter2"].filter((s) => html.includes(s));
  });
  assert.deepEqual(leaked, [], "nothing from the vault is in the page's DOM before the user picks a login");
});

test("security: web pages can't talk to the app directly", async ({ b }) => {
  // What a script on any website would try.
  const page = await b.open("/index.html");
  const fromPage = await page.evaluate(async (url) => {
    const out = {};
    for (const [name, init] of [["simple", {}], ["post", { method: "POST", body: "{}" }], ["json", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }]]) {
      try { const r = await fetch(url + "/status", init); out[name] = "readable:" + r.status; } catch { out[name] = "blocked"; }
    }
    try { const r = await fetch(url + "/pair/start", { method: "POST", mode: "no-cors", body: JSON.stringify({ client: "evil" }) }); out.pair = "sent:" + r.type; } catch { out.pair = "blocked"; }
    return out;
  }, BRIDGE);
  assert.deepEqual({ simple: fromPage.simple, post: fromPage.post, json: fromPage.json }, { simple: "blocked", post: "blocked", json: "blocked" }, "responses are not readable from a web page");

  let r = await raw("/status", { headers: { Origin: "https://evil.example" } });
  assert.equal(r.status, 403, "a request carrying a website's Origin is refused outright");
  assert.equal(r.headers["access-control-allow-origin"], undefined);
  r = await raw("/pair/start", { method: "POST", headers: { Origin: "https://evil.example" }, body: { client: "evil" } });
  assert.equal(r.status, 403, "so a website can't pop up pairing prompts in the app");
  r = await raw("/status", { headers: { Host: "evil.example:17321" } });
  assert.equal(r.status, 403, "DNS-rebinding: a foreign Host header is refused");
  r = await raw("/status", { headers: { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" } });
  assert.equal(r.status, 200, "browser extensions are let through (and then need a pairing token)");
  assert.equal(r.headers["access-control-allow-origin"], "chrome-extension://abcdefghijklmnopabcdefghijklmnop");
  r = await raw("/query?domain=localhost", { headers: { Authorization: "Bearer nope" } });
  assert.equal(r.status, 401);
});

test("security: the pairing code can't be guessed by brute force", async ({ b, app }) => {
  const { code } = app.startPairingFromApp("Attacker");
  const wrong = code === "000000" ? "111111" : "000000";
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const r = await raw("/pair/verify", { method: "POST", body: { code: wrong, client: "x" } });
    seen.push(r.status + ":" + (r.json.error || ""));
  }
  assert.deepEqual(seen.slice(0, 4), Array(4).fill("401:invalid-code"));
  assert.equal(seen[4], "429:too-many-attempts", "the fifth wrong guess cancels the pairing");
  const r = await raw("/pair/verify", { method: "POST", body: { code, client: "x" } });
  assert.notEqual(r.status, 200, "after that even the right code is dead");
  assert.equal(r.json.token, undefined);
  assert.ok(app.state.events.some((e) => e.channel === "bridge:pairing-cancelled"), "the app closes its pairing prompt");
});

test("security: asking for a new code doesn't buy more guesses", async ({ b, app }) => {
  // What a local program would do: fresh code, four guesses, repeat.
  let guesses = 0;
  let locked = null;
  for (let round = 0; round < 10 && !locked; round++) {
    const start = await raw("/pair/start", { method: "POST", body: { client: "x" } });
    if (start.status === 429) { locked = start; break; }
    for (let i = 0; i < 4; i++) {
      const r = await raw("/pair/verify", { method: "POST", body: { code: "000000", client: "x" } });
      if (r.status === 429) { locked = r; break; }
      if (r.status === 401) guesses++;
    }
  }
  assert.ok(locked, "pairing from a browser is refused after repeated wrong codes");
  assert.ok(guesses <= 15, `at most 15 wrong guesses get through in the window (saw ${guesses})`);
  assert.equal(locked.json.error, "too-many-attempts");
  assert.ok(locked.json.retryAfterMs > 0);
  const again = await raw("/pair/start", { method: "POST", body: { client: "x" } });
  assert.equal(again.status, 429, "and no new code is issued while it lasts");

  // The popup explains it instead of showing a code box that can't work.
  await b.unpair();
  const popup = await b.popup();
  await popup.waitForSelector("#btn-pair:not([hidden])");
  await popup.click("#btn-pair");
  await popup.waitForSelector("#status-err:not([hidden])");
  assert.match(await popup.textContent("#status-err"), /Too many wrong codes/);

  // The person at the Mac can always pair: a code created in the app works at once.
  const { code } = app.startPairingFromApp("Me");
  const ok = await raw("/pair/verify", { method: "POST", body: { code, client: "Me" } });
  assert.equal(ok.status, 200);
});

test("security: on this machine, a login saved for one port isn't offered on another", async ({ b, app }) => {
  app.state.entries.push(
    { id: "d1", title: "Dev app A", username: "a", password: "dev-a", url: "http://localhost:3000", notes: "", folder: "" },
    { id: "d2", title: "Any port", username: "b", password: "dev-b", url: "localhost", notes: "", folder: "" },
    { id: "ip", title: "Router", username: "admin", password: "router", url: "http://192.168.1.1", notes: "", folder: "" }
  );
  const ids = async (qs) => (await authed(b, "/query?" + qs)).json.matches.map((m) => m.id).sort();
  assert.deepEqual(await ids("domain=localhost&port=3000"), ["d1", "d2"]);
  assert.deepEqual(await ids("domain=localhost&port=8080"), ["d2"], "another dev server doesn't see port 3000's login");
  assert.deepEqual(await ids("domain=localhost&port=8931"), ["d2", "e1"]);
  assert.deepEqual(await ids("domain=localhost"), ["d1", "d2", "e1"], "an older extension that sends no port keeps the old behaviour");
  let r = await authed(b, "/credentials?id=d1&domain=localhost&port=8080");
  assert.equal(r.status, 403);
  r = await authed(b, "/credentials?id=d1&domain=localhost&port=3000");
  assert.equal(r.status, 200);
  assert.deepEqual(await ids("domain=192.168.1.1"), ["ip"]);
  assert.deepEqual(await ids("domain=1.192.168.1.1"), [], "IP addresses match exactly, never as a 'parent domain'");
  assert.deepEqual(await ids("domain=foo.app.github.dev"), []);
  r = await raw("//");
  assert.equal(r.status, 404, "a malformed path is a 404, not a server error");
});

test("security: the app scopes secrets to the site that asks", async ({ b, app }) => {
  app.state.entries.push(
    { id: "g1", title: "Pages", username: "u", password: "gh-secret", url: "https://alice.github.io/", notes: "", folder: "" },
    { id: "s1", title: "Shop", username: "u", password: "shop-secret", url: "https://example.com/login", notes: "", folder: "" },
    { id: "n1", title: "No URL", username: "u", password: "nourl-secret", url: "", notes: "", folder: "" }
  );
  const ids = async (domain) => (await authed(b, "/query?domain=" + domain)).json.matches.map((m) => m.id);
  assert.deepEqual(await ids("alice.github.io"), ["g1"]);
  assert.deepEqual(await ids("bob.github.io"), [], "sites on shared hosting don't see each other's logins");
  assert.deepEqual(await ids("github.io"), []);
  assert.deepEqual(await ids("login.example.com"), ["s1"], "subdomains of the saved site match");
  assert.deepEqual(await ids("notexample.com"), []);
  assert.deepEqual(await ids("example.com.evil.net"), []);
  assert.deepEqual(await ids("com"), []);

  let r = await authed(b, "/credentials?id=s1&domain=evil.net");
  assert.equal(r.status, 403);
  assert.equal(r.json.credentials, undefined);
  r = await authed(b, "/credentials?id=n1&domain=evil.net");
  assert.equal(r.status, 403, "an entry with no URL belongs to no site");
  r = await authed(b, "/credentials?id=s1&domain=www.example.com");
  assert.equal(r.status, 200);
  assert.equal(r.json.credentials.password, "shop-secret");

  r = await authed(b, "/update", { method: "POST", body: { id: "s1", domain: "evil.net", password: "pwned" } });
  assert.equal(r.status, 403);
  r = await authed(b, "/update", { method: "POST", body: { id: "s1", domain: "example.com", username: "someone-else" } });
  assert.equal(r.status, 409, "an existing username can't be replaced from the browser");
  assert.equal(app.state.entries.find((e) => e.id === "s1").password, "shop-secret");
  r = await authed(b, "/lookup", { method: "POST", body: { domain: "evil.net", username: "u", password: "shop-secret" } });
  assert.equal(r.json.status, "new", "lookup can't be used to test passwords of other sites");

  // Entries the user excluded from autofill are off limits to the browser altogether.
  app.state.entries.find((e) => e.id === "s1").autofillDisabled = true;
  r = await authed(b, "/lookup", { method: "POST", body: { domain: "example.com", username: "u", password: "a-new-one" } });
  assert.deepEqual(r.json, { ok: true, status: "excluded" }, "no title, no id, no offer to update");
  r = await authed(b, "/update", { method: "POST", body: { id: "s1", domain: "example.com", password: "a-new-one" } });
  assert.equal(r.status, 403);
  assert.equal(app.state.entries.find((e) => e.id === "s1").password, "shop-secret");
});

test("security: unpairing from the browser also revokes the token in the app", async ({ b, app }) => {
  const old = await token(b);
  assert.equal((await app.listPairedClients()).length, 1);
  const popup = await b.popup();
  await popup.waitForSelector("#view-matches:not([hidden])");
  await popup.click("#btn-unpair");
  await popup.click("#btn-unpair-yes");
  await popup.waitForSelector("#btn-pair:not([hidden])");
  assert.equal((await app.listPairedClients()).length, 0, "the app forgets this browser");
  const r = await raw("/query?domain=localhost", { headers: { Authorization: "Bearer " + old } });
  assert.equal(r.status, 401, "the old token no longer works");
});
