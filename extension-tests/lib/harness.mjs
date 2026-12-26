// Shared plumbing for the extension tests: launches Chromium with the unpacked
// extension, serves the fixture pages, and gives tests a way to look inside the
// extension's closed shadow root (through the DevTools protocol — the page
// itself can't).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

export const ROOT = path.join(here, "..", "..");
// KEYING_EXT_DIR points the tests at another copy of the extension, e.g. an unzipped release.
export const EXT_DIR = process.env.KEYING_EXT_DIR ? path.resolve(process.env.KEYING_EXT_DIR) : path.join(ROOT, "extension");
export const FIXTURES = path.join(here, "..", "fixtures");
export const OUT = path.join(here, "..", "out");
export const SITE_PORT = 8931;
export const SITE = `http://localhost:${SITE_PORT}`; // the "site" every saved login is for
export const OTHER_SITE = `http://127.0.0.1:${SITE_PORT}`; // same files, different host

// require() rather than import: it also finds a globally installed Playwright.
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  console.error("Playwright isn't installed. Run:  cd extension-tests && npm install && npx playwright install chromium");
  process.exit(2);
}

export const app = require("./app.cjs");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, { timeout = 5000, every = 50, what = "condition" } = {}) {
  const start = Date.now();
  let last;
  for (;;) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e;
    }
    if (Date.now() - start > timeout) {
      throw new Error(`Timed out waiting for ${what}` + (last instanceof Error ? `: ${last.message}` : ""));
    }
    await sleep(every);
  }
}

// --- Fixture site ------------------------------------------------------------

let siteServer = null;
export async function startSite() {
  siteServer = http.createServer((req, res) => {
    const url = new URL(req.url, SITE);
    let file = url.pathname === "/" ? "/index.html" : url.pathname;
    // Any path without an extension is a single-page-app route.
    if (!path.extname(file)) file = "/welcome.html";
    const full = path.join(FIXTURES, path.normalize(file));
    if (!full.startsWith(FIXTURES) || !fs.existsSync(full)) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
      return;
    }
    const send = () => {
      const type = { ".css": "text/css", ".js": "text/javascript" }[path.extname(full)] || "text/html; charset=utf-8";
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(fs.readFileSync(full));
    };
    if (req.method === "POST") req.resume().on("end", send);
    else send();
  });
  await new Promise((resolve) => siteServer.listen(SITE_PORT, "127.0.0.1", resolve));
}
export async function stopSite() {
  if (!siteServer) return;
  siteServer.closeAllConnections();
  await new Promise((resolve) => siteServer.close(resolve));
}

// --- Browser -------------------------------------------------------------------

export class Browser {
  static async launch() {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "keying-profile-"));
    const options = {
      channel: "chromium",
      headless: true,
      viewport: { width: 1000, height: 700 },
      args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
    };
    if (process.env.KEYING_CHROMIUM) {
      delete options.channel;
      options.executablePath = process.env.KEYING_CHROMIUM;
      options.args.push("--headless=new");
    }
    const ctx = await chromium.launchPersistentContext(profile, options);
    const b = new Browser();
    b.ctx = ctx;
    b.profile = profile;
    const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
    b.extId = new URL(sw.url()).host;
    // On install the extension opens the app's download page; not part of any test.
    await sleep(700);
    const pages = ctx.pages();
    for (const p of pages.slice(1)) await p.close().catch(() => {});
    return b;
  }

  // The background worker goes to sleep when idle; get a live one.
  async worker() {
    const find = () => this.ctx.serviceWorkers().find((w) => w.url().includes(this.extId));
    let w = find();
    if (w) {
      try {
        await w.evaluate(() => 1);
        return w;
      } catch {
        /* stopped; wake it below */
      }
    }
    const waker = await this.ctx.newPage();
    try {
      await waker.goto(`chrome-extension://${this.extId}/popup.html?tab=0`);
      w = await until(find, { what: "the background worker" });
    } finally {
      await waker.close();
    }
    return w;
  }

  async inWorker(fn, arg) {
    return (await this.worker()).evaluate(fn, arg);
  }

  // Pair through the real pairing flow: the app issues a code, the extension verifies it.
  async pair() {
    const { code } = app.startPairingFromApp("Test");
    const r = await this.inWorker((c) => pairVerify(c), code);
    if (!r.ok) throw new Error("pairing failed: " + JSON.stringify(r));
  }

  async unpair() {
    await this.inWorker(() => chrome.storage.local.clear());
  }

  async clearSession() {
    await this.inWorker(() => chrome.storage.session.clear());
  }

  async session() {
    return this.inWorker(() => chrome.storage.session.get(null));
  }

  async open(url) {
    const page = await this.ctx.newPage();
    page.on("pageerror", (e) => console.log("    [page error]", e.message));
    await page.goto(url.startsWith("http") ? url : SITE + url);
    return page;
  }

  async tabId(page) {
    const url = page.url();
    return this.inWorker(async (u) => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url === u);
      return t ? t.id : null;
    }, url);
  }

  async popup(page) {
    const id = page ? await this.tabId(page) : 0;
    const p = await this.ctx.newPage();
    await p.goto(`chrome-extension://${this.extId}/popup.html?tab=${id}`);
    return p;
  }

  // Run code as the content script would (in the extension's isolated world of
  // that page). Used to check what a compromised page-side script could ask for.
  async asContentScript(page, expression) {
    const cdp = await this.ctx.newCDPSession(page);
    try {
      const contexts = [];
      cdp.on("Runtime.executionContextCreated", (e) => contexts.push(e.context));
      await cdp.send("Runtime.enable");
      const world = await until(
        () => contexts.find((c) => c.auxData && c.auxData.type === "isolated" && String(c.origin).includes(this.extId)),
        { what: "the extension's world in the page" }
      );
      const r = await cdp.send("Runtime.evaluate", {
        expression,
        contextId: world.id,
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  async close() {
    await this.ctx.close();
    fs.rmSync(this.profile, { recursive: true, force: true });
  }
}

// --- Looking inside Keying's in-page UI -----------------------------------------

// Runs fn(shadowRoot, arg) against the extension's closed shadow root.
// Returns undefined when the UI hasn't been created on the page.
export async function ui(page, fn, arg) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "[data-keying-ui]" });
    if (!nodeId) return undefined;
    const { node } = await cdp.send("DOM.describeNode", { nodeId, depth: 1, pierce: true });
    const shadow = node.shadowRoots && node.shadowRoots[0];
    if (!shadow) return undefined;
    const { object } = await cdp.send("DOM.resolveNode", { backendNodeId: shadow.backendNodeId });
    const r = await cdp.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function(arg) { return (${fn.toString()})(this, arg); }`,
      arguments: [{ value: arg === undefined ? null : arg }],
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

const rectOf = `(n) => { const r = n.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2, right: r.right, bottom: r.bottom }; }`;

// Visible chips, in document order of creation.
export async function chips(page) {
  const list = await ui(
    page,
    new Function(
      "root",
      `const rect = ${rectOf};
       return Array.from(root.querySelectorAll(".chip")).map((n) => ({ ...rect(n), hidden: n.hasAttribute("data-hidden"), label: n.getAttribute("aria-label") || "", busy: n.hasAttribute("data-busy") }));`
    )
  );
  return (list || []).filter((c) => !c.hidden);
}

export async function allChips(page) {
  return (
    (await ui(
      page,
      new Function(
        "root",
        `const rect = ${rectOf};
         return Array.from(root.querySelectorAll(".chip")).map((n) => ({ ...rect(n), hidden: n.hasAttribute("data-hidden"), label: n.getAttribute("aria-label") || "" }));`
      )
    )) || []
  );
}

export async function menu(page) {
  return (await menuRaw(page)) ?? null;
}
async function menuRaw(page) {
  return ui(
    page,
    new Function(
      "root",
      `const rect = ${rectOf};
       const m = root.querySelector(".menu");
       if (!m) return null;
       return { ...rect(m), rows: Array.from(m.querySelectorAll(".row")).map((r) => ({ ...rect(r), title: r.querySelector(".row-title").textContent, sub: r.querySelector(".row-sub").textContent, active: r.hasAttribute("data-active") })) };`
    )
  );
}

export async function banner(page) {
  return (await bannerRaw(page)) ?? null;
}
async function bannerRaw(page) {
  return ui(
    page,
    new Function(
      "root",
      `const rect = ${rectOf};
       const b = root.querySelector(".banner");
       if (!b) return null;
       return { ...rect(b), title: b.querySelector(".banner-title").textContent, sub: b.querySelector(".banner-sub").textContent, buttons: Array.from(b.querySelectorAll(".btn")).map((n) => ({ ...rect(n), text: n.textContent })) };`
    )
  );
}

export async function toastText(page) {
  return ui(
    page,
    new Function("root", `const t = root.querySelector(".toast[data-show]"); return t ? t.textContent : "";`)
  );
}

export async function waitChips(page, n = 1, opts) {
  return until(async () => {
    const c = await chips(page);
    return c.length >= n ? c : null;
  }, { what: `${n} chip(s)`, ...(opts || {}) });
}

export async function waitNoChips(page, opts) {
  return until(async () => (await chips(page)).length === 0, { what: "no chips", ...(opts || {}) });
}

export async function waitToast(page, re, opts) {
  return until(async () => {
    const t = await toastText(page);
    return re.test(t || "") ? t : null;
  }, { what: `toast ${re}`, ...(opts || {}) });
}

export async function waitBanner(page, opts) {
  return until(() => banner(page), { what: "the save banner", timeout: 6000, ...(opts || {}) });
}

// The chip that belongs to a field: the visible one touching it or right beside it.
export async function chipFor(page, selector) {
  const b = await page.locator(selector).boundingBox();
  if (!b) return null;
  let best = null;
  let bestGap = Infinity;
  for (const c of await chips(page)) {
    const dx = Math.max(b.x - (c.x + c.w), 0, c.x - (b.x + b.width));
    const dy = Math.max(b.y - (c.y + c.h), 0, c.y - (b.y + b.height));
    const gap = Math.hypot(dx, dy);
    if (gap < bestGap) {
      bestGap = gap;
      best = c;
    }
  }
  return bestGap <= 8 ? best : null;
}

export async function clickAt(page, p) {
  await page.mouse.click(p.cx, p.cy);
}

export function overlaps(a, b) {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

export async function box(page, selector) {
  const b = await page.locator(selector).boundingBox();
  return { x: b.x, y: b.y, w: b.width, h: b.height, cx: b.x + b.width / 2, cy: b.y + b.height / 2 };
}

export async function shot(page, name) {
  await sleep(350); // let Keying's fade-in animations finish
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, name + ".png");
  await page.screenshot({ path: file });
  return file;
}
