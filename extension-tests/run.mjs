#!/usr/bin/env node
// Runs the extension's browser tests.
//
//   node extension-tests/run.mjs              run everything
//   node extension-tests/run.mjs eye modal    run tests whose name contains "eye" or "modal"
//
// Screenshots land in extension-tests/out/.

import fs from "node:fs";
import path from "node:path";
import { Browser, app, startSite, stopSite, SITE, OUT, shot } from "./lib/harness.mjs";
import { tests } from "./lib/registry.mjs";

import "./tests/placement.mjs";
import "./tests/filling.mjs";
import "./tests/saving.mjs";
import "./tests/security.mjs";
import "./tests/popup.mjs";

const filters = process.argv.slice(2).map((s) => s.toLowerCase());
const selected = filters.length ? tests.filter((t) => filters.some((f) => t.name.toLowerCase().includes(f))) : tests;

export const ME = {
  id: "e1",
  title: "Fixture",
  username: "me@example.com",
  password: "hunter2-Correct",
  url: SITE,
  notes: "",
  folder: "",
};

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

await startSite();
await app.start();
const b = await Browser.launch();

async function reset() {
  Object.assign(app.state, { unlocked: true, entries: [{ ...ME }], settings: {}, failSettings: false, legacy: false });
  app.state.requests.length = 0;
  app.state.events.length = 0;
  await app.start();
  await app.revokeAllTokens();
  await b.unpair();
  await b.pair();
  await b.clearSession();
  app.state.requests.length = 0;
}

let failed = 0;
const started = Date.now();
for (const t of selected) {
  await reset();
  const before = new Set(b.ctx.pages());
  const t0 = Date.now();
  try {
    await t.fn({ b, app, ME });
    console.log(`  \u2713 ${t.name} (${Date.now() - t0}ms)`);
  } catch (e) {
    failed++;
    console.log(`  \u2717 ${t.name}`);
    console.log("      " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 6).join("\n      "));
    let i = 0;
    for (const p of b.ctx.pages()) {
      if (before.has(p)) continue;
      try {
        const file = await shot(p, "FAILED-" + t.name.replace(/[^a-z0-9]+/gi, "-").slice(0, 60) + "-" + i++);
        console.log("      screenshot: " + path.relative(process.cwd(), file));
      } catch {
        /* page already closed */
      }
    }
  }
  for (const p of b.ctx.pages()) if (!before.has(p)) await p.close().catch(() => {});
}

await b.close();
await app.stop();
await stopSite();

console.log(`\n${selected.length - failed} passed, ${failed} failed (${((Date.now() - started) / 1000).toFixed(1)}s)`);
process.exit(failed ? 1 : 0);
