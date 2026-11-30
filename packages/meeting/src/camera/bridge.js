// The page receives presentation data only. The read-only token stays in the worker.
const statePollMs = 150;
let awaitingState = false;
async function update() {
  if (awaitingState) return;
  awaitingState = true;
  try {
    const state = await chrome.runtime.sendMessage({ type: 'nexus-camera-state' });
    if (state) window.postMessage({ type: 'nexus-camera-board', state }, location.origin);
  } catch {
  } finally {
    awaitingState = false;
  }
}
update();
setInterval(update, statePollMs);
window.addEventListener('message', (event) => {
  if (event.source !== window || event.origin !== location.origin || event.data?.type !== 'nexus-camera-stats') return;
  chrome.runtime.sendMessage({ type: 'nexus-camera-stats', stats: event.data.stats }).catch(() => {});
});
