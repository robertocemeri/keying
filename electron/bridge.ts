import http from "http";
import { randomBytes, timingSafeEqual } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { app, BrowserWindow } from "electron";
import {
  listEntries,
  isUnlocked,
  isAutofillAllowed,
  getGlobalSettings,
  setGlobalSettings,
  addEntry,
  updateEntry,
  Entry,
} from "./vault";
import { totpAt } from "./totp";
import { generatePassword } from "./crypto";

const PORT = 17321;
const TOKENS_FILENAME = "bridge-tokens.json";

// Bumped whenever the HTTP contract grows. The extension reads `features`
// from /status and falls back to the v1 behaviour when one is missing, so an
// older app keeps working with a newer extension and vice versa.
const BRIDGE_VERSION = 2;
const FEATURES = ["lookup", "update", "unpair", "domain-check"];

const PAIRING_TTL_MS = 90_000;
// A 6-digit code is only safe if guesses are limited: without a cap, any
// local process could try all 10^6 codes over loopback well inside the 90s
// window. After this many wrong codes the pairing is cancelled.
const MAX_PAIR_ATTEMPTS = 5;
// Asking for a fresh code must not buy fresh guesses, so wrong codes are also
// counted across pairings: after this many inside the window, pairing from a
// browser is refused until the window has passed. Generating a code inside
// the app (a deliberate act by the person at the keyboard) clears the count.
const PAIR_FAIL_WINDOW_MS = 10 * 60_000;
const MAX_PAIR_FAILS_IN_WINDOW = 15;
const MAX_BODY_BYTES = 64 * 1024;

type TokenRecord = {
  token: string;
  client: string;
  createdAt: number;
  lastUsed: number;
};

type TokensFile = {
  v: 1;
  tokens: TokenRecord[];
};

type PendingPairing = {
  code: string;
  client: string;
  createdAt: number;
  initiator: "app" | "extension";
  attempts: number;
};

let pending: PendingPairing | null = null;
let pendingTimer: NodeJS.Timeout | null = null;
let server: http.Server | null = null;
let tokensCache: TokenRecord[] = [];
let lastTokenSave = 0;
let pairFailures: number[] = [];

// Milliseconds until pairing from a browser is allowed again; 0 when it is.
function pairingLockedFor(): number {
  const now = Date.now();
  pairFailures = pairFailures.filter((t) => now - t < PAIR_FAIL_WINDOW_MS);
  if (pairFailures.length < MAX_PAIR_FAILS_IN_WINDOW) return 0;
  return pairFailures[0] + PAIR_FAIL_WINDOW_MS - now;
}

function tokensPath(): string {
  return path.join(app.getPath("userData"), TOKENS_FILENAME);
}

function broadcastToAll(channel: string, ...args: unknown[]): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, ...args);
  }
}

async function loadTokens(): Promise<void> {
  try {
    const raw = await fs.readFile(tokensPath(), "utf8");
    const file = JSON.parse(raw) as TokensFile;
    tokensCache = file.tokens ?? [];
  } catch {
    tokensCache = [];
  }
}

// Writes are queued and go through a temp file + rename, so two saves that
// overlap (a pairing finishing while "last used" is being recorded) can't
// leave a half-written file — which would read back as "no paired browsers".
let saveQueue: Promise<void> = Promise.resolve();
function saveTokens(): Promise<void> {
  const write = async (): Promise<void> => {
    const file: TokensFile = { v: 1, tokens: tokensCache };
    const tmp = tokensPath() + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(file), { mode: 0o600 });
    await fs.rename(tmp, tokensPath());
    lastTokenSave = Date.now();
  };
  saveQueue = saveQueue.then(write, write);
  return saveQueue;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function tokenMatches(provided: string): TokenRecord | null {
  for (const rec of tokensCache) {
    if (safeEqual(rec.token, provided)) return rec;
  }
  return null;
}

function touchToken(rec: TokenRecord): void {
  rec.lastUsed = Date.now();
  // "Last used" in Settings is read from disk after a restart, so persist it
  // now and then — but not on every request.
  if (Date.now() - lastTokenSave > 60_000) {
    lastTokenSave = Date.now();
    void saveTokens().catch(() => {
      /* best-effort */
    });
  }
}

function sixDigitCode(): string {
  const n = randomBytes(4).readUInt32BE(0) % 1_000_000;
  return n.toString().padStart(6, "0");
}

function clearPending(notify: boolean): void {
  if (pendingTimer) clearTimeout(pendingTimer);
  pendingTimer = null;
  if (!pending) return;
  pending = null;
  if (notify) broadcastToAll("bridge:pairing-cancelled");
}

function setPending(client: string, initiator: PendingPairing["initiator"]): string {
  clearPending(false);
  const code = sixDigitCode();
  pending = { code, client, createdAt: Date.now(), initiator, attempts: 0 };
  pendingTimer = setTimeout(() => {
    if (pending && pending.code === code) clearPending(true);
  }, PAIRING_TTL_MS);
  return code;
}

// App-initiated pairing: the user clicks "Pair new browser" inside the app
// and gets a code synchronously, with no dependency on IPC events between
// the bridge HTTP request and the renderer. Used as a fallback when the
// extension-initiated pair flow's IPC event gets lost or the renderer
// subscription isn't ready. Returns the code (and replaces any previous
// pending pairing).
export function startPairingFromApp(client: string): {
  code: string;
  expiresAt: number;
} {
  // Don't broadcast bridge:pairing-prompt — the Settings card is already
  // rendering the returned code. Broadcasting would also pop the
  // PairingOverlay modal, showing the same code in two places.
  pairFailures = [];
  const code = setPending(client, "app");
  return { code, expiresAt: Date.now() + PAIRING_TTL_MS };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
  });
  res.end(data);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body-too-large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse((await readBody(req)) || "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// --- Request perimeter -----------------------------------------------------
//
// The bridge listens on 127.0.0.1 only, but "only this machine" still includes
// every web page open in the user's browser: page JavaScript can fetch
// http://127.0.0.1:17321 too. Two cheap checks keep pages out without relying
// on anything the extension has to send:
//
//  1. Host must be the loopback name we listen on. A DNS-rebinding page
//     reaches us under its own hostname and fails here.
//  2. If the browser attached an Origin header, it must be an extension
//     origin. Browsers always attach Origin to cross-origin fetches from
//     pages (and to every POST), so a web page can't start or brute-force a
//     pairing. Extension service workers send their own extension origin or
//     none at all, and non-browser clients send none — both pass.

const EXTENSION_ORIGIN = /^(chrome-extension|moz-extension|safari-web-extension):\/\//i;

function hostAllowed(req: http.IncomingMessage): boolean {
  const host = String(req.headers.host ?? "").toLowerCase();
  return (
    host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}` || host === `[::1]:${PORT}`
  );
}

// --- Domain matching -------------------------------------------------------

// A site as the browser reports it: host, plus the port when the caller told
// us (null = unknown, "" = the scheme's default port).
type Site = { host: string; port: string | null };

function cleanHost(host: string): string {
  return host
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1") // IPv6 literals come bracketed from URL.hostname
    .replace(/\.$/, "")
    .replace(/^www\./, "");
}

function normalizeDomain(input: string): string {
  if (!input) return "";
  let s = input.trim().toLowerCase();
  // Allow callers to pass full URLs
  try {
    if (/^https?:\/\//.test(s)) s = new URL(s).hostname;
  } catch {
    /* fall through */
  }
  return cleanHost(s);
}

function siteOf(domainOrUrl: string, port?: unknown): Site {
  const host = normalizeDomain(domainOrUrl);
  if (typeof port === "string" && /^\d{0,5}$/.test(port)) return { host, port };
  try {
    if (/^https?:\/\//i.test(domainOrUrl.trim())) return { host, port: new URL(domainOrUrl.trim()).port };
  } catch {
    /* fall through */
  }
  return { host, port: null };
}

function entryUrl(entry: Entry): URL | null {
  if (!entry.url) return null;
  try {
    return new URL(/^https?:\/\//i.test(entry.url) ? entry.url : "https://" + entry.url);
  } catch {
    return null;
  }
}

function entryDomain(entry: Entry): string {
  if (!entry.url) return "";
  const u = entryUrl(entry);
  return cleanHost(u ? u.hostname : entry.url);
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const isIpLiteral = (host: string): boolean => IPV4.test(host) || host.includes(":");
const isLoopback = (host: string): boolean =>
  host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "::1";

// Hosts where every subdomain belongs to a different, unrelated customer. A
// login saved for the platform itself (say myshopify.com) must not be offered
// on someone else's subdomain (evil.myshopify.com), so these never match as a
// parent domain. Not a full public-suffix list — just the platforms where a
// stranger can put up a login form.
const SHARED_HOSTING_SUFFIXES = new Set([
  "github.io",
  "gitlab.io",
  "herokuapp.com",
  "vercel.app",
  "netlify.app",
  "pages.dev",
  "workers.dev",
  "web.app",
  "firebaseapp.com",
  "appspot.com",
  "azurewebsites.net",
  "cloudfront.net",
  "amazonaws.com",
  "myshopify.com",
  "blogspot.com",
  "wordpress.com",
  "tumblr.com",
  "wixsite.com",
  "webflow.io",
  "glitch.me",
  "replit.app",
  "replit.dev",
  "repl.co",
  "onrender.com",
  "fly.dev",
  "surge.sh",
  "ngrok.io",
  "ngrok.app",
  "ngrok-free.app",
  "trycloudflare.com",
  "github.dev",
  "app.github.dev",
  "githubpreview.dev",
  "gitpod.io",
  "csb.app",
  "stackblitz.io",
  "webcontainer.io",
  "notion.site",
  "carrd.co",
  "framer.website",
  "framer.app",
  "bubbleapps.io",
  "squarespace.com",
  "weebly.com",
  "substack.com",
  "medium.com",
  "ghost.io",
  "itch.io",
  "neocities.org",
  "netlify.com",
  "now.sh",
  "railway.app",
  "up.railway.app",
  "deno.dev",
  "supabase.co",
  "lovable.app",
  "bolt.new",
  "azurestaticapps.net",
  "cloudapp.azure.com",
  "blob.core.windows.net",
  "web.core.windows.net",
  "run.app",
  "cloudfunctions.net",
  "translate.goog",
  "sharepoint.com",
  "zendesk.com",
  "freshdesk.com",
  "atlassian.net",
  "slack.com",
  "salesforce.com",
  "force.com",
  "my.site.com",
  "hubspotpagebuilder.com",
  "typeform.com",
  "auth0.com",
  "okta.com",
  "onelogin.com",
]);

function domainMatches(target: string, candidate: string): boolean {
  if (!target || !candidate) return false;
  if (target === candidate) return true;
  // An IP address has no subdomains or parent domain: it matches itself only.
  if (isIpLiteral(target) || isIpLiteral(candidate)) return false;
  // Match parent domains in either direction (accounts.google.com ↔ google.com)
  const [long, short] =
    target.length > candidate.length ? [target, candidate] : [candidate, target];
  // A bare label ("com", "localhost") is never a parent of anything.
  if (!short.includes(".")) return false;
  if (SHARED_HOSTING_SUFFIXES.has(short)) return false;
  return long.endsWith("." + short);
}

function siteMatches(site: Site, entry: Entry): boolean {
  if (!domainMatches(site.host, entryDomain(entry))) return false;
  // On this machine the port is what tells one app from another (two dev
  // servers on localhost:3000 and localhost:8080 are unrelated), so a login
  // saved with a port only matches that port. Skipped when the caller didn't
  // say which port it is on (older extensions).
  if (site.port !== null && isLoopback(site.host)) {
    const saved = entryUrl(entry)?.port ?? "";
    if (saved && saved !== site.port) return false;
  }
  return true;
}

function allEntriesForSite(site: Site): Entry[] {
  return listEntries().filter((e) => siteMatches(site, e));
}

function entriesForSite(site: Site): { allowed: Entry[]; filteredOut: number } {
  const allowed: Entry[] = [];
  let filteredOut = 0;
  for (const e of allEntriesForSite(site)) {
    if (isAutofillAllowed(e)) allowed.push(e);
    else filteredOut++;
  }
  return { allowed, filteredOut };
}

// When the caller says which site it is filling (`domain`, and `port` for
// pages on this machine), refuse entries that don't belong to that site.
// Older extensions don't send it; for them the behaviour is unchanged.
function domainParamAllows(url: URL, entry: Entry): boolean {
  const domain = url.searchParams.get("domain");
  if (domain === null) return true;
  return siteMatches(siteOf(domain, url.searchParams.get("port") ?? undefined), entry);
}

function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (!hostAllowed(req)) {
    sendJson(res, 403, { error: "forbidden-host" });
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!EXTENSION_ORIGIN.test(origin)) {
      // A web page (or a sandboxed frame, whose origin is "null"). No CORS
      // headers either, so the page can't even read this response.
      sendJson(res, 403, { error: "forbidden-origin" });
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  if (req.method === "OPTIONS") {
    sendJson(res, 204, {});
    return;
  }

  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    sendJson(res, 404, { error: "not-found" });
    return;
  }
  const route = `${req.method} ${url.pathname}`;

  // Public endpoints
  if (route === "GET /status") {
    sendJson(res, 200, {
      ok: true,
      unlocked: isUnlocked(),
      app: "Keying",
      v: BRIDGE_VERSION,
      features: FEATURES,
    });
    return;
  }

  if (route === "POST /pair/start") {
    const parsed = await readJson(req);
    let client = "Unknown browser";
    if (parsed && typeof parsed.client === "string" && parsed.client.length < 80) {
      client = parsed.client;
    }
    // Don't blow away an app-initiated pending pairing — the user already
    // sees that code in the desktop app and is about to type it here.
    // Re-use it instead of replacing it (which would cause "wrong code" the
    // moment the user typed the one shown in the app).
    if (pending && pending.initiator === "app") {
      sendJson(res, 200, { ok: true, appInitiated: true });
      return;
    }
    const lockedFor = pairingLockedFor();
    if (lockedFor > 0) {
      sendJson(res, 429, { error: "too-many-attempts", retryAfterMs: lockedFor });
      return;
    }
    const code = setPending(client, "extension");
    broadcastToAll("bridge:pairing-prompt", { code, client });
    sendJson(res, 200, { ok: true });
    return;
  }

  if (route === "POST /pair/verify") {
    const parsed = await readJson(req);
    if (!parsed) {
      sendJson(res, 400, { error: "bad-request" });
      return;
    }
    const code = typeof parsed.code === "string" ? parsed.code.trim() : "";
    const client =
      typeof parsed.client === "string" && parsed.client.length < 80
        ? parsed.client
        : "Unknown browser";
    if (!pending) {
      sendJson(res, 400, { error: "no-pending-pairing" });
      return;
    }
    const lockedFor = pairingLockedFor();
    if (lockedFor > 0) {
      clearPending(true);
      sendJson(res, 429, { error: "too-many-attempts", retryAfterMs: lockedFor });
      return;
    }
    if (!safeEqual(pending.code, code)) {
      pairFailures.push(Date.now());
      pending.attempts += 1;
      if (pending.attempts >= MAX_PAIR_ATTEMPTS) {
        clearPending(true);
        sendJson(res, 429, { error: "too-many-attempts" });
        return;
      }
      sendJson(res, 401, {
        error: "invalid-code",
        attemptsLeft: MAX_PAIR_ATTEMPTS - pending.attempts,
      });
      return;
    }
    const token = randomBytes(32).toString("base64url");
    const rec: TokenRecord = {
      token,
      client,
      createdAt: Date.now(),
      lastUsed: Date.now(),
    };
    tokensCache.push(rec);
    await saveTokens();
    pairFailures = [];
    clearPending(false);
    broadcastToAll("bridge:pairing-completed", { client });
    sendJson(res, 200, { ok: true, token });
    return;
  }

  // Token-required endpoints
  const auth = req.headers.authorization ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
  const tokenRecord = bearer ? tokenMatches(bearer) : null;
  if (!tokenRecord) {
    sendJson(res, 401, { error: "unauthorized" });
    return;
  }
  touchToken(tokenRecord);

  // Works while locked: a browser must always be able to forget its pairing.
  if (route === "POST /unpair") {
    tokensCache = tokensCache.filter((t) => t !== tokenRecord);
    await saveTokens();
    broadcastToAll("bridge:clients-changed");
    sendJson(res, 200, { ok: true });
    return;
  }

  if (!isUnlocked()) {
    sendJson(res, 423, { error: "vault-locked" });
    return;
  }

  if (route === "GET /preferences") {
    const g = getGlobalSettings();
    sendJson(res, 200, { ok: true, autofillDisabled: !!g.autofillDisabled });
    return;
  }

  if (route === "POST /preferences") {
    const parsed = await readJson(req);
    if (!parsed) {
      sendJson(res, 400, { error: "bad-request" });
      return;
    }
    const patch: Record<string, unknown> = {};
    if (typeof parsed.autofillDisabled === "boolean") {
      patch.autofillDisabled = parsed.autofillDisabled || undefined;
    }
    await setGlobalSettings(patch);
    broadcastToAll("vault:global-settings-changed", getGlobalSettings());
    const g = getGlobalSettings();
    sendJson(res, 200, { ok: true, autofillDisabled: !!g.autofillDisabled });
    return;
  }

  if (route === "GET /query") {
    const site = siteOf(
      url.searchParams.get("domain") ?? "",
      url.searchParams.get("port") ?? undefined
    );
    const { allowed, filteredOut } = entriesForSite(site);
    const matches = allowed.map((e) => ({
      id: e.id,
      title: e.title,
      username: e.username,
      url: e.url,
      hasTotp: !!e.totpSecret,
    }));
    sendJson(res, 200, { ok: true, matches, filteredOut });
    return;
  }

  if (route === "GET /totp") {
    const id = url.searchParams.get("id") ?? "";
    const entry = listEntries().find((e) => e.id === id);
    if (!entry || !entry.totpSecret) {
      sendJson(res, 404, { error: "not-found" });
      return;
    }
    if (!isAutofillAllowed(entry)) {
      sendJson(res, 403, { error: "autofill-disabled" });
      return;
    }
    if (!domainParamAllows(url, entry)) {
      sendJson(res, 403, { error: "domain-mismatch" });
      return;
    }
    try {
      const { code, expiresInMs, periodMs } = totpAt(entry.totpSecret);
      sendJson(res, 200, { ok: true, code, expiresInMs, periodMs });
    } catch {
      sendJson(res, 500, { error: "totp-failed" });
    }
    return;
  }

  if (route === "GET /credentials") {
    const id = url.searchParams.get("id") ?? "";
    const entry = listEntries().find((e) => e.id === id);
    if (!entry) {
      sendJson(res, 404, { error: "not-found" });
      return;
    }
    if (!isAutofillAllowed(entry)) {
      sendJson(res, 403, { error: "autofill-disabled" });
      return;
    }
    if (!domainParamAllows(url, entry)) {
      sendJson(res, 403, { error: "domain-mismatch" });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      credentials: {
        id: entry.id,
        title: entry.title,
        username: entry.username,
        password: entry.password,
        url: entry.url,
      },
    });
    return;
  }

  if (route === "GET /generate") {
    const length = Math.min(
      Math.max(parseInt(url.searchParams.get("length") ?? "20", 10) || 20, 8),
      128
    );
    const password = generatePassword({
      length,
      uppercase: true,
      lowercase: true,
      digits: true,
      symbols: true,
    });
    sendJson(res, 200, { ok: true, password });
    return;
  }

  // "What would saving this login do?" — lets the extension decide between
  // offering to save a new login, offering to update a changed password, or
  // staying quiet, without the vault's passwords ever leaving the app.
  if (route === "POST /lookup") {
    const parsed = await readJson(req);
    if (!parsed) {
      sendJson(res, 400, { error: "bad-request" });
      return;
    }
    const username = str(parsed.username, 200);
    const password = str(parsed.password, 2000);
    const hintId = str(parsed.hintId, 100);
    const candidates = allEntriesForSite(
      siteOf(str(parsed.domain, 500) || str(parsed.url, 500), parsed.port)
    );
    // An entry the user has excluded from autofill stays out of the browser's
    // reach here too: the answer only says "leave this one alone".
    const describe = (status: string, e: Entry) =>
      isAutofillAllowed(e)
        ? { ok: true, status, id: e.id, title: e.title, username: e.username }
        : { ok: true, status: "excluded" };
    if (username) {
      const sameUser = candidates.filter((e) => e.username === username);
      const exact = sameUser.find((e) => e.password === password);
      if (exact) {
        sendJson(res, 200, describe("same", exact));
        return;
      }
      if (sameUser.length) {
        sendJson(res, 200, describe("changed", sameUser[0]));
        return;
      }
      // A password that was generated in the browser and saved before the
      // user had typed a username: same password, blank username.
      const blank = candidates.find((e) => !e.username && e.password === password);
      if (blank) {
        sendJson(res, 200, describe("missing-username", blank));
        return;
      }
      sendJson(res, 200, { ok: true, status: "new" });
      return;
    }
    // No username on the form (typical for change-password pages).
    const same = candidates.find((e) => e.password === password);
    if (same) {
      sendJson(res, 200, describe("same", same));
      return;
    }
    const hinted = hintId ? candidates.find((e) => e.id === hintId) : undefined;
    const only = hinted ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (only) {
      sendJson(res, 200, describe("changed", only));
      return;
    }
    sendJson(res, 200, { ok: true, status: "new" });
    return;
  }

  // Deliberately narrow: a paired browser can replace the password of an
  // entry that belongs to the site it is on, and fill in a blank username.
  // Nothing else is editable from the browser.
  if (route === "POST /update") {
    const parsed = await readJson(req);
    if (!parsed) {
      sendJson(res, 400, { error: "bad-request" });
      return;
    }
    const id = str(parsed.id, 100);
    const site = siteOf(str(parsed.domain, 500), parsed.port);
    const entry = listEntries().find((e) => e.id === id);
    if (!entry) {
      sendJson(res, 404, { error: "not-found" });
      return;
    }
    if (!site.host || !siteMatches(site, entry)) {
      sendJson(res, 403, { error: "domain-mismatch" });
      return;
    }
    if (!isAutofillAllowed(entry)) {
      sendJson(res, 403, { error: "autofill-disabled" });
      return;
    }
    const patch: Partial<Entry> = {};
    const password = typeof parsed.password === "string" ? parsed.password : "";
    if (password && password !== entry.password) {
      patch.password = password;
      // Password changes made from a web form can fail on the site's side
      // after we've saved. Keep the old one where the user can find it.
      if (entry.password) {
        const stamp = new Date().toISOString().slice(0, 10);
        const line = `Previous password (replaced ${stamp} from the browser): ${entry.password}`;
        patch.notes = entry.notes ? `${entry.notes}\n${line}` : line;
      }
    }
    const username = str(parsed.username, 200);
    if (username && entry.username && entry.username !== username) {
      sendJson(res, 409, { error: "username-set" });
      return;
    }
    if (username && !entry.username) {
      const clash = allEntriesForSite(site).some(
        (e) => e.id !== entry.id && e.username === username
      );
      if (clash) {
        sendJson(res, 409, { error: "duplicate" });
        return;
      }
      patch.username = username;
    }
    if (Object.keys(patch).length) {
      await updateEntry(entry.id, patch);
      broadcastToAll("vault:entries-changed");
    }
    sendJson(res, 200, { ok: true, id: entry.id });
    return;
  }

  if (route === "POST /save") {
    const parsed = await readJson(req);
    if (!parsed) {
      sendJson(res, 400, { error: "bad-request" });
      return;
    }
    const title = str(parsed.title, 120).trim();
    const username = str(parsed.username, 200);
    const password = typeof parsed.password === "string" ? parsed.password : "";
    const saveUrl = str(parsed.url, 500);
    const notes = str(parsed.notes, 500);
    if (!title) {
      sendJson(res, 400, { error: "title-required" });
      return;
    }
    if (!password) {
      sendJson(res, 400, { error: "password-required" });
      return;
    }
    const duplicate = allEntriesForSite(siteOf(saveUrl)).find((e) => e.username === username);
    if (duplicate) {
      sendJson(res, 409, { error: "duplicate", id: duplicate.id });
      return;
    }
    const created = await addEntry({
      title,
      username,
      password,
      url: saveUrl,
      notes,
      folder: "",
    });
    // Tell the renderer the vault grew so the list refreshes without a
    // manual reload. Same channel is reused for any other bridge-side
    // mutation.
    broadcastToAll("vault:entries-changed");
    sendJson(res, 200, { ok: true, id: created.id });
    return;
  }

  sendJson(res, 404, { error: "not-found" });
}

export async function startBridge(): Promise<void> {
  await loadTokens();
  if (server) return;
  server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      // eslint-disable-next-line no-console
      console.error("Bridge error", err);
      try {
        if (!res.headersSent) sendJson(res, 500, { error: "internal" });
      } catch {
        /* ignore */
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server!.once("error", reject);
    server!.listen(PORT, "127.0.0.1", () => resolve());
  });
}

export async function stopBridge(): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
}

export async function listPairedClients(): Promise<{ client: string; createdAt: number; lastUsed: number }[]> {
  await loadTokens();
  return tokensCache.map((t) => ({
    client: t.client,
    createdAt: t.createdAt,
    lastUsed: t.lastUsed,
  }));
}

export async function revokeAllTokens(): Promise<void> {
  tokensCache = [];
  await saveTokens();
}

export function cancelPendingPairing(): void {
  clearPending(false);
}
