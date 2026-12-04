"use strict";
// Content script: mutes the page's player while it plays an ad the extension
// couldn't keep out (the red AD badge), and unmutes it once that ad has played.
// background.js says when an ad starts and stops reaching the player; the player
// plays a few seconds behind the playlists, so unmuting waits until it has played
// past everything it had buffered when the ad stopped arriving.
//
// Only a player this script muted is ever unmuted. If the viewer unmutes it during
// the ad, it stays unmuted for the rest of that break.

// The viewer clicked or pressed a key this recently before the player's volume
// changed: the change was theirs, not Twitch's.
const USER_INPUT_MS = 1_500;
// Unmute anyway after this long, in case playback never reaches the mark.
const MAX_RELEASE_WAIT_MS = 30_000;
// Extra time after the buffered mark, for segments that were still downloading.
const RELEASE_MARGIN_S = 1;

// { video, overridden, release: { target, timer } | null } while a break is held.
let held = null;
let lastUserInputAt = 0;

for (const type of ["pointerdown", "keydown"]) {
  document.addEventListener(type, () => (lastUserInputAt = Date.now()), { capture: true, passive: true });
}

// The main player is the largest video; Twitch also shows small live previews
// beside ads and on hover.
function mainVideo() {
  let best = null;
  let bestArea = 0;
  for (const video of document.querySelectorAll("video")) {
    const area = video.clientWidth * video.clientHeight;
    if (area > bestArea) [best, bestArea] = [video, area];
  }
  return best;
}

function onVolumeChange() {
  if (!held || held.overridden || held.video.muted) return;
  if (Date.now() - lastUserInputAt < USER_INPUT_MS) {
    held.overridden = true;
    if (held.release) finish();
    return;
  }
  // Twitch's player put the sound back on its own; the ad is still playing.
  held.video.muted = true;
}

function hold() {
  if (held) {
    // The ad came back before the last one finished playing.
    if (held.release) {
      clearTimeout(held.release.timer);
      held.video.removeEventListener("timeupdate", checkRelease);
      held.release = null;
    }
    return;
  }
  const video = mainVideo();
  // Already muted by the viewer: nothing to do, and nothing to undo later.
  if (!video || video.muted) return;
  held = { video, overridden: false, release: null };
  video.addEventListener("volumechange", onVolumeChange);
  video.muted = true;
}

// The end of the buffered range the player is in: everything up to it arrived
// while the ad was still being sent.
function bufferedEnd(video) {
  const t = video.currentTime;
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= t + 0.5 && t <= video.buffered.end(i)) return video.buffered.end(i);
  }
  return t;
}

function checkRelease() {
  if (held?.release && held.video.currentTime >= held.release.target) finish();
}

function release() {
  if (!held || held.release) return;
  if (held.overridden || !held.video.isConnected) return finish();
  const target = bufferedEnd(held.video) + RELEASE_MARGIN_S;
  held.release = { target, timer: setTimeout(finish, MAX_RELEASE_WAIT_MS) };
  held.video.addEventListener("timeupdate", checkRelease);
  checkRelease();
}

function finish() {
  if (!held) return;
  const { video, overridden, release } = held;
  held = null;
  if (release) clearTimeout(release.timer);
  video.removeEventListener("timeupdate", checkRelease);
  video.removeEventListener("volumechange", onVolumeChange);
  if (!overridden) video.muted = false;
}

browser.runtime.onMessage.addListener((message) => {
  if (message?.type !== "adAudio") return;
  if (message.mute) hold();
  else if (message.immediate) finish();
  else release();
});
