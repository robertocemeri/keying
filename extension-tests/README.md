# Extension tests

Browser tests for the Keying extension. They load the real, unpacked extension into Chromium and run it against the desktop app's real bridge code (`electron/bridge.ts`), with only Electron and the encrypted vault replaced by small in-memory stand-ins. Nothing here ships: `npm run extension:zip` packages `extension/` only.

## Running

```sh
npm install                      # once, in the repo root (the tests use its TypeScript)
cd extension-tests
npm install                      # once: Playwright
npx playwright install chromium  # once: the browser
cd ..

npm run extension:test                 # everything (about a minute)
npm run extension:test -- modal popup  # only tests whose name contains "modal" or "popup"
```

Screenshots are written to `extension-tests/out/` (`after-*.png` on success, `FAILED-*.png` for a failing test). The Keying desktop app must not be running while the tests run — they use its port, `127.0.0.1:17321`.

To test another copy of the extension (an unzipped release, for example), set `KEYING_EXT_DIR=/path/to/extension`.

## What is covered

| File | What it checks |
|---|---|
| `tests/placement.mjs` | Where the in-field button goes. The main check: **a real mouse click on a site's own control (show-password, clear, submit) reaches the site**, in every layout — trailing buttons, buttons that appear on input, narrow fields, right-to-left, scrolling panes and sticky headers, modals (class toggle, fade-in, native `<dialog>`), offset/transformed `<body>`, hidden and decoy fields. Also that the UI is sealed in a closed shadow root and survives hostile page CSS. |
| `tests/filling.mjs` | Filling by mouse and keyboard (Alt+↓, arrows, Enter, Escape), the dropdown staying on screen, 2FA codes (single field and six boxes), no offers on card forms, username-first sign-in, generated passwords, locked/unreachable app, and request volume on busy pages. |
| `tests/saving.mjs` | The "Save this login?" and "Update this password?" prompts: single-page apps (`pushState`), form posts, failed logins, show-password toggles, change-password forms, two-step sign-in, an older app without the update endpoints. |
| `tests/security.mjs` | What a page, a compromised page-side script, or another local program can get: cross-site credential requests, session data of other sites, scripted clicks, web origins and DNS rebinding against the bridge, pairing-code brute force, shared-hosting domains, unpairing. |
| `tests/popup.mjs` | Every popup state, the pairing flow and its errors, filling and copying from the popup, the autofill switch, keyboard access. |

## How it works

- `lib/app.cjs` transpiles `electron/bridge.ts`, `totp.ts` and `crypto.ts` with the repo's TypeScript and runs them in Node with stubbed `electron` and `./vault` modules. Tests set the vault's contents and lock state through `app.state`, and can read every request the bridge received (`app.state.requests`) and every event the app would have sent to its windows (`app.state.events`). `app.state.legacy = true` makes it answer like the app before bridge v2.
- `lib/harness.mjs` launches Chromium with the extension, pairs it through the real pairing flow, serves `fixtures/` on `http://localhost:8931` (the site the test login is saved for) and `http://127.0.0.1:8931` (same pages, a different site as far as Keying is concerned), and reads the extension's closed shadow root through the DevTools protocol.
- The popup takes a `?tab=<id>` parameter so it can be opened as an ordinary page and still act on a chosen tab.

## Adding a case

Put a page in `fixtures/` (any path without a file extension is served as a "signed in" page, for single-page-app routes), then add a `test("…", async ({ b, app }) => { … })` to the matching file in `tests/`. Each test starts with a fresh pairing and one saved login (`me@example.com` / `hunter2-Correct` for `http://localhost:8931`).

Not covered here: Firefox (run `npx addons-linter extension` for manifest and API checks, and load the zip in Firefox by hand), the real Electron app, fields inside iframes or a page's own shadow DOM.
