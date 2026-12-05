// Run with test/run.sh (macOS JavaScriptCore via osascript; no Node needed).
ObjC.import("Foundation");

const root = $.NSProcessInfo.processInfo.environment.objectForKey("DELTA_ROOT").js;
const read = (path) => $.NSString.stringWithContentsOfFileEncodingError(`${root}/${path}`, $.NSUTF8StringEncoding, null).js;
const lib = (0, eval)(
  `${read("src/playlist.js")}\n${read("src/splice.js")}\n${read("src/blocker.js")}\n;({ planPool, planWarm, MAX_BACKUPS, BACKUP_OPEN_INTERVAL_MS, BACKUP_STUCK_MS, BACKUP_PREROLL_MS, WARM_POLL_MS, WARM_PREROLL_POLL_MS, WARM_RETRY_MS, WARM_BACKUPS })`,
);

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
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

const T0 = 1_000_000;
function pool(count, lastOpenedAt = T0 - lib.BACKUP_OPEN_INTERVAL_MS) {
  return { backups: Array.from({ length: count }, (_, i) => ({ id: i + 1, adSince: null })), lastOpenedAt, warm: { lastOpenedAt: 0 } };
}
const polled = (p, edges) => p.backups.map((backup, i) => ({ backup, error: null, liveAtEdge: edges[i] }));

test("opens another backup when nothing can supply the live edge", () => {
  const p = pool(1);
  eq(lib.planPool(p, polled(p, [false]), false, T0).open, true, "open");
});

test("opens nothing while any source is live at the edge", () => {
  const p = pool(2);
  eq(lib.planPool(p, polled(p, [false, true]), false, T0).open, false, "a backup is live");
  eq(lib.planPool(p, polled(p, [false, false]), true, T0).open, false, "the page's playlist is live");
});

test("opens at most one backup per interval, up to the limit", () => {
  const recent = pool(1, T0 - 1);
  eq(lib.planPool(recent, polled(recent, [false]), false, T0).open, false, "too soon");
  const full = pool(lib.MAX_BACKUPS);
  eq(lib.planPool(full, polled(full, Array(lib.MAX_BACKUPS).fill(false)), false, T0).open, false, "pool full");
});

test("closes a backup that failed, freeing its slot", () => {
  const p = pool(lib.MAX_BACKUPS);
  const results = polled(p, Array(lib.MAX_BACKUPS).fill(false));
  results[0].error = "HTTP 403 for example.net";
  const plan = lib.planPool(p, results, false, T0);
  eq(plan.close.map((c) => [c.backup.id, c.reason]), [[1, "HTTP 403 for example.net"]], "closed");
  eq(plan.open, true, "replaced");
});

test("closes a backup only once it has been in an ad too long", () => {
  const p = pool(1);
  p.backups[0].beenLive = true;
  eq(lib.planPool(p, polled(p, [false]), true, T0).close.length, 0, "ad just started");
  eq(p.backups[0].adSince, T0, "ad timer started");
  eq(lib.planPool(p, polled(p, [false]), true, T0 + lib.BACKUP_STUCK_MS).close.length, 0, "at the limit");
  eq(lib.planPool(p, polled(p, [false]), true, T0 + lib.BACKUP_STUCK_MS + 1).close.length, 1, "past it");
});

test("a backup back on live resets its ad timer", () => {
  const p = pool(1);
  lib.planPool(p, polled(p, [false]), true, T0);
  lib.planPool(p, polled(p, [true]), true, T0 + 5_000);
  eq(p.backups[0].adSince, null, "reset");
  eq(lib.planPool(p, polled(p, [false]), true, T0 + lib.BACKUP_STUCK_MS + 10_000).close.length, 0, "timer restarted");
});

// Real case: every backup opened during a break started with a 60-70s pre-roll,
// and each was closed at 60s, just before it would have gone live, for a
// replacement that started a pre-roll of its own.
test("a new backup is given longer to get through its pre-roll", () => {
  const p = pool(1);
  lib.planPool(p, polled(p, [false]), false, T0);
  const atStuck = lib.planPool(p, polled(p, [false]), false, T0 + lib.BACKUP_STUCK_MS + 10_000);
  eq(atStuck.close.length, 0, "kept past the usual limit");
  const past = lib.planPool(p, polled(p, [false]), false, T0 + lib.BACKUP_PREROLL_MS + 1);
  eq(past.close.map((c) => c.reason), ["stuck in its pre-roll"], "closed once its pre-roll runs too long");
});

test("once a backup has been live, a later ad gets the usual limit", () => {
  const p = pool(1);
  lib.planPool(p, polled(p, [true]), false, T0);
  lib.planPool(p, polled(p, [false]), false, T0 + 1_000);
  const plan = lib.planPool(p, polled(p, [false]), false, T0 + 1_000 + lib.BACKUP_STUCK_MS + 1);
  eq(plan.close.map((c) => c.reason), ["stuck in an ad"], "closed");
});

// Real case: a mid-roll tied to the viewer put every logged-in backup into the
// same 90s ad. The anonymous warm backup is kept alongside them.
test("the warm backup does not take a logged-in backup's slot", () => {
  const p = pool(lib.MAX_BACKUPS - 1);
  p.backups.push({ id: 99, adSince: null, warm: true, beenLive: true });
  eq(lib.planPool(p, polled(p, Array(lib.MAX_BACKUPS).fill(false)), false, T0).open, true, "one slot still free");
});

test("a warm backup that is live covers the break", () => {
  const p = pool(1);
  p.backups.push({ id: 99, adSince: null, warm: true, beenLive: true });
  eq(lib.planPool(p, polled(p, [false, true]), false, T0).open, false, "nothing more opened");
});

test("the warm backup sits through a whole mid-roll", () => {
  const p = pool(0);
  p.backups.push({ id: 99, adSince: null, warm: true, beenLive: true });
  lib.planPool(p, polled(p, [false]), false, T0);
  eq(lib.planPool(p, polled(p, [false]), false, T0 + 90_000).close.length, 0, "kept through a 90s ad");
  eq(lib.planPool(p, polled(p, [false]), false, T0 + lib.BACKUP_PREROLL_MS + 1).close.map((c) => c.reason), ["stuck in an ad"], "closed only past the long limit");
});

test("opens warm backups up to the limit, at most one per retry interval", () => {
  const p = pool(0, 0);
  eq(lib.planWarm(p, [], T0).open, true, "none yet");
  p.warm.lastOpenedAt = T0;
  const one = [{ warm: true, settled: true, beenLive: false, lastUsedAt: T0 }];
  eq(lib.planWarm(p, one, T0 + lib.WARM_RETRY_MS - 1).open, false, "second one not right after the first");
  eq(lib.planWarm(p, one, T0 + lib.WARM_RETRY_MS).open, true, "second one later");
  const full = Array.from({ length: lib.WARM_BACKUPS }, () => ({ warm: true, settled: true, lastUsedAt: T0 }));
  eq(lib.planWarm(p, full, T0 + lib.WARM_RETRY_MS).open, false, "enough open");
  eq(lib.WARM_BACKUPS, 2, "two warm backups");
});

test("polls a warm backup more often until it has been live", () => {
  const p = pool(0);
  const warm = { warm: true, settled: true, beenLive: false, lastUsedAt: T0 };
  eq(lib.planWarm(p, [warm], T0 + lib.WARM_PREROLL_POLL_MS - 1).poll.length, 0, "too soon");
  eq(lib.planWarm(p, [warm], T0 + lib.WARM_PREROLL_POLL_MS).poll.length, 1, "in its pre-roll");
  warm.beenLive = true;
  eq(lib.planWarm(p, [warm], T0 + lib.WARM_PREROLL_POLL_MS).poll.length, 0, "live: polled less often");
  eq(lib.planWarm(p, [warm], T0 + lib.WARM_POLL_MS).poll.length, 1, "live");
});

test("does not poll a warm backup still starting, or one already being polled", () => {
  const p = pool(0);
  const starting = { warm: true, settled: false, lastUsedAt: 0 };
  const inFlight = { warm: true, settled: true, polling: true, lastUsedAt: 0 };
  const due = { warm: true, settled: true, lastUsedAt: 0 };
  eq(lib.planWarm(p, [starting, inFlight, due], T0).poll, [due], "only the one due");
});

results.join("\n");
