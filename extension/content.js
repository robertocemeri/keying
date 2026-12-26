// Keying content script.
//
// Finds login, sign-up and 2FA fields, and offers to fill them from the Keying
// app. Everything it draws lives in one closed shadow root, so the page's CSS
// can't restyle it and the page's scripts can't read it. Secrets are fetched
// from the background worker only at the moment of a fill.
//
// Layout rule that everything else follows: Keying never sits on top of
// something the site put in or next to a field, and never takes a click that
// was meant for the site.

(() => {
  "use strict";

  if (location.protocol !== "http:" && location.protocol !== "https:") return;
  if (window.top !== window) return;
  // One live instance per page. After the extension updates, the old instance
  // is still in the page but can no longer reach the background worker; a
  // fresh injection (from the popup) replaces it instead of bowing out.
  if (typeof window.__keyingAlive === "function") {
    let alive = false;
    try {
      alive = window.__keyingAlive();
    } catch {
      alive = false;
    }
    if (alive) return;
    try {
      if (typeof window.__keyingStop === "function") window.__keyingStop();
    } catch {
      /* the old instance is already gone */
    }
  }

  const HOST = location.hostname.replace(/^www\./, "");
  const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || "");
  const IS_EDGE = /\bEdg\//.test(navigator.userAgent || "");

  // Everything registered through `on` is removed in one go by teardown(),
  // and can be put back by rebind() (see watchRoot).
  const life = new AbortController();
  const bound = [];
  const on = (target, type, fn, opts) => {
    const options = { ...(opts || {}), signal: life.signal };
    bound.push([target, type, fn, options]);
    target.addEventListener(type, fn, options);
  };
  // Adding a listener that is still there is a no-op, so this is safe to call
  // whether or not the page wiped them.
  const rebind = () => {
    for (const [target, type, fn, options] of bound) target.addEventListener(type, fn, options);
  };
  let dead = false;
  window.__keyingAlive = () => !dead && !!(chrome.runtime && chrome.runtime.id);
  window.__keyingStop = () => teardown();

  // --- Talking to the background worker ------------------------------------

  async function send(msg) {
    if (dead) return { ok: false, dead: true };
    try {
      if (!chrome.runtime || !chrome.runtime.id) throw new Error("context invalidated");
      const r = await chrome.runtime.sendMessage(msg);
      return r || { ok: false, error: "no-response" };
    } catch (e) {
      const text = String((e && e.message) || e);
      if (/context invalidated/i.test(text)) {
        // The extension was updated or reloaded underneath this page. Nothing
        // here can work again until the page reloads; say so once and get out
        // of the way.
        teardown("Keying was updated. Reload this page to use it here.");
        return { ok: false, dead: true };
      }
      return { ok: false, error: text };
    }
  }

  const sessionGet = async (name) => {
    const r = await send({ type: "session-get", name });
    return r && r.ok ? r.value : null;
  };
  const sessionSet = (name, value) => send({ type: "session-set", name, value });
  const sessionRemove = (name) => send({ type: "session-remove", name });

  // --- Icons (static markup, never mixed with page or vault data) -----------

  const ICON = {
    key: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="5.4" r="3.5" fill="currentColor"/><rect x="6.3" y="7.4" width="3.4" height="6.6" rx="1.3" fill="currentColor"/></svg>',
    spark:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 1.2l1.5 4.1a1.6 1.6 0 0 0 1 1l4.1 1.5-4.1 1.5a1.6 1.6 0 0 0-1 1L8 14.4l-1.5-4.1a1.6 1.6 0 0 0-1-1L1.4 7.8l4.1-1.5a1.6 1.6 0 0 0 1-1z"/></svg>',
    clock:
      '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M8 4.9V8l2.1 1.4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  const CSS = `
:host { all: initial; }
* { box-sizing: border-box; }
.k {
  pointer-events: auto;
  font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Inter, system-ui, sans-serif;
  font-size: 13px; line-height: 1.35; font-weight: 400; font-style: normal;
  letter-spacing: normal; text-transform: none; text-align: left; direction: ltr;
  color: #ececf0; -webkit-font-smoothing: antialiased;
}
button { font: inherit; color: inherit; margin: 0; }
svg { display: block; }

.chip {
  position: absolute; display: grid; place-items: center; padding: 0;
  width: 22px; height: 22px; border-radius: 7px; cursor: pointer;
  background: #111114; color: #a3e635;
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.28), 0 2px 6px rgba(0, 0, 0, 0.24);
  transition: background 0.12s ease, border-color 0.12s ease, opacity 0.12s ease, transform 0.08s ease;
  animation: k-chip-in 0.14s ease-out;
}
.chip svg { width: 64%; height: 64%; }
.chip:hover { background: #1c1c22; border-color: rgba(163, 230, 53, 0.6); }
.chip:active { transform: scale(0.92); }
.chip:focus-visible { outline: 2px solid #a3e635; outline-offset: 2px; }
.chip[data-hidden] { opacity: 0; visibility: hidden; pointer-events: none; animation: none; }
.chip[data-busy] svg { animation: k-pulse 0.7s ease-in-out infinite alternate; }

.menu {
  position: absolute; padding: 6px; overflow: auto; overscroll-behavior: contain;
  background: #111114; border: 1px solid #2a2a31; border-radius: 12px;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.3), 0 18px 44px rgba(0, 0, 0, 0.45);
  animation: k-menu-in 0.12s ease-out;
}
.menu-head {
  display: flex; align-items: center; gap: 6px; padding: 4px 8px 7px;
  font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; color: #8a8a98;
}
.menu-head svg { width: 11px; height: 11px; color: #a3e635; }
.row {
  display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 7px 8px; border: 0; border-radius: 8px; background: transparent;
  text-align: left; cursor: pointer;
}
.row:hover { background: #1c1c22; }
.row[data-active] { background: #1f1f26; box-shadow: inset 0 0 0 1px rgba(163, 230, 53, 0.4); }
.tile {
  flex: none; display: grid; place-items: center; width: 28px; height: 28px;
  border-radius: 8px; background: #1a1a1f; border: 1px solid #2a2a31;
  color: #a3e635; font-size: 12px; font-weight: 600; text-transform: uppercase;
}
.tile svg { width: 14px; height: 14px; }
.row-text { flex: 1; min-width: 0; }
.row-title, .row-sub { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.row-title { font-weight: 500; }
.row-sub { margin-top: 1px; font-size: 11.5px; color: #8a8a98; }
.menu-sep { height: 1px; margin: 5px 2px; background: #222228; }
.menu-foot { padding: 6px 8px 3px; font-size: 11px; color: #6f6f7c; }

.toast {
  position: fixed; left: 50%; bottom: 24px; transform: translate(-50%, 8px);
  display: flex; align-items: center; gap: 8px;
  max-width: min(440px, calc(100vw - 32px)); padding: 9px 15px 9px 11px;
  border-radius: 999px; background: #111114; border: 1px solid #2a2a31;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.4);
  opacity: 0; pointer-events: none; transition: opacity 0.16s ease, transform 0.16s ease;
}
.toast[data-show] { opacity: 1; transform: translate(-50%, 0); }
.toast svg { flex: none; width: 13px; height: 13px; color: #a3e635; }

.banner {
  position: fixed; top: 16px; right: 16px; width: min(380px, calc(100vw - 32px));
  display: flex; gap: 12px; padding: 14px; border-radius: 14px;
  background: #111114; border: 1px solid #2a2a31;
  box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.3), 0 18px 44px rgba(0, 0, 0, 0.45);
  animation: k-banner-in 0.2s ease-out;
}
.banner .tile { width: 34px; height: 34px; border-radius: 10px; }
.banner .tile svg { width: 17px; height: 17px; }
.banner-body { flex: 1; min-width: 0; }
.banner-title { font-size: 13.5px; font-weight: 600; }
.banner-sub { margin-top: 2px; font-size: 12px; color: #8a8a98; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.banner-note { margin-top: 6px; font-size: 12px; color: #b6b6c2; }
.banner-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
.btn {
  appearance: none; padding: 6px 12px; border-radius: 8px; cursor: pointer;
  background: transparent; border: 1px solid #33333c; color: #d8d8df;
  font-size: 12.5px; font-weight: 500;
  transition: background 0.12s ease, border-color 0.12s ease;
}
.btn:hover { background: #1c1c22; }
.btn-primary { background: #a3e635; border-color: #a3e635; color: #0a0a0c; font-weight: 600; }
.btn-primary:hover { background: #b6f04f; border-color: #b6f04f; }
.btn[disabled] { opacity: 0.6; cursor: default; }
.btn:focus-visible, .row:focus-visible { outline: 2px solid #a3e635; outline-offset: 2px; }

.sr { position: fixed; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; pointer-events: none; }

@keyframes k-chip-in { from { opacity: 0; transform: scale(0.8); } }
@keyframes k-menu-in { from { opacity: 0; transform: translateY(-3px); } }
@keyframes k-banner-in { from { opacity: 0; transform: translateY(-8px); } }
@keyframes k-pulse { from { opacity: 1; } to { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
`;

  // --- Shadow-root UI ------------------------------------------------------

  let host = null;
  let root = null;
  let live = null; // screen-reader announcements
  const acts = new WeakMap(); // element -> click handler

  function hostParent() {
    // A modal <dialog> makes everything outside it inert and paints above it,
    // so while one is open our UI has to live inside it.
    try {
      const modals = document.querySelectorAll("dialog:modal");
      if (modals.length) return modals[modals.length - 1];
    } catch {
      /* :modal not supported */
    }
    return document.documentElement;
  }

  function ensureUi() {
    if (host) {
      const parent = hostParent();
      if (host.parentNode !== parent) parent.appendChild(host);
      return;
    }
    host = document.createElement("div");
    host.setAttribute("data-keying-ui", "");
    host.style.cssText =
      "all: initial !important; position: absolute !important; top: 0 !important; left: 0 !important;" +
      "width: 0 !important; height: 0 !important; display: block !important; overflow: visible !important;" +
      "z-index: 2147483647 !important; pointer-events: none !important;";
    root = host.attachShadow({ mode: "closed" });
    let adopted = false;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      root.adoptedStyleSheets = [sheet];
      adopted = true;
    } catch {
      /* fall through to a <style> element (Firefox content scripts) */
    }
    if (!adopted) {
      const style = document.createElement("style");
      style.textContent = CSS;
      root.appendChild(style);
    }
    live = el("div", "sr");
    live.setAttribute("aria-live", "polite");
    root.appendChild(live);
    hostParent().appendChild(host);
  }

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function button(cls, onClick) {
    const b = el("button", cls);
    b.type = "button";
    b.setAttribute("data-act", "");
    acts.set(b, onClick);
    return b;
  }

  // Turns one of the ICON strings into an <svg> node by parsing it.
  function icon(markup) {
    const doc = new DOMParser().parseFromString(
      markup.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" '),
      "image/svg+xml"
    );
    return document.importNode(doc.documentElement, true);
  }

  function iconTile(svg) {
    const t = el("span", "tile");
    t.appendChild(icon(svg));
    return t;
  }

  // Where the host's own origin is on screen. All absolute children are placed
  // relative to it, so a positioned or transformed <body>/<html> can't throw
  // the coordinates off.
  function hostOrigin() {
    const r = host.getBoundingClientRect();
    return { x: r.left, y: r.top };
  }

  function activate(node) {
    const target = node && node.closest ? node.closest("[data-act]") : null;
    const fn = target && acts.get(target);
    if (fn && !target.disabled) fn(target);
  }

  function uiElementAt(x, y) {
    let hit = null;
    try {
      hit = root.elementFromPoint(x, y);
    } catch {
      hit = null;
    }
    if (hit && hit.closest && hit.closest("[data-act]")) return hit;
    // Fallback: hit-test our own buttons by rectangle.
    const all = Array.from(root.querySelectorAll("[data-act]")).reverse();
    return (
      all.find((n) => {
        const r = n.getBoundingClientRect();
        return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
      }) || null
    );
  }

  // Pointer events aimed at our UI are handled here, at the very top of the
  // capture phase, and go no further. Two reasons: the page's "click outside"
  // handlers would otherwise see a click on an element outside their modal and
  // close the login form; and mousedown must not move focus out of the field
  // (that fires the site's validation).
  function onUiPointer(e) {
    if (!host || e.target !== host) return;
    e.stopImmediatePropagation();
    // Only the user can press our buttons. A page script can aim made-up
    // events at the host element; those are swallowed and do nothing.
    if (!e.isTrusted) return;
    if (e.type === "mousedown") e.preventDefault();
    if (e.type === "click") {
      e.preventDefault();
      // detail 0 = activated from the keyboard while one of our buttons had focus
      activate(e.detail === 0 && root.activeElement ? root.activeElement : uiElementAt(e.clientX, e.clientY));
    }
  }
  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick", "auxclick", "contextmenu"]) {
    on(window, type, onUiPointer, { capture: true });
  }
  for (const type of ["touchstart", "touchend"]) {
    on(window, type, (e) => host && e.target === host && e.stopImmediatePropagation(), {
      capture: true,
      passive: true,
    });
  }

  // --- Toast ----------------------------------------------------------------

  let toastNode = null;
  let toastTimer = 0;
  function toast(text, ms = 2200) {
    ensureUi();
    if (!toastNode) {
      toastNode = el("div", "k toast");
      toastNode.setAttribute("role", "status");
      toastNode.appendChild(icon(ICON.key));
      toastNode.appendChild(el("span"));
      root.appendChild(toastNode);
    }
    toastNode.lastChild.textContent = text;
    // next frame so the transition runs on first use too
    requestAnimationFrame(() => toastNode && toastNode.setAttribute("data-show", ""));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastNode && toastNode.removeAttribute("data-show"), ms);
  }

  function errorToast(r, fallback) {
    if (!r || r.dead) return;
    if (r.status === 423) toast("Keying is locked. Unlock the app and try again.");
    else if (r.status === 401) toast("This browser isn't paired with Keying yet.");
    else if (r.status === 403) toast("Autofill is turned off for this entry.");
    else if (r.status === 0 || r.status === undefined) toast("Can't reach Keying. Is the app running?");
    else toast(fallback);
  }

  // --- Field helpers ---------------------------------------------------------

  function isVisible(node) {
    if (!node || !node.isConnected) return false;
    const r = node.getBoundingClientRect();
    // 0×0 and 1×1 boxes are how honeypot and "remembered" fields are hidden.
    if (r.width < 6 || r.height < 6) return false;
    if (typeof node.checkVisibility === "function") {
      try {
        if (!node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
      } catch {
        if (!node.checkVisibility()) return false;
      }
    } else {
      const cs = getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
    }
    // parked off-canvas (left: -9999px and friends)
    if (r.right + window.scrollX < 0 || r.bottom + window.scrollY < 0) return false;
    return true;
  }

  const isUsable = (node) => isVisible(node) && !node.disabled && !node.readOnly;

  const TEXT_TYPES = new Set(["text", "email", "tel"]);
  const isTextLike = (node) => node instanceof HTMLInputElement && TEXT_TYPES.has(node.type);

  function fieldText(node) {
    return [
      node.name,
      node.id,
      node.getAttribute("autocomplete"),
      node.getAttribute("aria-label"),
      node.placeholder,
      node.getAttribute("data-testid"),
    ]
      .filter(Boolean)
      .join(" ");
  }

  function labelText(node) {
    try {
      return Array.from(node.labels || [])
        .map((l) => l.textContent || "")
        .join(" ")
        .slice(0, 200);
    } catch {
      return "";
    }
  }

  const hints = (node) => fieldText(node) + " " + labelText(node);
  const acOf = (node) => (node.getAttribute("autocomplete") || "").toLowerCase();

  const SEARCH_RE = /search|query|keyword|filter/i;
  const isSearchy = (node) =>
    node.type === "search" || node.getAttribute("role") === "searchbox" || SEARCH_RE.test(fieldText(node));

  // Inputs that have ever been type=password. A "show password" toggle flips
  // the type to text; the field is still the password field.
  const everPassword = new Set();

  function passwordInputs() {
    for (const n of document.querySelectorAll('input[type="password"]')) everPassword.add(n);
    for (const n of everPassword) if (!n.isConnected) everPassword.delete(n);
    // document order
    return Array.from(everPassword).sort((a, b) =>
      a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
    );
  }

  // --- 2FA code fields ---------------------------------------------------------

  const OTP_RE =
    /(otp|2fa|mfa|two[-_\s]?factor|two[-_\s]?step|totp|authenticat|verification[-_\s]?code|security[-_\s]?code|one[-_\s]?time|passcode|auth[-_\s]?code|login[-_\s]?code)/i;
  // Things that look like short numeric codes but are not authenticator codes.
  const NOT_OTP_RE =
    /(cvv|cvc|csc|card|credit|zip|postal|post[-_\s]?code|pin[-_\s]?code|pincode|coupon|promo|voucher|gift|discount|captcha|invite|referral|sms)/i;
  const CARD_NUMBER_RE = /card[-_\s]?(number|no|num)|cc[-_\s]?(number|num)|cardnumber/i;

  function inCardForm(node) {
    const scope = node.form || node.closest("form, [role=form], section, main") || document.body;
    return Array.from(scope.querySelectorAll("input")).some(
      (i) => acOf(i).startsWith("cc-") || CARD_NUMBER_RE.test(fieldText(i))
    );
  }

  // The security code on a payment form is often a password-type box. It is
  // not a login.
  const CARD_SECRET_RE = /cvv|cvc|csc|cid|card|security|verification|pin/i;
  function isCardSecret(node) {
    if (acOf(node).startsWith("cc-")) return true;
    if (!inCardForm(node)) return false;
    return (node.maxLength >= 3 && node.maxLength <= 4) || CARD_SECRET_RE.test(hints(node));
  }

  function otpEligible(node) {
    if (!(node instanceof HTMLInputElement) || !isUsable(node)) return false;
    if (!["text", "tel", "number", "password"].includes(node.type)) return false;
    if (acOf(node).startsWith("cc-")) return false;
    return true;
  }

  function splitGroupAround(node) {
    // Six separate one-character boxes. Find the siblings that make up the code.
    for (let scope = node.parentElement, depth = 0; scope && depth < 3; scope = scope.parentElement, depth++) {
      const boxes = Array.from(scope.querySelectorAll("input")).filter(
        (i) => otpEligible(i) && i.maxLength === 1
      );
      if (boxes.length >= 4 && boxes.length <= 8) return boxes;
      if (boxes.length > 8) return null;
    }
    return null;
  }

  function findOtp() {
    const single = (node) => ({ inputs: [node], anchor: node, split: false });
    const nodes = document.querySelectorAll(
      'input[type="text"], input[type="tel"], input[type="number"], input[type="password"], input:not([type])'
    );
    let looked = 0;
    for (const node of nodes) {
      if (++looked > 400) break;
      // Attribute checks first; visibility needs layout and is the slow part.
      const explicit = acOf(node).includes("one-time-code");
      const sixDigits =
        node.maxLength === 6 && (node.inputMode === "numeric" || (node.pattern && /\\d|0-9/.test(node.pattern)));
      const box = node.maxLength === 1;
      if (!explicit && !box && !sixDigits && !OTP_RE.test(fieldText(node)) && !OTP_RE.test(labelText(node))) continue;
      if (!otpEligible(node)) continue;
      const h = hints(node);
      if (!explicit && NOT_OTP_RE.test(h)) continue;
      if (box) {
        const boxes = splitGroupAround(node);
        if (!boxes) continue;
        const groupHint = boxes.map(hints).join(" ");
        if (!explicit && NOT_OTP_RE.test(groupHint)) continue;
        if ((explicit || OTP_RE.test(groupHint) || boxes.length === 6) && !inCardForm(node)) {
          return { inputs: boxes, anchor: boxes[boxes.length - 1], split: true };
        }
        continue;
      }
      if (explicit) return single(node);
      if (inCardForm(node)) continue;
      if (OTP_RE.test(h)) return single(node);
      // Lower confidence: exactly six digits expected, and not a password box.
      if (sixDigits && node.type !== "password") return single(node);
    }
    return null;
  }

  // --- Password fields: which is "current", "new", "confirm" ---------------------

  const NEW_PW_RE = /\b(new|create|choose)\b|new[-_ ]?pass|sign[-_ ]?up|register|registration/i;
  const CURRENT_PW_RE = /current|\bold|old[-_ ]?pass|existing/i;

  // For password fields outside any <form>: the smallest ancestor that also
  // holds another text field. Keeps a login box from adopting the site-wide
  // search field as its "username".
  function containerOf(pw) {
    let node = pw.parentElement;
    for (let depth = 0; node && node !== document.documentElement && depth < 8; depth++) {
      const others = Array.from(node.querySelectorAll("input")).some(
        (i) => i !== pw && isTextLike(i) && isVisible(i) && !isSearchy(i)
      );
      if (others) return node;
      node = node.parentElement;
    }
    return pw.parentElement || document.body;
  }

  function findUsername(pw, scope) {
    const inputs = Array.from(scope.querySelectorAll("input")).filter(
      (i) => !everPassword.has(i) && isTextLike(i) && isVisible(i) && !isSearchy(i) && i.maxLength !== 1
    );
    const byAutocomplete = inputs.find((i) => /\b(username|email)\b/.test(acOf(i)));
    if (byAutocomplete) return byAutocomplete;
    const before = inputs.filter((i) => i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING);
    return before.length ? before[before.length - 1] : null;
  }

  // Sites often keep the username on the password step as a hidden field so
  // password managers can read it.
  function hiddenUsername(scope) {
    for (const i of scope.querySelectorAll("input")) {
      if (everPassword.has(i) || isVisible(i) || !i.value) continue;
      if (/\b(username|email)\b/.test(acOf(i)) || /^(user(name)?|login|email|identifier|userid|user_id)$/i.test(i.name || i.id || "")) {
        return i.value;
      }
    }
    return "";
  }

  function classify(fields) {
    const isNew = (f) => acOf(f).includes("new-password");
    const isCurrent = (f) => acOf(f).includes("current-password");
    if (fields.length === 1) {
      const f = fields[0];
      if (isNew(f) || (!isCurrent(f) && NEW_PW_RE.test(hints(f)))) return { newPw: f, single: true };
      return { login: f };
    }
    const news = fields.filter(isNew);
    if (news.length) {
      const before = fields.slice(0, fields.indexOf(news[0]));
      const after = fields.slice(fields.indexOf(news[0]) + 1);
      return { login: before[0] || null, newPw: news[0], confirm: after[0] || null };
    }
    if (isCurrent(fields[0]) || CURRENT_PW_RE.test(hints(fields[0])) || fields.length >= 3) {
      return { login: fields[0], newPw: fields[1], confirm: fields[2] || null };
    }
    return { newPw: fields[0], confirm: fields[1] };
  }

  function passwordGroups(usable) {
    const scopes = new Map();
    for (const pw of usable) {
      const scope = pw.form || containerOf(pw);
      if (!scopes.has(scope)) scopes.set(scope, []);
      scopes.get(scope).push(pw);
    }
    const groups = [];
    for (const [scope, fields] of scopes) {
      const g = { scope, login: null, newPw: null, confirm: null, single: false, ...classify(fields) };
      g.user = findUsername(g.login || g.newPw, scope);
      g.fields = fields;
      groups.push(g);
    }
    return groups;
  }

  // --- Username-first sign-in (an email step with no password field yet) -----------

  const IDENT_NAME_RE = /^(user(name)?|login|loginfmt|identifier|email|e-mail|userid|user_id|account|session\[.*\])$/i;
  const LOGIN_PAGE_RE = /log[-_]?in|sign[-_]?in|signin|auth|sso|session|identifier/i;
  const SIGNUP_PAGE_RE = /sign[-_]?up|register|join|create[-_]?account|subscribe|newsletter/i;

  function findIdentifier() {
    let looked = 0;
    for (const node of document.querySelectorAll("input")) {
      if (++looked > 400) break;
      if (!isTextLike(node) || node.maxLength === 1) continue;
      const saysUsername = /\busername\b/.test(acOf(node));
      const named = node.type === "email" || IDENT_NAME_RE.test(node.name || "") || IDENT_NAME_RE.test(node.id || "");
      if (!saysUsername && !named) continue;
      if (isSearchy(node) || !isUsable(node)) continue;
      const scope = node.form || containerOf(node);
      // A real login form is small: one or two text boxes.
      const texts = Array.from(scope.querySelectorAll("input")).filter((i) => isTextLike(i) && isVisible(i));
      if (texts.length > 2 || scope.querySelector("textarea")) continue;
      // Either the page says so outright, or the password field is already
      // in the form, just not shown yet.
      const hiddenPassword = Array.from(scope.querySelectorAll('input[type="password"]')).some((p) => !isVisible(p));
      if (saysUsername || hiddenPassword) return node;
      const form = node.form;
      const where = [location.pathname, form ? form.getAttribute("action") : "", form ? form.id : "", form ? form.className : ""].join(" ");
      if (SIGNUP_PAGE_RE.test(where)) continue;
      if (LOGIN_PAGE_RE.test(where)) return node;
    }
    return null;
  }

  // --- Page model ---------------------------------------------------------------

  function buildModel() {
    const otp = findOtp();
    const otpInputs = new Set(otp ? otp.inputs : []);
    const allPw = passwordInputs();
    const usable = allPw.filter((p) => !otpInputs.has(p) && isUsable(p) && !isCardSecret(p));
    const groups = passwordGroups(usable);
    const ident = groups.length ? null : findIdentifier();
    return {
      groups,
      otp,
      ident,
      allPw,
      hasPassword: usable.length > 0,
      hasCandidates: groups.length > 0 || !!otp || !!ident,
    };
  }

  let model = { groups: [], otp: null, ident: null, allPw: [], hasPassword: false, hasCandidates: false };

  // --- What the vault has for this site ----------------------------------------

  // state: unknown | ok | locked | unpaired | offline
  const vault = { state: "unknown", matches: [], at: 0, inflight: null };
  let lastFill = null; // { id, hasTotp, ts } — which entry was filled most recently on this site

  // How long a result is reused before asking the app again. A page that
  // mutates constantly must not turn into a request loop, so a rescan caused
  // by DOM changes asks at most once a minute whatever the state. Things the
  // user does (focusing a field, coming back to the tab) may ask sooner.
  const SCAN_GAP = 60_000;
  const NUDGE_GAP = { unknown: 0, ok: 20_000, locked: 3_000, unpaired: 15_000, offline: 6_000 };

  // why: "scan" (DOM changed) | "nudge" (user did something) | "force"
  let nudgeTimer = 0;
  function refreshVault(why) {
    if (dead) return Promise.resolve();
    if (vault.inflight) return vault.inflight;
    const age = Date.now() - vault.at;
    if (vault.state !== "unknown") {
      if (why === "scan" && age < SCAN_GAP) return Promise.resolve();
      if (why === "nudge" && age < NUDGE_GAP[vault.state]) {
        // Too soon to ask again. If we have nothing to show (locked, app not
        // running), look once more when the wait is over rather than making
        // the user poke the page a second time.
        if (vault.state !== "ok" && !nudgeTimer) {
          nudgeTimer = setTimeout(() => {
            nudgeTimer = 0;
            refreshVault("nudge");
          }, NUDGE_GAP[vault.state] - age + 30);
        }
        return Promise.resolve();
      }
    }
    vault.inflight = (async () => {
      const [r, fill] = await Promise.all([send({ type: "query" }), sessionGet("lastFill")]);
      vault.at = Date.now();
      lastFill = fill && Date.now() - fill.ts < 10 * 60_000 ? fill : null;
      if (r && r.ok) {
        vault.state = "ok";
        vault.matches = Array.isArray(r.matches) ? r.matches : [];
      } else {
        vault.matches = [];
        vault.state = r && r.status === 423 ? "locked" : r && r.status === 401 ? "unpaired" : "offline";
      }
      vault.inflight = null;
      render();
    })();
    return vault.inflight;
  }

  // Things that suggest the app's state may have changed (the user came back
  // from unlocking it, or is about to type): worth another look.
  function nudgeVault() {
    if (model.hasCandidates) refreshVault("nudge");
  }

  function orderedMatches() {
    if (!lastFill) return vault.matches;
    return [...vault.matches].sort((a, b) => (a.id === lastFill.id ? -1 : b.id === lastFill.id ? 1 : 0));
  }

  // --- Targets: which field gets a chip, and what it does -------------------------

  function buildTargets() {
    const targets = new Map();
    if (vault.state !== "ok") return targets;
    const add = (node, actions) => {
      if (node && actions.length && !targets.has(node) && isUsable(node)) targets.set(node, { el: node, actions });
    };
    const fills = (group) => orderedMatches().map((entry) => ({ type: "fill", entry, group }));

    for (const g of model.groups) {
      if (g.login) {
        const a = fills({ user: g.user, pw: g.login });
        add(g.user, a);
        add(g.login, a);
      }
      if (g.newPw) {
        const a = [];
        if (g.single) {
          // A lone field marked "new password" is sometimes just a login form
          // trying to switch browser autofill off, so offer both.
          a.push(...fills({ user: g.user, pw: g.newPw }));
          add(g.user, fills({ user: g.user, pw: g.newPw }));
        }
        a.push({ type: "generate", group: g });
        add(g.newPw, a);
      }
    }

    if (model.otp) {
      const withTotp = vault.matches.filter((m) => m.hasTotp);
      const preferred = lastFill && withTotp.find((m) => m.id === lastFill.id);
      const list = preferred ? [preferred] : withTotp;
      add(
        model.otp.anchor,
        list.map((entry) => ({ type: "totp", entry, otp: model.otp }))
      );
    }

    if (model.ident) add(model.ident, fills({ user: model.ident, pw: null }));
    return targets;
  }

  // --- Placement ---------------------------------------------------------------------

  function pageStackAt(x, y) {
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return null;
    return document.elementsFromPoint(x, y).filter((n) => n !== host);
  }

  const INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "OPTION", "LABEL"]);
  const INTERACTIVE_ROLES = new Set(["button", "link", "checkbox", "switch", "tab", "menuitem", "option", "radio"]);

  function isInteractive(node, field) {
    for (let n = node, depth = 0; n && n !== document.documentElement && depth < 4; n = n.parentElement, depth++) {
      if (n.contains(field)) break; // a wrapper around the field itself, not a neighbour
      if (INTERACTIVE_TAGS.has(n.tagName)) return true;
      if (INTERACTIVE_ROLES.has(n.getAttribute("role") || "")) return true;
      if (n.isContentEditable || n.hasAttribute("onclick") || n.tabIndex >= 0) return true;
    }
    return getComputedStyle(node).cursor === "pointer";
  }

  // Icons a site draws in the field with pointer-events: none don't show up in
  // hit-testing, so collect small things near the field by geometry.
  function decorations(field, fr) {
    const scope = (field.parentElement && field.parentElement.parentElement) || field.parentElement;
    const found = [];
    if (!scope) return found;
    let seen = 0;
    for (const n of scope.querySelectorAll("*")) {
      if (++seen > 80) break;
      if (n === field || n === host || n.contains(field)) continue;
      const r = n.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      if (r.width > 72 || r.height > fr.height + 12) continue; // a wrapper or a floating label, not an icon
      if (r.right <= fr.left || r.left >= fr.right || r.bottom <= fr.top || r.top >= fr.bottom) continue;
      if (isVisible(n)) found.push(r);
    }
    return found;
  }

  // Is this rectangle, inside the field, showing nothing but the field itself?
  function insideClear(field, x, y, w, h, deco, thorough) {
    const points = thorough
      ? [[x + 1, y + 1], [x + w - 1, y + 1], [x + 1, y + h - 1], [x + w - 1, y + h - 1], [x + w / 2, y + h / 2]]
      : [[x + 1, y + h / 2], [x + w / 2, y + h / 2], [x + w - 1, y + h / 2]];
    for (const [px, py] of points) {
      const stack = pageStackAt(px, py);
      if (!stack || stack[0] !== field) return false;
    }
    return !deco.some((r) => r.right > x && r.left < x + w && r.bottom > y && r.top < y + h);
  }

  function outsideSlotFree(field, x, y, size) {
    const a = 2;
    const points = [
      [x + size / 2, y + size / 2],
      [x + a, y + a],
      [x + size - a, y + a],
      [x + a, y + size - a],
      [x + size - a, y + size - a],
    ];
    for (const [px, py] of points) {
      const stack = pageStackAt(px, py);
      if (!stack) return false;
      const top = stack[0];
      if (!top) continue; // bare page background
      if (top === field || isInteractive(top, field)) return false;
      const r = top.getBoundingClientRect();
      if (r.width <= 72 && r.height <= 72) return false; // an icon or a small label
    }
    return true;
  }

  // Space the browser itself draws inside a field's end.
  function nativeInset(field) {
    if (field.type === "number") return 18;
    if (field.type === "search") return 20;
    if (IS_EDGE && field.type === "password") return 26; // Edge's own reveal eye
    return 0;
  }

  let measureCtx = null;
  function textWidth(field, cs) {
    const value = field.value || "";
    if (!value) return 0;
    if (!measureCtx) measureCtx = document.createElement("canvas").getContext("2d");
    if (!measureCtx) return 0;
    measureCtx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const shown = field.type === "password" ? "\u2022".repeat(value.length) : value;
    const spacing = parseFloat(cs.letterSpacing) || 0;
    return measureCtx.measureText(shown).width + spacing * value.length;
  }

  // Is the field actually showing — not scrolled under a sticky header, clipped
  // by a scrolling pane, or sitting behind a dialog? Something on top of it
  // that lives in the field's own wrapper and is no bigger than the field (a
  // floating label, say) is its own dressing and doesn't count.
  function fieldShowing(field, r) {
    const wrapper = (field.parentElement && field.parentElement.parentElement) || field.parentElement;
    const y = r.top + r.height / 2;
    for (const f of [0.5, 0.2, 0.8]) {
      const stack = pageStackAt(r.left + r.width * f, y);
      if (!stack) continue;
      const at = stack.indexOf(field);
      if (at < 0) continue;
      let dressed = true;
      for (let i = 0; i < at; i++) {
        const o = stack[i].getBoundingClientRect();
        const within = o.left >= r.left - 8 && o.right <= r.right + 8 && o.top >= r.top - 8 && o.bottom <= r.bottom + 8;
        if (!within || !wrapper || !wrapper.contains(stack[i])) {
          dressed = false;
          break;
        }
      }
      if (dressed) return true;
    }
    return false;
  }

  // Does the field paint an image (a lock, a caret, a validation tick) at its
  // inline end? The computed position is a percentage, a length, or a calc()
  // of both ("right 10px" becomes "calc(100% - 10px)").
  function backgroundIconAtEnd(cs, r, rtl) {
    if (cs.backgroundImage === "none" || !/url\(/.test(cs.backgroundImage)) return false;
    const pos = cs.backgroundPositionX.split(",")[0];
    const pct = /(-?[\d.]+)%/.exec(pos);
    let at;
    if (pct) at = parseFloat(pct[1]) / 100;
    else {
      const px = parseFloat(pos);
      if (Number.isNaN(px)) return false;
      at = px / Math.max(1, r.width);
    }
    return rtl ? at <= 0.3 : at >= 0.7;
  }

  // Breathing room kept between a chip and anything next to it.
  const CLEARANCE = 4;

  // Decide where a chip goes for `field`. Returns viewport coordinates, or a
  // reason it can't be shown right now. `hint` is the inset that worked last
  // time; trying it first keeps this cheap while the page scrolls.
  function computeSlot(field, hint) {
    const r = field.getBoundingClientRect();
    if (r.width < 6 || r.height < 6) return { hide: "gone" };
    if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) {
      return { hide: "offscreen" };
    }
    if (!fieldShowing(field, r)) return { hide: "obscured" };
    const cs = getComputedStyle(field);
    const rtl = cs.direction === "rtl";
    const size = Math.max(16, Math.min(22, Math.round(r.height - 10)));
    const cy = r.top + (r.height - size) / 2;
    const borderEnd = parseFloat(rtl ? cs.borderLeftWidth : cs.borderRightWidth) || 0;
    const borderStart = parseFloat(rtl ? cs.borderRightWidth : cs.borderLeftWidth) || 0;
    const padStart = parseFloat(rtl ? cs.paddingRight : cs.paddingLeft) || 0;
    const padEnd = parseFloat(rtl ? cs.paddingLeft : cs.paddingRight) || 0;

    // 1. Inside the field, at its inline end, moving inward past anything the
    //    site already has there. Most of the field always stays free for text.
    if (r.height >= 24 && r.width >= 130) {
      let first = Math.max(4, Math.min(9, (r.height - size) / 2)) + borderEnd + nativeInset(field);
      // An icon painted as the field's own background sits in its end padding.
      if (padEnd >= 24 && backgroundIconAtEnd(cs, r, rtl)) first = Math.max(first, padEnd + borderEnd);

      const deco = decorations(field, r);
      const xAt = (inset) => (rtl ? r.left + inset : r.right - inset - size);
      const roomAt = (inset) => (rtl ? r.right - (xAt(inset) + size) : xAt(inset) - r.left);
      const clearAt = (inset, thorough) =>
        roomAt(inset) >= 96 &&
        insideClear(field, xAt(inset) - CLEARANCE, cy, size + 2 * CLEARANCE, size, deco, thorough);

      let inset = null;
      if (typeof hint === "number" && clearAt(hint, true)) inset = hint;
      else {
        for (let i = first; i <= first + 136 && roomAt(i) >= 96; i += 4) {
          if (clearAt(i, false) && clearAt(i, true)) {
            inset = i;
            break;
          }
        }
      }
      if (inset !== null) {
        const x = xAt(inset);
        const room = roomAt(inset);
        // Never sit on what the user is typing.
        const width = textWidth(field, cs);
        let covered = false;
        if (width > 0) {
          const align = cs.textAlign;
          const textAtChipEnd = align === "end" || (align === "right" && !rtl) || (align === "left" && rtl);
          if (align === "center") covered = width / 2 > Math.abs(x + size / 2 - (r.left + r.width / 2)) - size / 2 - 4;
          else if (textAtChipEnd) covered = true;
          else covered = borderStart + padStart + width > room - 4;
        }
        return covered ? { hide: "covered" } : { x, y: cy, size, mode: "inside", inset };
      }
    }

    // 2. Outside the field: beside its end, then below it, then above it.
    const besideX = rtl ? r.left - 6 - size : r.right + 6;
    const edgeX = rtl ? r.left : r.right - size;
    const outside = [
      [besideX, cy],
      [edgeX, r.bottom + 4],
      [edgeX, r.top - 4 - size],
    ];
    for (const [x, y] of outside) {
      if (outsideSlotFree(field, x, y, size)) return { x, y, size, mode: "outside" };
    }
    return { hide: "no-room" };
  }

  // --- Chips ------------------------------------------------------------------------

  const chips = new Map(); // field -> { field, node, target, key, last }

  function chipLabel(target) {
    const kinds = new Set(target.actions.map((a) => a.type));
    const shortcut = IS_MAC ? "\u2325\u2193" : "Alt+\u2193";
    if (kinds.has("totp")) return "Fill 2FA code from Keying";
    if (kinds.size === 1 && kinds.has("generate")) return "Generate a strong password with Keying";
    const fills = target.actions.filter((a) => a.type === "fill");
    if (fills.length === 1 && target.actions.length === 1) {
      const who = fills[0].entry.username || fills[0].entry.title || HOST;
      return `Fill ${who} from Keying (${shortcut})`;
    }
    return `Fill from Keying \u2014 ${target.actions.length} options (${shortcut})`;
  }

  function chipIcon(target) {
    const first = target.actions[0].type;
    const onlyOne = new Set(target.actions.map((a) => a.type)).size === 1;
    if (first === "totp") return ICON.clock;
    if (first === "generate" && onlyOne) return ICON.spark;
    return ICON.key;
  }

  function syncChips(targets) {
    for (const [field, chip] of chips) {
      if (!targets.has(field) || !field.isConnected) {
        if (menu && menu.field === field) closeMenu();
        chip.node.remove();
        chips.delete(field);
      }
    }
    if (!targets.size) return;
    ensureUi();
    for (const [field, target] of targets) {
      let chip = chips.get(field);
      const key = target.actions.map((a) => a.type + ":" + (a.entry ? a.entry.id : "")).join("|");
      if (!chip) {
        const node = button("k chip", () => onChipClick(field));
        node.setAttribute("data-hidden", "");
        root.appendChild(node);
        chip = { field, node, target, key: "", last: "", geom: "", inset: null };
        chips.set(field, chip);
      }
      chip.target = target;
      if (chip.key !== key) {
        chip.key = key;
        chip.node.replaceChildren(icon(chipIcon(target)));
        const label = chipLabel(target);
        chip.node.title = label;
        chip.node.setAttribute("aria-label", label);
        if (menu && menu.field === field) closeMenu();
      }
    }
  }

  // `force` re-runs the full placement even if the field hasn't moved — needed
  // when something else may have changed around it (a site control that only
  // appears on focus or hover, for instance).
  function placeChips(force) {
    if (!host || !chips.size) return;
    if (!host.isConnected || host.parentNode !== hostParent()) ensureUi();
    const origin = hostOrigin();
    for (const chip of chips.values()) {
      const f = chip.field;
      const fr = f.getBoundingClientRect();
      const geom = [fr.left, fr.top, fr.width, fr.height, f.value.length, f.type, f.disabled, f.readOnly, origin.x, origin.y, window.innerWidth, window.innerHeight].join("|");
      if (!force && geom === chip.geom) continue;
      chip.geom = geom;
      const slot = isUsable(f) ? computeSlot(f, force ? null : chip.inset) : { hide: "gone" };
      chip.inset = slot.inset;
      const sig = slot.hide
        ? "hide"
        : `${Math.round(slot.x - origin.x)},${Math.round(slot.y - origin.y)},${slot.size}`;
      if (sig === chip.last) continue;
      chip.last = sig;
      if (slot.hide) {
        chip.node.setAttribute("data-hidden", "");
        if (menu && menu.field === chip.field && slot.hide !== "covered") closeMenu();
        continue;
      }
      const s = chip.node.style;
      s.left = Math.round(slot.x - origin.x) + "px";
      s.top = Math.round(slot.y - origin.y) + "px";
      s.width = s.height = slot.size + "px";
      s.borderRadius = Math.round(slot.size * 0.32) + "px";
      chip.node.removeAttribute("data-hidden");
    }
    placeMenu();
  }

  function onChipClick(field) {
    const chip = chips.get(field);
    if (!chip) return;
    if (menu && menu.field === field) {
      closeMenu();
      return;
    }
    if (chip.target.actions.length === 1) runAction(chip.target.actions[0], chip);
    else openMenu(field, false);
  }

  // --- Dropdown ----------------------------------------------------------------------

  let menu = null; // { field, node, rows, index, keyboard }

  function describe(action) {
    if (action.type === "generate") {
      return { title: "Generate strong password", sub: "Saved to Keying as soon as it's filled", icon: ICON.spark };
    }
    const e = action.entry;
    if (action.type === "totp") return { title: e.title || HOST, sub: "Fill 2FA code", icon: ICON.clock };
    return { title: e.title || HOST, sub: e.username || "No username", letter: (e.title || e.username || HOST).trim().charAt(0) };
  }

  function openMenu(field, keyboard) {
    const chip = chips.get(field);
    if (!chip) return;
    closeMenu();
    ensureUi();
    const node = el("div", "k menu");
    node.setAttribute("role", "menu");
    node.setAttribute("aria-label", "Keying");
    const head = el("div", "menu-head");
    head.appendChild(icon(ICON.key));
    head.appendChild(el("span", "", "Keying"));
    node.appendChild(head);
    const rows = [];
    let previous = null;
    for (const action of chip.target.actions) {
      if (previous && previous !== action.type) node.appendChild(el("div", "menu-sep"));
      previous = action.type;
      const d = describe(action);
      const row = button("row", () => runAction(action, chip));
      row.setAttribute("role", "menuitem");
      row.tabIndex = -1;
      const tile = d.icon ? iconTile(d.icon) : el("span", "tile", d.letter || "\u2022");
      const text = el("span", "row-text");
      text.appendChild(el("span", "row-title", d.title));
      text.appendChild(el("span", "row-sub", d.sub));
      row.append(tile, text);
      row.title = d.title + (d.sub ? " \u2014 " + d.sub : "");
      node.appendChild(row);
      rows.push({ node: row, action, say: d.title + ", " + d.sub });
    }
    if (keyboard) node.appendChild(el("div", "menu-foot", "\u2191\u2193 to choose \u00b7 Enter to fill \u00b7 Esc to close"));
    root.appendChild(node);
    menu = { field, node, rows, index: -1, keyboard };
    placeMenu();
    if (keyboard) setActive(0);
    kick(300);
  }

  function closeMenu() {
    if (!menu) return;
    menu.node.remove();
    menu = null;
  }

  function setActive(index) {
    if (!menu || !menu.rows.length) return;
    const n = menu.rows.length;
    menu.index = ((index % n) + n) % n;
    menu.rows.forEach((r, i) => r.node.toggleAttribute("data-active", i === menu.index));
    const row = menu.rows[menu.index];
    row.node.scrollIntoView({ block: "nearest" });
    if (live) live.textContent = row.say;
  }

  function placeMenu() {
    if (!menu) return;
    const r = menu.field.getBoundingClientRect();
    const origin = hostOrigin();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(Math.max(r.width, 248), 360, vw - 16);
    const s = menu.node.style;
    s.width = width + "px";
    const below = vh - r.bottom - 14;
    const above = r.top - 14;
    const wanted = menu.node.scrollHeight + 2;
    const flip = below < Math.min(wanted, 180) && above > below;
    const maxH = Math.max(120, Math.min(340, flip ? above : below));
    s.maxHeight = maxH + "px";
    const h = Math.min(wanted, maxH);
    const x = Math.max(8, Math.min(r.left, vw - width - 8));
    const y = flip ? r.top - 6 - h : r.bottom + 6;
    s.left = Math.round(x - origin.x) + "px";
    s.top = Math.round(y - origin.y) + "px";
  }

  // --- Keyboard ------------------------------------------------------------------------

  on(
    window,
    "keydown",
    (e) => {
      if (!e.isTrusted) return; // typed by a script, not by the user
      const inUi = host && e.target === host;
      if (menu) {
        switch (e.key) {
          case "ArrowDown":
            setActive(menu.index + 1);
            break;
          case "ArrowUp":
            setActive(menu.index < 0 ? -1 : menu.index - 1);
            break;
          case "Home":
            setActive(0);
            break;
          case "End":
            setActive(menu.rows.length - 1);
            break;
          case "Enter":
            if (menu.index < 0) return; // nothing chosen: let the page have its Enter
            activate(menu.rows[menu.index].node);
            break;
          case "Escape":
            closeMenu();
            break;
          case "Tab":
            closeMenu();
            return;
          default:
            if (inUi) e.stopImmediatePropagation();
            return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (inUi) {
        // Focus is on one of our buttons: Enter/Space activate it natively (the
        // resulting click is picked up in onUiPointer); keep the page's own
        // shortcuts from firing on the same key.
        if (e.key !== "Tab") e.stopImmediatePropagation();
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key === "ArrowDown") {
        const chip = chips.get(document.activeElement);
        if (chip && !chip.node.hasAttribute("data-hidden")) {
          e.preventDefault();
          e.stopImmediatePropagation();
          openMenu(chip.field, true);
        }
      }
    },
    { capture: true }
  );
  for (const type of ["keyup", "keypress"]) {
    on(window, type, (e) => host && e.target === host && e.key !== "Tab" && e.stopImmediatePropagation(), {
      capture: true,
    });
  }

  // Click anywhere that isn't ours closes the dropdown.
  on(window, "pointerdown", (e) => menu && e.target !== host && closeMenu(), { capture: true });
  on(window, "blur", () => closeMenu());

  // --- Filling ---------------------------------------------------------------------------

  // What Keying itself put into a field, so that submitting an untouched fill
  // doesn't come back as "save this login?".
  const filledByKeying = new WeakMap();

  function setValue(field, value) {
    try {
      field.focus({ preventScroll: true });
    } catch {
      /* not focusable right now */
    }
    const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value");
    if (setter && setter.set) setter.set.call(field, value);
    else field.value = value;
    let inputEvent;
    try {
      inputEvent = new InputEvent("input", { bubbles: true, composed: true, inputType: "insertReplacementText", data: value });
    } catch {
      inputEvent = new Event("input", { bubbles: true });
    }
    field.dispatchEvent(inputEvent);
    field.dispatchEvent(new Event("change", { bubbles: true }));
    filledByKeying.set(field, value);
  }

  async function fillEntry(entry, group) {
    const r = await send({ type: "credentials", id: entry.id });
    if (!r || !r.ok) return r || { ok: false };
    const creds = r.credentials || {};
    const filled = { username: false, password: false };
    if (group.user && creds.username && isUsable(group.user)) {
      setValue(group.user, creds.username);
      filled.username = true;
    }
    if (group.pw && creds.password && isUsable(group.pw)) {
      setValue(group.pw, creds.password);
      filled.password = true;
    }
    if (!filled.username && !filled.password) return { ok: false, error: "no-fields" };
    // Remembered so the 2FA step that follows knows which entry's code to offer.
    lastFill = { id: entry.id, hasTotp: !!entry.hasTotp, ts: Date.now() };
    sessionSet("lastFill", lastFill);
    return { ok: true, filled };
  }

  async function fillTotp(entry, otp) {
    const r = await send({ type: "totp", id: entry.id });
    if (!r || !r.ok) return r || { ok: false };
    const code = String(r.code || "");
    if (otp.split) {
      otp.inputs.forEach((box, i) => {
        if (i < code.length && box.isConnected) setValue(box, code[i]);
      });
    } else if (otp.anchor.isConnected) {
      setValue(otp.anchor, code);
    }
    lastFill = null;
    sessionRemove("lastFill");
    return { ok: true };
  }

  function deriveTitle() {
    const raw = (document.title || "").trim();
    if (raw && raw.length < 80) {
      const cleaned = raw.split(/[-\u2014|\u00b7\u2022:]/)[0].trim();
      if (cleaned) return cleaned;
    }
    const parts = HOST.split(".");
    if (parts.length >= 2) {
      const stem = parts[parts.length - 2];
      return stem.charAt(0).toUpperCase() + stem.slice(1);
    }
    return HOST;
  }

  function usernameFor(group) {
    if (group.user && group.user.value) return group.user.value.trim();
    return hiddenUsername(group.scope || document);
  }

  // A generated password is written to the vault before anything else happens,
  // because once the form is submitted it is the only copy.
  async function generateFor(group) {
    const r = await send({ type: "generate", length: 24 });
    if (!r || !r.ok) return r || { ok: false };
    const password = r.password;
    setValue(group.newPw, password);
    if (group.confirm && group.confirm.isConnected) setValue(group.confirm, password);
    filledByKeying.delete(group.newPw); // this one is new to the vault, unlike a fill

    const username = usernameFor(group) || recentIdentifier();
    const saved = await send({
      type: "save-login",
      payload: {
        title: deriveTitle(),
        username,
        password,
        notes: "Password generated in the browser on " + new Date().toISOString().slice(0, 10) + ".",
      },
    });
    if (saved && saved.ok) {
      toast("Password generated and saved to Keying");
      refreshVault("force");
      return { ok: true };
    }
    // Couldn't save it as a new entry — usually because this account is
    // already in the vault (a password change). Don't overwrite the old
    // password silently: ask now, and keep asking until answered.
    generatedHere = password;
    const pending = { username, password, url: location.origin, title: deriveTitle(), ts: Date.now(), generated: true };
    await sessionSet("pending", pending);
    await checkPendingSave();
    if (!banner) toast("Password generated. It isn't saved in Keying yet.", 5000);
    return { ok: true };
  }

  async function runAction(action, chip) {
    closeMenu();
    if (chip) chip.node.setAttribute("data-busy", "");
    let r;
    try {
      if (action.type === "fill") {
        r = await fillEntry(action.entry, action.group);
        if (r && r.ok) toast("Filled from Keying", 1600);
        else if (r && r.error === "no-fields") toast("Nothing to fill here.");
        else errorToast(r, "Couldn't get that login from Keying.");
      } else if (action.type === "totp") {
        r = await fillTotp(action.entry, action.otp);
        if (r && r.ok) toast("2FA code filled", 1600);
        else if (r && r.status === 404) toast("That entry has no 2FA code.");
        else errorToast(r, "Couldn't get the 2FA code from Keying.");
      } else if (action.type === "generate") {
        r = await generateFor(action.group);
        if (!r || !r.ok) errorToast(r, "Couldn't generate a password.");
      }
    } finally {
      if (chip) chip.node.removeAttribute("data-busy");
    }
    if (r && (r.status === 423 || r.status === 401 || r.status === 0)) refreshVault("force");
    kick(400);
    return r;
  }

  // Fill requested from the popup. The popup only names the entry; the
  // password is fetched here, through the same site check as a chip click.
  async function fillFromPopup(id) {
    await refreshVault("force");
    const entry = vault.matches.find((m) => m.id === id);
    if (!entry) return { ok: false, error: "not-for-this-site" };
    model = buildModel();
    const active = document.activeElement;
    const groups = model.groups;
    const g =
      groups.find((x) => x.scope && x.scope.contains(active) && (x.login || x.single)) ||
      groups.find((x) => x.login) ||
      groups.find((x) => x.single);
    const group = g ? { user: g.user, pw: g.login || g.newPw } : model.ident ? { user: model.ident, pw: null } : null;
    if (!group) return { ok: false, error: "no-fields" };
    const r = await fillEntry(entry, group);
    if (r && r.ok) toast("Filled from Keying", 1600);
    return r && r.ok ? { ok: true, filled: r.filled } : { ok: false, error: (r && r.error) || "failed", status: r && r.status };
  }

  // --- Saving new and changed logins -----------------------------------------------------

  const PENDING_TTL_MS = 10 * 60_000; // long enough to step away for a 2FA code
  const GENERATED_TTL_MS = 12 * 60 * 60_000;

  // Kept in memory as well as in session storage: capture() runs in a submit
  // handler and has to finish before the page starts unloading, so it can't
  // wait for a round trip to read these back.
  let identCache = null; // { value, ts } — username typed on a username-first step
  let generatedHere = ""; // a generated password on this page that isn't in the vault yet
  sessionGet("ident").then((v) => {
    if (v && !identCache) identCache = v;
  });

  function recentIdentifier() {
    return identCache && Date.now() - identCache.ts < PENDING_TTL_MS ? identCache.value : "";
  }

  // The password a form is about to submit.
  function passwordToSave(g) {
    const has = (f) => f && f.isConnected && f.value;
    if (has(g.newPw)) {
      // Two unlabelled fields holding different values are "current" then
      // "new", not "new" then "confirm".
      if (!g.login && has(g.confirm) && g.confirm.value !== g.newPw.value) return g.confirm.value;
      return g.newPw.value;
    }
    if (has(g.login)) return g.login.value;
    return "";
  }

  function capture(source) {
    if (dead || vault.state === "unpaired") return;
    const m = buildModel();
    const group =
      m.groups.find((g) => g.fields.includes(source)) ||
      m.groups.find((g) => g.scope && source && g.scope.contains(source));
    if (!group) {
      // Username-first step: remember what was typed for the password step.
      if (m.ident && m.ident.value && !m.groups.length) {
        identCache = { value: m.ident.value.trim(), ts: Date.now() };
        sessionSet("ident", identCache);
      }
      return;
    }
    const password = passwordToSave(group);
    if (!password) return;
    const field = group.newPw && group.newPw.value ? group.newPw : group.login;
    const userUntouched = !group.user || !group.user.value || filledByKeying.get(group.user) === group.user.value;
    if (field && filledByKeying.get(field) === password && userUntouched) return; // Keying's own fill, unchanged
    const pending = {
      username: usernameFor(group) || recentIdentifier(),
      password,
      url: location.origin,
      title: deriveTitle(),
      ts: Date.now(),
    };
    if (generatedHere && generatedHere === password) pending.generated = true;
    sessionSet("pending", pending);
  }

  const NOT_SUBMIT_RE = /show|hide|reveal|toggle|visib|eye|peek|clear|forgot|cancel|close|back|help|copy|generate|suggest|strength/i;

  function looksLikeSubmit(btn) {
    const type = (btn.getAttribute("type") || "").toLowerCase();
    const label = [btn.textContent, btn.value, btn.getAttribute("aria-label"), btn.title, btn.id, btn.name]
      .filter((s) => typeof s === "string" && s)
      .join(" ")
      .trim()
      .slice(0, 200);
    if (btn.hasAttribute("aria-pressed") || NOT_SUBMIT_RE.test(label)) return false;
    if (btn.tagName === "INPUT") return type === "submit" || type === "image";
    if (type === "submit") return true;
    // Buttons wired up in JavaScript: count the ones with a readable label.
    // Icon-only buttons next to a password field are almost always toggles.
    const text = (btn.textContent || "").trim();
    return text.length > 0 && text.length <= 40;
  }

  on(
    document,
    "submit",
    (e) => {
      const form = e.target;
      if (!(form instanceof HTMLFormElement)) return;
      capture(passwordInputs().find((p) => form.contains(p)) || form);
    },
    { capture: true }
  );

  on(
    document,
    "click",
    (e) => {
      if (host && e.target === host) return;
      const path = e.composedPath ? e.composedPath() : [];
      const origin = path[0] instanceof Element ? path[0] : e.target instanceof Element ? e.target : null;
      const btn = origin && origin.closest("button, input[type=submit], input[type=image], [role=button]");
      if (!btn || !looksLikeSubmit(btn)) return;
      const form = btn.closest("form");
      const pw = passwordInputs().find((p) => (form ? form.contains(p) : isVisible(p)));
      capture(pw || btn);
    },
    { capture: true }
  );

  on(
    document,
    "keydown",
    (e) => {
      if (e.key !== "Enter" || e.isComposing || !(e.target instanceof HTMLInputElement)) return;
      if (e.target.type === "password" || everPassword.has(e.target) || isTextLike(e.target)) capture(e.target);
    },
    { capture: true }
  );

  let banner = null; // { node, timer }

  function closeBanner() {
    if (!banner) return;
    clearTimeout(banner.timer);
    banner.node.remove();
    banner = null;
  }

  // mode: "save" | "update" | "copy"
  function showBanner(pending, mode, found) {
    closeBanner();
    ensureUi();
    const node = el("div", "k banner");
    node.setAttribute("role", "dialog");
    node.setAttribute("aria-label", "Keying");
    const body = el("div", "banner-body");
    const who = (found && found.username) || pending.username || "";
    const title =
      mode === "update" ? "Update this password in Keying?" : mode === "copy" ? "This password isn't saved yet" : "Save this login to Keying?";
    body.appendChild(el("div", "banner-title", title));
    body.appendChild(el("div", "banner-sub", (who || "No username") + " \u00b7 " + HOST));
    if (mode === "update" && pending.generated) {
      body.appendChild(el("div", "banner-note", "Your old password is kept in the entry's notes."));
    }
    if (mode === "copy") {
      body.appendChild(el("div", "banner-note", "Keying already has this account. Copy the new password and update the entry in the app."));
    }
    const actions = el("div", "banner-actions");
    const later = button("btn", async () => {
      await sessionRemove("pending");
      closeBanner();
    });
    later.textContent = pending.generated ? "Don't save" : "Not now";
    const primary = button("btn btn-primary", async () => {
      if (mode === "copy") {
        try {
          await navigator.clipboard.writeText(pending.password);
          toast("Password copied");
        } catch {
          toast("Couldn't copy. Select the password field and copy it from there.", 4000);
        }
        return;
      }
      const label = primary.textContent;
      primary.disabled = true;
      primary.textContent = mode === "update" ? "Updating\u2026" : "Saving\u2026";
      const r =
        mode === "update"
          ? await send({ type: "update-login", id: found.id, password: pending.password })
          : await send({
              type: "save-login",
              payload: { title: pending.title || HOST, username: pending.username, password: pending.password },
            });
      if (r && r.ok) {
        await sessionRemove("pending");
        closeBanner();
        toast(mode === "update" ? "Password updated in Keying" : "Saved to Keying");
        refreshVault("force");
        return;
      }
      if (r && r.error === "duplicate") {
        // Saved while the app was locked, so we never got to ask whether this
        // account was already there. Ask now: it may be a changed password.
        closeBanner();
        await checkPendingSave();
        if (!banner) {
          await sessionRemove("pending");
          toast("Already in Keying");
        }
        return;
      }
      // Locked, unreachable, anything else: keep the prompt and the login so
      // nothing is lost while the user sorts it out.
      primary.disabled = false;
      primary.textContent = label;
      errorToast(r, "Keying couldn't save that. Try again.");
    });
    primary.textContent = mode === "update" ? "Update" : mode === "copy" ? "Copy password" : "Save";
    actions.append(later, primary);
    body.appendChild(actions);
    node.append(iconTile(ICON.key), body);
    root.appendChild(node);
    banner = { node, timer: 0 };
    if (!pending.generated) {
      // An ordinary save offer steps aside after a while; it comes back on the
      // next page, at most once more.
      banner.timer = setTimeout(async () => {
        closeBanner();
        const p = await sessionGet("pending");
        if (!p || p.ts !== pending.ts) return;
        if ((p.passes || 0) >= 1) await sessionRemove("pending");
        else await sessionSet("pending", { ...p, passes: (p.passes || 0) + 1 });
      }, 30_000);
    }
  }

  let checking = false;
  async function checkPendingSave() {
    if (dead || checking) return;
    checking = true;
    try {
      const pending = await sessionGet("pending");
      if (!pending) {
        closeBanner();
        return;
      }
      if (Date.now() - pending.ts > (pending.generated ? GENERATED_TTL_MS : PENDING_TTL_MS)) {
        await sessionRemove("pending");
        return;
      }
      // Still looking at a password field: the login hasn't gone through yet
      // (or failed). A generated password is the exception — that one is
      // offered straight away.
      if (!pending.generated && passwordInputs().some((p) => isUsable(p))) return;
      if (banner) return;

      const r = await send({
        type: "lookup",
        username: pending.username,
        password: pending.password,
        hintId: lastFill ? lastFill.id : "",
      });
      if (r && r.ok) {
        if (r.result === "same" || r.result === "excluded") {
          // Already saved — or saved and excluded from autofill, which means
          // "the browser stays out of this one".
          await sessionRemove("pending");
        } else if (r.result === "missing-username") {
          // The entry Keying made when it generated this password, saved
          // before the username was typed. Complete it; no question needed.
          const u = await send({ type: "update-login", id: r.id, username: pending.username });
          await sessionRemove("pending");
          if (u && u.ok) toast("Saved to Keying");
        } else if (r.result === "changed") {
          showBanner(pending, "update", r);
        } else {
          showBanner(pending, "save", null);
        }
        return;
      }
      if (r && r.status === 401) {
        await sessionRemove("pending"); // not paired: nothing to save into
        return;
      }
      if (r && r.status === 423) {
        showBanner(pending, "save", null); // locked: Save explains what to do
        return;
      }
      if (r && r.error === "unsupported") {
        // Older Keying app: it can add logins but not update them.
        const q = await send({ type: "query" });
        if (!q || !q.ok) return;
        const known = (q.matches || []).some((m) => (m.username || "") === (pending.username || ""));
        if (!known) showBanner(pending, "save", null);
        else if (pending.generated) showBanner(pending, "copy", null);
        else await sessionRemove("pending");
      }
      // unreachable: keep the pending login and try again on the next trigger
    } finally {
      checking = false;
    }
  }

  let pendingTimer = 0;
  function schedulePendingCheck(delay) {
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(checkPendingSave, delay);
  }

  // --- Keeping everything in sync -----------------------------------------------------------

  function render() {
    if (dead) return;
    syncChips(buildTargets());
    placeChips(true);
    if (chips.size) {
      startWatchdog();
      kick(500);
    } else stopWatchdog();
  }

  // Positions are re-checked every frame for a short while after anything that
  // could move a field (scroll, resize, transitions, typing), then left alone.
  let rafId = 0;
  let rafUntil = 0;
  let forceNext = false;
  function kick(ms, force) {
    if (dead || !chips.size) return;
    if (force) forceNext = true;
    rafUntil = Math.max(rafUntil, performance.now() + ms);
    if (!rafId) rafId = requestAnimationFrame(tick);
  }
  function tick() {
    rafId = 0;
    if (dead) return;
    placeChips(forceNext);
    forceNext = false;
    if (chips.size && performance.now() < rafUntil) rafId = requestAnimationFrame(tick);
  }

  // Safety net for layout changes nothing told us about.
  let watchdog = 0;
  function startWatchdog() {
    if (!watchdog) watchdog = setInterval(() => !document.hidden && kick(0, true), 700);
  }
  function stopWatchdog() {
    clearInterval(watchdog);
    watchdog = 0;
  }

  let lastUrl = location.href;
  function noteUrl() {
    if (location.href === lastUrl) return;
    lastUrl = location.href;
    // Single-page apps "navigate" without loading a page; that's when a login
    // that just went through should be offered for saving.
    schedulePendingCheck(800);
  }

  // Fields that exist but are hidden take up no space; when the form they are
  // in is revealed (often just a class change on an ancestor) their size
  // changes, which is our cue to look again.
  const watched = new WeakSet();
  const sizeWatcher = typeof ResizeObserver === "function" ? new ResizeObserver(() => scheduleScan(60)) : null;
  function watchSizes() {
    if (!sizeWatcher) return;
    const nodes = document.querySelectorAll(
      'input[type="password"], input[type="email"], input[autocomplete*="username" i], input[autocomplete*="one-time-code" i]'
    );
    let n = 0;
    for (const node of nodes) {
      if (++n > 60) break;
      if (!watched.has(node)) {
        watched.add(node);
        sizeWatcher.observe(node);
      }
    }
  }

  function scan() {
    if (dead) return;
    noteUrl();
    const hadPassword = model.hasPassword;
    model = buildModel();
    watchSizes();
    if (hadPassword && !model.hasPassword) schedulePendingCheck(800);
    if (model.hasCandidates) refreshVault("scan");
    render();
  }

  let scanTimer = 0;
  let scanDue = 0;
  function scheduleScan(delay) {
    if (dead) return;
    const due = performance.now() + delay;
    if (scanTimer && scanDue <= due) return;
    clearTimeout(scanTimer);
    scanDue = due;
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      scan();
    }, delay);
  }

  const observer = new MutationObserver((records) => {
    // Our own host being attached is not a page change.
    const ours = records.every((r) => {
      if (r.type !== "childList") return false;
      const nodes = [...r.addedNodes, ...r.removedNodes];
      return nodes.length > 0 && nodes.every((n) => n === host);
    });
    if (!ours) scheduleScan(150);
  });
  let observedRoot = null;
  function observeRoot() {
    const now = document.documentElement;
    if (!now || now === observedRoot) return false;
    observer.disconnect();
    observer.observe(now, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["type", "hidden", "disabled", "readonly", "open", "autocomplete"],
    });
    observedRoot = now;
    return true;
  }
  observeRoot();
  // A page that rewrites itself with document.open()/document.write() (some
  // bot-check interstitials and older bank sites do) gets a brand-new <html>
  // and loses every event listener on the document and window, ours included.
  // Nothing fires to say so; a cheap periodic look is the only way to notice.
  const watchRoot = setInterval(() => {
    if (dead || !observeRoot()) return;
    rebind();
    scheduleScan(0);
  }, 1500);

  on(window, "scroll", () => kick(250), { capture: true, passive: true });
  on(window, "resize", () => kick(250), { passive: true });
  on(document, "input", (e) => chips.has(e.target) && kick(150, true), { capture: true });
  for (const type of ["transitionrun", "transitionend", "animationstart", "animationend"]) {
    on(
      document,
      type,
      (e) => {
        kick(400, true);
        const t = e.target;
        // Forms are often revealed with a fade or a slide; look again once it
        // finishes, but only if the thing that moved actually holds a field.
        if (type.endsWith("end") && t instanceof Element && (t.tagName === "INPUT" || t.querySelector("input"))) {
          scheduleScan(60);
        }
      },
      { capture: true, passive: true }
    );
  }
  // Sites reveal clear/"show password" buttons on hover or focus.
  on(document, "pointerover", (e) => chips.has(e.target) && kick(150, true), { capture: true, passive: true });
  // Things users do right before a form appears or right before they need us.
  on(document, "click", () => scheduleScan(120), { capture: true, passive: true });
  on(
    document,
    "focusin",
    (e) => {
      if (host && e.target === host) return;
      scheduleScan(60);
      nudgeVault();
    },
    { capture: true }
  );
  on(window, "focus", () => {
    nudgeVault();
    schedulePendingCheck(400);
  });
  on(document, "visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    nudgeVault();
    scheduleScan(60);
    schedulePendingCheck(400);
  });
  on(window, "popstate", () => scheduleScan(60));
  on(window, "hashchange", () => scheduleScan(60));
  // pushState/replaceState fire no event of their own; where the Navigation
  // API exists it reports them, and elsewhere the DOM change that follows a
  // route change triggers a scan, which compares the URL.
  if (window.navigation && typeof window.navigation.addEventListener === "function") {
    on(window.navigation, "currententrychange", () => scheduleScan(60));
  }
  on(window, "pageshow", () => scheduleScan(60));

  function onMessage(msg, _sender, sendResponse) {
    if (dead || !msg) return false;
    if (msg.type === "keying:refresh") {
      refreshVault("force");
      scheduleScan(0);
      return false;
    }
    if (msg.type === "keying:fill") {
      fillFromPopup(String(msg.id || "")).then(sendResponse, () => sendResponse({ ok: false, error: "failed" }));
      return true;
    }
    return false;
  }
  try {
    chrome.runtime.onMessage.addListener(onMessage);
  } catch {
    /* extension context already gone */
  }

  function teardown(message) {
    if (dead) return;
    dead = true;
    life.abort();
    clearTimeout(nudgeTimer);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      /* extension context already gone */
    }
    observer.disconnect();
    clearInterval(watchRoot);
    if (sizeWatcher) sizeWatcher.disconnect();
    stopWatchdog();
    clearTimeout(scanTimer);
    clearTimeout(pendingTimer);
    cancelAnimationFrame(rafId);
    closeMenu();
    closeBanner();
    for (const chip of chips.values()) chip.node.remove();
    chips.clear();
    const old = host;
    if (message && old) {
      toast(message, 6000);
      setTimeout(() => old.remove(), 7000);
    } else if (old) {
      old.remove();
    }
  }

  scan();
  // After a short delay so single-page apps have time to render the
  // post-login state.
  schedulePendingCheck(800);
})();
