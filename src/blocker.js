"use strict";
// Stage 1 blocking. Rewrites the page's media playlists in flight: stitched ads
// are replaced with the same live segments from other logged-in "embed" playback
// sessions of the same rendition (backups), and client ad markers are removed.
// The player is never paused, reloaded or resumed, so hidden tabs behave exactly
// like visible ones.
//
// No backup is assumed to be ad-free: Twitch can put an ad into any session, at
// that session's own time. So each channel keeps a small pool of backups, all
// merged, and opens another whenever none of them can supply the live edge.
//
// Logged-in backups share the viewer's ad: when Twitch ties an ad to the viewer,
// every logged-in session gets that same ad at the same time, and a new one
// starts it over. So only a couple are kept, and while a channel is watched the
// pool also keeps two anonymous ("warm") backups open in the background, opened
// apart and polled lightly so they are already past their own pre-rolls when a
// break starts. Anonymous sessions may not offer the player's rendition (1440p
// is for logged-in viewers): such a backup then stands in with its closest
// lower rendition (see splice.js).

const BACKUP_PLAYER_TYPE = "embed";
const BACKUP_FETCH_TIMEOUT_MS = 3_000;
// A backup nothing has used for this long is closed; its token may have expired.
const BACKUP_IDLE_MS = 5 * 60_000;
// Upper bound on logged-in backups per channel, and on how often a new one is
// opened. They all get the viewer's ads, so more rarely add anything.
const MAX_BACKUPS = 2;
const BACKUP_OPEN_INTERVAL_MS = 3_000;
// A backup whose newest segment has been an ad this long is closed, to free its slot.
const BACKUP_STUCK_MS = 60_000;
// Every new backup opens with its own pre-roll, often over a minute long. Closing
// it then only starts a new one's pre-roll, so until a backup has been live once
// it gets this long instead.
const BACKUP_PREROLL_MS = 3 * 60_000;
// Warm backups kept per channel.
const WARM_BACKUPS = 2;
// A warm backup is polled this often between breaks: more often until it has
// been live once, so the length of its pre-roll shows in the log.
const WARM_POLL_MS = 30_000;
const WARM_PREROLL_POLL_MS = 10_000;
// Warm backups are opened at least this far apart, so their ads don't line up,
// and one that failed or was closed is replaced no sooner than this.
const WARM_RETRY_MS = 30_000;

// channel -> { backups: [...], lastOpenedAt, warm } for that channel's backup
// sessions. `warm` tracks the anonymous backups: { lastOpenedAt }.
const backupPools = new Map();
let nextBackupId = 1;
// Media playlist URL -> splice memory.
const splicedStreams = new Map();
// Playback sessions (one per master playlist) that have had a stitched ad, ->
// what their player has been given (see newSpliceSession). From then on every
// rendition of the session is numbered by live sequence, minus what was lost,
// so a quality switch after a blocked ad lands on consistent numbers.
const splicedSessions = new Map();

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function backupPool(channel) {
  if (!backupPools.has(channel)) backupPools.set(channel, { backups: [], lastOpenedAt: 0, warm: { lastOpenedAt: 0 } });
  return backupPools.get(channel);
}

// Starts a new playback session for the channel. Returns at once; `ready`
// settles when its master playlist is in. A warm backup is always anonymous.
function openBackup(pool, channel, usherParams, reason, warm = false) {
  const now = Date.now();
  const backup = { id: nextBackupId++, openedAt: now, lastUsedAt: now, ready: null, settled: false, master: null, adSince: null, beenLive: false, liveSince: null, reason, warm, polling: false };
  backup.ready = (async () => {
    const oauth = warm ? null : await getTwitchOAuth();
    const token = await fetchAccessToken(channel, BACKUP_PLAYER_TYPE, oauth);
    const master = parseMaster(await fetchText(buildUsherUrl(channel, token, usherParams)));
    backup.master = master;
    return { master, auth: oauth ? "user" : "anon" };
  })();
  backup.ready.then(
    () => (backup.settled = true),
    () => closeBackup(pool, backup),
  );
  pool.backups.push(backup);
  if (warm) pool.warm.lastOpenedAt = now;
  else pool.lastOpenedAt = now;
  return backup;
}

// The rendition a backup gives for the player's: the same one, else a stand-in.
function backupRendition(master, variant) {
  const same = pickVariant(master.variants, variant);
  if (same) return { rendition: same, standIn: null };
  const standIn = pickStandIn(master.variants, variant);
  return { rendition: standIn, standIn: standIn?.name ?? null };
}

function closeBackup(pool, backup) {
  const i = pool.backups.indexOf(backup);
  if (i !== -1) pool.backups.splice(i, 1);
}

async function fetchFromBackup(backup, variant) {
  const { master, auth } = await backup.ready;
  const { rendition, standIn } = backupRendition(master, variant);
  if (!rendition) throw new Error(`backup has no rendition for ${variant.name} (${variant.codecs})`);
  const text = await fetchText(rendition.url);
  return { text, url: rendition.url, variant: rendition.name, auth, standIn };
}

// Fetches this rendition from every backup in the channel's pool. A backup still
// starting up is only waited for when no other backup is ready, so opening one
// never delays the player.
async function fetchBackups(variant, usherParams, events) {
  const pool = backupPool(variant.channel);
  const now = Date.now();
  for (const backup of [...pool.backups]) {
    if (now - backup.lastUsedAt > BACKUP_IDLE_MS) {
      closeBackup(pool, backup);
      events.push({ closed: backup.id, reason: "idle" });
    }
  }
  const poll = (backups) =>
    Promise.all(
      backups.map(async (backup) => {
        // Ad time only counts while the backup is in use, not across breaks.
        if (now - backup.lastUsedAt > BACKUP_STUCK_MS) backup.adSince = null;
        backup.lastUsedAt = now;
        try {
          return { backup, ...(await withTimeout(fetchFromBackup(backup, variant), BACKUP_FETCH_TIMEOUT_MS, "backup")) };
        } catch (err) {
          return { backup, text: null, error: String(err?.message || err) };
        }
      }),
    );
  const fresh = () => {
    const backup = openBackup(pool, variant.channel, usherParams, pool.backups.length ? "every backup failed" : "none open");
    events.push({ opened: backup.id, reason: backup.reason });
    return poll([backup]);
  };
  if (pool.backups.length === 0) return fresh();
  const anyReady = pool.backups.some((b) => b.settled);
  const results = await poll(pool.backups.filter((b) => b.settled || !anyReady));
  // Every backup failed, typically because their sessions expired: retry once
  // with a new one, so the player still gets a backup this time.
  if (results.every((r) => r.error)) return [...results, ...(await fresh())];
  return results;
}

// Decides what to do with a channel's pool after a poll. `polled`: one
// { backup, error, liveAtEdge } per backup fetched. Updates each backup's
// ad timer; returns the backups to close and whether to open another.
function planPool(pool, polled, nativeLiveAtEdge, now) {
  const close = [];
  for (const { backup, error, liveAtEdge } of polled) {
    // Usually an expired session; a fresh one replaces it if needed.
    if (error) {
      close.push({ backup, reason: error });
      continue;
    }
    noteLiveness(backup, liveAtEdge, now);
    // The warm backup sits through whole mid-rolls: closing it would only start
    // a new pre-roll, so it gets the longer limit even after it has been live.
    const limit = backup.beenLive && !backup.warm ? BACKUP_STUCK_MS : BACKUP_PREROLL_MS;
    if (backup.adSince !== null && now - backup.adSince > limit) {
      close.push({ backup, reason: backup.beenLive ? "stuck in an ad" : "stuck in its pre-roll" });
    }
  }
  // Any source that can supply the live edge right now is enough. The warm
  // backup does not take one of the logged-in backups' slots.
  const covered = nativeLiveAtEdge || polled.some((p) => !p.error && p.liveAtEdge);
  const open = !covered && countOpen(pool) - close.filter((c) => !c.backup.warm).length < MAX_BACKUPS && now - pool.lastOpenedAt >= BACKUP_OPEN_INTERVAL_MS;
  return { close, open };
}

function countOpen(pool) {
  return pool.backups.filter((b) => !b.warm).length;
}

// Updates a backup's ad timer from one poll; returns "live" the first time it
// reaches the live edge, else null.
function noteLiveness(backup, liveAtEdge, now) {
  if (!liveAtEdge) {
    backup.adSince ??= now;
    return null;
  }
  backup.adSince = null;
  if (backup.beenLive) return null;
  backup.beenLive = true;
  backup.liveSince = now;
  return "live";
}

// Decides what keeping the channel's warm backups needs now: whether to open
// another, and which to poll. `warms` are the pool's warm backups.
function planWarm(pool, warms, now) {
  const open = warms.length < WARM_BACKUPS && now - pool.warm.lastOpenedAt >= WARM_RETRY_MS;
  const poll = warms.filter((warm) => {
    if (!warm.settled || warm.polling) return false;
    const interval = warm.beenLive ? WARM_POLL_MS : WARM_PREROLL_POLL_MS;
    return now - warm.lastUsedAt >= interval;
  });
  return { open, poll };
}

// Called for every playlist of the page's own player in block mode. Opens the
// channel's warm backups if it has too few and polls them now and then, so
// Twitch keeps the sessions going and they get through their pre-rolls before
// a break. Never awaited by the player: resolves to log events ([] when nothing
// happened).
async function tendWarmBackup(variant, usherParams) {
  if (!variant) return [];
  const pool = backupPool(variant.channel);
  const now = Date.now();
  const events = [];
  // Unused since the channel was last watched: their sessions may have expired.
  for (const warm of pool.backups.filter((b) => b.warm && now - b.lastUsedAt > BACKUP_IDLE_MS)) {
    closeBackup(pool, warm);
    events.push({ warm: warm.id, event: "closed", reason: "idle" });
  }
  const { open, poll } = planWarm(pool, pool.backups.filter((b) => b.warm), now);
  if (open) {
    const warm = openBackup(pool, variant.channel, usherParams, "warm", true);
    events.push({ warm: warm.id, event: "opened" });
  }
  const polled = await Promise.all(poll.map((warm) => pollWarm(pool, warm, variant, now)));
  return [...events, ...polled.flat()];
}

async function pollWarm(pool, warm, variant, now) {
  const events = [];
  warm.polling = true;
  warm.lastUsedAt = now;
  try {
    // The rendition it would give the player, to keep the session going and
    // see whether it is past its pre-roll.
    const { rendition, standIn } = backupRendition(warm.master, variant);
    if (standIn && warm.standInLogged !== standIn) {
      warm.standInLogged = standIn;
      events.push({ warm: warm.id, event: "stand-in", standIn, codecs: variant.codecs, offered: warm.master.variants.map((v) => v.name) });
    }
    if (!rendition) throw new Error("backup has no renditions");
    const analysis = analyzeMedia(await withTimeout(fetchText(rendition.url), BACKUP_FETCH_TIMEOUT_MS, "warm backup"));
    const liveAtEdge = analysis.valid && !analysis.adAtLiveEdge;
    if (noteLiveness(warm, liveAtEdge, Date.now()) === "live") {
      events.push({ warm: warm.id, event: "live", prerollMs: warm.liveSince - warm.openedAt });
    }
    if (warm.adSince !== null && Date.now() - warm.adSince > BACKUP_PREROLL_MS) {
      closeBackup(pool, warm);
      events.push({ warm: warm.id, event: "closed", reason: warm.beenLive ? "stuck in an ad" : "stuck in its pre-roll" });
    }
  } catch (err) {
    closeBackup(pool, warm);
    events.push({ warm: warm.id, event: "closed", reason: String(err?.message || err) });
  } finally {
    warm.polling = false;
  }
  return events;
}

function tendPool(variant, usherParams, results, stats, events) {
  const pool = backupPool(variant.channel);
  const polled = results.map((r, i) => ({ backup: r.backup, error: r.error ?? null, liveAtEdge: stats.backups[i]?.liveAtEdge ?? false }));
  const { close, open } = planPool(pool, polled, stats.nativeLiveAtEdge, Date.now());
  for (const { backup, reason } of close) {
    closeBackup(pool, backup);
    events.push({ closed: backup.id, reason });
  }
  if (!open) return;
  const backup = openBackup(pool, variant.channel, usherParams, "no source live at the edge");
  events.push({ opened: backup.id, reason: backup.reason });
}

// Returns { text, action, ... }. Actions:
//   pass            untouched
//   strip-markers   client ad markers removed, nothing else changed
//   splice          ad segments replaced with backup live segments
//   drop-ad         ad dropped and the backups had nothing to add: at a break's edges
//                   the ad is only past the live edge, or already over
//   renumber        no ad right now; renumbered to stay continuous after an earlier splice
//   strip-ad        ad dropped but no backup came through; the player waits at the live edge
//   fallback-native nothing live to serve (e.g. pre-roll with no backup); the ad plays
async function rewriteMediaPlaylist(url, nativeText, variant, usherParams) {
  const analysis = analyzeMedia(nativeText);
  // Empty or non-playlist bodies (aborted requests, errors) pass through and
  // must not change any state.
  if (!analysis.valid) return { text: nativeText, action: "pass-invalid", analysis };
  let memory = splicedStreams.get(url);
  const sessionSpliced = variant ? splicedSessions.has(variant.session) : false;
  if (!memory && !sessionSpliced && analysis.adKind !== "stitched") {
    if (analysis.adKind === "client") return { text: stripAdMarkers(nativeText).text, action: "strip-markers", analysis };
    return { text: nativeText, action: "pass", analysis };
  }
  if (variant) remember(splicedSessions, variant.session, splicedSessions.get(variant.session) ?? newSpliceSession());
  if (!memory) {
    memory = newSpliceMemory(variant ? splicedSessions.get(variant.session) : newSpliceSession());
    remember(splicedStreams, url, memory);
  }

  let results = [];
  let error = null;
  const poolEvents = [];
  if (analysis.adKind === "stitched") {
    if (variant) results = await fetchBackups(variant, usherParams, poolEvents);
    else error = "rendition unknown (its master playlist was not seen)";
  }

  const { text, stats } = spliceMediaPlaylist(
    nativeText,
    results.map((r) => (r.text ? { text: r.text, standIn: r.standIn ?? null } : null)),
    memory,
    Date.now(),
  );
  if (variant && results.length) tendPool(variant, usherParams, results, stats, poolEvents);
  const fetched = results.filter((r) => r.text);
  // Only an error when no backup came through; one failing among several is routine.
  if (!error && results.length && !fetched.length) error = [...new Set(results.map((r) => r.error))].join("; ");
  const base = {
    analysis,
    stats,
    error,
    backupVariant: fetched[0]?.variant ?? null,
    backupAuth: fetched[0]?.auth ?? null,
    // Every backup playlist this rewrite used, so any splice can be replayed exactly.
    backups: results.map(({ backup, text: backupText, url: backupUrl, variant: name, auth, standIn, error: backupError }, i) => ({
      id: backup.id,
      variant: name ?? null,
      standIn: Boolean(standIn),
      auth: auth ?? null,
      warm: backup.warm,
      url: backupUrl ?? null,
      text: backupText ?? null,
      error: backupError ?? null,
      liveAtEdge: stats.backups[i]?.liveAtEdge ?? null,
    })),
    pool: results.length ? { size: backupPool(variant.channel).backups.length, events: poolEvents } : null,
  };
  // The page's own playlist, renumbered only if it would go back.
  if (stats.fallback) return { ...base, text, action: "fallback-native" };
  // The output always ends at the newest live segment any playlist has, so with
  // a backup in hand nothing live is missing even when it supplied no segments.
  let action = "renumber";
  if (stats.fromBackup > 0) action = "splice";
  else if (analysis.adKind === "stitched") action = fetched.length ? "drop-ad" : "strip-ad";
  return { ...base, text, action };
}
