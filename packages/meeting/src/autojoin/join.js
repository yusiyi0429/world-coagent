// Runs in Nexus's own dedicated browser. Joins exactly the meeting number the
// local Nexus process asks for, and leaves when released. Meeting content can't steer it.
(() => {
  const visible = (e) => Boolean(e && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
  const buttons = () =>
    [...document.querySelectorAll('button,[role="button"]')].filter(
      (b) => visible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true',
    );
  const byText = (re) =>
    buttons().find((b) => re.test((b.innerText || b.textContent || '').replace(/\s+/g, ' ').trim()));
  const byIcon = (icon) => buttons().find((b) => b.querySelector('svg[data-icon="' + icon + '"]'));
  const status = (value) => {
    document.documentElement.dataset.nexusAutojoin = value;
  };
  const currentMeeting = () => {
    const m = location.pathname.match(/^\/w\/meeting\/(\d{9,12})(?:\/|$)/);
    return m && byIcon('CallEndFilled') ? m[1] : null;
  };
  const setValue = (input, value) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  let nextActionAt = 0,
    joinAttempts = 0,
    endSeen = null;
  // When the end page appeared. Noted on every tick, whatever is being asked (10-28: it was only noted once a join
  // came, so a re-invitation after Nexus left looked older than the end page and was ignored). An end page this
  // document opened on counts from when the page loaded.
  const loadPath = location.pathname,
    noteEnd = () => {
      const ended = location.pathname.match(/^\/w\/end\/(\d{9,12})/);
      if (!ended) {
        endSeen = null;
        return null;
      }
      if (endSeen?.path !== location.pathname)
        endSeen = {
          path: location.pathname,
          at: location.pathname === loadPath && !endSeen ? Math.round(performance.timeOrigin) : Date.now(),
        };
      return ended;
    };
  const act = (ms, label) => {
    nextActionAt = Date.now() + ms;
    status(label);
  };
  async function tick() {
    let target = null;
    try {
      target = await chrome.runtime.sendMessage({ type: 'nexus-join-target', inMeeting: Boolean(currentMeeting()) });
    } catch {}
    const current = currentMeeting(),
      ended = noteEnd();
    if (Date.now() < nextActionAt) return;
    if (target?.action === 'leave') {
      // The hang-up button opens a menu ("Leave meeting" / "End meeting for all"); always choose leave.
      const confirm = byText(/^(leave( the)? meeting|leave|离开会议|离开)$/i);
      if (confirm) {
        confirm.click();
        act(3000, 'left');
        return;
      }
      if (current === target.meetingNo) {
        byIcon('CallEndFilled')?.click();
        act(2500, 'leaving');
        return;
      }
      status('left');
      return;
    }
    if (target?.action !== 'join') {
      status(current ? 'in_meeting_unmanaged' : 'idle');
      return;
    }
    const want = target.meetingNo;
    // Removed by the host, or the meeting ended: Feishu shows /w/end/<no>. Respect it and do not
    // rejoin this assignment; only a new join request (new "since") brings Nexus back.
    // A join request older than this end page is the one that ended; a newer one is a fresh invitation.
    if (ended && ended[1] === want && Number(target.since || 0) < endSeen.at) {
      status('ended_or_removed:' + want);
      return;
    }
    if (current === want) {
      joinAttempts = 0;
      status('in_meeting:' + want);
      return;
    }
    if (current && current !== want) {
      const c = byText(/^(leave( the)? meeting|leave|离开会议|离开)$/i);
      if (c) {
        c.click();
        act(3000, 'left_other');
      } else {
        byIcon('CallEndFilled')?.click();
        act(2500, 'leaving_other');
      }
      return;
    }
    // On an end page (left / removed / ended) with a newer request: go straight to the join form.
    if (ended) {
      location.href = 'https://vc.feishu.cn/w/';
      act(6000, 'navigate_from_end');
      return;
    }
    // Join form: "Please enter the meeting ID". Only the real meeting-number field on the /w/ join page.
    const onJoinPage = /^\/w\/?$/.test(location.pathname);
    const input = onJoinPage
      ? [...document.querySelectorAll('input')].find(
          (i) =>
            visible(i) &&
            (/^ID$|会议号|会议 ?ID|meeting ID/i.test(i.placeholder || '') ||
              /enter the meeting ID|输入会议号|请输入会议 ?ID/i.test(i.closest('div')?.parentElement?.innerText || '')),
        )
      : null;
    if (input) {
      if (input.value.replace(/\D/g, '') !== want) {
        setValue(input, want);
        act(800, 'typed:' + want);
        return;
      }
      const join = byText(/^(Join|加入|加入会议)$/);
      if (join) {
        join.click();
        joinAttempts++;
        act(6000, 'join_clicked:' + want);
        return;
      }
      act(1000, 'waiting_join_button');
      return;
    }
    // Pre-join preview page, if Feishu shows one.
    const enter = byText(/^(Join|Join meeting|Join now|加入会议|立即加入|加入)$/);
    if (enter && /\/w\/meeting\//.test(location.pathname)) {
      enter.click();
      act(6000, 'preview_join:' + want);
      return;
    }
    // Landing page: open the join form.
    const open = byText(/^(Join a meeting|加入会议)$/);
    if (open) {
      open.click();
      act(4000, 'open_join_form');
      return;
    }
    // Anything else (ended meeting, another page): go to the join form.
    if (joinAttempts > 5) {
      joinAttempts = 0;
      act(30000, 'join_backoff');
      return;
    }
    location.href = 'https://vc.feishu.cn/w/';
    act(6000, 'navigate_join_form');
  }
  setInterval(() => {
    tick().catch(() => {});
  }, 2000);
})();
