// Run with test/run.sh (macOS JavaScriptCore via osascript; no Node needed).
// Drives src/mute.js against a fake page: two videos, a clock and timers.
ObjC.import("Foundation");

const root = $.NSProcessInfo.processInfo.environment.objectForKey("DELTA_ROOT").js;
const read = (path) => $.NSString.stringWithContentsOfFileEncodingError(`${root}/${path}`, $.NSUTF8StringEncoding, null).js;

let now = 1_000_000;
const timers = [];
globalThis.Date = { now: () => now };
globalThis.setTimeout = (fn, ms) => {
  const timer = { fn, at: now + ms };
  timers.push(timer);
  return timer;
};
globalThis.clearTimeout = (timer) => {
  const i = timers.indexOf(timer);
  if (i >= 0) timers.splice(i, 1);
};
function advance(ms) {
  now += ms;
  for (const timer of [...timers]) {
    if (timer.at > now) continue;
    clearTimeout(timer);
    timer.fn();
  }
}

class FakeVideo {
  constructor(size) {
    this.clientWidth = size;
    this.clientHeight = size;
    this.currentTime = 0;
    this.ranges = [[0, 4]];
    this.isConnected = true;
    this.listeners = {};
    this._muted = false;
  }
  get muted() {
    return this._muted;
  }
  set muted(value) {
    if (value === this._muted) return;
    this._muted = value;
    for (const fn of this.listeners.volumechange ?? []) fn();
  }
  get buffered() {
    const r = this.ranges;
    return { length: r.length, start: (i) => r[i][0], end: (i) => r[i][1] };
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  play(t) {
    this.currentTime = t;
    for (const fn of this.listeners.timeupdate ?? []) fn();
  }
}

const main = new FakeVideo(800);
const preview = new FakeVideo(200);
const docListeners = {};
globalThis.document = { querySelectorAll: () => [preview, main], addEventListener: (type, fn) => (docListeners[type] = fn) };
let onMessage = null;
globalThis.browser = { runtime: { onMessage: { addListener: (fn) => (onMessage = fn) } } };
(0, eval)(read("src/mute.js"));
const send = (fields) => onMessage({ type: "adAudio", ...fields });

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push(`ok   ${name}`);
  } catch (err) {
    results.push(`FAIL ${name}: ${err.message}`);
  }
}
function eq(actual, expected, label) {
  if (actual !== expected) throw new Error(`${label}: expected ${expected}, got ${actual}`);
}

test("mutes the main player, not the preview", () => {
  send({ mute: true });
  eq(main.muted, true, "main");
  eq(preview.muted, false, "preview");
});

test("re-mutes when the player unmutes itself during the ad", () => {
  main.muted = false;
  eq(main.muted, true, "muted");
});

test("unmutes only after the buffered ad has played", () => {
  send({ mute: false });
  eq(main.muted, true, "right after the ad stops arriving");
  main.play(4.5);
  eq(main.muted, true, "inside the margin");
  main.play(5.1);
  eq(main.muted, false, "past the buffered end");
});

test("an ad that comes back cancels the pending unmute", () => {
  send({ mute: true });
  main.ranges = [[0, 10]];
  send({ mute: false });
  send({ mute: true });
  main.play(12);
  eq(main.muted, true, "muted");
});

test("unmutes after a timeout if playback never gets there", () => {
  send({ mute: false });
  advance(31_000);
  eq(main.muted, false, "unmuted");
});

test("the viewer unmuting keeps it unmuted for the rest of the break", () => {
  advance(5_000);
  send({ mute: true });
  docListeners.pointerdown();
  main.muted = false;
  eq(main.muted, false, "after the viewer unmuted");
  send({ mute: true });
  eq(main.muted, false, "next playlist of the same break");
  send({ mute: false });
  advance(31_000);
  send({ mute: true });
  eq(main.muted, true, "next break");
});

test("immediate unmute when the setting is turned off", () => {
  send({ mute: false, immediate: true });
  eq(main.muted, false, "unmuted");
});

test("never unmutes a player the viewer had muted", () => {
  main.muted = true;
  send({ mute: true });
  send({ mute: false });
  main.play(100);
  advance(40_000);
  eq(main.muted, true, "still muted");
});

results.join("\n");
