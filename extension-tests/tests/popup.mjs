// The toolbar popup: every state, pairing, filling, copying, the autofill switch.

import assert from "node:assert/strict";
import { test } from "../lib/registry.mjs";
import { chips, waitChips, sleep, until, shot, toastText, SITE, OTHER_SITE } from "../lib/harness.mjs";

const visible = (popup, sel) => popup.waitForSelector(sel + ":not([hidden])", { state: "visible", timeout: 5000 });
const text = (popup, sel) => popup.textContent(sel);
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

test("popup: shows this site's logins and fills the page", async ({ b, app }) => {
  app.state.entries.push({ id: "e2", title: "A very long entry title that should be cut off instead of pushing the layout around", username: "an-extremely-long-username-that-goes-on-and-on@a-long-subdomain.example.com", password: "p2", url: SITE, notes: "", folder: "" });
  const page = await b.open("/login-plain.html");
  const popup = await b.popup(page);
  await visible(popup, "#view-matches");
  assert.equal(await text(popup, "#status-pill"), "Connected");
  assert.equal(await text(popup, "#matches-title"), "Logins for localhost");
  assert.equal(await popup.locator(".match-row").count(), 2);
  const overflow = await popup.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  assert.equal(overflow, false, "long titles and usernames are cut with an ellipsis, not scrolled sideways");
  await popup.setViewportSize({ width: 340, height: 420 });
  await shot(popup, "after-popup-matches");

  await popup.locator(".match-fill").last().click(); // "Fixture" sorts after "A very long…"
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "the page to be filled from the popup" });
  assert.equal(await page.inputValue("#user"), "me@example.com");
  await until(() => popup.isClosed(), { what: "the popup to close after filling" });
});

test("popup: filling a tab that has no live content script injects one (tab opened before install/update)", async ({ b }) => {
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  // Simulate the orphaned state: kill the running content script the way an extension update does.
  await b.asContentScript(page, "window.__keyingStop && window.__keyingStop()");
  await until(async () => (await chips(page)).length === 0, { what: "the old script to shut down" });
  const popup = await b.popup(page);
  await visible(popup, "#view-matches");
  await popup.locator(".match-fill").first().click();
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "the page to be filled after re-injection" });
  await waitChips(page, 2);
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-keying-ui]").length), 1, "exactly one Keying UI on the page afterwards");
});

test("popup: a page with nothing to fill says so and offers copying instead", async ({ b, app }) => {
  app.state.entries[0].totpSecret = TOTP_SECRET;
  const page = await b.open("/index.html");
  const popup = await b.popup(page);
  await visible(popup, "#view-matches");
  await b.ctx.grantPermissions(["clipboard-read", "clipboard-write"]);
  await popup.locator(".match-fill").first().click();
  await visible(popup, "#notice");
  assert.match(await text(popup, "#notice"), /No login fields/);
  assert.equal(popup.isClosed(), false, "the popup stays open with the message — no alert box");

  await popup.click('button[aria-label="Copy password"]');
  await until(async () => /Password copied/.test(await text(popup, "#notice")), { what: "the copied notice" });
  assert.equal(await popup.evaluate(() => navigator.clipboard.readText()), "hunter2-Correct");
  await popup.click('button[aria-label="Copy 2FA code"]');
  await until(async () => /2FA code copied/.test(await text(popup, "#notice")), { what: "the 2FA notice" });
  assert.match(await popup.evaluate(() => navigator.clipboard.readText()), /^\d{6}$/);
  await popup.setViewportSize({ width: 340, height: 300 });
  await shot(popup, "after-popup-copy");
});

test("popup: pairing — wrong code, tries left, then success, all without leaving the popup", async ({ b, app }) => {
  await b.unpair();
  const page = await b.open("/login-plain.html");
  const popup = await b.popup(page);
  await visible(popup, "#btn-pair");
  assert.equal(await text(popup, "#status-pill"), "Setup");
  await popup.setViewportSize({ width: 340, height: 260 });
  await shot(popup, "after-popup-unpaired");
  await popup.click("#btn-pair");
  await visible(popup, "#view-pair");
  const prompt = app.state.events.filter((e) => e.channel === "bridge:pairing-prompt").pop();
  assert.ok(prompt, "the app shows its pairing prompt");
  const code = prompt.args[0].code;
  assert.match(code, /^\d{6}$/);

  await popup.fill("#code", "12ab34"); // letters are dropped
  assert.equal(await popup.inputValue("#code"), "1234");
  const wrong = code === "000000" ? "111111" : "000000";
  await popup.fill("#code", wrong); // six digits submit by themselves
  await visible(popup, "#pair-err");
  assert.match(await text(popup, "#pair-err"), /Wrong code\. 4 tries left\./);
  await shot(popup, "after-popup-pair-error");

  await popup.fill("#code", code);
  await visible(popup, "#view-matches");
  assert.equal(await text(popup, "#status-pill"), "Connected");
  assert.equal(await popup.locator(".match-row").count(), 1);
  await waitChips(page, 2, { timeout: 4000 }); // the open page picks the pairing up without a reload
});

test("popup: an expired pairing code is explained and a fresh one is requested", async ({ b, app }) => {
  await b.unpair();
  const popup = await b.popup();
  await visible(popup, "#btn-pair");
  await popup.click("#btn-pair");
  await visible(popup, "#view-pair");
  const first = app.state.events.filter((e) => e.channel === "bridge:pairing-prompt").pop().args[0].code;
  // The user dismissed the prompt in the app (or it timed out).
  const { cancelPendingPairing } = await import("node:module").then((m) => m.createRequire(import.meta.url)(app.state.userData + "/bridge.js"));
  cancelPendingPairing();
  await popup.fill("#code", first);
  await visible(popup, "#pair-err");
  assert.match(await text(popup, "#pair-err"), /expired.*new one/i);
  const fresh = app.state.events.filter((e) => e.channel === "bridge:pairing-prompt").pop().args[0].code;
  await popup.fill("#code", fresh);
  await visible(popup, "#view-matches");
});

test("popup: 'app not running' and 'locked' move on by themselves", async ({ b, app }) => {
  await app.stop();
  const popup = await b.popup();
  await visible(popup, "#view-status");
  assert.equal(await text(popup, "#status-pill"), "Offline");
  assert.match(await text(popup, "#status-title"), /isn't running|needs the Mac app/);
  await popup.setViewportSize({ width: 340, height: 300 });
  await shot(popup, "after-popup-offline");

  app.state.unlocked = false;
  await app.start();
  await until(async () => (await text(popup, "#status-pill")) === "Locked", { what: "the popup to notice the app started", timeout: 5000 });
  assert.match(await text(popup, "#status-title"), /locked/i);
  await shot(popup, "after-popup-locked");

  app.state.unlocked = true;
  await until(async () => (await text(popup, "#status-pill")) === "Connected", { what: "the popup to notice the unlock", timeout: 5000 });
  await visible(popup, "#view-matches");
});

test("popup: the autofill switch reports failure and goes back instead of lying", async ({ b, app }) => {
  const page = await b.open("/login-plain.html");
  const popup = await b.popup(page);
  await visible(popup, "#view-matches");
  assert.equal(await popup.isChecked("#pause-toggle"), true);

  app.state.failSettings = true;
  const realError = console.error;
  console.error = () => {}; // the app logs the failure we are causing on purpose
  await popup.click(".switch");
  await visible(popup, "#notice");
  console.error = realError;
  assert.equal(await popup.isChecked("#pause-toggle"), true, "the switch returns to where the app really is");
  assert.match(await text(popup, "#prefs-state"), /On for all sites/);

  app.state.failSettings = false;
  await popup.click(".switch");
  await until(async () => /Paused/.test(await text(popup, "#prefs-state")), { what: "the paused state" });
  assert.equal(app.state.settings.autofillDisabled, true);
  // Keyboard: the switch is reachable and operable.
  await popup.focus("#pause-toggle");
  await popup.keyboard.press("Space");
  await until(async () => /On for all sites/.test(await text(popup, "#prefs-state")), { what: "Space to flip the switch back" });
});

test("popup: pages Keying can't work on get a plain explanation", async ({ b }) => {
  const popup = await b.popup(); // no web page behind it
  await visible(popup, "#view-matches");
  assert.match(await text(popup, "#no-matches"), /Open a website/);
  const other = await b.open(OTHER_SITE + "/login-plain.html");
  const popup2 = await b.popup(other);
  await visible(popup2, "#view-matches");
  assert.match(await text(popup2, "#no-matches"), /No logins saved for this site/);
});

test("popup: everything is reachable by keyboard with a visible focus ring", async ({ b }) => {
  const page = await b.open("/login-plain.html");
  const popup = await b.popup(page);
  await visible(popup, "#view-matches");
  const stops = [];
  for (let i = 0; i < 6; i++) {
    await popup.keyboard.press("Tab");
    stops.push(await popup.evaluate(() => {
      const a = document.activeElement;
      const cs = getComputedStyle(a.matches("#pause-toggle") ? a.nextElementSibling : a);
      return { what: a.id || a.getAttribute("aria-label") || a.className, body: a === document.body, ring: cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2 };
    }));
  }
  const real = stops.filter((s) => !s.body); // focus leaves the document once per lap
  const names = stops.map((s) => s.what);
  for (const want of ["pause-toggle", "match-fill", "Copy password", "btn-unpair"]) assert.ok(names.includes(want), `Tab should reach ${want} (got ${names.join(", ")})`);
  assert.ok(real.every((s) => s.ring), "every stop shows a focus outline: " + JSON.stringify(real));
});
