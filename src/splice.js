"use strict";
// Pure playlist splicing (depends on playlist.js). Every live segment is keyed by
// its global live sequence number: the number, timing and even the bytes of a live
// segment are identical in every playback session. So ad segments in the page's
// playlist can be replaced with the same-numbered live segments from other
// playback sessions ("backups"), and the player sees one continuous live stream.
// Backups get ads too, at their own times, so any number of them can be merged.
//
// Once a stream has been spliced, its output is always numbered by live sequence,
// because Twitch's own numbering for that session is offset by the ad segments.
//
// A backup that doesn't offer the player's rendition can stand in with another
// one: live sequence numbers are shared by every rendition of a stream, so its
// segments fill the same numbers. Its segments are only used where no source of
// the player's rendition has that number, and every switch between the two
// renditions gets a discontinuity and its own init segment, the same way Twitch
// switches to and from the ads it stitches in (which are in their own codec).

const MAX_WINDOW_SEGMENTS = 20;
const REGENERATED_HEADER_TAGS = new Set([
  "#EXTM3U",
  "#EXT-X-MEDIA-SEQUENCE",
  "#EXT-X-TWITCH-LIVE-SEQUENCE",
  "#EXT-X-DISCONTINUITY-SEQUENCE",
  "#EXT-X-TARGETDURATION",
  // Ad playlists ask the player to start at the first (ad) segment.
  "#EXT-X-START",
]);

function isAdDateRange(line) {
  const attrs = parseAttributes(splitTag(line)[1]);
  if (AD_NAME_RE.test(attrs.CLASS || "") || AD_NAME_RE.test(attrs.ID || "")) return true;
  const source = attrs["X-TV-TWITCH-STREAM-SOURCE"];
  if (source && source !== LIVE_SEGMENT_TITLE) return true;
  return Object.keys(attrs).some((key) => AD_ATTRIBUTE_RE.test(key));
}

// A marker for an ad Twitch's page draws itself (twitch-maf-ad): the live video
// carries on underneath, so nothing in the stream changes. Anything that also
// signals ad video in the stream (a stitched class or id, a non-live stream
// source, stitched-ad attributes) doesn't count.
function isClientAdMarker(line) {
  const attrs = parseAttributes(splitTag(line)[1]);
  const keys = Object.keys(attrs);
  const client = /maf/i.test(attrs.CLASS || "") || keys.some((key) => /^X-TTV-MAF-AD/.test(key));
  const source = attrs["X-TV-TWITCH-STREAM-SOURCE"];
  const stitched =
    /stitched/i.test(attrs.CLASS || "") ||
    /stitched/i.test(attrs.ID || "") ||
    (source && source !== LIVE_SEGMENT_TITLE) ||
    keys.some((key) => /^X-TV-TWITCH-AD/.test(key));
  return client && !stitched;
}

// Removes ad markers but leaves everything else byte-for-byte. Used on streams
// with no stitched ad, so client-rendered ads (twitch-maf-ad) never trigger.
function stripAdMarkers(text) {
  const lines = text.split("\n");
  const kept = lines.filter((line) => !(line.startsWith("#EXT-X-DATERANGE") && isAdDateRange(line)));
  return { text: kept.join("\n"), removed: lines.length - kept.length };
}

// `assumeFreshSession`: a backup session has never had an ad, so its media
// sequence is the live sequence even without an explicit tag.
function parseMediaPlaylist(text, { assumeFreshSession = false } = {}) {
  const header = [];
  const dateRanges = [];
  const segments = [];
  const prefetch = [];
  let mediaSequence = 0;
  let targetDuration = 0;
  let nextLiveSeq = null;
  let map = null;
  let pending = { pdt: null, extinf: null, discontinuity: false };
  let seenSegment = false;
  let seenAd = false;
  let ended = false;
  // Anything between the last segment and the prefetch hints (a discontinuity,
  // a new init segment, an ad marker) means the hints point at what comes next,
  // which at an ad boundary is the ad itself. A marker for an ad the page draws
  // is the exception: the hints still point at live video, and dropping them
  // starves the low-latency player into rebuffering.
  let changedAfterLastSegment = false;

  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith("#")) {
      if (pending.extinf === null) continue;
      const title = pending.extinf.slice(pending.extinf.indexOf(",") + 1);
      const isLive = title === LIVE_SEGMENT_TITLE;
      let liveSeq = null;
      if (isLive) {
        if (nextLiveSeq === null && assumeFreshSession && !seenAd) nextLiveSeq = mediaSequence + segments.length;
        liveSeq = nextLiveSeq;
        if (nextLiveSeq !== null) nextLiveSeq++;
      } else {
        seenAd = true;
        nextLiveSeq = null;
      }
      segments.push({
        index: mediaSequence + segments.length,
        liveSeq,
        isLive,
        title,
        extinf: pending.extinf,
        pdt: pending.pdt,
        discontinuity: pending.discontinuity,
        map,
        url: line,
      });
      pending = { pdt: null, extinf: null, discontinuity: false };
      seenSegment = true;
      changedAfterLastSegment = false;
      continue;
    }
    const [tag, value] = splitTag(line);
    switch (tag) {
      case "#EXT-X-MEDIA-SEQUENCE":
        mediaSequence = Number(value);
        break;
      case "#EXT-X-TARGETDURATION":
        targetDuration = Number(value);
        break;
      case "#EXT-X-TWITCH-LIVE-SEQUENCE":
        nextLiveSeq = Number(value);
        break;
      case "#EXT-X-MAP":
        map = parseAttributes(value).URI;
        changedAfterLastSegment = true;
        break;
      case "#EXT-X-DISCONTINUITY":
        pending.discontinuity = true;
        changedAfterLastSegment = true;
        break;
      case "#EXT-X-PROGRAM-DATE-TIME":
        pending.pdt = value;
        break;
      case "#EXTINF":
        pending.extinf = value;
        break;
      case "#EXT-X-TWITCH-PREFETCH":
        prefetch.push(value);
        break;
      case "#EXT-X-ENDLIST":
        ended = true;
        break;
      case "#EXT-X-DATERANGE":
        dateRanges.push(line);
        if (isAdDateRange(line) && !isClientAdMarker(line)) changedAfterLastSegment = true;
        break;
      default:
        if (!seenSegment && !REGENERATED_HEADER_TAGS.has(tag)) header.push(line);
    }
  }
  const prefetchSafe = seenSegment && !changedAfterLastSegment;
  return { header, dateRanges, segments, prefetch, prefetchSafe, mediaSequence, targetDuration, ended };
}

// Fills in live sequence numbers for page-playlist segments that have no tag,
// using the offset between Twitch's session numbering and live numbering. That
// offset only changes when an ad adds segments, and every ad ends with a tag.
function resolveNativeLiveSeqs(native, memory) {
  for (const seg of native.segments) {
    if (seg.isLive && seg.liveSeq !== null) memory.nativeOffset = seg.liveSeq - seg.index;
  }
  let unresolved = 0;
  for (const seg of native.segments) {
    if (!seg.isLive || seg.liveSeq !== null) continue;
    if (memory.nativeOffset === null) unresolved++;
    else seg.liveSeq = seg.index + memory.nativeOffset;
  }
  return unresolved;
}

// Live segments that no source had before newer ones arrived, e.g. when every
// source was in an ad at once, are lost for good. Up to this many are bridged
// with a discontinuity; a longer hole means the player fell behind (paused, tab
// asleep), so the output jumps ahead instead.
const MAX_LOST_SEGMENTS = 30;
// A hole only counts as lost if the player was given a playlist this recently;
// after a longer pause it just fell behind.
const LOSS_POLL_GAP_MS = 10_000;

// What the player has been given in one playback session, across all of its
// renditions: the player can switch quality at any time, so a hole in one
// rendition's history may have been filled by another. `gaps` lists lost live
// sequence ranges [first, last]; `newestOut` is the newest live sequence
// delivered and `lastOutAt` when the last playlist was. `lastOut` is the highest
// media sequence number the player has been given, whatever its source.
//
// When nothing live exists anywhere the page's own (ad) playlist goes to the
// player, under Twitch's numbering for the session. `fallback` describes the
// numbers that gave it, and `anchor` where live output resumed afterwards:
// output continues from the ad's numbers, after a discontinuity, instead of
// jumping back to live numbering the player can't follow.
//
// `kinds` records, for each live sequence delivered, whether it came from the
// player's rendition ("main") or a stand-in, so a number never changes rendition
// under the player; `switches` lists the numbers where the kind changed, each of
// which carries a discontinuity.
function newSpliceSession() {
  return { gaps: [], newestOut: null, lastOutAt: null, lastOut: null, fallback: null, anchor: null, kinds: new Map(), switches: [] };
}
const MAIN = "main";
const STAND_IN = "stand-in";
// How far behind the newest delivered number `kinds` is kept.
const KINDS_KEPT = 200;

// memory: per-stream state kept across calls, created by newSpliceMemory().
// Pass the same session to every rendition of a playback session.
function newSpliceMemory(session = newSpliceSession()) {
  return { nativeOffset: null, liveInit: null, session };
}

function lostBefore(gaps, seq) {
  let n = 0;
  for (const [first, last] of gaps) if (first < seq) n += Math.min(last, seq - 1) - first + 1;
  return n;
}

function isLost(gaps, seq) {
  return gaps.some(([first, last]) => seq >= first && seq <= last);
}

// The page's own playlist, for when no source has anything live. Its numbers are
// shifted, if needed, so they never go back from what the player already has;
// the shift holds for the whole stretch so the numbering stays stable.
function fallbackPlaylist(nativeText, native, session) {
  const fallback = session.fallback ?? {
    shift: Math.max(0, (session.lastOut ?? -Infinity) + 1 - native.mediaSequence),
    nextOut: null,
    discontinuities: 0,
  };
  session.fallback = fallback;
  const first = native.mediaSequence + fallback.shift;
  const next = first + native.segments.length;
  fallback.nextOut = Math.max(fallback.nextOut ?? next, next);
  // How many discontinuities the player has passed by the newest segment.
  const sequence = Number(nativeText.match(/^#EXT-X-DISCONTINUITY-SEQUENCE:(\d+)$/m)?.[1] ?? 0);
  fallback.discontinuities = sequence + native.segments.filter((s) => s.discontinuity).length;
  session.lastOut = Math.max(session.lastOut ?? -Infinity, fallback.nextOut - 1);
  const text = fallback.shift ? nativeText.replace(/^#EXT-X-MEDIA-SEQUENCE:\d+$/m, `#EXT-X-MEDIA-SEQUENCE:${first}`) : nativeText;
  return { text, outWindow: native.segments.length ? [first, next - 1] : null };
}

// True when every number strictly between a and b is lost.
function bridged(gaps, a, b) {
  for (let seq = a + 1; seq < b; seq++) if (!isLost(gaps, seq)) return false;
  return true;
}

function addGap(gaps, first, last) {
  gaps.push([first, last]);
  gaps.sort((a, b) => a[0] - b[0]);
  for (let i = gaps.length - 1; i > 0; i--) {
    if (gaps[i][0] <= gaps[i - 1][1] + 1) {
      gaps[i - 1][1] = Math.max(gaps[i - 1][1], gaps[i][1]);
      gaps.splice(i, 1);
    }
  }
}

// Start of the newest run of numbers with no hole, counting lost numbers as no hole.
function runStart(seqs, gaps) {
  let start = seqs.length - 1;
  while (start > 0 && bridged(gaps, seqs[start - 1], seqs[start])) start--;
  return start;
}

// Whether a playlist's newest segment is live with nothing (an ad marker, a
// discontinuity) queued after it, i.e. it can supply the live edge right now.
function liveAtEdge(parsed) {
  const newest = parsed.segments.at(-1);
  return Boolean(newest?.isLive && parsed.prefetchSafe && !parsed.ended);
}

// `backupTexts`: playlists from other playback sessions (null, one, or an
// array; entries may be null). Each is the playlist text of the player's
// rendition, or { text, standIn } where `standIn` names the other rendition it
// is from. None is assumed ad-free: each contributes whatever live segments it
// has. `now`: the time in ms, or null to skip the check that the player has
// been polling.
function spliceMediaPlaylist(nativeText, backupTexts, memory, now = null) {
  const inputs = (Array.isArray(backupTexts) ? backupTexts : [backupTexts]).map((b) => (typeof b === "string" ? { text: b, standIn: null } : b));
  const native = parseMediaPlaylist(nativeText);
  native.kind = MAIN;
  const backups = inputs.map((input) => {
    if (!input?.text) return null;
    const parsed = parseMediaPlaylist(input.text, { assumeFreshSession: true });
    parsed.kind = input.standIn ? STAND_IN : MAIN;
    parsed.standIn = input.standIn ?? null;
    return parsed;
  });
  const usable = backups.filter(Boolean);
  const unresolved = resolveNativeLiveSeqs(native, memory);
  const { session } = memory;
  const { gaps } = session;
  session.kinds ??= new Map();
  session.switches ??= [];
  const { kinds } = session;

  const lastNativeLive = native.segments.filter((s) => s.isLive && s.liveSeq !== null).at(-1);
  if (lastNativeLive) memory.liveInit = lastNativeLive.map;
  else if (!memory.liveInit) memory.liveInit = usable.filter((b) => b.kind === MAIN).flatMap((b) => b.segments).find((s) => s.isLive)?.map ?? null;

  // Native segments win; backups of the player's rendition fill the numbers the
  // ad took, earlier backups first; stand-ins fill what is left. A number
  // already given to the player keeps the kind it had.
  const bySeq = new Map();
  const ranked = [...usable.filter((b) => b.kind === STAND_IN).reverse(), ...usable.filter((b) => b.kind === MAIN).reverse(), native];
  for (const source of ranked) {
    for (const seg of source.segments) {
      if (!seg.isLive || seg.liveSeq === null) continue;
      const pinned = kinds.get(seg.liveSeq);
      if (pinned && pinned !== source.kind) continue;
      bySeq.set(seg.liveSeq, { seg, source });
    }
  }
  // A number declared lost stays lost, even if a source turns up with it later,
  // so the output's numbering never changes under the player. Numbers before
  // live output resumed after the page's own playlist were never given to the
  // player under the current numbering, so they stay out too.
  for (const seq of [...bySeq.keys()]) {
    if (isLost(gaps, seq) || (session.anchor && seq < session.anchor.seq)) bySeq.delete(seq);
  }

  const stats = {
    fromStandIn: 0,
    standIn: null,
    adSegmentsDropped: native.segments.filter((s) => !s.isLive).length,
    backupAdSegments: usable.length ? usable.reduce((n, b) => n + b.segments.filter((s) => !s.isLive).length, 0) : null,
    backups: backups.map((b) => (b ? { adSegments: b.segments.filter((s) => !s.isLive).length, liveAtEdge: liveAtEdge(b) } : null)),
    nativeLiveAtEdge: liveAtEdge(native),
    unresolvedNative: unresolved,
    fromNative: 0,
    fromBackup: 0,
    window: null,
    outWindow: null,
    gapTrimmed: false,
    lost: 0,
    fallback: false,
  };
  if (bySeq.size === 0) {
    const fallback = fallbackPlaylist(nativeText, native, session);
    stats.fallback = true;
    stats.outWindow = fallback.outWindow;
    return { text: fallback.text, stats };
  }
  // Live output resumes after the player was given the page's own playlist.
  const resuming = session.fallback !== null;
  if (resuming) {
    gaps.length = 0;
    session.switches.length = 0;
  }

  // The newest run with no hole, so the player never waits on a segment that
  // doesn't exist. A hole right after what the player already has means no
  // source had those segments: they are declared lost and bridged. Older holes
  // are trimmed from the front.
  const seqs = [...bySeq.keys()].sort((a, b) => a - b);
  let start = runStart(seqs, gaps);
  const polling = now === null || session.lastOutAt === null || now - session.lastOutAt <= LOSS_POLL_GAP_MS;
  // Right after the page's own playlist, the hole is the ad the player saw.
  const hole = session.newestOut === null || resuming ? 0 : seqs[start] - session.newestOut - 1;
  if (hole > 0 && hole <= MAX_LOST_SEGMENTS && polling) {
    addGap(gaps, session.newestOut + 1, seqs[start] - 1);
    stats.lost = hole;
    start = runStart(seqs, gaps);
  }
  // Live segments the player had before the page's playlist took over aren't
  // repeated under the new numbers.
  if (resuming && session.newestOut !== null) {
    const fresh = seqs.findIndex((seq) => seq > session.newestOut);
    if (fresh > start) start = fresh;
  }
  stats.gapTrimmed = start > 0;
  const window = seqs.slice(Math.max(start, seqs.length - MAX_WINDOW_SEGMENTS));
  stats.window = [window[0], window.at(-1)];
  if (resuming) {
    // Carry on from the numbers the page's playlist gave, after a discontinuity.
    session.anchor = { seq: window[0], out: session.fallback.nextOut, discontinuities: session.fallback.discontinuities };
    session.fallback = null;
    session.newestOut = window.at(-1);
  }
  // The newest number the player has been given, in any rendition. It never
  // moves back, even when a source briefly drops out and the window ends
  // earlier than last time.
  session.newestOut = Math.max(session.newestOut ?? -Infinity, window.at(-1));
  session.lastOutAt = now;

  // Each number keeps the kind it is first delivered as; a change of kind from
  // the number before is a switch of rendition.
  for (const seq of window) {
    if (kinds.has(seq)) continue;
    const kind = bySeq.get(seq).source.kind;
    kinds.set(seq, kind);
    if (kinds.has(seq - 1) && kinds.get(seq - 1) !== kind) session.switches.push(seq);
  }
  for (const seq of kinds.keys()) if (seq < session.newestOut - KINDS_KEPT) kinds.delete(seq);

  // Output numbers skip lost numbers, so they stay contiguous across a loss.
  const { anchor } = session;
  const outSeq = (seq) => (anchor ? anchor.out + seq - anchor.seq : seq) - lostBefore(gaps, seq);
  stats.outWindow = [outSeq(window[0]), outSeq(window.at(-1))];
  session.lastOut = Math.max(session.lastOut ?? -Infinity, stats.outWindow[1]);
  // A discontinuity sits before the first segment after each loss, before the
  // first after the page's own playlist, and at each switch of rendition; the
  // count of those that have scrolled out of the window is the discontinuity
  // sequence.
  const breaks = new Set([...gaps.map(([, last]) => last + 1), ...session.switches]);
  if (anchor) breaks.add(anchor.seq);
  const discontinuitySequence = (anchor ? anchor.discontinuities : 0) + [...breaks].filter((seq) => seq < window[0]).length;

  const out = ["#EXTM3U"];
  const header = native.header.length ? native.header : (usable.find((b) => b.kind === MAIN && b.header.length) ?? usable.find((b) => b.header.length))?.header ?? [];
  out.push(...header);
  const targetDuration = Math.max(native.targetDuration, ...usable.map((b) => b.targetDuration), 1);
  out.push(`#EXT-X-TARGETDURATION:${targetDuration}`);
  out.push(`#EXT-X-MEDIA-SEQUENCE:${outSeq(window[0])}`);
  out.push(`#EXT-X-TWITCH-LIVE-SEQUENCE:${outSeq(window[0])}`);
  if (discontinuitySequence > 0) out.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuitySequence}`);
  out.push(...native.dateRanges.filter((line) => !isAdDateRange(line)));

  let currentMap = null;
  for (const seq of window) {
    const { seg, source } = bySeq.get(seq);
    if (breaks.has(seq)) {
      out.push("#EXT-X-DISCONTINUITY");
      currentMap = null;
    }
    // Backup init segments are byte-identical to the page's, so reuse the page's.
    // A stand-in's are of its own rendition.
    const map = source === native || source.kind === STAND_IN ? seg.map : memory.liveInit ?? seg.map;
    if (map && map !== currentMap) {
      out.push(`#EXT-X-MAP:URI="${map}"`);
      currentMap = map;
    }
    if (seg.pdt) out.push(`#EXT-X-PROGRAM-DATE-TIME:${seg.pdt}`);
    out.push(`#EXTINF:${seg.extinf}`, seg.url);
    if (source === native) stats.fromNative++;
    else stats.fromBackup++;
    if (source.kind === STAND_IN) {
      stats.fromStandIn++;
      stats.standIn = source.standIn;
    }
  }

  // Prefetch hints describe the segments after a playlist's newest one, so they
  // are only valid if that playlist supplied our newest segment and nothing
  // (like the start of an ad) sits between that segment and the hints.
  const tail = bySeq.get(window.at(-1));
  // A stand-in's hints are of its own codec: if the player's rendition is back
  // in the next playlist, a prefetched one would be appended to the player's
  // buffer with no discontinuity before it (decode error #3000).
  const tailOk = tail.source.segments.at(-1) === tail.seg && tail.source.prefetchSafe && tail.source.kind !== STAND_IN && !native.ended;
  stats.prefetch = !tailOk ? "dropped" : tail.source === native ? "native" : "backup";
  if (tailOk) {
    for (const url of tail.source.prefetch) out.push(`#EXT-X-TWITCH-PREFETCH:${url}`);
  }
  // Without it the player keeps polling a finished stream until the URL 404s.
  if (native.ended) out.push("#EXT-X-ENDLIST");

  return { text: `${out.join("\n")}\n`, stats };
}
