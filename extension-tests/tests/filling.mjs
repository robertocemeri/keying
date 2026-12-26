// Filling logins and codes: mouse, keyboard, the dropdown, 2FA, generated passwords.

import assert from "node:assert/strict";
import { test } from "../lib/registry.mjs";
import { chips, waitChips, waitNoChips, chipFor, clickAt, box, menu, toastText, waitToast, banner, waitBanner, shot, sleep, until, ui, SITE } from "../lib/harness.mjs";

const SECOND = { id: "e2", title: "Fixture (work)", username: "work@example.com", password: "work-pass-2", url: SITE, notes: "", folder: "" };
// RFC 6238 test secret ("12345678901234567890").
const TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

const focused = (page) => page.evaluate(() => document.activeElement && document.activeElement.id);
const waitMenu = (page) => until(() => menu(page), { what: "the dropdown" });
const waitNoMenu = (page) => until(async () => !(await menu(page)), { what: "the dropdown to close" });

test("filling: Alt+Down opens the dropdown from the field, Enter fills, Tab is left alone", async ({ b }) => {
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  await page.focus("#pw");
  await page.keyboard.press("Tab");
  assert.equal(await focused(page), "submit", "Tab from the password goes to the site's next control, not into Keying");

  await page.focus("#user");
  await page.keyboard.press("Alt+ArrowDown");
  const m = await waitMenu(page);
  assert.equal(m.rows.length, 1);
  await page.keyboard.press("Enter");
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "Enter to fill" });
  assert.equal(await page.inputValue("#user"), "me@example.com");
  assert.equal(page.url(), SITE + "/login-plain.html", "Enter in the dropdown doesn't submit the site's form");
});

test("filling: a focused Keying button answers to Enter", async ({ b }) => {
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  const keys = await page.evaluate(() => {
    window.pageKeys = [];
    window.addEventListener("keydown", (e) => window.pageKeys.push(e.key), true);
    document.addEventListener("keydown", (e) => window.pageKeys.push("doc:" + e.key));
  });
  // Put keyboard focus on the button itself, as a screen-reader or switch user would.
  await ui(page, (root) => root.querySelector(".chip:not([data-hidden])").focus());
  await page.keyboard.press("Enter");
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "Enter on the button to fill" });
  const seen = await page.evaluate(() => window.pageKeys.filter((k) => k.startsWith("doc:")));
  assert.deepEqual(seen, [], "keys pressed on Keying's button aren't delivered to the page's own shortcuts");
});

test("filling: with several logins the dropdown is fully usable from the keyboard", async ({ b, app }) => {
  app.state.entries.push({ ...SECOND });
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  await page.evaluate(() => { window.blurs = 0; for (const i of document.querySelectorAll("input")) i.addEventListener("blur", () => window.blurs++); });
  await page.focus("#user");
  await page.keyboard.press("Alt+ArrowDown");
  let m = await waitMenu(page);
  assert.equal(m.rows.length, 2);
  assert.deepEqual(m.rows.map((r) => r.sub), ["me@example.com", "work@example.com"]);
  assert.ok(m.rows[0].active, "the first row is highlighted");
  assert.equal(await focused(page), "user", "focus stays in the field while the dropdown is open");
  assert.equal(await page.evaluate(() => window.blurs), 0, "opening the dropdown doesn't blur the field");
  await shot(page, "after-dropdown");

  await page.keyboard.press("ArrowDown");
  m = await menu(page);
  assert.ok(m.rows[1].active);
  await page.keyboard.press("ArrowDown"); // wraps
  assert.ok((await menu(page)).rows[0].active);
  await page.keyboard.press("ArrowUp"); // wraps back
  assert.ok((await menu(page)).rows[1].active);

  await page.keyboard.press("Escape");
  await waitNoMenu(page);
  assert.equal(await page.inputValue("#pw"), "", "Escape fills nothing");
  assert.equal(await focused(page), "user");

  await page.keyboard.press("Alt+ArrowDown");
  await waitMenu(page);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await until(async () => (await page.inputValue("#pw")) === "work-pass-2", { what: "the second login to be filled" });
  assert.equal(await page.inputValue("#user"), "work@example.com");
  assert.equal(page.url(), SITE + "/login-plain.html", "Enter in the dropdown doesn't submit the site's form");
});

test("filling: the dropdown opens by mouse, closes on outside click, and stays on screen", async ({ b, app }) => {
  for (let i = 0; i < 9; i++) app.state.entries.push({ ...SECOND, id: "x" + i, title: "Account number " + i, username: `user${i}@a-very-long-domain-name-for-testing.example.com` });
  const page = await b.open("/login-plain.html?at=bottom-right");
  await waitChips(page, 2);
  await sleep(300);
  await clickAt(page, await chipFor(page, "#pw"));
  const m = await waitMenu(page);
  assert.equal(m.rows.length, 10);
  assert.ok(m.x >= 0 && m.y >= 0 && m.x + m.w <= 1000 && m.y + m.h <= 700, `the dropdown stays inside the window (${Math.round(m.x)},${Math.round(m.y)} ${Math.round(m.w)}x${Math.round(m.h)})`);
  const pw = await box(page, "#pw");
  assert.ok(m.y + m.h <= pw.y + 1, "near the bottom of the window it opens above the field");
  await shot(page, "after-dropdown-flipped");
  // Scroll the list with the wheel, then pick a row with the mouse.
  await clickAt(page, m.rows[2]);
  await until(async () => (await page.inputValue("#pw")) === "work-pass-2", { what: "a clicked row to fill" });
  assert.match(await page.inputValue("#user"), /^user\d@/);

  await clickAt(page, await chipFor(page, "#pw"));
  await waitMenu(page);
  await page.mouse.click(20, 20);
  await waitNoMenu(page);
});

test("filling: an autofill-excluded entry is not offered; pausing autofill removes the buttons", async ({ b, app }) => {
  app.state.entries.push({ ...SECOND, autofillDisabled: true });
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  await page.focus("#user");
  await page.keyboard.press("Alt+ArrowDown");
  const m = await waitMenu(page);
  assert.deepEqual(m.rows.map((r) => r.sub), ["me@example.com"], "the excluded entry isn't listed");
  await page.keyboard.press("Escape");

  const popup = await b.popup(page);
  await popup.waitForSelector("#view-matches:not([hidden])");
  await popup.click(".switch");
  await waitNoChips(page, { timeout: 4000 });
  await popup.click(".switch");
  await waitChips(page, 2, { timeout: 4000 });
});

test("filling: 2FA code into a single field", async ({ b, app }) => {
  app.state.entries[0].totpSecret = TOTP_SECRET;
  const page = await b.open("/otp-single.html");
  const [chip] = await waitChips(page, 1);
  assert.match(chip.label, /2FA|code/i);
  await clickAt(page, chip);
  await until(async () => /^\d{6}$/.test(await page.inputValue("#otp")), { what: "a 6-digit code" });
  await waitToast(page, /2FA code filled/);
});

test("filling: 2FA code across six one-digit boxes", async ({ b, app }) => {
  app.state.entries[0].totpSecret = TOTP_SECRET;
  const page = await b.open("/otp-boxes.html");
  const list = await waitChips(page, 1);
  assert.equal(list.length, 1, "one button for the whole group, not six");
  await sleep(300);
  await shot(page, "after-otp-boxes");
  await clickAt(page, (await chips(page))[0]);
  await until(async () => /^\d{6}$/.test(await page.evaluate(() => window.code())), { what: "all six boxes filled" });
});

test("filling: no 2FA offer without a 2FA secret, and none on card security codes", async ({ b, app }) => {
  let page = await b.open("/otp-single.html");
  await sleep(900);
  assert.equal((await chips(page)).length, 0, "no code to offer → no button");
  await page.close();

  app.state.entries[0].totpSecret = TOTP_SECRET;
  page = await b.open("/card.html");
  await sleep(900);
  assert.equal((await chips(page)).length, 0, "CVV / card number / ZIP are not login or 2FA fields");
  await page.fill("#cvv", "123");
  await page.click("button.submit");
  await sleep(400);
  assert.deepEqual(Object.keys(await b.session()).filter((k) => k.startsWith("pending")), [], "a card security code is never captured as a password");
});

test("filling: username-first sign-in offers the username, then the password", async ({ b }) => {
  const page = await b.open("/username-first.html");
  await waitChips(page, 1);
  await clickAt(page, await chipFor(page, "#ident"));
  await until(async () => (await page.inputValue("#ident")) === "me@example.com", { what: "the username to be filled" });
  await page.click("#next");
  await waitChips(page, 1);
  await sleep(250);
  await clickAt(page, await chipFor(page, "#pw"));
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "the password to be filled" });
  await page.click("#signin");
  await sleep(1500);
  assert.equal(await banner(page), null, "a login filled by Keying is not offered for saving");
});

test("filling: generate on a sign-up form fills both fields and saves at once", async ({ b, app }) => {
  const page = await b.open(SITE.replace("localhost", "127.0.0.1") + "/signup.html"); // a site with nothing saved
  await page.fill("#user", "new@example.com");
  await waitChips(page, 1);
  await sleep(250);
  assert.equal(await chipFor(page, "#user"), null, "nothing saved for this site → nothing to offer on the email field");
  const chip = await chipFor(page, "#pw");
  assert.match(chip.label, /generate/i);
  await clickAt(page, chip);
  await until(async () => (await page.inputValue("#pw")).length >= 16, { what: "a generated password" });
  const pw = await page.inputValue("#pw");
  assert.equal(await page.inputValue("#pw2"), pw, "the confirm field gets the same password");
  assert.ok(/[a-z]/.test(pw) && /[A-Z]/.test(pw) && /\d/.test(pw), "mixed character classes");
  await waitToast(page, /generated and saved/i);
  const saved = app.state.entries.find((e) => e.password === pw);
  assert.ok(saved, "the generated password is in the vault before the form is even submitted");
  assert.equal(saved.username, "new@example.com");
  assert.equal(saved.url, "http://127.0.0.1:8931");
  assert.match(saved.notes, /generated in the browser/i);
  await shot(page, "after-generate");

  await page.click("#submit");
  await sleep(1800);
  assert.equal(await banner(page), null, "no second 'save?' question for a password that is already saved");
  assert.equal(app.state.entries.filter((e) => e.password === pw).length, 1);
});

test("filling: the vault unlocking after the page loaded brings the buttons without a reload", async ({ b, app }) => {
  app.state.unlocked = false;
  const page = await b.open("/login-plain.html");
  await sleep(1200);
  assert.equal((await chips(page)).length, 0, "locked → no buttons");
  app.state.unlocked = true;
  await page.click("#user"); // the user comes back to the page and clicks the field
  await waitChips(page, 2, { timeout: 5000 });
});

test("filling: a locked vault at click time says so instead of failing silently", async ({ b, app }) => {
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  await sleep(250);
  app.state.unlocked = false;
  await clickAt(page, await chipFor(page, "#pw"));
  await waitToast(page, /locked/i);
  assert.equal(await page.inputValue("#pw"), "");
});

test("filling: the app going away at click time says so", async ({ b, app }) => {
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  await sleep(250);
  await app.stop();
  await clickAt(page, await chipFor(page, "#pw"));
  await waitToast(page, /can't reach keying/i, { timeout: 8000 });
});

test("filling: a page that never stops changing doesn't flood the app with requests", async ({ b, app }) => {
  app.state.entries = []; // nothing saved for this site: the old code re-asked on every mutation
  const page = await b.open("/noisy.html");
  await sleep(5000);
  const n = app.state.requests.filter((r) => r.path === "/query").length;
  assert.ok(n <= 2, `expected at most 2 lookups in 5s on a busy page, saw ${n}`);
  const total = app.state.requests.length;
  assert.ok(total <= 4, `expected at most 4 requests in total, saw ${total}`);
});

test("filling: a page with no login fields makes no requests at all", async ({ b, app }) => {
  const page = await b.open("/index.html");
  await sleep(1500);
  assert.equal(app.state.requests.length, 0, "Keying stays silent on pages with nothing to fill");
  assert.equal(await page.evaluate(() => !!document.querySelector("[data-keying-ui]")), false, "and adds nothing to the page");
});
