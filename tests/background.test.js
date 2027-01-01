// Runs the real service worker (extension/background.js) against a mock
// browser, a mock sign and mock webhooks. Time runs 10× faster.

import { test, describe } from "node:test";
import assert from "node:assert/strict";

const SPEED = 10;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms = 0, ...args) => {
  const timer = realSetTimeout(fn, ms / SPEED, ...args);
  if (ms >= 5000) timer.unref(); // clean-up timers mustn't hold the run open
  return timer;
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const clone = v => (v === undefined ? v : structuredClone(v));

const MEET = { id: 1, windowId: 1, url: "https://meet.google.com/abc-defg-hij" };
const MEET_2 = { id: 2, windowId: 1, url: "https://meet.google.com/xyz-abcd-efg" };
const MEET_HOME = { id: 3, windowId: 1, url: "https://meet.google.com/home?pli=1" };
const SIGN = { id: "sign", type: "iotHybrid", enabled: true, localBase: "http://sign", modeOn: 1, modeOff: 0, reconcile: "verify" };
const HOOK = { id: "hook", type: "httpHook", enabled: true, onUrl: "http://hook/on", offUrl: "http://hook/off", reconcile: "single" };
const SIGN_ON = "http://sign/api/set?state=1", SIGN_OFF = "http://sign/api/set?state=0";

let boots = 0;

// One computer: its disk outlives boot(), which starts a fresh browser.
function computer(targets) {
  const disk = {
    sync: { config: { services: { meet: true, teams: false, zoom: false }, timeoutSec: 1, customServices: [], targets } },
    local: { debugLogs: true }
  };
  const pc = { disk, tabs: [], sent: [], sign: 0, down: false };
  const area = store => ({
    get: async defaults => Object.fromEntries(Object.entries(defaults).map(([k, d]) => [k, clone(k in store ? store[k] : d)])),
    set: async values => { Object.assign(store, clone(values)); }
  });

  pc.boot = async tabs => {
    pc.tabs = tabs;
    const listeners = {};
    const event = name => ({ addListener: fn => (listeners[name] ||= []).push(fn) });
    pc.fire = (name, ...args) => (listeners[name] || []).forEach(fn => fn(...args));
    pc.send = msg => new Promise(resolve => pc.fire("message", msg, { id: "ext" }, resolve));
    globalThis.chrome = {
      storage: { sync: area(disk.sync), local: area(disk.local), session: area({}), onChanged: event("storage") },
      tabs: { query: async () => clone(pc.tabs), onCreated: event("created"), onUpdated: event("updated"), onRemoved: event("removed"), onActivated: event("activated") },
      windows: { onFocusChanged: event("focus"), onRemoved: event("windowRemoved") },
      runtime: { id: "ext", sendMessage: async () => {}, onStartup: event("startup"), onInstalled: event("installed"), onMessage: event("message") },
      alarms: { create() {}, onAlarm: event("alarm") },
      action: { setIcon: async () => {} }
    };
    globalThis.fetch = async url => {
      if (pc.down) throw new Error("unreachable");
      if (url.endsWith("/api/status")) return { ok: true, status: 200, json: async () => ({ output_mode: pc.sign ? "on" : "off" }) };
      pc.sent.push(url);
      const mode = /api\/set\?state=(\d)/.exec(url);
      if (mode) pc.sign = Number(mode[1]);
      return { ok: true, status: 200, text: async () => "" };
    };
    await import(`../extension/background.js?boot=${++boots}`);
    pc.fire("startup");
    await wait(900);
  };
  pc.heartbeat = async () => { pc.fire("alarm", { name: "onair-reconcile" }); await wait(900); };
  pc.open = async tab => { pc.tabs = [...pc.tabs, tab]; pc.fire("created", tab); await wait(1500); };
  pc.close = async tab => { pc.tabs = pc.tabs.filter(t => t.id !== tab.id); pc.fire("removed", tab.id); await wait(1500); };
  pc.take = () => pc.sent.splice(0);
  return pc;
}

describe("worker: browser closed mid-meeting", () => {
  test("the next start sends exactly one OFF per target, then nothing", async () => {
    const pc = computer([SIGN, HOOK]);
    await pc.boot([MEET]);
    assert.deepEqual(pc.take().sort(), ["http://hook/on", SIGN_ON]);
    assert.deepEqual(pc.disk.local.owedOff, { sign: 0, hook: 0 });

    await pc.boot([]);
    assert.deepEqual(pc.take().sort(), ["http://hook/off", SIGN_OFF]);
    assert.deepEqual(pc.disk.local.owedOff, {});
    await pc.heartbeat();
    assert.deepEqual(pc.take(), []);
  });

  test("the OFF is owed before ON is sent", async () => {
    const pc = computer([SIGN]);
    pc.down = true;
    await pc.boot([MEET]);
    assert.ok("sign" in pc.disk.local.owedOff);
  });

  test("a browser that owes nothing leaves another browser's sign alone", async () => {
    const pc = computer([SIGN]);
    pc.sign = 1;
    await pc.boot([]);
    await pc.heartbeat();
    assert.deepEqual(pc.take(), []);
    assert.equal(pc.sign, 1);
  });
});

test("worker: a webhook without an OFF URL isn't retried after the meeting", async () => {
  for (const reconcile of ["single", "always"]) {
    const pc = computer([{ ...HOOK, offUrl: "", reconcile }]);
    await pc.boot([MEET]);
    await pc.close(MEET);
    assert.deepEqual(pc.disk.local.owedOff, {}, reconcile);
    const before = pc.disk.local.activityLog.length;
    await pc.heartbeat();
    assert.equal(pc.disk.local.activityLog.length, before, reconcile);
  }
});

test("worker: an idle Meet home page doesn't turn the sign on", async () => {
  const pc = computer([SIGN]);
  await pc.boot([MEET_HOME]);
  assert.deepEqual(pc.take(), []);
  await pc.open(MEET);
  assert.deepEqual(pc.take(), [SIGN_ON]);
  await pc.close(MEET);
  assert.deepEqual(pc.take(), [SIGN_OFF]);
});

describe("worker: Turn sign off now", () => {
  test("clears a stuck sign even when the state is already OFF", async () => {
    const pc = computer([SIGN, HOOK]);
    await pc.boot([]);
    pc.sign = 1;
    const res = await pc.send({ type: "TURN_OFF" });
    assert.deepEqual(pc.take().sort(), ["http://hook/off", SIGN_OFF]);
    assert.deepEqual([res.ok, res.total, res.failed], [true, 2, 0]);
    assert.equal(pc.disk.local.pause, undefined); // no meeting, so nothing to hold
    assert.equal(pc.disk.local.activityLog.at(-1).kind, "manual");
  });

  test("in a meeting, the sign stays off until that meeting ends", async () => {
    const pc = computer([SIGN]);
    await pc.boot([MEET]);
    await pc.send({ type: "TURN_OFF" });
    await pc.heartbeat();
    assert.equal(pc.sign, 0);
    assert.deepEqual(pc.take(), [SIGN_ON, SIGN_OFF]);

    await pc.close(MEET);
    assert.deepEqual(pc.disk.local.pause, { until: 0 });
    await pc.open(MEET_2);
    assert.equal(pc.sign, 1);
  });

  test("the next meeting lights the sign even if the old tab is still open", async () => {
    const pc = computer([SIGN]);
    await pc.boot([MEET]);
    await pc.send({ type: "TURN_OFF" });
    assert.equal(pc.sign, 0);
    await pc.open(MEET_2);
    assert.equal(pc.sign, 1);
  });

  test("an existing pause is kept", async () => {
    const pc = computer([SIGN]);
    await pc.boot([MEET]);
    await pc.send({ type: "SET_PAUSE", until: -1 });
    await wait(900);
    await pc.send({ type: "TURN_OFF" });
    assert.deepEqual(pc.disk.local.pause, { until: -1 });
  });

  test("an unreachable sign is reported, and retried by the heartbeat", async () => {
    const pc = computer([SIGN]);
    await pc.boot([]);
    pc.sign = 1;
    pc.down = true;
    const res = await pc.send({ type: "TURN_OFF" });
    assert.equal(res.failed, 1);
    pc.down = false;
    await pc.heartbeat();
    assert.equal(pc.sign, 0);
  });
});
