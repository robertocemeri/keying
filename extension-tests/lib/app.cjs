// Runs the desktop app's real bridge (electron/bridge.ts) inside Node, with
// the two things it can't have here replaced by small stand-ins: Electron
// itself, and the encrypted vault. Everything the extension talks to — routes,
// status codes, pairing, domain matching — is the shipped code.

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const ROOT = path.join(__dirname, "..", "..");

const state = {
  unlocked: true,
  entries: [],
  settings: {},
  failSettings: false,
  events: [], // what the app would have sent to its windows
  requests: [], // every request that reached the bridge
  legacy: false, // behave like the app before bridge v2
  server: null,
  seq: 0,
};
globalThis.__keyingTestApp = state;

const VAULT_STUB = `
const s = globalThis.__keyingTestApp;
const need = () => { if (!s.unlocked) throw new Error("Vault is locked"); };
exports.isUnlocked = () => s.unlocked;
exports.listEntries = () => { need(); return [...s.entries].sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase())); };
exports.isAutofillAllowed = (e) => !s.settings.autofillDisabled && !e.autofillDisabled;
exports.getGlobalSettings = () => { need(); return { ...s.settings }; };
exports.setGlobalSettings = async (patch) => {
  need();
  if (s.failSettings) throw new Error("disk full");
  s.settings = { ...s.settings, ...patch };
  if (s.settings.autofillDisabled !== true) delete s.settings.autofillDisabled;
};
exports.addEntry = async (input) => {
  need();
  const now = Date.now();
  const entry = { ...input, id: "new-" + ++s.seq, createdAt: now, updatedAt: now };
  s.entries.push(entry);
  return entry;
};
exports.updateEntry = async (id, patch) => {
  need();
  const i = s.entries.findIndex((e) => e.id === id);
  if (i < 0) throw new Error("Entry not found");
  s.entries[i] = { ...s.entries[i], ...patch, id, updatedAt: Date.now() };
  return s.entries[i];
};
`;

const ELECTRON_STUB = `
const s = globalThis.__keyingTestApp;
exports.app = { getPath: () => s.userData };
exports.BrowserWindow = {
  getAllWindows: () => [
    { isDestroyed: () => false, webContents: { send: (channel, ...args) => s.events.push({ channel, args }) } },
  ],
};
`;

let bridge = null;

function build() {
  let ts;
  try {
    ts = require(path.join(ROOT, "node_modules", "typescript"));
  } catch {
    throw new Error("TypeScript not found. Run `npm install` in the repository root first.");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "keying-bridge-"));
  for (const name of ["bridge", "totp", "crypto"]) {
    const src = fs.readFileSync(path.join(ROOT, "electron", name + ".ts"), "utf8");
    const out = ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    fs.writeFileSync(path.join(dir, name + ".js"), out.outputText);
  }
  fs.writeFileSync(path.join(dir, "vault.js"), VAULT_STUB);
  fs.mkdirSync(path.join(dir, "node_modules", "electron"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "electron", "index.js"), ELECTRON_STUB);
  state.userData = dir;
  return dir;
}

// Answers the way the app did before bridge v2, for the routes that changed.
function legacyAnswer(req, res) {
  const url = new URL(req.url, "http://x");
  const json = (code, body) => {
    res.writeHead(code, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/status") {
    json(200, { ok: true, unlocked: state.unlocked, app: "Keying", v: 1 });
    return true;
  }
  if (["/lookup", "/update", "/unpair"].includes(url.pathname)) {
    json(404, { error: "not-found" });
    return true;
  }
  if (url.searchParams.has("domain") && ["/credentials", "/totp"].includes(url.pathname)) {
    url.searchParams.delete("domain");
    req.url = url.pathname + url.search;
  }
  return false;
}

async function start() {
  if (!bridge) bridge = require(path.join(build(), "bridge.js"));
  if (state.server) return;
  const realCreate = http.createServer;
  http.createServer = function (listener) {
    const server = realCreate.call(http, (req, res) => {
      state.requests.push({ method: req.method, path: req.url.split("?")[0], url: req.url, at: Date.now() });
      if (state.legacy && legacyAnswer(req, res)) return;
      listener(req, res);
    });
    state.server = server;
    return server;
  };
  try {
    await bridge.startBridge();
  } finally {
    http.createServer = realCreate;
  }
}

async function stop() {
  if (!state.server) return;
  state.server.closeAllConnections();
  await bridge.stopBridge();
  state.server = null;
}

module.exports = {
  state,
  start,
  stop,
  startPairingFromApp: (name) => bridge.startPairingFromApp(name || "Test browser"),
  revokeAllTokens: () => bridge.revokeAllTokens(),
  listPairedClients: () => bridge.listPairedClients(),
};
