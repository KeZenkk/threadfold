'use strict';

// The existing session timer is the only timer. Progress may postpone its
// expiry, never admit chat or revive an already expired start.
const IDLE_MS = 35_000;
const MAX_MS = 15 * 60_000;
function watchRestore(mainURL, arm, now = () => performance.now()) {
  const started = now();
  const limit = started + MAX_MS;
  let expires = started + IDLE_MS;
  let high = 0;
  let wc;
  arm(IDLE_MS);

  function progress(event, count) {
    if (!wc || event.sender !== wc || !event.senderFrame || event.senderFrame !== wc.mainFrame ||
        event.senderFrame.url !== mainURL || !Number.isSafeInteger(count) || count <= high) return;
    const at = now();
    if (at >= expires) return;
    high = count;
    expires = Math.min(limit, at + IDLE_MS);
    arm(expires - at);
  }
  function observe() {
    if (wc.mainFrame.url !== mainURL) return;
    wc.ipc.on('fold:restore-count', progress);
    wc.send('fold:watch-restore');
  }
  return {
    attach(contents) {
      wc = contents;
      wc.once('dom-ready', observe);
    },
    stop() {
      if (!wc) return;
      wc.off('dom-ready', observe);
      wc.ipc.off('fold:restore-count', progress);
      wc = undefined;
    },
  };
}
module.exports = {watchRestore};
