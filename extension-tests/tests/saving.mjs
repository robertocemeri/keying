// Offering to save new logins and update changed passwords.

import assert from "node:assert/strict";
import { test } from "../lib/registry.mjs";
import { chips, waitChips, chipFor, clickAt, box, banner, waitBanner, toastText, waitToast, shot, sleep, until, SITE, OTHER_SITE } from "../lib/harness.mjs";

const noBanner = async (page, ms, why) => {
  await sleep(ms);
  assert.equal(await banner(page), null, why);
};
const press = async (page, text) => {
  const bn = await waitBanner(page);
  const btn = bn.buttons.find((x) => x.text === text);
  assert.ok(btn, `banner should have a "${text}" button (has: ${bn.buttons.map((x) => x.text).join(", ")})`);
  await clickAt(page, btn);
};
const pendingKeys = async (b) => Object.keys(await b.session()).filter((k) => k.startsWith("pending"));

test("saving: a single-page-app login (pushState, no page load) offers to save (was never shown)", async ({ b, app }) => {
  const page = await b.open(OTHER_SITE + "/spa-login.html");
  await page.fill("#user", "spa@example.com");
  await page.fill("#pw", "spa-secret-1");
  await page.click("#submit");
  const bn = await waitBanner(page);
  assert.equal(bn.title, "Save this login to Keying?");
  assert.match(bn.sub, /spa@example\.com/);
  assert.match(bn.sub, /127\.0\.0\.1/);
  await shot(page, "after-save-banner");
  await press(page, "Save");
  await waitToast(page, /Saved to Keying/);
  const saved = app.state.entries.find((e) => e.username === "spa@example.com");
  assert.ok(saved, "the login is in the vault");
  assert.equal(saved.password, "spa-secret-1");
  assert.equal(saved.url, "http://127.0.0.1:8931", "saved for the page's own origin");
  assert.equal(await banner(page), null);
  assert.deepEqual(await pendingKeys(b), [], "nothing is left waiting");
  assert.ok(app.state.events.some((e) => e.channel === "vault:entries-changed"), "the app's window is told to refresh");
});

test("saving: an ordinary form post that loads a new page offers to save there", async ({ b, app }) => {
  const page = await b.open(OTHER_SITE + "/login-plain.html");
  await page.fill("#user", "form@example.com");
  await page.fill("#pw", "form-secret-1");
  await Promise.all([page.waitForURL("**/welcome.html"), page.press("#pw", "Enter")]);
  const bn = await waitBanner(page);
  assert.match(bn.sub, /form@example\.com/);
  await press(page, "Not now");
  await until(async () => !(await banner(page)), { what: "the banner to close" });
  assert.equal(app.state.entries.some((e) => e.username === "form@example.com"), false);
  await page.goto(OTHER_SITE + "/index.html");
  await noBanner(page, 1200, "'Not now' is final: it isn't asked again on the next page");
});

test("saving: clicking 'show password' and leaving is not a login", async ({ b }) => {
  const page = await b.open(OTHER_SITE + "/login-eye.html");
  await page.fill("#user", "typed@example.com");
  await page.fill("#pw", "half-typed");
  await page.click("#eye");
  await page.click("#eye");
  await page.click("#clear");
  await page.click("#elsewhere");
  await page.waitForURL("**/index.html");
  await noBanner(page, 1500, "no save offer for a password that was never submitted");
  assert.deepEqual(await pendingKeys(b), []);
});

test("saving: a password shown as text (after the eye toggle) is still saved as the password", async ({ b }) => {
  const page = await b.open(OTHER_SITE + "/login-eye.html");
  await page.fill("#user", "shown@example.com");
  await page.fill("#pw", "visible-secret");
  await page.click("#eye"); // type=text from here on
  await Promise.all([page.waitForURL("**/welcome.html"), page.click("#submit")]);
  const bn = await waitBanner(page);
  assert.match(bn.sub, /shown@example\.com/, "the username is the email, not the revealed password");
});

test("saving: a failed login (the form is still there) doesn't offer to save", async ({ b }) => {
  const page = await b.open(OTHER_SITE + "/spa-login.html?fail");
  await page.fill("#user", "who@example.com");
  await page.fill("#pw", "wrong-guess");
  await page.click("#submit");
  await noBanner(page, 1800, "the password box is still on screen, so the login didn't go through");
});

test("saving: signing in with a login Keying already has, typed by hand, asks nothing", async ({ b, app }) => {
  const page = await b.open("/spa-login.html");
  await page.fill("#user", "me@example.com");
  await page.fill("#pw", "hunter2-Correct");
  await page.click("#submit");
  await noBanner(page, 1800, "already saved with this password");
  assert.deepEqual(await pendingKeys(b), []);
  assert.equal(app.state.entries.length, 1);
});

test("saving: a changed password for a known account offers to update it", async ({ b, app }) => {
  const page = await b.open("/spa-login.html");
  await page.fill("#user", "me@example.com");
  await page.fill("#pw", "brand-new-password");
  await page.click("#submit");
  const bn = await waitBanner(page);
  assert.equal(bn.title, "Update this password in Keying?");
  assert.match(bn.sub, /me@example\.com/);
  await shot(page, "after-update-banner");
  await press(page, "Update");
  await waitToast(page, /Password updated/);
  assert.equal(app.state.entries.length, 1, "no duplicate entry");
  assert.equal(app.state.entries[0].password, "brand-new-password");
  assert.match(app.state.entries[0].notes, /Previous password .*hunter2-Correct/, "the old password is kept in the entry's notes");
});

test("saving: generate on a change-password form asks before replacing the saved password", async ({ b, app }) => {
  const page = await b.open("/change-password.html");
  await waitChips(page, 2);
  await sleep(300);
  // Current password: fill from Keying. New password: generate.
  await clickAt(page, await chipFor(page, "#cur"));
  await until(async () => (await page.inputValue("#cur")) === "hunter2-Correct", { what: "the current password to be filled" });
  const gen = await chipFor(page, "#new");
  assert.match(gen.label, /generate/i);
  await clickAt(page, gen);
  await until(async () => (await page.inputValue("#new")).length >= 16, { what: "a generated password" });
  const pw = await page.inputValue("#new");
  assert.equal(await page.inputValue("#new2"), pw);
  const bn = await waitBanner(page);
  assert.equal(bn.title, "Update this password in Keying?", "asked straight away, before the form is submitted");
  assert.equal(app.state.entries[0].password, "hunter2-Correct", "nothing is overwritten until the user says so");
  await shot(page, "after-change-password");
  // The question survives submitting the form.
  await page.click("#submit");
  await sleep(1200);
  await press(page, "Update");
  await waitToast(page, /Password updated/);
  assert.equal(app.state.entries.length, 1);
  assert.equal(app.state.entries[0].password, pw);
  assert.match(app.state.entries[0].notes, /Previous password .*hunter2-Correct/);
});

test("saving: username typed on step one is remembered for the password on step two", async ({ b }) => {
  const page = await b.open(OTHER_SITE + "/username-first.html");
  await page.fill("#ident", "two-step@example.com");
  await page.click("#next");
  await page.waitForSelector("#pw");
  await page.fill("#pw", "two-step-secret");
  await page.click("#signin");
  const bn = await waitBanner(page);
  assert.match(bn.sub, /two-step@example\.com/);
});

test("saving: a site-wide search box is not mistaken for the username", async ({ b, app }) => {
  const page = await b.open(OTHER_SITE + "/search-header.html");
  await page.fill("#pw", "only-a-password");
  await page.click("#submit");
  const bn = await waitBanner(page);
  assert.match(bn.sub, /^No username/);
  assert.doesNotMatch(bn.sub, /red shoes/);
});

test("saving: locked at the moment of saving keeps the offer and says what to do", async ({ b, app }) => {
  const page = await b.open(OTHER_SITE + "/spa-login.html");
  await page.fill("#user", "later@example.com");
  await page.fill("#pw", "later-secret");
  app.state.unlocked = false;
  await page.click("#submit");
  await press(page, "Save");
  await waitToast(page, /locked/i);
  assert.ok(await banner(page), "the offer is still there");
  app.state.unlocked = true;
  await press(page, "Save");
  await waitToast(page, /Saved to Keying/);
  assert.ok(app.state.entries.some((e) => e.username === "later@example.com"));
});

test("saving: not paired → nothing is captured", async ({ b }) => {
  await b.unpair();
  const page = await b.open(OTHER_SITE + "/spa-login.html");
  await sleep(600);
  await page.fill("#user", "nobody@example.com");
  await page.fill("#pw", "nothing");
  await page.click("#submit");
  await noBanner(page, 1500, "an unpaired browser has nowhere to save to");
  assert.deepEqual(await pendingKeys(b), [], "and the typed password isn't kept anywhere");
});

test("saving: with an older Keying app, saving still works and nothing breaks", async ({ b, app }) => {
  app.state.legacy = true;
  await b.inWorker(() => (featureCache = { at: 0, features: [] }));
  const page = await b.open(OTHER_SITE + "/spa-login.html");
  await page.fill("#user", "old-app@example.com");
  await page.fill("#pw", "old-app-secret");
  await page.click("#submit");
  await press(page, "Save");
  await waitToast(page, /Saved to Keying/);
  assert.ok(app.state.entries.some((e) => e.username === "old-app@example.com"));

  // Filling still works against the old app.
  const login = await b.open("/login-plain.html");
  await waitChips(login, 2);
  await sleep(250);
  await clickAt(login, await chipFor(login, "#pw"));
  await until(async () => (await login.inputValue("#pw")) === "hunter2-Correct", { what: "fill with a legacy app" });

  // A changed password can't be updated by the old app: no offer that would fail.
  const page2 = await b.open("/spa-login.html");
  await page2.fill("#user", "me@example.com");
  await page2.fill("#pw", "changed-elsewhere");
  await page2.click("#submit");
  await noBanner(page2, 1800, "no update offer the old app couldn't honour");
  await b.inWorker(() => (featureCache = { at: 0, features: [] }));
});

test("saving: a login excluded from autofill is left alone — no update offer", async ({ b, app }) => {
  app.state.entries[0].autofillDisabled = true;
  const page = await b.open("/spa-login.html");
  await page.fill("#user", "me@example.com");
  await page.fill("#pw", "changed-on-the-site");
  await page.click("#submit");
  await noBanner(page, 1800, "the browser stays out of excluded entries");
  assert.deepEqual(await pendingKeys(b), []);
  assert.equal(app.state.entries[0].password, "hunter2-Correct");
});
