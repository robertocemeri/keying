// Background worker: the only part of the extension that talks to the Keying
// app (HTTP on loopback) and the only part that holds the pairing token.
//
// Two kinds of callers send messages here:
//   - the popup (an extension page) — trusted, may name any site;
//   - content scripts — they run inside web pages, so the site they act for is
//     taken from the browser's record of the sender, never from the message.

const BRIDGE_URL = "http://127.0.0.1:17321";
const TOKEN_KEY = "vault.token";
const APP_DOWNLOAD_URL = "https://keying.app/";
const REQUEST_TIMEOUT_MS = 5000;

// On first install, open the download page in a new tab so users discover the
// companion app — without it the extension can't reach the loopback bridge and
// silently does nothing. Only fires on "install", not on update.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") {
    chrome.tabs.create({ url: APP_DOWNLOAD_URL });
  }
});

// The pairing token lives in extension storage. Content scripts run inside web
// pages and never need it, so keep storage closed to them where the browser
// allows that (Chrome; Firefox doesn't offer this for local storage).
try {
  const closing = chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
  if (closing && typeof closing.catch === "function") closing.catch(() => {});
} catch {
  /* not supported in this browser */
}

function clientName() {
  // The host app uses this to label the pairing prompt.
  const ua = (globalThis.navigator && navigator.userAgent) || "";
  if (ua.includes("Firefox")) return "Firefox";
  if (ua.includes("Edg/")) return "Edge";
  if (ua.includes("Arc/")) return "Arc";
  if (ua.includes("Brave")) return "Brave";
  if (ua.includes("Safari") && !ua.includes("Chrome")) return "Safari";
  return "Chrome";
}

async function getToken() {
  const data = await chrome.storage.local.get(TOKEN_KEY);
  return data[TOKEN_KEY] || null;
}

async function setToken(token) {
  await chrome.storage.local.set({ [TOKEN_KEY]: token });
}

async function clearToken() {
  await chrome.storage.local.remove(TOKEN_KEY);
}

// Never throws. `status` is 0 when the app couldn't be reached at all.
async function fetchJson(path, init = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(BRIDGE_URL + path, {
      cache: "no-store",
      ...init,
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    let body;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { error: "bad-json" };
    }
    return { status: res.status, body: body && typeof body === "object" ? body : {} };
  } catch {
    return { status: 0, body: { error: "unreachable" } };
  } finally {
    clearTimeout(timer);
  }
}

async function authedJson(path, init = {}) {
  const token = await getToken();
  if (!token) return { status: 401, body: { error: "not-paired" } };
  return fetchJson(path, {
    ...init,
    headers: { Authorization: "Bearer " + token, ...(init.headers || {}) },
  });
}

function postJson(path, payload) {
  return authedJson(path, { method: "POST", body: JSON.stringify(payload) });
}

function fail(status, body, fallback) {
  return { ok: false, status, error: (body && body.error) || fallback };
}

// What the installed app can do. Older apps don't report `features`; for them
// every optional capability is simply absent and callers fall back.
let featureCache = { at: 0, features: [] };

async function status() {
  const { status: code, body } = await fetchJson("/status");
  if (code !== 200) return { reachable: false, unlocked: false, features: [] };
  const features = Array.isArray(body.features) ? body.features : [];
  featureCache = { at: Date.now(), features };
  return { reachable: true, unlocked: !!body.unlocked, features };
}

async function hasFeature(name) {
  if (Date.now() - featureCache.at > 60_000) await status();
  return featureCache.features.includes(name);
}

async function pairStart() {
  const { status: code, body } = await fetchJson("/pair/start", {
    method: "POST",
    body: JSON.stringify({ client: clientName() }),
  });
  if (code === 200) return { ok: true, appInitiated: !!body.appInitiated };
  return fail(code, body, "pair-start-failed");
}

async function pairVerify(code) {
  const { status: http, body } = await fetchJson("/pair/verify", {
    method: "POST",
    body: JSON.stringify({ code, client: clientName() }),
  });
  if (http === 200 && body.token) {
    await setToken(body.token);
    notifyTabs();
    return { ok: true };
  }
  return {
    ok: false,
    status: http,
    error: body.error || "verify-failed",
    attemptsLeft: typeof body.attemptsLeft === "number" ? body.attemptsLeft : undefined,
  };
}

async function unpair() {
  // Ask the app to forget this browser's token too (newer apps only). The
  // local token is dropped either way.
  if (await getToken()) await postJson("/unpair", {});
  await clearToken();
  notifyTabs();
  return { ok: true };
}

// `port` matters only for sites on this machine (localhost:3000 and
// localhost:8080 are different apps); the app ignores it everywhere else.
function siteParams(domain, port) {
  return "domain=" + encodeURIComponent(domain) + (typeof port === "string" ? "&port=" + encodeURIComponent(port) : "");
}

async function query(domain, port) {
  if (!domain) return { ok: true, matches: [], filteredOut: 0 };
  const { status: code, body } = await authedJson("/query?" + siteParams(domain, port));
  if (code === 200) {
    return {
      ok: true,
      matches: Array.isArray(body.matches) ? body.matches : [],
      filteredOut: typeof body.filteredOut === "number" ? body.filteredOut : 0,
    };
  }
  return fail(code, body, "query-failed");
}

// An entry may only be handed to a page if it belongs to that page's site.
// The app enforces this itself when it's new enough (`domain` param); the
// query below enforces it for older apps too.
async function entryBelongsTo(id, domain, port) {
  const q = await query(domain, port);
  if (!q.ok) return q;
  if (!q.matches.some((m) => m.id === id)) {
    return { ok: false, status: 403, error: "domain-mismatch" };
  }
  return { ok: true };
}

async function credentials(id, domain, port) {
  if (domain) {
    const allowed = await entryBelongsTo(id, domain, port);
    if (!allowed.ok) return allowed;
  }
  const suffix = domain ? "&" + siteParams(domain, port) : "";
  const { status: code, body } = await authedJson(
    "/credentials?id=" + encodeURIComponent(id) + suffix
  );
  if (code === 200) return { ok: true, credentials: body.credentials };
  return fail(code, body, "credentials-failed");
}

async function totp(id, domain, port) {
  if (domain) {
    const allowed = await entryBelongsTo(id, domain, port);
    if (!allowed.ok) return allowed;
  }
  const suffix = domain ? "&" + siteParams(domain, port) : "";
  const { status: code, body } = await authedJson("/totp?id=" + encodeURIComponent(id) + suffix);
  if (code === 200) return { ok: true, code: body.code, expiresInMs: body.expiresInMs };
  return fail(code, body, "totp-failed");
}

async function getPreferences() {
  const { status: code, body } = await authedJson("/preferences");
  if (code === 200) return { ok: true, autofillDisabled: !!body.autofillDisabled };
  return fail(code, body, "prefs-failed");
}

async function setPreferences(patch) {
  const { status: code, body } = await postJson("/preferences", patch);
  if (code === 200) {
    notifyTabs();
    return { ok: true, autofillDisabled: !!body.autofillDisabled };
  }
  return fail(code, body, "prefs-failed");
}

async function saveLogin(payload) {
  const { status: code, body } = await postJson("/save", payload);
  if (code === 200) return { ok: true, id: body.id };
  return { ...fail(code, body, "save-failed"), id: body.id };
}

async function lookup(payload) {
  if (!(await hasFeature("lookup"))) return { ok: false, status: 404, error: "unsupported" };
  const { status: code, body } = await postJson("/lookup", payload);
  if (code === 200 && typeof body.status === "string") {
    return { ok: true, result: body.status, id: body.id, title: body.title, username: body.username };
  }
  return fail(code, body, "lookup-failed");
}

async function updateLogin(payload) {
  if (!(await hasFeature("update"))) return { ok: false, status: 404, error: "unsupported" };
  const { status: code, body } = await postJson("/update", payload);
  if (code === 200) return { ok: true, id: body.id };
  return fail(code, body, "update-failed");
}

async function generate(length) {
  const len = Math.min(Math.max(parseInt(length, 10) || 20, 8), 128);
  const { status: code, body } = await authedJson("/generate?length=" + len);
  if (code === 200) return { ok: true, password: body.password };
  return fail(code, body, "generate-failed");
}

// Content scripts keep short-lived state here (a login waiting for the "Save?"
// prompt, which entry was last filled) so it survives the navigation after a
// form submit. storage.session is memory-only and is left at its default
// access level, so page-side scripts can't read it directly — everything goes
// through these handlers, which pin each key to the sender's own site.
const SESSION_NAMES = new Set(["pending", "lastFill", "ident"]);

function sessionKey(name, site) {
  return name + ":" + site;
}

// Tell open tabs that pairing or preferences changed so in-page UI appears or
// disappears without a reload. Tabs without our content script just reject.
function notifyTabs() {
  chrome.tabs.query({}, (tabs) => {
    if (chrome.runtime.lastError || !tabs) return;
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      try {
        const p = chrome.tabs.sendMessage(tab.id, { type: "keying:refresh" });
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {
        /* no receiver */
      }
    }
  });
}

function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function portOf(url) {
  try {
    return new URL(url).port; // "" for the scheme's default port
  } catch {
    return "";
  }
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

// "page" = a content script inside a web page; "extension" = our own popup.
function classifySender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return { kind: "foreign" };
  const url = sender.url || "";
  const own = chrome.runtime.getURL("");
  if (url.startsWith(own)) return { kind: "extension" };
  if (sender.tab) {
    const where = url || sender.tab.url || "";
    const host = hostOf(where);
    if (host) return { kind: "page", host, port: portOf(where), origin: originOf(where) };
  }
  return { kind: "foreign" };
}

async function handlePage(msg, who) {
  const host = who.host;
  const port = who.port;
  const site = port ? host + ":" + port : host; // session data is kept per site
  switch (msg.type) {
    case "status":
      return status();
    case "query":
      return query(host, port);
    case "credentials":
      return credentials(String(msg.id || ""), host, port);
    case "totp":
      return totp(String(msg.id || ""), host, port);
    case "generate":
      return generate(msg.length);
    case "lookup":
      return lookup({
        domain: host,
        port,
        username: String(msg.username || ""),
        password: String(msg.password || ""),
        hintId: String(msg.hintId || ""),
      });
    case "save-login": {
      const p = msg.payload || {};
      return saveLogin({
        title: String(p.title || host).slice(0, 120),
        url: who.origin,
        username: String(p.username || ""),
        password: String(p.password || ""),
        notes: String(p.notes || "").slice(0, 500),
      });
    }
    case "update-login":
      return updateLogin({
        id: String(msg.id || ""),
        domain: host,
        port,
        username: typeof msg.username === "string" ? msg.username : undefined,
        password: typeof msg.password === "string" ? msg.password : undefined,
      });
    case "session-get": {
      if (!SESSION_NAMES.has(msg.name)) return { ok: false, error: "bad-name" };
      const key = sessionKey(msg.name, site);
      const data = await chrome.storage.session.get(key);
      return { ok: true, value: data[key] ?? null };
    }
    case "session-set": {
      if (!SESSION_NAMES.has(msg.name)) return { ok: false, error: "bad-name" };
      await chrome.storage.session.set({ [sessionKey(msg.name, site)]: msg.value });
      return { ok: true };
    }
    case "session-remove": {
      if (!SESSION_NAMES.has(msg.name)) return { ok: false, error: "bad-name" };
      await chrome.storage.session.remove(sessionKey(msg.name, site));
      return { ok: true };
    }
    default:
      return { ok: false, error: "unknown-message" };
  }
}

async function handleExtension(msg) {
  switch (msg.type) {
    case "status":
      return status();
    case "has-token":
      return { ok: true, paired: !!(await getToken()) };
    case "pair-start":
      return pairStart();
    case "pair-verify":
      return pairVerify(String(msg.code || ""));
    case "unpair":
      return unpair();
    case "query":
      return query(hostOf("https://" + String(msg.domain || "")), typeof msg.port === "string" ? msg.port : undefined);
    case "credentials":
      return credentials(String(msg.id || ""), "");
    case "totp":
      return totp(String(msg.id || ""), "");
    case "get-prefs":
      return getPreferences();
    case "set-prefs":
      return setPreferences(msg.patch || {});
    default:
      return { ok: false, error: "unknown-message" };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || msg.type.startsWith("keying:")) return false;
  const who = classifySender(sender);
  if (who.kind === "foreign") {
    sendResponse({ ok: false, error: "forbidden" });
    return false;
  }
  (who.kind === "page" ? handlePage(msg, who) : handleExtension(msg))
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true; // keep channel open for async sendResponse
});
