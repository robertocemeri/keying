const $ = (id) => document.getElementById(id);

const APP_DOWNLOAD_URL = "https://keying.app/";
const IS_MAC =
  /Mac|iPhone|iPad/.test(navigator.platform || "") || /Mac OS X/.test(navigator.userAgent || "");

const ICONS = {
  copy: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 3.6V3.3A1.3 1.3 0 0 0 9.2 2H3.8A1.8 1.8 0 0 0 2 3.8v5.4a1.3 1.3 0 0 0 1.3 1.3h.3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  clock:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.9V8l2.1 1.4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  check:
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.4l3 3 6-6.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

$("btn-get-app").href = APP_DOWNLOAD_URL;

// Never throws: a background worker that is asleep, restarting or gone comes
// back as a plain failure the UI can show.
async function send(msg) {
  try {
    return (await chrome.runtime.sendMessage(msg)) || { ok: false, error: "no-response" };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function setPill(text, kind) {
  const pill = $("status-pill");
  pill.textContent = text;
  pill.className = "pill " + (kind || "");
}

const VIEWS = ["view-loading", "view-status", "view-pair", "view-matches"];
let currentView = "view-loading";
function show(view) {
  currentView = view;
  for (const id of VIEWS) $(id).hidden = id !== view;
}

function showStatus({ title, detail, pair = false, getApp = false, retry = false }) {
  $("status-title").textContent = title;
  $("status-detail").textContent = detail;
  $("status-err").hidden = true;
  $("btn-pair").hidden = !pair;
  $("btn-get-app").hidden = !getApp;
  $("btn-retry").hidden = !retry;
  show("view-status");
}

function notice(text, kind) {
  const n = $("notice");
  n.textContent = text;
  n.className = "notice " + (kind || "");
  n.hidden = !text;
}

// While the popup is waiting on the app (not running, or locked), keep
// checking so it moves on by itself the moment the user launches or unlocks
// Keying — no "close and reopen this popup".
let waitTimer = 0;
let waitingFor = "";
function waitFor(state) {
  waitingFor = state;
  if (waitTimer) return;
  waitTimer = setInterval(async () => {
    const s = await send({ type: "status" });
    const now = !s.reachable ? "offline" : !s.unlocked ? "locked" : "ready";
    if (now !== waitingFor) refresh();
  }, 1500);
}
function stopWaiting() {
  clearInterval(waitTimer);
  waitTimer = 0;
  waitingFor = "";
}

// The tab the popup acts on. `?tab=<id>` lets the test harness open the popup
// as an ordinary page and still point it at a site.
async function targetTab() {
  const forced = parseInt(new URLSearchParams(location.search).get("tab") || "", 10);
  try {
    if (forced) return await chrome.tabs.get(forced);
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab || null;
  } catch {
    return null;
  }
}

function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function portOf(url) {
  try {
    return new URL(url).port;
  } catch {
    return "";
  }
}

function showLocked() {
  setPill("Locked", "warn");
  showStatus({
    title: "Keying is locked",
    detail: "Unlock Keying on your Mac with Touch ID or your master password. This will update by itself.",
    retry: true,
  });
  waitFor("locked");
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    await refreshInner();
  } finally {
    refreshing = false;
  }
}

async function refreshInner() {
  const s = await send({ type: "status" });
  if (!s.reachable) {
    setPill("Offline", "err");
    if (currentView === "view-pair") return; // keep what the user is typing; verify will report it
    if (!IS_MAC) {
      showStatus({
        title: "Keying needs the Mac app",
        detail:
          "Keying is a local password manager. This extension talks to a companion app that currently runs on macOS only.",
        getApp: true,
      });
    } else {
      showStatus({
        title: "Keying isn't running",
        detail: "Open the Keying app on your Mac and this will connect by itself. Don't have it yet?",
        getApp: true,
        retry: true,
      });
    }
    waitFor("offline");
    return;
  }

  const t = await send({ type: "has-token" });
  if (!t.ok) {
    setPill("Error", "err");
    showStatus({
      title: "Something went wrong",
      detail: "The extension couldn't read its own settings. Try again in a moment.",
      retry: true,
    });
    stopWaiting();
    return;
  }
  if (!t.paired) {
    stopWaiting();
    if (currentView === "view-pair") return;
    setPill("Setup", "warn");
    showStatus({
      title: "Not paired yet",
      detail: "Pair this browser with the Keying app to start filling logins.",
      pair: true,
    });
    return;
  }

  if (!s.unlocked) {
    showLocked();
    return;
  }

  stopWaiting();
  setPill("Connected", "ok");
  await showMatches();
}

function setPrefs(paused) {
  $("pause-toggle").checked = !paused;
  $("prefs-state").textContent = paused ? "Paused everywhere" : "On for all sites";
  $("prefs-row").classList.toggle("paused", !!paused);
}

async function showMatches() {
  const tab = await targetTab();
  const host = hostOf((tab && tab.url) || "");
  $("matches-title").textContent = host ? "Logins for " + host : "Logins";
  $("matches-list").textContent = "";
  $("no-matches").hidden = true;
  $("unpair-confirm").hidden = true;
  $("btn-unpair").hidden = false;
  notice("");
  show("view-matches");

  const prefs = await send({ type: "get-prefs" });
  if (prefs.ok) setPrefs(prefs.autofillDisabled);

  const empty = (text) => {
    $("no-matches").textContent = text;
    $("no-matches").hidden = false;
  };

  if (!host) {
    empty("Open a website to see its logins here.");
    return;
  }

  const q = await send({ type: "query", domain: host, port: portOf(tab.url) });
  if (!q.ok) {
    if (q.status === 423) {
      // Locked between the status check and this request.
      showLocked();
    } else if (q.status === 401) {
      empty("Keying no longer recognises this browser. Unpair below, then pair again.");
    } else if (!q.status) {
      empty("Couldn't reach Keying. Is the app still running?");
    } else {
      empty("Couldn't load logins (error " + q.status + ").");
    }
    return;
  }
  if (!q.matches.length) {
    if (q.filteredOut > 0) {
      empty(
        q.filteredOut === 1
          ? "1 login for this site is excluded from autofill."
          : q.filteredOut + " logins for this site are excluded from autofill."
      );
    } else {
      empty("No logins saved for this site yet.");
    }
    return;
  }
  for (const m of q.matches) $("matches-list").appendChild(matchRow(m, tab));
}

// Turns one of the ICONS strings into an <svg> node by parsing it.
function icon(markup) {
  const doc = new DOMParser().parseFromString(
    markup.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" '),
    "image/svg+xml"
  );
  return document.importNode(doc.documentElement, true);
}

function iconButton(cls, label, svg, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "icon-btn " + cls;
  b.title = label;
  b.setAttribute("aria-label", label);
  b.replaceChildren(icon(svg));
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {
      if (await onClick()) {
        b.replaceChildren(icon(ICONS.check));
        b.classList.add("done");
        setTimeout(() => {
          b.replaceChildren(icon(svg));
          b.classList.remove("done");
        }, 1400);
      }
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function failureText(r, what) {
  if (r.status === 423) return "Keying is locked. Unlock the app and try again.";
  if (r.status === 403) return "Autofill is turned off for this entry.";
  if (r.status === 404) return "That entry no longer exists.";
  if (!r.status) return "Couldn't reach Keying. Is the app still running?";
  return "Couldn't " + what + ".";
}

function matchRow(m, tab) {
  const li = document.createElement("li");
  li.className = "match-row";

  const title = m.title || "(untitled)";
  const fill = document.createElement("button");
  fill.type = "button";
  fill.className = "match-fill";
  fill.title = "Fill " + (m.username || title) + " on this page";
  const avatar = document.createElement("span");
  avatar.className = "avatar";
  avatar.textContent = (title.trim() || m.username || "?").charAt(0);
  const text = document.createElement("span");
  text.className = "match-text";
  const t1 = document.createElement("span");
  t1.className = "title";
  t1.textContent = title;
  const t2 = document.createElement("span");
  t2.className = "sub";
  t2.textContent = m.username || "No username";
  text.append(t1, t2);
  fill.append(avatar, text);
  fill.addEventListener("click", async () => {
    fill.disabled = true;
    const r = await fillInTab(tab, m.id);
    fill.disabled = false;
    if (r.ok) {
      window.close();
      return;
    }
    if (r.error === "no-fields") {
      notice("No login fields found on this page. You can copy the password instead.");
    } else if (r.error === "no-page") {
      notice("Keying can't fill on this page. Copy the password instead.");
    } else if (r.error === "not-for-this-site") {
      notice("That login belongs to a different site.", "error");
    } else {
      notice(failureText(r, "fill that login"), "error");
    }
  });
  li.appendChild(fill);

  li.appendChild(
    iconButton("", "Copy password", ICONS.copy, async () => {
      const r = await send({ type: "credentials", id: m.id });
      if (!r.ok) {
        notice(failureText(r, "get that password"), "error");
        return false;
      }
      if (!(await copy(r.credentials.password || ""))) {
        notice("Couldn't copy to the clipboard.", "error");
        return false;
      }
      notice("Password copied.", "good");
      return true;
    })
  );

  if (m.hasTotp) {
    li.appendChild(
      iconButton("totp", "Copy 2FA code", ICONS.clock, async () => {
        const r = await send({ type: "totp", id: m.id });
        if (!r.ok) {
          notice(failureText(r, "get the 2FA code"), "error");
          return false;
        }
        if (!(await copy(r.code || ""))) {
          notice("Couldn't copy to the clipboard.", "error");
          return false;
        }
        const secs = Math.max(1, Math.round((r.expiresInMs || 0) / 1000));
        notice("2FA code copied. It changes in " + secs + "s.", "good");
        return true;
      })
    );
  }
  return li;
}

// Ask the page's content script to fill. The popup never handles the password
// itself: the content script fetches it, after the background worker has
// checked the entry belongs to that page's site.
async function fillInTab(tab, id) {
  if (!tab || tab.id === undefined) return { ok: false, error: "no-page" };
  const ask = async () => {
    try {
      return (await chrome.tabs.sendMessage(tab.id, { type: "keying:fill", id })) || null;
    } catch {
      return null;
    }
  };
  let r = await ask();
  if (!r) {
    // Nothing in that tab answered: it was open before the extension was
    // installed or updated. Put a fresh content script in and ask again.
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
      r = await ask();
    } catch {
      r = null;
    }
  }
  return r || { ok: false, error: "no-page" };
}

// --- Pairing ---

const TOO_MANY_CODES =
  "Too many wrong codes. Wait a few minutes, or create a code in the Keying app: Settings → Paired browsers → Generate pairing code.";

function pairError(text) {
  $("pair-err").textContent = text;
  $("pair-err").hidden = !text;
}

async function startPairing() {
  $("btn-pair").disabled = true;
  const r = await send({ type: "pair-start" });
  $("btn-pair").disabled = false;
  if (!r.ok) {
    $("status-err").textContent =
      r.error === "too-many-attempts"
        ? TOO_MANY_CODES
        : "Couldn't reach Keying. Make sure the app is open, then try again.";
    $("status-err").hidden = false;
    return;
  }
  $("code").value = "";
  pairError("");
  show("view-pair");
  setTimeout(() => $("code").focus(), 50);
}

let verifying = false;
async function verify() {
  if (verifying) return;
  const code = ($("code").value || "").trim();
  if (!/^\d{6}$/.test(code)) {
    pairError("Enter the 6-digit code shown in the Keying app.");
    return;
  }
  verifying = true;
  $("btn-verify").disabled = true;
  const r = await send({ type: "pair-verify", code });
  verifying = false;
  $("btn-verify").disabled = false;
  if (r.ok) {
    show("view-loading");
    refresh();
    return;
  }
  if (r.error === "invalid-code") {
    const left = typeof r.attemptsLeft === "number" ? r.attemptsLeft : null;
    pairError(
      left === null ? "Wrong code. Try again." : "Wrong code. " + left + (left === 1 ? " try left." : " tries left.")
    );
    $("code").select();
  } else if (r.error === "too-many-attempts" || r.error === "no-pending-pairing") {
    // The code is gone on the app's side (used up, cancelled or timed out).
    // Start a fresh one straight away so there is a code to type.
    const again = await send({ type: "pair-start" });
    $("code").value = "";
    if (again.ok) {
      pairError(
        (r.error === "too-many-attempts" ? "Too many wrong codes." : "That code has expired.") +
          " Keying is showing a new one."
      );
    } else if (again.error === "too-many-attempts") {
      pairError(TOO_MANY_CODES);
    } else {
      pairError("That code is no longer valid. Open Keying and try again.");
    }
    $("code").focus();
  } else if (!r.status) {
    pairError("Couldn't reach Keying. Is the app still open?");
  } else {
    pairError("Pairing failed. Try again.");
  }
}

$("btn-pair").addEventListener("click", startPairing);
$("btn-cancel-pair").addEventListener("click", () => {
  show("view-loading");
  refresh();
});
$("btn-verify").addEventListener("click", verify);
$("code").addEventListener("input", () => {
  const digits = $("code").value.replace(/\D/g, "").slice(0, 6);
  if (digits !== $("code").value) $("code").value = digits;
  pairError("");
  if (digits.length === 6) verify();
});
$("code").addEventListener("keydown", (e) => {
  if (e.key === "Enter") verify();
});

$("btn-retry").addEventListener("click", refresh);

// --- Unpair (two steps, so one stray click doesn't drop the pairing) ---

$("btn-unpair").addEventListener("click", () => {
  $("btn-unpair").hidden = true;
  $("unpair-confirm").hidden = false;
  $("btn-unpair-no").focus();
});
$("btn-unpair-no").addEventListener("click", () => {
  $("unpair-confirm").hidden = true;
  $("btn-unpair").hidden = false;
});
$("btn-unpair-yes").addEventListener("click", async () => {
  await send({ type: "unpair" });
  show("view-loading");
  refresh();
});

$("pause-toggle").addEventListener("change", async (e) => {
  const wantOn = e.target.checked;
  e.target.disabled = true;
  const r = await send({ type: "set-prefs", patch: { autofillDisabled: !wantOn } });
  e.target.disabled = false;
  if (r.ok) {
    setPrefs(r.autofillDisabled);
    notice("");
  } else {
    // Put the switch back where the app actually is.
    setPrefs(wantOn);
    notice(failureText(r, "change that setting"), "error");
  }
});

refresh();
