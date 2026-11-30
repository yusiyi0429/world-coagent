importScripts('config.js');
const stateCacheMs = 100;
let cached = null,
  at = 0,
  pendingState = null;
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'nexus-camera-state' || !sender.tab?.url?.startsWith('https://vc.feishu.cn/')) return;
  if (cached && Date.now() - at < stateCacheMs) {
    respond(cached);
    return;
  }
  if (!pendingState) {
    pendingState = fetch('http://127.0.0.1:14682/camera-state', {
      headers: { Authorization: 'Bearer ' + self.NEXUS_CAMERA_TOKEN },
      credentials: 'omit',
      signal: AbortSignal.timeout(2500),
    })
      .then((response) => {
        if (!response.ok) throw Error('Board disconnected');
        return response.json();
      })
      .then((state) => {
        cached = state;
        at = Date.now();
        return state;
      })
      .catch(() =>
        cached && Date.now() - at < 15000
          ? cached
          : { phase: 'error', label: '连接暂时中断', title: 'Nexus', points: [], question: '', companyAccess: false },
      )
      .finally(() => {
        pendingState = null;
      });
  }
  pendingState.then(respond);
  return true;
});
chrome.runtime.onMessage.addListener((message, sender) => {
  if (message?.type !== 'nexus-camera-stats' || !sender.tab?.url?.startsWith('https://vc.feishu.cn/')) return;
  fetch('http://127.0.0.1:14682/camera-stats', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + self.NEXUS_CAMERA_TOKEN, 'Content-Type': 'application/json' },
    credentials: 'omit',
    body: JSON.stringify(message.stats || {}),
    signal: AbortSignal.timeout(2500),
  }).catch(() => {});
});
