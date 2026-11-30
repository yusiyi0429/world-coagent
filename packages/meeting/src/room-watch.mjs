export const captionSpeech =
  '我能听到大家，但还没收到飞书转录，目前先用语音识别。需要飞书转录的话，请检查 AI 总结是否开启。';

export function createRoomWatch({
  say,
  read,
  wasReminded = () => false,
  log = () => {},
  captionMs = 120000,
  speechGapMs = 30000,
  retryMs = 30000,
} = {}) {
  const reminded = new Set();
  let meetingId = null;
  let boundAt = 0;
  let lastCaptionAt = 0;
  let lastSpeechAt = -Infinity;
  let speechStartedAt = Infinity;
  let delivery = null;
  let retryAt = 0;

  function latest(entries, sources, now) {
    return entries.reduce((last, { payload }) => {
      // 按发言时间判断新鲜度，避免迟到的旧转录被误判为刚刚恢复。
      const end = payload?.endMs;
      return sources.includes(payload?.source) && payload.final && end >= boundAt && end <= now
        ? Math.max(last, end)
        : last;
    }, -Infinity);
  }

  function due({ now, inMeeting, meetingId: id, entries = [] }) {
    if (!inMeeting || id !== meetingId || reminded.has(id)) return false;
    const native = latest(entries, ['feishu_native', 'aligned_dual'], now);
    const speech = latest(entries, ['volc_live'], now);
    return (
      speech - lastSpeechAt <= speechGapMs &&
      now - Math.max(lastSpeechAt, speech) <= speechGapMs &&
      now - Math.max(speechStartedAt, lastCaptionAt, native) >= captionMs
    );
  }

  return function check(input) {
    const { now, inMeeting, meetingId: id, entries = [], busy = false } = input;
    const activeId = inMeeting ? id : null;
    if (activeId !== meetingId) {
      delivery?.cancel?.();
      delivery = null;
      meetingId = activeId;
      boundAt = lastCaptionAt = now;
      lastSpeechAt = -Infinity;
      speechStartedAt = Infinity;
      retryAt = 0;
      if (activeId && wasReminded(activeId)) reminded.add(activeId);
    }
    if (!activeId || reminded.has(activeId)) return;

    lastCaptionAt = Math.max(lastCaptionAt, latest(entries, ['feishu_native', 'aligned_dual'], now));
    const speech = latest(entries, ['volc_live'], now);
    if (speech > lastSpeechAt) {
      if (speech - lastSpeechAt > speechGapMs) speechStartedAt = speech;
      lastSpeechAt = speech;
    }
    // 只有可识别的人声才能启动计时。参会人数和输入为空都无法证明有故障。
    if (!due(input)) {
      delivery?.cancel?.();
      delivery = null;
      return;
    }
    if (delivery?.state === 'cancelled' || delivery?.state === 'failed') {
      delivery = null;
      retryAt = now + retryMs;
    }
    if (busy || delivery || now < retryAt) return;

    delivery = say(captionSpeech, {
      valid: () => meetingId === id && due(read?.() ?? input),
      onStart: () => {
        if (reminded.has(id)) return;
        reminded.add(id);
        log('room.captions_reminded', { meetingId: id, outcome: 'first_audio' });
      },
    });
    if (!delivery) retryAt = now + retryMs;
  };
}
