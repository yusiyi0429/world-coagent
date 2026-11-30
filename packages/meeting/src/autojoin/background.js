importScripts('config.js');
// Only tells the page which meeting number Nexus should be in; carries no meeting content.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'nexus-join-target' || !sender.tab?.url?.startsWith('https://vc.feishu.cn/')) return;
  fetch('http://127.0.0.1:14682/join-target', {
    headers: { Authorization: 'Bearer ' + self.NEXUS_CAMERA_TOKEN },
    credentials: 'omit',
    signal: AbortSignal.timeout(2500),
  })
    .then((r) => {
      if (!r.ok) throw Error('unavailable');
      return r.json();
    })
    .then((target) => {
      // Background tabs are throttled; bring the meeting tab forward while a join is pending.
      if (target?.action === 'join' && !message.inMeeting && sender.tab?.id != null && !sender.tab.active)
        chrome.tabs.update(sender.tab.id, { active: true }).catch(() => {});
      respond(target);
    })
    .catch(() => respond(null));
  return true;
});
