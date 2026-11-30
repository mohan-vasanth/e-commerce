// Plays the live WebM stream from /api/loadtests/:id/live/:sid in a <video> element using Media Source Extensions.
// (A plain <video src> waits for the response to finish; MSE starts on the first segment and lets us stay at the live edge.)
// Self-contained on purpose (uses only browser globals) so it can also be injected into test pages via Function#toString.
export function attachLive(video, url, hooks = {}) {
  const ac = new AbortController();
  let stopped = false, started = false, sb = null;
  const queue = [];
  const ms = new MediaSource();
  const objUrl = URL.createObjectURL(ms);
  video.src = objUrl;

  function stop() {
    if (stopped) return;
    stopped = true; ac.abort();
    try { video.pause(); video.removeAttribute('src'); video.load(); URL.revokeObjectURL(objUrl); } catch (e) { /* element may be gone */ }
  }
  function fail(e) { if (hooks.onState) hooks.onState('error', (e && e.message) || String(e)); stop(); }
  function trim(force) { // keep only the last seconds of video in memory
    try {
      if (sb && !sb.updating && video.buffered.length) {
        const cut = video.currentTime - (force ? 2 : 10);
        if (cut > video.buffered.start(0)) sb.remove(video.buffered.start(0), cut);
      }
    } catch (e) { /* ignore */ }
  }
  function pump() {
    if (!sb || sb.updating || !queue.length || ms.readyState !== 'open') return;
    try { sb.appendBuffer(queue.shift()); } catch (e) { if (e.name === 'QuotaExceededError') trim(true); else fail(e); }
  }
  function toLiveEdge() { // start playing at the newest frame and never fall more than ~1.5 s behind
    try {
      const b = video.buffered; if (!b.length) return;
      const end = b.end(b.length - 1);
      if (!started) { started = true; video.currentTime = Math.max(b.start(0), end - 0.2); video.play().catch(() => {}); if (hooks.onState) hooks.onState('playing'); }
      else if (end - video.currentTime > 1.5) video.currentTime = end - 0.3;
    } catch (e) { /* ignore */ }
  }

  ms.addEventListener('sourceopen', async () => {
    if (stopped) return;
    try {
      sb = ms.addSourceBuffer('video/webm; codecs="vp9"');
      sb.mode = 'sequence'; // ignore the stream's own timestamps: always append at the end
      sb.addEventListener('updateend', () => { toLiveEdge(); trim(false); pump(); });
      const r = await fetch(url, { signal: ac.signal, credentials: 'same-origin' });
      if (!r.ok) { const j = await r.json().catch(() => ({})); return fail(new Error(j.error || `HTTP ${r.status}`)); }
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        queue.push(value); pump();
      }
      if (!stopped && hooks.onEnded) hooks.onEnded();
    } catch (e) { if (!stopped) fail(e); }
  }, { once: true });
  return stop;
}
