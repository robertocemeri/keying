// Where the Keying button goes, and — above all — that it never gets between
// the user and the site's own controls.

import assert from "node:assert/strict";
import { test } from "../lib/registry.mjs";
import { chips, allChips, waitChips, waitNoChips, chipFor, clickAt, box, overlaps, menu, shot, sleep, until, ui } from "../lib/harness.mjs";

const inside = (inner, outer, slack = 0.5) =>
  inner.x >= outer.x - slack && inner.y >= outer.y - slack && inner.x + inner.w <= outer.x + outer.w + slack && inner.y + inner.h <= outer.y + outer.h + slack;

// A real mouse click at the centre of a site control must reach the site.
async function siteClickWorks(page, selector, counter) {
  const before = await page.evaluate((c) => window.clicks[c], counter);
  await clickAt(page, await box(page, selector));
  const after = await page.evaluate((c) => window.clicks[c], counter);
  assert.equal(after, before + 1, `a click on ${selector} should reach the site's own handler`);
}

async function settled(page) {
  await sleep(350); // entry animation + a placement pass
}

test("placement: site buttons at the end of a field stay clickable (the reported bug)", async ({ b }) => {
  const page = await b.open("/login-eye.html");
  await waitChips(page, 2);
  await settled(page);

  await siteClickWorks(page, "#eye", "eye");
  await siteClickWorks(page, "#eye", "eye"); // back to hidden
  await page.fill("#user", "someone");
  await siteClickWorks(page, "#clear", "clear");
  assert.equal(await page.inputValue("#user"), "", "the site's clear button should have cleared the field");
  await settled(page);

  for (const [field, control] of [["#user", "#clear"], ["#pw", "#eye"]]) {
    const chip = await chipFor(page, field);
    assert.ok(chip, `a Keying button should be shown for ${field}`);
    const c = await box(page, control);
    assert.ok(!overlaps(chip, c), `the Keying button must not overlap ${control}`);
    assert.ok(inside(chip, await box(page, field)), `the Keying button for ${field} should sit inside the field`);
    assert.ok(Math.min(Math.abs(c.x - (chip.x + chip.w)), Math.abs(chip.x - (c.x + c.w))) >= 3, "and keep a gap from the site's button");
    // The page's own hit-testing agrees: the control is on top at its centre.
    const top = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y).id, { x: c.cx, y: c.cy });
    assert.equal(top, control.slice(1));
  }
  await shot(page, "after-login-with-site-buttons");

  // And the Keying button itself still works.
  await clickAt(page, await chipFor(page, "#pw"));
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "the password to be filled" });
  assert.equal(await page.inputValue("#user"), "me@example.com");
  assert.deepEqual(await page.evaluate(() => window.clicks), { clear: 1, eye: 2 }, "filling must not trigger the site's buttons");
});

test("placement: icons the site draws in the field (no click target, or a CSS background) are not covered", async ({ b }) => {
  const page = await b.open("/decorated.html");
  await waitChips(page, 2);
  await settled(page);
  const user = await chipFor(page, "#user");
  assert.ok(user && inside(user, await box(page, "#user")));
  assert.ok(!overlaps(user, await box(page, "#deco")), "the button must not sit on the site's decorative icon");
  assert.ok(!overlaps(user, await box(page, "#float")), "nor on the floating label");
  const pw = await chipFor(page, "#pw");
  const field = await box(page, "#pw");
  assert.ok(pw && inside(pw, field));
  assert.ok(pw.x + pw.w <= field.x + field.w - 34, "the button stays clear of the lock icon painted as the field's background");
  await shot(page, "after-decorated");
});

test("placement: a button that appears only once there is text is not covered", async ({ b }) => {
  const page = await b.open("/hover-reveal.html");
  await waitChips(page, 2);
  await page.click("#user");
  await page.keyboard.type("someone");
  await settled(page);
  await siteClickWorks(page, "#clear", "clear");
  const chip = await chipFor(page, "#user");
  if (chip) assert.ok(!overlaps(chip, await box(page, "#clear")), "the Keying button must move out of the way of the revealed button");
});

test("placement: the button never sits on typed text", async ({ b }) => {
  const page = await b.open("/login-plain.html");
  await waitChips(page, 2);
  await page.click("#user");
  await page.keyboard.type("a-really-long-email-address-that-fills-the-box@example-domain.com");
  await until(async () => !(await chipFor(page, "#user")), { what: "the button to step aside for long text" });
  await page.fill("#user", "short@x.io");
  await until(() => chipFor(page, "#user"), { what: "the button to come back" });
});

test("placement: narrow fields get the button outside, clear of neighbours", async ({ b }) => {
  const page = await b.open("/narrow.html");
  const list = await waitChips(page, 2);
  await settled(page);
  for (const sel of ["#user", "#pw", "#go"]) {
    const r = await box(page, sel);
    for (const c of await chips(page)) assert.ok(!overlaps(c, r), `no Keying button may overlap ${sel}`);
  }
  await siteClickWorks(page, "#go", "go");
  await page.mouse.click((await box(page, "#user")).cx, (await box(page, "#user")).cy);
  assert.equal(await page.evaluate(() => document.activeElement.id), "user", "clicking the field still focuses it");
  await shot(page, "after-narrow-fields");
  assert.equal(list.length, 2);
});

test("placement: right-to-left pages put the button at the left end", async ({ b }) => {
  const page = await b.open("/rtl.html");
  await waitChips(page, 2);
  await settled(page);
  await siteClickWorks(page, "#eye", "eye");
  const user = await box(page, "#user");
  const chip = await chipFor(page, "#user");
  assert.ok(chip.cx < user.cx, "in RTL the inline end is the left edge");
  assert.ok(inside(chip, user));
  assert.ok(!overlaps(await chipFor(page, "#pw"), await box(page, "#eye")));
  await shot(page, "after-rtl");
});

test("placement: follows a field inside a scrolling pane and hides when it is clipped", async ({ b }) => {
  const page = await b.open("/scroller.html");
  await sleep(600);
  assert.equal((await chips(page)).length, 0, "fields scrolled out of the pane get no button");
  await page.evaluate(() => (document.getElementById("pane").scrollTop = 250));
  await waitChips(page, 2);
  await settled(page);
  let chip = await chipFor(page, "#user");
  assert.ok(inside(chip, await box(page, "#user")), "the button is in the field after scrolling the pane");
  // Scroll the whole page too.
  await page.evaluate(() => window.scrollTo(0, 40));
  await settled(page);
  chip = await chipFor(page, "#user");
  assert.ok(chip && inside(chip, await box(page, "#user")), "and still in the field after scrolling the page");
  // Slide the field under the pane's sticky header.
  await page.evaluate(() => (document.getElementById("pane").scrollTop = 317));
  await until(async () => !(await chipFor(page, "#user")), { what: "the button to hide under the sticky header" });
  await page.evaluate(() => (document.getElementById("pane").scrollTop = 600));
  await waitNoChips(page);
});

test("placement: a login modal opened by a class change gets buttons, and clicking them doesn't close it", async ({ b }) => {
  const page = await b.open("/modal-class.html");
  await sleep(500);
  assert.equal((await chips(page)).length, 0);
  await page.click("#open");
  await waitChips(page, 2);
  await settled(page);
  await clickAt(page, await chipFor(page, "#user"));
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "fill inside the modal" });
  assert.equal(await page.evaluate(() => window.closedByOutsideClick), 0, "the site's click-outside handler must not see a click on Keying's button");
  assert.ok(await page.isVisible("#panel"), "the modal is still open");
  await shot(page, "after-modal");
  await page.evaluate(() => window.closeModal());
  await waitNoChips(page);
});

test("placement: a modal that fades in (no DOM or size change) gets buttons", async ({ b }) => {
  const page = await b.open("/modal-fade.html");
  await sleep(500);
  assert.equal((await chips(page)).length, 0, "nothing while the form is invisible");
  await page.click("#open");
  await waitChips(page, 2, { timeout: 3000 });
  await page.evaluate(() => window.closeModal());
  await waitNoChips(page, { timeout: 3000 });
});

test("placement: works inside a native <dialog> (top layer)", async ({ b }) => {
  const page = await b.open("/dialog.html");
  await page.click("#open");
  await waitChips(page, 2);
  await settled(page);
  const chip = await chipFor(page, "#pw");
  assert.ok(inside(chip, await box(page, "#pw")));
  // The button has to be clickable, i.e. above the dialog, not behind it.
  await clickAt(page, chip);
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "fill inside <dialog>" });
  assert.ok(await page.evaluate(() => document.getElementById("dlg").open), "the dialog is still open");
});

for (const variant of ["", "?transform"]) {
  test(`placement: correct on a page whose body is offset${variant ? " and transformed" : ""}`, async ({ b }) => {
    const page = await b.open("/body-offset.html" + variant);
    await waitChips(page, 2);
    await settled(page);
    assert.ok(inside(await chipFor(page, "#user"), await box(page, "#user")));
    await page.evaluate(() => window.scrollTo(0, 60));
    await settled(page);
    const chip = await chipFor(page, "#pw");
    assert.ok(chip && inside(chip, await box(page, "#pw")), "still in the field after scrolling");
  });
}

test("placement: hidden and decoy fields get nothing; a fixed-position field does", async ({ b }) => {
  const page = await b.open("/honeypot.html");
  await waitChips(page, 2);
  await settled(page);
  const list = await chips(page);
  assert.equal(list.length, 2, "only the two real fields get a button");
  assert.ok(inside(await chipFor(page, "#fixed"), await box(page, "#fixed")));
  await clickAt(page, await chipFor(page, "#fixed"));
  await until(async () => (await page.inputValue("#fixed")) === "hunter2-Correct", { what: "fill" });
  const decoys = await page.evaluate(() => [...document.querySelectorAll("#traps input")].map((i) => i.value).join(""));
  assert.equal(decoys, "", "nothing may be typed into hidden or decoy fields");
});

test("placement: a page that rewrites itself with document.write still gets working buttons", async ({ b }) => {
  const page = await b.open("/rewritten.html");
  await waitChips(page, 2, { timeout: 6000 }); // no click or focus from the user needed
  await settled(page);
  await clickAt(page, await chipFor(page, "#pw"));
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "fill after the document was replaced" });
  assert.equal(await page.evaluate(() => document.querySelectorAll("[data-keying-ui]").length), 1);
});

test("placement: Keying's UI is sealed off from the page", async ({ b }) => {
  const page = await b.open("/login-eye.html");
  await waitChips(page, 2);
  const seen = await page.evaluate(() => {
    const host = document.querySelector("[data-keying-ui]");
    return {
      host: !!host,
      shadow: host.shadowRoot, // closed → null
      children: host.childNodes.length,
      text: host.textContent,
      inBody: document.body.contains(host),
      pageStyles: [...document.querySelectorAll("style, link[rel=stylesheet]")].length,
      legacy: document.querySelectorAll('[class*="__pv"], [id*="__pv"]').length,
    };
  });
  assert.equal(seen.host, true);
  assert.equal(seen.shadow, null, "the page cannot open Keying's shadow root");
  assert.equal(seen.children, 0);
  assert.equal(seen.text, "");
  assert.equal(seen.inBody, false, "the host lives outside <body> so page layout rules don't touch it");
  assert.equal(seen.pageStyles, 1, "Keying adds no stylesheet to the page");
  assert.equal(seen.legacy, 0);
  // Hostile page CSS doesn't reach it.
  await page.addStyleTag({
    content:
      "[data-keying-ui] { display: none !important; visibility: hidden !important; opacity: 0 !important; transform: scale(4) !important; pointer-events: none !important; }" +
      "[data-keying-ui] * { display: none !important; } button, svg { width: 200px !important; height: 200px !important; } * { letter-spacing: 9px !important; color: red !important; }",
  });
  await sleep(900);
  const chip = await chipFor(page, "#pw");
  assert.ok(chip && chip.w >= 16 && chip.w <= 22, "the button keeps its size and place under hostile page CSS");
  await clickAt(page, chip);
  await until(async () => (await page.inputValue("#pw")) === "hunter2-Correct", { what: "the button to still work" });
});
