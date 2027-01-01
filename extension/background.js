// ON-AIR Meeting Trigger — universal targets (MV3 module)
//
// Adds "targets" so you can drive any IoT device via HTTP hooks (e.g., Tasmota),
// while keeping legacy listenerUrl + direct LED support.

import {
  RETRY_MAX,
  trimSlash,
  applyTemplate,
  backoffMs,
  normalizeHeaders,
  normalizeCustomServices,
  matchService,
  clampMode,
  clampLocalTimeoutMs,
  clampTimeoutSec,
  buildListenerUrl,
  meetingUrlForVars,
  httpHookSuccess,
  applySecrets,
  extractSecrets,
  isPaused,
  PAUSE_MEETING,
  meetingHoldIsOver,
  resolveReconcile,
  migrateReconcile,
  parseDeviceMode,
  reconcileDrift,
  parseCloudStateMode,
  bodyEncodingFor,
  redirectPolicyFor,
  isRelevantTabUpdate,
  withoutClosingTabs,
  heartbeatShouldFire,
  trackOwedOff,
  oweOff,
  serviceMatchPatterns,
  targetDisplayName,
  summarizeDispatch,
  supportedTargets,
} from "./shared.js";

const LEGACY_DEFAULTS = {
  services: { meet: true, teams: true, zoom: true },
  triggerMode: "ANY_TAB", // or ACTIVE_TAB
  listenerUrl: "",
  direct: { timeoutSec: 3 }
};

// New defaults
const DEFAULTS = {
  services: { meet: true, teams: true, zoom: true },
  triggerMode: "ANY_TAB",
  timeoutSec: 3,
  iconMode: "alwaysColor",
  // Privacy opt-in (Fix 3): when false, {url} is the site origin only
  // (no meeting ID); when true, it's the full meeting URL. See
  // meetingUrlForVars.
  includeMeetingUrl: false,
  targets: [
    // Examples:
    // { id:"listener1", type:"listener", enabled:false, url:"http://127.0.0.1:8765/event?state={state}&service={service}&url={url}&ts={ts}" },
    // { id:"tasmota1", type:"httpHook", enabled:false, onUrl:"http://192.168.1.17/cm?cmnd=Power%20On", offUrl:"http://192.168.1.17/cm?cmnd=Power%20Off", method:"GET", headers:[], body:"" }
  ],
  customServices: []
};

const ICONS_COLOR = {
  16: "icons/icon16.png",
  32: "icons/icon32.png",
  48: "icons/icon48.png",
  128: "icons/icon128.png"
};
const ICONS_GRAY = {
  16: "icons/icon16_gray.png",
  32: "icons/icon32_gray.png",
  48: "icons/icon48_gray.png",
  128: "icons/icon128_gray.png"
};

// MV3 reconcile heartbeat (Fix 5): the 400ms debounce below uses
// setTimeout, which is fine for sub-second coalescing while the worker
// is awake, but events can be missed while Chrome has the service
// worker suspended. This periodic alarm wakes the worker and re-derives
// state from scratch so the sign can't get stuck out of sync.
const RECONCILE_ALARM = "onair-reconcile";
const RECONCILE_PERIOD_MIN = 1;

const DEBOUNCE_MS = 400;

let current = { state: "OFF", service: null, url: null, ts: Date.now() };
let debounceTimer = null;
// Tabs/windows just closed — excluded from detection (see withoutClosingTabs).
// Tab ids aren't reused within a session, so a short TTL is only cleanup.
const closing = { tabs: new Set(), windows: new Set() };
const CLOSING_TTL_MS = 10000;
function markClosing(set, id) {
  set.add(id);
  setTimeout(() => set.delete(id), CLOSING_TTL_MS);
}
let debugEnabled = false;

// R1: one AbortController per meeting edge. A new edge aborts the previous
// edge's in-flight requests and pending retries, so a retrying ON can't
// land after a later OFF and leave the sign stuck ON.
let edgeAbort = new AbortController();

function debugLog(...args) {
  if (!debugEnabled) return;
  console.debug("[ON-AIR]", ...args);
}

chrome.storage.local.get({ debugLogs: false }).then(({ debugLogs }) => {
  debugEnabled = !!debugLogs;
  // Record every cold start so the log shows how often Chrome recycles the
  // worker — the single most useful signal when debugging MV3 flakiness.
  if (debugEnabled) logActivity({ kind: "worker", event: "started" });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.debugLogs) debugEnabled = !!changes.debugLogs.newValue;
  // P2: drop the cached config whenever either half of it changes.
  if ((area === "sync" && changes.config) || (area === "local" && changes.secrets)) cfgCache = null;
});

const OFF_STATE = { state: "OFF", service: null, url: null };

// U3: the meeting service actually detected, even while paused forces the
// sign OFF — so the popup can say "In Google Meet · sign held off".
let detectedService = null;

// U1: last time targets were actually sent to, for the popup's health
// line. storage.session: in-memory, never synced, cleared on restart.
const DISPATCH_KEY = "lastDispatch";

async function recordDispatch(results, to) {
  const rec = summarizeDispatch(results, to);
  if (!rec.total) return;
  try {
    await stateStore().set({ [DISPATCH_KEY]: rec });
  } catch {
    // best effort
  }
}

// Targets we switched ON and haven't confirmed OFF (see trackOwedOff). Kept
// in storage.local, not session: it must outlive the browser being closed.
const OWED_OFF_KEY = "owedOff";

async function loadOwedOff() {
  try {
    const got = await chrome.storage.local.get({ [OWED_OFF_KEY]: {} });
    return got[OWED_OFF_KEY] || {};
  } catch {
    return {};
  }
}

async function saveOwedOff(next) {
  try {
    await chrome.storage.local.set({ [OWED_OFF_KEY]: next });
  } catch {
    // best effort
  }
}

// ---- persisted runtime state (survives worker suspension) --------------
// MV3 kills the service worker after ~30s idle; the `current` module
// global then resets to OFF on the next cold start. The 1-minute reconcile
// alarm would wake the worker, see a phantom OFF->ON edge (the meeting tab
// is still open) and re-fire every target — that's what spammed duplicate
// "in a meeting" pushes. Persisting the last-applied state to
// storage.session (in-memory, wiped on browser restart, never synced) lets
// tick() compare `next` against what we actually last dispatched.
const STATE_KEY = "runtimeState";

function stateStore() {
  return chrome.storage.session || chrome.storage.local;
}

async function loadCurrent() {
  try {
    const got = await stateStore().get({ [STATE_KEY]: null });
    if (got && got[STATE_KEY]) return got[STATE_KEY];
  } catch {
    // fall through — first run or session storage unavailable
  }
  return null;
}

async function saveCurrent(state) {
  try {
    await stateStore().set({ [STATE_KEY]: { state: state.state, service: state.service, url: state.url } });
  } catch {
    // best effort
  }
}

// P3: hydrate `current` from storage once per worker lifetime. After that
// this worker is the only writer, so the in-memory copy is authoritative.
// Memoized as a promise so concurrent ticks can't re-hydrate a stale value
// over one another.
let currentReady = null;
function ensureCurrent() {
  if (!currentReady) {
    currentReady = loadCurrent().then(h => {
      if (h) current = { ...h, ts: Date.now() };
    });
  }
  return currentReady;
}

// Update `current`, persisting only when it actually changed.
async function commitCurrent(next) {
  const changed = next.state !== current.state || next.service !== current.service || next.url !== current.url;
  current = { state: next.state, service: next.service, url: next.url, ts: Date.now() };
  if (changed) await saveCurrent(current);
}

// ---- diagnostics activity log (ring buffer) ----------------------------
// Persistent, structured event trail the options page can render. MV3
// console logs are near-useless here because the worker keeps dying;
// this survives. Opt-in via the existing debugLogs toggle to avoid
// storage churn when nobody's looking.
const LOG_KEY = "activityLog";
const LOG_MAX = 200;

// P8: writes are serialized through a promise chain — concurrent
// read-modify-write cycles (edge + worker-start + reconcile) used to
// overwrite each other and drop entries.
let logChain = Promise.resolve();

function logActivity(entry) {
  if (!debugEnabled) return Promise.resolve();
  const record = { ts: Date.now(), ...entry };
  logChain = logChain.then(async () => {
    try {
      const { [LOG_KEY]: log = [] } = await chrome.storage.local.get({ [LOG_KEY]: [] });
      log.push(record);
      const trimmed = log.length > LOG_MAX ? log.slice(log.length - LOG_MAX) : log;
      await chrome.storage.local.set({ [LOG_KEY]: trimmed });
    } catch {
      // best effort
    }
  });
  return logChain;
}

function newId(prefix = "t") {
  return `${prefix}_${Math.random().toString(16).slice(2, 10)}`;
}

// Legacy -> targets migration (best-effort)
function migrateConfig(config) {
  // If already on new schema, just normalize a bit
  if (config?.targets && Array.isArray(config.targets)) {
    const cfg = { ...DEFAULTS, ...config };
    cfg.services = { ...DEFAULTS.services, ...(config?.services || {}) };
    cfg.timeoutSec = clampTimeoutSec(cfg.timeoutSec, 3);
    cfg.iconMode = config.iconMode || DEFAULTS.iconMode;
    cfg.includeMeetingUrl = !!config.includeMeetingUrl;
    cfg.customServices = normalizeCustomServices(config?.customServices, newId);

    cfg.targets = supportedTargets(cfg.targets).map(t => {
      let tt = { ...t };
      tt.enabled = !!tt.enabled;
      if (!tt.id) tt.id = newId(tt.type || "t");
      if (tt.type === "listener") {
        tt.url = (tt.url || "").trim();
      }
      if (tt.type === "httpHook") {
        tt.onUrl = (tt.onUrl || "").trim();
        tt.offUrl = (tt.offUrl || "").trim();
        tt.method = (tt.method || "GET").toUpperCase();
        tt.headers = normalizeHeaders(tt.headers);
        tt.body = String(tt.body ?? "");
        tt.basicAuth = tt.basicAuth
          ? { user: String(tt.basicAuth.user ?? ""), pass: String(tt.basicAuth.pass ?? "") }
          : null;
      }
      if (tt.type === "iotHybrid") {
        tt.localBase = trimSlash(tt.localBase || "");
        tt.localToken = String(tt.localToken || "");
        tt.cloudBase = trimSlash(tt.cloudBase || "");
        tt.cloudToken = String(tt.cloudToken || "");
        tt.thing = String(tt.thing || "");
        // Fix 6: clamp modes to {0,1,2} so a tampered import can't push
        // an arbitrary mode= into the cloud URL.
        tt.modeOn = clampMode(tt.modeOn, 1);
        tt.modeOff = clampMode(tt.modeOff, 0);
        tt.localTimeoutMs = clampLocalTimeoutMs(tt.localTimeoutMs, 1500);
      }
      // Clamp the reconcile mode to what this target type can support.
      tt = migrateReconcile(tt);
      return tt;
    });

    return cfg;
  }

  // Otherwise: treat it as legacy and convert
  const legacy = { ...LEGACY_DEFAULTS, ...(config || {}) };
  legacy.services = { ...LEGACY_DEFAULTS.services, ...(config?.services || {}) };
  legacy.direct = { ...LEGACY_DEFAULTS.direct, ...(config?.direct || {}) };

  const targets = [];

  if (legacy.listenerUrl && legacy.listenerUrl.trim()) {
    targets.push({
      id: newId("listener"),
      type: "listener",
      enabled: true,
      url: legacy.listenerUrl.trim()
    });
  }

  return {
    services: legacy.services,
    triggerMode: legacy.triggerMode || "ANY_TAB",
    timeoutSec: clampTimeoutSec(legacy.direct?.timeoutSec, 3),
    targets: targets.map(migrateReconcile),
    customServices: [],
    iconMode: DEFAULTS.iconMode,
    includeMeetingUrl: false
  };
}

// P2: config cache, invalidated by storage.onChanged and CONFIG_UPDATED.
// Callers treat the returned object as read-only.
let cfgCache = null;

async function getConfig() {
  if (!cfgCache) cfgCache = loadConfig().catch(e => { cfgCache = null; throw e; });
  return cfgCache;
}

async function loadConfig() {
  const [{ config }, { secrets }] = await Promise.all([
    chrome.storage.sync.get({ config: DEFAULTS }),
    chrome.storage.local.get({ secrets: {} })
  ]);
  const migrated = migrateConfig(config);
  let cfg = migrated;
  // Fix 1: credentials live in storage.local (not synced to the Google
  // account). Merge them back onto the synced, sanitized config.
  cfg = applySecrets(cfg, secrets);

  // Persist migrated config once so the options UI sees it — and move
  // any credentials still sitting in the synced blob (pre-update installs,
  // or URL/header secrets that S4 newly recognizes) out into storage.local.
  // Once rewritten the synced blob is clean, so this doesn't loop.
  const { config: sanitized, secrets: syncedSecrets } = extractSecrets(migrated);
  const legacy = !config?.targets && cfg.targets;
  if (legacy || Object.keys(syncedSecrets).length) {
    await chrome.storage.sync.set({ config: sanitized });
    if (Object.keys(syncedSecrets).length) {
      await chrome.storage.local.set({ secrets: { ...secrets, ...syncedSecrets } });
    }
  }
  return cfg;
}

async function computeState(cfg) {
  if (cfg.triggerMode === "ACTIVE_TAB") {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const t = withoutClosingTabs(tabs, closing)[0] || null;
    const svc = matchService(t?.url || "", cfg);
    return svc ? { state: "ON", service: svc, url: t.url } : { state: "OFF", service: null, url: null };
  }

  const [first] = await meetingTabs(cfg);
  return first ? { state: "ON", service: first.service, url: first.url } : { ...OFF_STATE };
}

// Every open meeting tab, whatever the trigger mode.
async function meetingTabs(cfg) {
  // P4: let Chrome filter to candidate tabs when every prefix can be a
  // match pattern; matchService below still has the final say.
  const patterns = serviceMatchPatterns(cfg);
  if (patterns && !patterns.length) return [];
  let tabs;
  try {
    tabs = await chrome.tabs.query(patterns ? { url: patterns } : {});
  } catch {
    tabs = await chrome.tabs.query({});
  }
  return withoutClosingTabs(tabs, closing)
    .map(t => ({ id: t.id, url: t.url || null, service: matchService(t.url || "", cfg) }))
    .filter(t => t.service);
}

function sameState(a, b) {
  return a.state === b.state && a.service === b.service;
}

async function getPause() {
  const { pause } = await chrome.storage.local.get({ pause: { until: 0 } });
  return pause || { until: 0 };
}

// Like getPause, but first drops a "this meeting only" hold whose meeting is
// over. Checked twice, a debounce apart, so a reload doesn't end it.
async function currentPause(cfg) {
  const pause = await getPause();
  const over = async () => meetingHoldIsOver(pause, (await meetingTabs(cfg)).map(t => t.id));
  if (!await over()) return pause;
  await sleep(DEBOUNCE_MS);
  if (!await over()) return pause;
  const latest = await getPause();
  if (latest.until !== PAUSE_MEETING) return latest; // changed while we waited
  const cleared = { until: 0 };
  await chrome.storage.local.set({ pause: cleared });
  broadcastState(cleared);
  return cleared;
}

// Tell any open popup the state/pause changed. Rejects (no receiver)
// when no popup is open — that's expected, so swallow it.
function broadcastState(pause) {
  chrome.runtime
    .sendMessage({ type: "STATE_CHANGED", state: current.state, service: current.service, detected: detectedService, pause })
    .catch(() => {});
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

const SUPERSEDED = Object.freeze({ ok: false, status: 0, text: "", error: true, superseded: true, errorMsg: "superseded" });

// An AbortSignal that fires on a per-request timeout OR when the outer
// (edge) signal aborts. `done()` clears the timer and detaches.
function timeoutSignal(ms, outer) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const onOuter = () => ac.abort();
  outer?.addEventListener("abort", onOuter, { once: true });
  return {
    signal: ac.signal,
    done() {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onOuter);
    }
  };
}

// Single fetch with retry-on-network-error (not on bad status — status
// handling is the caller's job via httpHookSuccess). Optionally reads
// the response body so the caller can do body matching. `signal` is the
// edge signal (R1): once it aborts, the request is cancelled and no
// further retries are attempted.
async function callUrl(url, timeoutSec, fetchOpts = {}) {
  const readBody = !!fetchOpts.readBody;
  const outer = fetchOpts.signal;
  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    if (outer?.aborted) return SUPERSEDED;
    const to = timeoutSignal(Math.max(1, timeoutSec) * 1000, outer);
    try {
      const r = await fetch(url, {
        method: fetchOpts.method || "GET",
        headers: fetchOpts.headers || undefined,
        body: fetchOpts.body || undefined,
        redirect: fetchOpts.redirect || "follow",
        cache: "no-store",
        signal: to.signal
      });
      const text = readBody ? await r.text().catch(() => "") : "";
      return { ok: r.ok, status: r.status, text, error: false };
    } catch (e) {
      if (outer?.aborted) return SUPERSEDED;
      // P5: a timeout means the host is down/unreachable — retrying would
      // only multiply the wait. Retry fast network errors only.
      const timedOut = e?.name === "AbortError";
      if (timedOut || attempt >= RETRY_MAX) {
        const errorMsg = timedOut ? "timeout" : (e?.message || "network error");
        return { ok: false, status: 0, text: "", error: true, errorMsg };
      }
      await sleep(backoffMs(attempt));
    } finally {
      to.done();
    }
  }
  return { ok: false, status: 0, text: "", error: true, errorMsg: "network error" };
}

// Shape an executor result from a callUrl response.
function resultOf(res) {
  if (res.superseded) return { ok: false, superseded: true, status: 0 };
  return { ok: res.ok, status: res.status, error: res.ok ? undefined : res.errorMsg };
}

// P3: remember what the toolbar shows so unchanged ticks skip setIcon
// (which re-decodes four PNGs). Resets with the worker, so the first tick
// after a wake always applies it.
let iconIsColor = null;

async function setToolbarIcon(state, cfg) {
  try {
    const mode = cfg?.iconMode || DEFAULTS.iconMode;
    const useColor = mode === "alwaysColor" ? true : state !== "OFF";
    if (useColor === iconIsColor) return;
    await chrome.action.setIcon({ path: useColor ? ICONS_COLOR : ICONS_GRAY });
    iconIsColor = useColor;
  } catch {
    // ignore
  }
}

const NETWORK_ERROR = { ok: false, status: 0, text: "", error: true, errorMsg: "network error" };

// ---- Target executors ----

async function runListenerTarget(target, vars, timeoutSec, signal) {
  if (!target?.enabled || !target?.url) return { skipped: true };
  const finalUrl = buildListenerUrl(target.url, vars);
  if (!finalUrl) return { skipped: true };
  const res = await callUrl(finalUrl, timeoutSec, { signal }).catch(() => NETWORK_ERROR);
  return resultOf(res);
}

function buildAuthHeader(basicAuth) {
  if (!basicAuth || (!basicAuth.user && !basicAuth.pass)) return null;
  const token = btoa(`${basicAuth.user || ""}:${basicAuth.pass || ""}`);
  return `Basic ${token}`;
}

async function runHttpHookTarget(target, vars, timeoutSec, signal) {
  if (!target?.enabled) return { skipped: true };

  const urlTemplate = vars.state === "ON" ? target.onUrl : target.offUrl;
  if (!urlTemplate) return { skipped: true };

  // S1: substituted values are URL-encoded in the URL and JSON-escaped in
  // JSON bodies, so a crafted meeting link can't inject params/fields.
  const url = applyTemplate(urlTemplate, vars, "url");
  const method = (target.method || "GET").toUpperCase();

  const headers = new Headers();
  for (const h of normalizeHeaders(target.headers)) headers.set(h.key, h.value);

  const auth = buildAuthHeader(target.basicAuth);
  if (auth) headers.set("Authorization", auth);

  let body = null;
  const bodyTpl = target.body || "";
  if (method !== "GET" && method !== "HEAD") {
    const rendered = applyTemplate(bodyTpl, vars, bodyEncodingFor(bodyTpl));
    if (rendered.length) body = rendered;
    // A JSON body without an explicit Content-Type would go out as
    // text/plain, which many webhook receivers reject.
    if (body && bodyEncodingFor(bodyTpl) === "json" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
  }

  // Fix 4: evaluate the response with the SAME rules the options Test
  // button uses (status codes + body match), so a hook that "tests OK"
  // behaves identically live. We only read the body when a match string
  // is configured, to avoid pulling response bodies we won't inspect.
  const needsBody = !!(vars.state === "ON" ? target.matchOn : target.matchOff);
  const res = await callUrl(url, timeoutSec, {
    method, headers, body, readBody: needsBody, signal, redirect: redirectPolicyFor(target)
  }).catch(() => NETWORK_ERROR);
  if (res.superseded) return resultOf(res);
  const ok = httpHookSuccess(target, vars.state, res);
  if (!ok) debugLog("httpHook:fail", target.id, vars.state, res.status || res.error);
  return { ok, status: res.status, error: ok ? undefined : (res.errorMsg || (res.status ? `HTTP ${res.status}` : "check failed")) };
}

function iotLocalHeaders(target) {
  const headers = new Headers();
  if (target.localToken) headers.set("X-API-Token", target.localToken);
  return headers;
}

function iotCloudHeaders(target) {
  const headers = new Headers();
  if (target.cloudToken) headers.set("Authorization", `Bearer ${target.cloudToken}`);
  return headers;
}

// Local-first hybrid: tries the device's local HTTP API first with a
// short per-row timeout and no retries, then falls back to the AWS IoT
// cloud bridge. Either path flips the sign — exactly one fires per
// event under normal conditions.
async function runIotHybridTarget(target, vars, timeoutSec, signal) {
  if (!target?.enabled) return { skipped: true };
  const mode = desiredMode(target, vars.state);

  // 1. Local probe (single fetch, no retries — the meeting state just
  //    changed and we want either an instant success or a quick fall
  //    through to cloud).
  if (target.localBase) {
    const to = timeoutSignal(clampLocalTimeoutMs(target.localTimeoutMs, 1500), signal);
    try {
      const r = await fetch(
        `${trimSlash(target.localBase)}/api/set?state=${mode}`,
        { method: "GET", headers: iotLocalHeaders(target), cache: "no-store", redirect: "error", signal: to.signal }
      );
      if (r.ok) return { ok: true, via: "local", status: r.status }; // local won
    } catch (_) {
      // ignore — fall through to cloud
    } finally {
      to.done();
    }
    if (signal?.aborted) return resultOf(SUPERSEDED);
  }

  // 2. Cloud fallback. Re-uses the standard timeout + retry behaviour
  //    of callUrl because we're already off the happy path.
  if (!target.cloudBase || !target.thing) return { ok: false, via: "none", status: 0 };
  const cloudUrl = `${trimSlash(target.cloudBase)}/?thing=${encodeURIComponent(target.thing)}&mode=${mode}`;
  const res = await callUrl(cloudUrl, timeoutSec, {
    method: "POST", headers: iotCloudHeaders(target), signal, redirect: "error"
  }).catch(() => NETWORK_ERROR);
  return { ...resultOf(res), via: "cloud" };
}

// Read the device's actual mode for a `verify` reconcile. Tries the fast
// LAN path (/api/status) first; if the device is unreachable there, falls
// back to the cloud bridge's shadow-read so verify still works off-network
// (laptop asleep at home, on a train, guest wifi, …). Returns 0|1|2 or
// null when neither path can tell.
async function readIotHybridMode(target, timeoutSec, signal) {
  const local = await readIotLocalMode(target, signal);
  if (local !== null) return local;
  return readIotCloudMode(target, timeoutSec, signal);
}

// Local readback: GET the firmware's /api/status on the LAN.
async function readIotLocalMode(target, signal) {
  if (!target?.localBase) return null;
  const to = timeoutSignal(clampLocalTimeoutMs(target.localTimeoutMs, 1500), signal);
  try {
    const r = await fetch(
      `${trimSlash(target.localBase)}/api/status`,
      { method: "GET", headers: iotLocalHeaders(target), cache: "no-store", redirect: "error", signal: to.signal }
    );
    if (!r.ok) return null;
    const json = await r.json().catch(() => null);
    return parseDeviceMode(json);
  } catch (_) {
    return null;
  } finally {
    to.done();
  }
}

// Cloud readback: the bridge Lambda answers GET ?thing=… by reading the
// device's AWS IoT Device Shadow (last reported state). Same endpoint +
// bearer token as the command path, just a GET instead of a POST.
async function readIotCloudMode(target, timeoutSec, signal) {
  if (!target?.cloudBase || !target?.thing) return null;
  const url = `${trimSlash(target.cloudBase)}/?thing=${encodeURIComponent(target.thing)}`;
  const res = await callUrl(url, clampTimeoutSec(timeoutSec, 3), {
    method: "GET", headers: iotCloudHeaders(target), readBody: true, signal, redirect: "error"
  }).catch(() => ({ ok: false, text: "" }));
  if (!res.ok) return null;
  return parseCloudStateMode(res.text);
}

function desiredMode(target, state) {
  if (target?.type === "iotHybrid") {
    return state === "ON" ? clampMode(target.modeOn, 1) : clampMode(target.modeOff, 0);
  }
  return state === "ON" ? 1 : 0;
}

function makeVars(st, cfg) {
  return {
    state: st.state,
    service: st.service || "",
    url: meetingUrlForVars(cfg, st.url), // Fix 3: gated by includeMeetingUrl
    ts: Date.now()
  };
}

// Route a target to its executor and tag the result with id/type so the
// activity log and reconcile pass can attribute outcomes. `signal` is the
// edge signal (R1) that cancels the request when a newer edge fires.
async function dispatchTarget(t, vars, timeoutSec, signal) {
  const t0 = Date.now();
  let res = { skipped: true };
  if (t.type === "listener") res = await runListenerTarget(t, vars, timeoutSec, signal);
  else if (t.type === "httpHook") res = await runHttpHookTarget(t, vars, timeoutSec, signal);
  else if (t.type === "iotHybrid") res = await runIotHybridTarget(t, vars, timeoutSec, signal);
  return { id: t.id, type: t.type, name: targetDisplayName(t), ...res, ms: Date.now() - t0 };
}

// Send OFF to each target that still owes one — whatever its reconcile mode,
// and even if it was disabled while the meeting was running.
// Skipped while another OFF is in flight, so a heartbeat landing at that
// moment can't send a second "meeting ended" notification.
let offInFlight = 0;

async function settleOwedOff(cfg) {
  if (offInFlight) return;
  offInFlight++;
  try { await sendOwedOff(cfg); } finally { offInFlight--; }
}

async function sendOwedOff(cfg) {
  const owed = await loadOwedOff();
  if (!Object.keys(owed).length) return;
  const targets = (cfg.targets || []).filter(t => heartbeatShouldFire("OFF", owed[t.id]));
  const signal = edgeAbort.signal;
  const vars = makeVars(OFF_STATE, cfg);
  const timeoutSec = clampTimeoutSec(cfg.timeoutSec, 3);
  const results = (await Promise.allSettled(targets.map(t =>
    dispatchTarget({ ...t, enabled: true }, vars, timeoutSec, signal).then(r => ({ ...r, action: "owed-off" }))
  ))).map(r => r.value).filter(Boolean);
  if (signal.aborted) return; // a newer edge owns the ledger now
  const ids = new Set(targets.map(t => t.id));
  const known = Object.fromEntries(Object.entries(owed).filter(([id]) => ids.has(id))); // forget removed targets
  await saveOwedOff(trackOwedOff(known, results, singleIds(cfg)));
  await recordDispatch(results, "OFF");
  if (results.length) await logActivity({ kind: "reconcile", reason: "left on", to: "OFF", service: "", targets: results });
}

function singleIds(cfg) {
  return new Set((cfg.targets || []).filter(t => resolveReconcile(t) === "single").map(t => t.id));
}

// Edge dispatch: a genuine ON<->OFF transition fires EVERY enabled target
// once, regardless of reconcile mode (that's the "single" fire, and also
// the initial fire for verify/always).
async function applySideEffects(next, cfg, reason = "", kind = "edge") {
  const isOff = next.state === "OFF";
  if (isOff) offInFlight++;
  try { return await sendEdge(next, cfg, reason, kind); } finally { if (isOff) offInFlight--; }
}

async function sendEdge(next, cfg, reason, kind) {
  // R1: cancel the previous edge's in-flight requests and retries before
  // firing this one, so an older ON can't land after this OFF.
  edgeAbort.abort();
  edgeAbort = new AbortController();
  const signal = edgeAbort.signal;

  // P6: the icon update runs alongside the target requests, not before.
  const iconJob = setToolbarIcon(next.state, cfg);
  const vars = makeVars(next, cfg);
  const timeoutSec = clampTimeoutSec(cfg.timeoutSec, 3);

  // Written before sending: if the browser dies mid-request we still know.
  if (next.state === "ON") {
    await saveOwedOff(oweOff(await loadOwedOff(), (cfg.targets || []).filter(t => t?.enabled).map(t => t.id)));
  }

  const jobs = [];
  for (const t of cfg.targets || []) {
    if (!t?.enabled) continue;
    jobs.push(dispatchTarget(t, vars, timeoutSec, signal).then(r => ({ ...r, action: "edge" })));
  }
  const results = (await Promise.allSettled(jobs)).map(r => r.value).filter(Boolean);
  await iconJob;
  await recordDispatch(results, next.state);
  if (next.state === "OFF" && !signal.aborted) {
    await saveOwedOff(trackOwedOff(await loadOwedOff(), results, singleIds(cfg)));
  }
  await logActivity({ kind, reason, to: next.state, service: next.service || "", targets: results });
  return results;
}

// Popup "Turn sign off now": send OFF to everything straight away, even if
// this browser thinks the sign is already off. During a meeting it also holds
// the sign off until that meeting ends, or the heartbeat would relight it.
async function turnOffNow() {
  const cfg = await getConfig();
  await ensureCurrent();
  let pause = await currentPause(cfg);
  const open = await meetingTabs(cfg);
  if (!isPaused(pause) && open.length) {
    pause = { until: PAUSE_MEETING, tabs: open.map(t => t.id) };
    await chrome.storage.local.set({ pause });
  }
  if (debounceTimer) clearTimeout(debounceTimer);
  await commitCurrent(OFF_STATE);
  broadcastState(pause);
  // Include targets disabled while on: they still owe an OFF.
  const owed = await loadOwedOff();
  const targets = (cfg.targets || []).map(t => owed[t.id] === undefined ? t : { ...t, enabled: true });
  const results = await applySideEffects({ ...OFF_STATE }, { ...cfg, targets }, "turn off button", "manual");
  const { total, failed } = summarizeDispatch(results, "OFF");
  return { ok: true, pause, total, failed: failed.length };
}

// One target's reconcile step on the heartbeat. `single` never re-fires;
// `always` blindly re-asserts; `verify` reads actual state and re-fires
// only on drift (iotHybrid via /api/status or the cloud shadow). Returns a
// log-friendly record;
// `noop:true` means nothing was sent.
async function reconcileTarget(t, vars, timeoutSec, signal) {
  const mode = resolveReconcile(t);
  if (mode === "single") return { id: t.id, type: t.type, action: "skip", noop: true };

  if (mode === "always") {
    const r = await dispatchTarget(t, vars, timeoutSec, signal);
    return { ...r, action: "reassert" };
  }

  // mode === "verify"
  if (t.type === "iotHybrid") {
    const actual = await readIotHybridMode(t, timeoutSec, signal);
    if (signal.aborted) return { id: t.id, type: t.type, action: "verify", noop: true, superseded: true };
    const drift = reconcileDrift(desiredMode(t, vars.state), actual);
    if (drift === true) {
      const r = await dispatchTarget(t, vars, timeoutSec, signal);
      return { ...r, action: "remediate", drift: true, actual };
    }
    return { id: t.id, type: t.type, action: "verify", noop: true, drift, actual };
  }
  return { id: t.id, type: t.type, action: "verify", noop: true };
}

// Heartbeat reconciliation: runs only on the periodic alarm (never on
// every tab event) while the meeting state is unchanged. Keeps devices at
// the desired state without re-firing notification targets. Runs under
// the current edge's signal, so a new edge also cancels a stale reassert.
async function reconcilePass(cfg, cur) {
  // No meeting here: only settle what we owe. Otherwise the sign may belong
  // to another browser's meeting — don't switch it off under it.
  if (cur.state === "OFF") return settleOwedOff(cfg);
  const signal = edgeAbort.signal;
  const vars = makeVars(cur, cfg);
  const timeoutSec = clampTimeoutSec(cfg.timeoutSec, 3);
  const jobs = [];
  for (const t of cfg.targets || []) {
    if (!t?.enabled) continue;
    if (resolveReconcile(t) === "single") continue;
    jobs.push(reconcileTarget(t, vars, timeoutSec, signal));
  }
  if (!jobs.length) return;
  const results = (await Promise.allSettled(jobs)).map(r => r.value).filter(Boolean);
  // Only log when something actually fired, so the log stays a signal of
  // remediations rather than a per-minute heartbeat of no-ops.
  if (results.some(r => r && !r.noop)) {
    await recordDispatch(results, cur.state);
    await logActivity({ kind: "reconcile", reason: "alarm", to: cur.state, service: cur.service || "", targets: results });
  }
}

async function tick(reason = "") {
  debugLog("tick:start", reason);
  const cfg = await getConfig();
  const pause = await currentPause(cfg);
  // Hydrate the last-applied state (once per worker) so a freshly-woken
  // worker compares against reality instead of the cold-start OFF default
  // (the fix for duplicate "in a meeting" pushes).
  await ensureCurrent();
  // While paused, force OFF regardless of meeting tabs (but remember
  // what was detected for the popup — U3).
  const detected = await computeState(cfg);
  detectedService = detected.service;
  const next = isPaused(pause) ? { ...OFF_STATE } : detected;

  if (sameState(next, current)) {
    // Ensure icon is correct after SW wake (no-op once applied — P3)
    await setToolbarIcon(next.state, cfg);
    await commitCurrent(next);
    debugLog("tick:same", current.state, current.service);
    // Reconcile only on the heartbeat alarm (never per tab event) so we
    // don't hammer device status endpoints — plus browser start, to switch
    // off anything the last session left on. Paused counts as OFF.
    if (reason === "alarm" || reason === "startup") await reconcilePass(cfg, current);
    return;
  }

  if (debounceTimer) clearTimeout(debounceTimer);
  debugLog("tick:debounce", next.state, next.service);
  debounceTimer = setTimeout(async () => {
    const cfg2 = await getConfig();
    const pause2 = await getPause();
    const prev = { ...current };
    const detected2 = await computeState(cfg2);
    detectedService = detected2.service;
    const next2 = isPaused(pause2) ? { ...OFF_STATE } : detected2;
    await commitCurrent(next2);
    // Re-check the edge after the debounce against what we last
    // dispatched: if it settled back, don't re-fire.
    if (sameState(next2, prev)) {
      await setToolbarIcon(current.state, cfg2);
      debugLog("tick:debounce-noedge", current.state);
      return;
    }
    debugLog("tick:apply", current.state, current.service);
    await applySideEffects(current, cfg2, reason);
    broadcastState(pause2);
  }, DEBOUNCE_MS);
}

// Activation / focus only matter when the trigger is the active tab.
async function tickIfActiveTabMode(reason) {
  const cfg = await getConfig();
  if (cfg.triggerMode === "ACTIVE_TAB") tick(reason);
}

// Tab/window events
chrome.tabs.onCreated.addListener(() => tick("created"));
chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
  if (isRelevantTabUpdate(changeInfo)) tick("updated");
});
chrome.tabs.onRemoved.addListener(tabId => {
  markClosing(closing.tabs, tabId);
  tick("removed");
});
chrome.tabs.onActivated.addListener(() => tickIfActiveTabMode("activated"));
chrome.windows.onFocusChanged.addListener(() => tickIfActiveTabMode("focus"));
chrome.windows.onRemoved.addListener(windowId => {
  markClosing(closing.windows, windowId);
  tick("window-removed");
});

chrome.runtime.onStartup.addListener(() => {
  ensureReconcileAlarm();
  tick("startup");
});
chrome.runtime.onInstalled.addListener(() => {
  ensureReconcileAlarm();
  tick("installed");
});

// Fix 5: heartbeat so a suspended worker can't leave the sign stale.
function ensureReconcileAlarm() {
  try {
    chrome.alarms.create(RECONCILE_ALARM, { periodInMinutes: RECONCILE_PERIOD_MIN });
  } catch {
    // alarms unavailable — the event listeners still cover the common case
  }
}

chrome.alarms?.onAlarm.addListener(alarm => {
  if (alarm?.name === RECONCILE_ALARM) tick("alarm");
});

// Create the alarm at worker startup too (covers reloads where neither
// onStartup nor onInstalled fires).
ensureReconcileAlarm();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only this extension's own pages may drive the worker.
  if (sender?.id !== chrome.runtime.id) return false;
  (async () => {
    if (msg?.type === "TEST_TARGET") {
      // S9: the options Test buttons run through the exact live executor,
      // so a test can never disagree with real dispatch. Uses its own
      // signal so a meeting edge doesn't cancel a test.
      const target = { ...(msg.target || {}), enabled: true };
      const vars = { state: msg.state === "ON" ? "ON" : "OFF", service: "test", url: "", ts: Date.now() };
      const r = await dispatchTarget(target, vars, clampTimeoutSec(msg.timeoutSec, 3), new AbortController().signal);
      await logActivity({ kind: "test", reason: "test button", to: vars.state, targets: [r] });
      sendResponse({ ok: r.ok === true, status: r.status || 0, error: r.error || "", via: r.via || "", ms: r.ms, skipped: !!r.skipped });
      return;
    }
    if (msg?.type === "GET_STATE") {
      await ensureCurrent();
      const [pause, detected] = await Promise.all([getPause(), getConfig().then(computeState)]);
      detectedService = detected.service;
      sendResponse({ state: current.state, service: current.service, detected: detectedService, pause });
      return;
    }
    if (msg?.type === "CONFIG_UPDATED") {
      // The storage.onChanged invalidation may not have arrived yet.
      cfgCache = null;
      await tick("config");
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === "TURN_OFF") {
      sendResponse(await turnOffNow());
      return;
    }
    if (msg?.type === "SET_PAUSE") {
      // until: PAUSE_INDEFINITE (-1) for "until I resume", or an epoch-ms.
      const until = Number(msg.until) || 0;
      await chrome.storage.local.set({ pause: { until } });
      await tick("pause");
      broadcastState({ until });
      sendResponse({ ok: true, pause: { until } });
      return;
    }
    if (msg?.type === "RESUME") {
      await chrome.storage.local.set({ pause: { until: 0 } });
      await tick("resume");
      broadcastState({ until: 0 });
      sendResponse({ ok: true, pause: { until: 0 } });
      return;
    }
    sendResponse({ ok: false });
  })();
  return true;
});
