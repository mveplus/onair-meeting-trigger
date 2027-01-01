# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Overview

**ON-AIR Meeting Trigger** is an MV3 browser extension for Chrome/Chromium and Firefox (140+). It detects Meet/Zoom/Teams/custom
meeting tabs and triggers a local/remote http/s service and/or an ON-AIR LED sign on the LAN (and
beyond). Pairs with the `onair-led-sign-firmware` project.

```text
extension/         The MV3 extension (this is what ships)
  manifest.json    MV3 manifest — `version` here is the source of truth for releases
  background.js    Service worker: tab detection + trigger dispatch
  shared.js        Pure helpers shared by background.js + options.js (no browser
                   globals at import time)
  popup.{html,js}  Toolbar popup UI
  options.{html,js} Settings page (endpoints, sign config). options.html loads
                   options.js as `type="module"` so it can import shared.js.
  icons/
tests/             Node built-in test runner specs for shared.js (`npm test`)
package.json       `type:module`; `npm test` → `node --test`
scripts/           Release tooling (build-zip.sh, release.sh, gen-build-info.sh,
                   cws-upload.sh, amo-submit.sh, firefox-manifest.mjs)
                   + make-store-shots.sh (Chrome Web Store tiles)
.github/workflows/release.yml   Tag-triggered release + Chrome Web Store upload
VERSION            Mirror of manifest version, bumped by release.sh
.claude/skills/release/  Release checklist skill (cut → watch CI → store results)
CHANGELOG.md       Keep-a-Changelog history; [Unreleased] collects merged PRs
TODO.md            Open bugs, ideas and decisions — start here for what's next
docs/, resources/  Documentation and store assets
```

## Architecture notes

- **`shared.js` is the single source of truth for pure logic** (templating,
  service matching, mode/timeout clamping, listener-URL building, HTTP-hook
  success evaluation, secret splitting, security warnings). `background.js` and
  `options.js` must call into it rather than re-implementing — that's what keeps
  the live dispatch and the options "Test" buttons in agreement, and what the
  tests exercise. Keep `shared.js` free of `chrome.*`, `window`, `document`, and
  `fetch` at import time.
- **Firefox build:** `extension/` is the Chrome package. `scripts/firefox-manifest.mjs`
  (`toFirefoxManifest`, tested) derives the Firefox manifest at build time:
  `background.scripts` instead of `service_worker` (Firefox MV3 has no
  extension service workers — it runs background.js as a module event page),
  `options_ui` instead of `options_page`, and `browser_specific_settings.gecko`
  (id `onair-meeting-trigger@mveplus`, min 140, `data_collection_permissions:
  none`). `build-zip.sh` writes `dist.zip` + `dist-firefox.zip`. Keep code
  browser-neutral (`chrome.*` works in both); `permissions.request` must stay
  the first `await` of a click (Firefox enforces the user gesture strictly).
- **Credentials never sync.** Tokens (`localToken`, `cloudToken`,
  `basicAuth.pass`, `Authorization`/`X-API-Token` headers) live in
  `chrome.storage.local` via `extractSecrets`/`applySecrets`; only the sanitized
  config goes to `chrome.storage.sync`. Exports and the
  diagnostics **Copy report** run through `redactSecrets`, which additionally
  swaps secrets embedded in URLs/bodies (ntfy topic, Telegram bot token, Teams
  webhook path, body tokens) for `YOUR_*` placeholders. Those embedded ones
  *do* still sync: moving them would blank the target on the user's other
  browsers.
- **Privacy:** the meeting URL is gated by `includeMeetingUrl` (default off) via
  `meetingUrlForVars` — off sends the **origin only** (no meeting ID), on sends
  the full URL.
- **MV3 reliability:** a 1-minute `chrome.alarms` reconcile heartbeat
  (`alarms` permission) re-derives state so a suspended worker can't leave the
  sign stale; the 400 ms `setTimeout` debounce is kept for sub-second coalescing.
- **Persisted state (no duplicate notifications):** the last-applied
  `{state,service,url}` is written to `chrome.storage.session` (`saveCurrent`/
  `loadCurrent`) and hydrated at the top of `tick()`. Without it the module
  `current` reset to OFF on every cold start, so the heartbeat saw a phantom
  OFF→ON edge and re-fired every target — that was the duplicate "in a meeting"
  push bug. Edges fire all targets once; the heartbeat only re-fires per the
  target's reconcile policy.
- **Per-target reconcile policy** (`shared.js`: `RECONCILE_MODES`,
  `reconcileModesFor`, `resolveReconcile`, `migrateReconcile`): `single` (edge
  only — the only mode for listener/Ntfy), `verify` (read actual state, re-fire
  on drift), `always` (blind re-assert). `verify` for iotHybrid reads
  `/api/status` on the LAN (`readIotLocalMode` + `parseDeviceMode`) and falls
  back to the cloud bridge's shadow read (`readIotCloudMode` → `GET ?thing=…` →
  `parseCloudStateMode`) when off-network; drift via `reconcileDrift`.
  `reconcilePass()` runs only on `reason` `"alarm"` or `"startup"`. While
  this browser is OFF it only settles the **owed-OFF ledger**
  (`settleOwedOff`), so an idle browser can't switch off a sign another
  browser's meeting turned on.
  (Cloud readback is served by the firmware Device Shadow + Lambda GET in the
  `onair-led-sign-firmware` repo.)
- **Owed-OFF ledger** (`owedOff` in `storage.local`, `oweOff`/`trackOwedOff`):
  every target is added *before* ON is sent and removed only when an OFF is
  delivered. It must stay in `local`: a browser closed mid-meeting usually
  exits inside the 400 ms debounce, and session storage is gone on restart —
  that was the "sign stays on after closing the browser" bug. It ignores the
  reconcile mode and covers targets disabled mid-meeting; fire-once targets
  stop after an HTTP reply or `OWED_OFF_MAX_TRIES`.
- **Diagnostics:** an opt-in ring buffer (`activityLog` in `storage.local`, cap
  200, gated by the `debugLogs` toggle) records edge/reconcile/test/manual/worker events with
  per-target outcomes (latency, error text, drift). The viewer is `diagnostics.html`
  + `diagnostics.js` — surfaced both as a DevTools panel (`devtools.js` →
  `devtools_page`) and via Options → "Open diagnostics" (a tab); it reads the log
  straight from `storage.local` and live-updates via `storage.onChanged` (no
  worker round-trip). Humanizing is pure/tested in `shared.js`
  (`describeLogEntry`, `logSeverity`, `describeTargetLine`, `modeLabel`). The
  options page keeps only the toggle + open button, so settings stays uncluttered.
- **Popup is status-first:** the worker broadcasts `STATE_CHANGED` and answers
  `GET_STATE` with `{ state, service, detected, pause }` (`detected` = the
  meeting seen even while paused); the popup renders a big color-coded status
  card, a health line from `lastDispatch` (storage.session, written after each
  edge/remediation — `summarizeDispatch` / `describeDispatchHealth`) and Pause
  controls. It paints first from a `localStorage` cache to avoid a flash. Pause lives in
  `chrome.storage.local` as `{ until }` (`PAUSE_INDEFINITE` or epoch-ms); while
  paused, `tick()` forces OFF. **Turn sign off now** (`TURN_OFF` →
  `turnOffNow`) sends OFF to every target whatever the state; with a meeting
  open it also stores `{ until: PAUSE_MEETING, tabs }`, which `currentPause`
  drops once those tabs are gone or a meeting opens in another tab
  (`meetingHoldIsOver`). Pure helpers: `isPaused`, `describePause`,
  `describeMeetingState`, `countEnabledTargets`.
- **Settings saving is hybrid:** controls marked `.autosave` (services,
  trigger mode, icon, privacy), the timeout pills and the theme save instantly
  via `saveGeneral()`. Only target/custom-service edits use the sticky save bar:
  `editsSignature()` (targets + customServices through `settingsSignature`)
  compares the form to the saved baseline, and the bar names hosts Chrome will
  prompt for (`missingOrigins`). Target cards are collapsed summaries (`name` ·
  host · status) expanded via the `expanded` id set. Custom services reuse the same
  card (`describeCustomService` drives the summary; incomplete ones are flagged
  because they're dropped on save). Card order: Meeting detection
  (incl. custom services) → Targets → Preferences → Diagnostics → Backup &
  restore. Page messages and Undo use the bottom `#toast` (`showStatus`).
- **Dev build badge:** `scripts/gen-build-info.sh` writes the gitignored
  `extension/build-info.json` (commit/branch/dirty); `build-zip.sh` runs it
  before zipping. The popup and options page fetch it and render
  `formatBuildBadge` — a `vX-dev · branch @ commit` label that shows **only** for
  unpacked builds off a non-`main` branch (detached HEAD / release / store
  installs render nothing). Run `scripts/gen-build-info.sh` after switching
  branches to refresh it.

- **Edge cancellation + caching (background.js):** each meeting edge owns an
  `AbortController` (`edgeAbort`); a new edge aborts the previous edge's
  in-flight requests and retries so an older ON can't land after a newer OFF
  (results tagged `superseded`). Config is cached in memory (`cfgCache`,
  invalidated by `storage.onChanged` + `CONFIG_UPDATED`); `current` hydrates
  once per worker (`ensureCurrent`) and is only persisted when it changes.
  `tabs.onUpdated` is filtered by `isRelevantTabUpdate`.
- **Template escaping:** `applyTemplate(str, vars, encode)` — URLs use `"url"`
  (encodeURIComponent), JSON bodies `"json"` (`bodyEncodingFor`); `{url_raw}`
  is the unescaped escape hatch. Credentialed requests use
  `redirectPolicyFor` → `redirect: "error"`.
- **Secret detection** is by pattern, not a fixed list: `isSecretHeader`
  (auth/token/key/secret/cookie/session/passw) and `urlCarriesSecret`
  (secret query params, userinfo, HA/Slack/Discord/IFTTT webhook URLs). Secret
  URLs (`listener.url`, `httpHook.onUrl/offUrl`) are split into
  `secrets[id].urls`; `loadConfig` moves any secrets it finds in sync to local.
- **Target types** are `listener`, `httpHook`, `iotHybrid` (`TARGET_TYPES`).
  The old-firmware `simpleLed` type was removed; `supportedTargets` drops any
  saved target of another type when the config loads.
- **Add row:** ON-AIR sign / Webhook / Listener buttons, then one button per `TEMPLATES` entry in options.js (Tasmota, Shelly,
  Home Assistant, Ntfy push — pre-filled Webhooks, built by
  `populateTemplateButtons`). Fill-in parts are `YOUR_*` —
  `findPlaceholders` turns them into card warnings and `originPatternFor`
  skips placeholder hosts. JSON bodies get `Content-Type: application/json`
  unless a header sets one.
- **Options Test buttons** send `TEST_TARGET` to the worker, which runs the
  live `dispatchTarget` — there is no separate test executor in options.js.
  The worker ignores messages whose `sender.id` isn't this extension.

## Tests

```bash
npm test          # runs tests/*.test.js via Node's built-in runner (no deps)
```

`shared.test.js` covers the pure logic; `background.test.js` runs the real
worker against a mock `chrome` + `fetch` with time sped up, for anything that
depends on event order, storage or a browser restart.

## Release process

Releases are cut from a SemVer git tag `vX.Y.Z`. The whole flow is two parts: a local helper that
bumps + tags, and a GitHub Actions workflow that builds and publishes on the pushed tag.

### Cut a release

Add entries to `CHANGELOG.md` → `[Unreleased]` as PRs land; release.sh
promotes them to the new version.

```bash
scripts/release.sh --dry-run 0.8.1   # checks only, changes nothing
scripts/release.sh 0.8.1
```

`scripts/release.sh [--dry-run] <X.Y.Z>`:

1. Checks: on `main`, clean tree, in sync with `origin/main`, tag free locally
   **and** on origin, version newer than the manifest, `npm test` passes.
2. Moves `CHANGELOG.md`'s `[Unreleased]` notes under `## [X.Y.Z] — today`
   and fixes the compare links (skipped if a `## [X.Y.Z]` section already
   exists; an empty Unreleased becomes "No notable changes").
3. Writes the version into `extension/manifest.json` and `VERSION`, commits
   all three as `Release vX.Y.Z`.
4. Creates an **annotated** tag (`git tag -a -m`, so it works with
   `tag.gpgsign=true`) and pushes `main` + that one tag atomically.

Re-running with the same version after a failure resumes: if HEAD is already
`Release vX.Y.Z` it skips the bump and just tags + pushes. Never tag by hand —
a tag without the manifest bump fails the workflow's version check.

### What the tag triggers (`.github/workflows/release.yml`)

On any pushed `v*` tag the `release` job:

1. **Verify manifest version matches tag** — fails the run if `extension/manifest.json` `version`
   != tag (minus the `v`). This is why the bump and tag must stay in lockstep — always use
   `release.sh`, don't tag by hand.
2. **Build extension zip** — `scripts/build-zip.sh` zips `extension/` into `dist.zip`.
3. **Replace existing release** — deletes a pre-existing GitHub release for the tag so a re-run on
   the same tag can recreate it cleanly (the tag itself is left intact).
4. **Create GitHub release** — `softprops/action-gh-release` attaches `dist.zip` and auto-generates
   release notes.
5. **Upload to Chrome Web Store (draft)** — `scripts/cws-upload.sh` (CWS API **v2**; v1.1 is shut
   down on 2026-10-15) checks the item's status first. If the previous version is still
   `PENDING_REVIEW` or `STAGED` (approved, not yet published) the store refuses uploads, so the
   step **skips with a warning** — the release stays green — and the run summary says what to do.
   Otherwise it uploads `dist.zip` as a *draft* and waits for processing. It does **not** publish.

### Upload later (manual button)

`.github/workflows/cws-upload.yml` — **Actions → Upload to Chrome Web Store → Run workflow**,
optional `tag` input (blank = latest release). It uploads that release's own `dist.zip` with the
same script and fails if the store is still blocked. Use it after a skipped upload once the
previous review is done (or cancelled in the dev console).

### Finish in the Chrome Web Store

The workflow only uploads a draft. Open the [CWS dev console](https://chrome.google.com/webstore/devconsole),
confirm the listing diff, and click **Submit for review** by hand. This keeps a human gate before
anything reaches Google's review queue.

### Required GitHub secrets

The CWS step needs these repo secrets (Settings → Secrets and variables → Actions). If any are
missing or stale, the run fails at step 5 *after* the GitHub release is already created (fix
the secret, then use the manual upload workflow):

- `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET` — OAuth desktop client
- `CWS_REFRESH_TOKEN` — long-lived refresh token captured once
- `CWS_PUBLISHER_ID` — publisher id from the developer console (needed by the v2 API)
- `CWS_EXTENSION_ID` — the 32-char id from the CWS URL
- `AMO_JWT_ISSUER`, `AMO_JWT_SECRET` — addons.mozilla.org API key/secret for
  step 6 (**Submit to Firefox Add-ons**, `scripts/amo-submit.sh` → `web-ext
  sign --channel listed`). Missing → the step skips with a warning; a failed
  submission is `continue-on-error`. Re-submit with **Actions → Upload to
  Firefox Add-ons** (`amo-upload.yml`). The first AMO version is uploaded by
  hand (see `docs/STORE_LISTING.md`).

### Notes / gotchas

- **Immutable releases:** this repo has GitHub immutable releases enabled, so the release action
  must upload assets *before* publishing. Keep `softprops/action-gh-release` at `v3.0.0`+ —
  older versions (e.g. `v2.2.2`) publish-then-upload and fail with
  "Cannot upload assets to an immutable release."
- Re-running a release on an existing tag works because step 3 deletes the prior release first.
- `main` is protected (changes via PR); pushes that bypass the rule are owner overrides.

## Local build / smoke test

```bash
scripts/build-zip.sh          # produces dist.zip + dist-firefox.zip from extension/
# Chrome:  chrome://extensions → Developer mode → Load unpacked → select extension/
# Firefox: about:debugging → This Firefox → Load Temporary Add-on → dist-firefox.zip
npx --yes web-ext@8 lint -s <unzipped dist-firefox.zip>   # AMO's validator, locally
```

When a smoke test touches a real sign, close (or update) the extension in
every other browser first — an old build in another browser still runs its
heartbeat against the same sign and makes results look flaky.

### Firefox / AMO gotchas (learned the hard way)

- `tabs.query` still returns a closing tab (and a closing window's tabs)
  while `onRemoved` listeners run — hence `withoutClosingTabs`. Expect more
  "Chrome is instant, Firefox lags" bugs to be event-ordering differences.
- The event page unloads when idle: "Service worker started" every minute in
  Diagnostics is normal; anything held only in module globals is lost.
- Don't add `browser_specific_settings.gecko_android`: AMO then ticks and
  locks *Firefox for Android* compatibility. The resulting "Android 140 <
  142 for data_collection_permissions" warning is advisory — accept it.
- The 12 `UNSAFE_VAR_ASSIGNMENT` (innerHTML) warnings are expected; every
  dynamic value goes through `esc()`. The reviewer note is in
  `docs/STORE_LISTING.md`. Keep new HTML-building code on `esc()` too.
- "Do you need to submit source code?" → **No** (no bundler/minifier).
- AMO rejects re-uploading an existing version number; a version uploaded by
  hand in the Developer Hub can't also be submitted by CI.
