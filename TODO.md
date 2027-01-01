# To do

Open items as of 2027-01-01, after PR #32. Roughly in order. Remove an item
when it ships and add it to `CHANGELOG.md`.

## Next

- [ ] **Release 0.9.0.** `scripts/release.sh --dry-run 0.9.0` passes. The
  `v2.1.0` / `v2.1.1` tags aren't on `main` and were never uploaded to a store,
  so they don't affect the number.

## Bugs

- [ ] Restarting the browser mid-meeting with the meeting tab restored sends a
  second "in a meeting" notification. `runtimeState` is in `storage.session`,
  so the restart looks like a new meeting.
- [ ] A target *removed* (not disabled) during a meeting stays on:
  `sendOwedOff` forgets ids that are no longer in the config.
- [ ] Importing a file with no service list turns Meet, Teams and Zoom all on
  (`options.js` falls back to `DEFAULTS.services`).

## Simpler settings

Guiding rule: don't make the user think.

- [ ] One Test button (on for 3 s, then off) instead of Test ON / Test OFF.
- [ ] Show "Needs access" with an **Allow** button on a target whose site
  permission is missing.
- [ ] Diagnostics: show dates as well as times; keep a short log by default.
- [ ] Sign form: local address first.
- [ ] Clearer names: "Reconciles" → "Auto-corrections"; fold Listener into
  Webhook.

## Streaming (YouTube, Twitch, OBS)

Studio and dashboard pages can be added as custom services today.

- [ ] Presets for YouTube Studio and Twitch, and wildcards in custom URLs.
- [ ] An OBS script that calls the sign directly when a stream starts or stops.
- [ ] Look at Firefox's `sharingState` (camera / microphone in use) as a trigger.

## To decide

- [ ] ntfy topics, Telegram tokens, Teams webhook addresses and tokens in
  webhook bodies still sync between browsers. Keeping them local would blank
  those targets on the user's other browsers.
- [ ] A fire-once OFF that times out is sent up to five times
  (`OWED_OFF_MAX_TRIES`), so a slow server can repeat a notification. The same
  retry is what switches off a lamp that missed its OFF.
- [ ] Meet counts only `abc-defg-hij` and `/lookup/…` links. Check which address
  a call started from the Meet home page uses.

## Unconfirmed

- [ ] A Teams meeting set off the sign with only Meet enabled. Best guess: a
  Meet home page was open too (no longer counts). If it happens again, turn on
  debug logging and use **Copy report**.

## Housekeeping

- [ ] New popup screenshots showing **Turn sign off now** (docs and stores).
- [ ] Share the config migration code duplicated in `background.js` and
  `options.js`.
