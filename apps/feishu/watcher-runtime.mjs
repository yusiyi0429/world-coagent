import { observedJoinReceipt } from './join-intent.mjs';
// Nexus auto-join watcher (runs on the Mac that holds Nexus's own Feishu authorization).
// - Every 5 minutes: read Nexus's calendar; schedule a join for each meeting with a Feishu video link.
// - At start time: tell the cloud Nexus which meeting to join (its browser extension does the clicking).
// - While in a meeting (only then, every 15 s): bind the meeting id, keep caption/roster relays alive,
//   and wrap up when the meeting ends.
// Usage: node tools/nexus-autojoin.mjs
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createNexusMeetingCli } from '@nexus/meeting/meeting-identity.mjs';
import { RelayTransport, relayDiagnostic } from '@nexus/meeting/relay-transport.mjs';

const SCAN_MS = Number(process.env.NEXUS_SCAN_MS) || 5 * 60_000;
const ACTIVE_POLL_MS = 15_000;
const JOIN_LEAD_MS = Number(process.env.NEXUS_JOIN_LEAD_MS) || 0; // join right at start time
const JOIN_RETRY_MS = 90_000;
const CALENDAR_JOIN_WINDOW_MS = 5 * 60_000; // calendar only brings Nexus in around the start; later, a direct message does
const MESSAGE_POLL_MS = Number(process.env.NEXUS_MESSAGE_POLL_MS) || 20_000;
const NEXUS_OPEN_ID = 'ou_00000000000000000000000000000001';
// Leaving only on a confirmed end (user 10-28: Nexus left mid-meeting after one active-meeting read without it,
// right after five failed reads). The meeting must be missing from EXIT_MISSES reads in a row (~45 s), and then
// the meeting itself is read: ended → leave; Nexus no longer in it (removed by the host) → wrap up; still running
// with Nexus in it → stay. If that read keeps failing, Nexus leaves only after EXIT_GIVEUP_MS of absence.
const EXIT_MISSES = 3,
  EXIT_GIVEUP_MS = 5 * 60_000;
export function exitVerdict(meeting, self = NEXUS_OPEN_ID) {
  if (!meeting || typeof meeting.status !== 'number') return 'unknown';
  if (meeting.status !== 2) return 'ended';
  const me = (meeting.participants || []).find((p) => p.id === self);
  return !me || me.status === 4 ? 'removed' : 'still_on';
}
export function exitStep(state, { listed, now, misses = EXIT_MISSES }) {
  if (listed) return { missing: 0, since: null, confirm: false };
  const missing = (state.missing || 0) + 1,
    since = state.since ?? now;
  return { missing, since, confirm: missing >= misses };
}
const log = (type, extra = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), type, ...extra }));
const cli = createNexusMeetingCli();
const transport = new RelayTransport({
  paths: ['/join', '/leave', '/meeting-id'],
  onEvent: (e) => {
    if (e.type !== 'relay.connecting') log('control.' + e.type, { reason: e.reason });
  },
});
const relayScript = (name) =>
  process.env.NEXUS_RELAY_DIR
    ? process.env.NEXUS_RELAY_DIR + '/' + name
    : fileURLToPath(new URL('../../packages/meeting/src/' + name, import.meta.url));

export function meetingFromEvent(event) {
  const url = event?.vchat?.meeting_url || '';
  const no = (url.match(/vc\.feishu\.cn\/j\/(\d{9,12})/) || [])[1];
  const start = Date.parse(event?.start_time?.datetime || ''),
    end = Date.parse(event?.end_time?.datetime || '');
  if (!no || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (event.self_rsvp_status === 'decline') return null;
  return { no, start, end, title: String(event.summary || '').slice(0, 120), eventId: event.event_id };
}

const scheduled = new Map(); // meetingNo -> {timer, meeting}
let current = null,
  pollTimer = null,
  closing = false;

async function scan() {
  const now = Date.now();
  let events;
  try {
    events = await cli([
      'calendar',
      '+agenda',
      '--as',
      'user',
      '--start',
      new Date(now - 3 * 3600_000).toISOString(),
      '--end',
      new Date(now + 12 * 3600_000).toISOString(),
    ]);
  } catch (error) {
    log('scan.failed', { code: error.code });
    return;
  }
  const meetings = (Array.isArray(events) ? events : []).map(meetingFromEvent).filter((m) => m && m.end > now);
  const seen = new Set();
  for (const m of meetings) {
    seen.add(m.no);
    const prev = scheduled.get(m.no);
    if (prev && prev.meeting.start === m.start) continue;
    if (prev) clearTimeout(prev.timer);
    // Already running for a while: Nexus is either in it or was deliberately removed. Don't pull it in.
    if (now - m.start > CALENDAR_JOIN_WINDOW_MS && !prev) {
      scheduled.set(m.no, { timer: null, meeting: m });
      log('meeting.skipped_in_progress', { no: m.no, title: m.title });
      continue;
    }
    const delay = Math.max(0, m.start - JOIN_LEAD_MS - now);
    const timer = setTimeout(() => join(m).catch((e) => log('join.failed', { no: m.no, message: e.message })), delay);
    scheduled.set(m.no, { timer, meeting: m });
    log('meeting.scheduled', { no: m.no, title: m.title, startsInMin: Math.round(delay / 60000) });
  }
  for (const [no, s] of scheduled)
    if (!seen.has(no) && current?.no !== no) {
      clearTimeout(s.timer);
      scheduled.delete(no);
      log('meeting.unscheduled', { no });
    }
}

// A meeting link sent to Nexus in a direct message (or a group message that @Nexus) means "join now".
export function meetingsFromMessages(data, { since = 0, self = NEXUS_OPEN_ID } = {}) {
  const found = [],
    seenIds = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const id = node.message_id || node.messageId;
    if (id && !seenIds.has(id)) {
      const senderId = node.sender?.id || node.sender?.open_id || node.sender_id || '';
      const senderType =
        node.sender?.id_type === 'app_id'
          ? 'bot'
          : node.sender?.sender_type || node.sender_type || node.sender?.type || 'user';
      // Search returns "2026-10-17 12:49" (minute precision) in lark-cli's local time zone, which is this
      // process's zone too (Beijing on the Mac, UTC in the cloud container); other APIs return epoch seconds/ms.
      const raw = String(node.create_time ?? node.createTime ?? '');
      const created = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)
        ? Date.parse(raw.replace(' ', 'T') + (raw.length === 16 ? ':00' : ''))
        : Number(raw);
      const createdMs = created > 1e12 ? created : created * 1000;
      const text = JSON.stringify(node.body ?? node.content ?? node.text ?? node);
      const no = (text.match(/vc\.feishu\.cn\/j\/(\d{9,12})/) ||
        text.match(/会议\s*(?:ID|号)\s*[：:]\s*(\d{3}\s?\d{3}\s?\d{3,6})/) ||
        [])[1];
      if (no && senderId !== self && senderType !== 'bot' && createdMs >= since) {
        seenIds.add(id);
        found.push({ messageId: id, no: no.replace(/\s/g, ''), senderId, createdMs });
      }
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') visit(v);
  };
  visit(data);
  return found.sort((a, b) => a.createdMs - b.createdMs);
}

// "搜索或呼叫" inside a meeting rings Nexus without any message. While it rings (about 60 s), Feishu lists
// that meeting among Nexus's active meetings although Nexus is not in it. A meeting Nexus just left or was
// removed from can linger in that list for a moment, so it is ignored for RING_COOLDOWN_MS.
const RING_POLL_MS = 5_000,
  RING_COOLDOWN_MS = 30_000;
const recentlyLeft = new Map();
export function ringingMeetings(active, { current = null, recentlyLeft = new Map(), now = Date.now() } = {}) {
  return active.filter(
    (m) => !(current && current.no === m.no) && !(now - (recentlyLeft.get(m.no) || -Infinity) < RING_COOLDOWN_MS),
  );
}
async function pollRing() {
  // Busy (joining, or already in a meeting): a call from another meeting must not pull Nexus out of this one.
  if (closing || current) return;
  let active;
  try {
    active = await activeMeetings();
  } catch {
    return;
  }
  for (const m of ringingMeetings(active, { current, recentlyLeft })) {
    log('call.invite', { no: m.no });
    await join(
      { no: m.no, start: Date.now(), end: Date.now() + 3 * 3600_000, title: '会中呼叫入会' },
      { force: true },
    ).catch((e) => log('join.failed', { no: m.no, message: e.message }));
    break;
  }
}
const handledMessages = new Set();
let messageCursor = Date.now();
async function pollMessages() {
  const now = Date.now(),
    start = new Date(messageCursor - 120_000),
    end = new Date(now + 60_000);
  const iso = (d) => new Date(d.getTime() + 8 * 3600_000).toISOString().replace('Z', '+08:00').replace(/\.\d+/, '');
  const searches = [
    ['--chat-type', 'p2p'],
    ['--chat-type', 'group', '--is-at-me'],
  ];
  for (const extra of searches) {
    let data;
    try {
      data = await cli([
        'im',
        '+messages-search',
        '--as',
        'user',
        '--query',
        'vc.feishu.cn',
        '--start',
        iso(start),
        '--end',
        iso(end),
        '--no-reactions',
        ...extra,
      ]);
    } catch (error) {
      if (!pollMessages.warned) {
        pollMessages.warned = true;
        log('messages.unavailable', { code: error.code });
      }
      return;
    }
    pollMessages.warned = false;
    for (const m of meetingsFromMessages(data, { since: messageCursor - 120_000 })) {
      if (handledMessages.has(m.messageId)) continue;
      handledMessages.add(m.messageId);
      log('message.invite', { no: m.no, messageId: m.messageId });
      join(
        { no: m.no, start: now, end: now + 3 * 3600_000, title: '私聊邀请入会', eventId: 'message:' + m.messageId },
        { force: true },
      ).catch((e) => log('join.failed', { no: m.no, message: e.message }));
    }
  }
  messageCursor = now;
}

// "Invite" inside a Feishu meeting drops a video_chat card into the invitee's direct chat. The card's
// raw body carries meet_number; the listing API doesn't, so read the raw message for each new card.
export function meetingFromCard(raw) {
  try {
    const item = (raw.items || [raw])[0] || raw;
    const body = JSON.parse(item.body?.content || '{}');
    const no = String(body.meet_number || '').replace(/\D/g, '');
    return /^\d{9,12}$/.test(no)
      ? {
          no,
          topic: String(body.topic || '').slice(0, 120),
          senderType: item.sender?.sender_type,
          senderId: item.sender?.id,
        }
      : null;
  } catch {
    return null;
  }
}
async function pollCards() {
  const now = Date.now(),
    iso = (t) => new Date(t + 8 * 3600_000).toISOString().replace('Z', '+08:00').replace(/\.\d+/, '');
  let chats;
  try {
    chats =
      (await cli(['im', '+chat-list', '--as', 'user', '--types', 'p2p', '--sort', 'active_time', '--page-size', '6']))
        .chats || [];
  } catch (error) {
    if (!pollCards.warned) {
      pollCards.warned = true;
      log('cards.unavailable', { code: error.code });
    }
    return;
  }
  pollCards.warned = false;
  for (const chat of chats.filter((c) => c.p2p_target_type === 'user' && !c.external).slice(0, 3)) {
    let list;
    try {
      list = await cli([
        'im',
        '+chat-messages-list',
        '--as',
        'user',
        '--chat-id',
        chat.chat_id,
        '--start',
        iso(cardCursor - 120_000),
        '--end',
        iso(now + 60_000),
      ]);
    } catch {
      continue;
    }
    for (const m of (list.messages || []).filter(
      (m) => m.msg_type === 'video_chat' && !handledMessages.has(m.message_id),
    )) {
      handledMessages.add(m.message_id);
      if (m.sender?.id === NEXUS_OPEN_ID) continue;
      let card;
      try {
        card = meetingFromCard(await cli(['api', 'GET', '/open-apis/im/v1/messages/' + m.message_id, '--as', 'user']));
      } catch {
        continue;
      }
      if (!card || card.senderType !== 'user') continue;
      log('card.invite', { no: card.no, topic: card.topic, messageId: m.message_id });
      join(
        {
          no: card.no,
          start: now,
          end: now + 3 * 3600_000,
          title: card.topic || '会中邀请',
          eventId: 'card:' + m.message_id,
        },
        { force: true },
      ).catch((e) => log('join.failed', { no: card.no, message: e.message }));
    }
  }
  cardCursor = now;
}
let cardCursor = Date.now();

async function requestJoin(c, source) {
  const request = (c.joinRequest ?? 0) + 1;
  c.joinRequest = request;
  c.joinIntent = null;
  c.replacedMeetingId = null;
  const response = await transport.send('/join', { meetingNo: c.no, title: c.title, source });
  if (current !== c || c.joinRequest !== request) return false;
  c.joinIntent = response.body?.joinIntent ?? null;
  return Boolean(c.joinIntent);
}

async function join(m, { force = false } = {}) {
  if (closing || Date.now() >= m.end) return;
  if (current?.no === m.no) {
    // A direct message is an explicit request: re-issue the join even if this meeting is already the target
    // (Nexus may have been removed by the host).
    if (!force) return;
    current.requestedAt = Date.now();
    current.forcedAt = Date.now();
    current.id = null;
    await requestJoin(current, 'message');
    log('join.requested', { no: m.no, source: 'message' });
    poll();
    return;
  }
  if (current) await finish('switching');
  current = { ...m, id: null, requestedAt: Date.now(), forcedAt: force ? Date.now() : 0, relays: new Map() };
  await requestJoin(current, 'calendar');
  log('join.requested', { no: m.no, title: m.title });
  poll();
}

async function activeMeetings() {
  const data = await cli(['vc', '+meeting-list-active', '--as', 'user']);
  return (data.meetings || []).map((x) => ({
    id: String(x.meeting_id ?? x.id),
    no: String(x.meeting_no ?? x.meeting_number),
  }));
}

function startRelay(name) {
  const c = current;
  if (!c || c.relays.get(name)?.exitCode === null) return;
  const child = spawn(process.execPath, [relayScript(name), c.id, c.no], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) {
    const reader = createInterface({ input: stream });
    reader.on('line', (line) => {
      try {
        const data = relayDiagnostic(JSON.parse(line));
        if (data.type) log('relay.' + name.replace('.mjs', ''), data);
      } catch {
        /* Raw output is never safe to persist. */
      }
    });
    child.once('exit', () => reader.close());
  }
  child.on('exit', (code) => {
    log('relay.exited', { name, code });
  });
  c.relays.set(name, child);
}

async function poll() {
  clearTimeout(pollTimer);
  const c = current;
  if (!c || closing) return;
  try {
    const intent = c.joinIntent;
    const meetings = await activeMeetings();
    if (current !== c || c.joinIntent !== intent) return;
    let active = meetings.find((x) => x.no === c.no && (!c.id || x.id === c.id));
    let receipt = !c.id ? observedJoinReceipt({ meetings, meetingNo: c.no, joinIntent: intent }) : null;
    const boundId = c.id;
    if (
      boundId &&
      intent &&
      !c.replacedMeetingId &&
      meetings.some((meeting) => meeting.no === c.no && meeting.id !== boundId)
    ) {
      const details = await cli(['vc', 'meeting', 'get', '--as', 'user', '--meeting-id', boundId]);
      if (current !== c || c.joinIntent !== intent || c.id !== boundId) return;
      if (String(details?.meeting?.id ?? details?.meeting?.meeting_id) === boundId && details.meeting.status === 3) {
        const confirmed = await activeMeetings();
        if (current !== c || c.joinIntent !== intent || c.id !== boundId) return;
        receipt = observedJoinReceipt({
          meetings: confirmed,
          meetingNo: c.no,
          joinIntent: intent,
          endedMeetingId: boundId,
        });
        if (receipt) active = confirmed.find((meeting) => meeting.no === c.no && meeting.id === receipt.meetingId);
      }
    }
    if (receipt) {
      await transport.send('/meeting-id', receipt);
      if (current !== c || c.joinIntent !== intent) return;
      if (c.relayMeetingId !== receipt.meetingId) {
        for (const child of c.relays.values()) if (child.exitCode === null) child.kill('SIGTERM');
        c.relays.clear();
        c.relayMeetingId = receipt.meetingId;
        c.exit = null;
      }
      c.id = receipt.meetingId;
      if (receipt.replacesMeetingId) c.replacedMeetingId = receipt.replacesMeetingId;
      log('meeting.joined', { no: c.no, id: c.id, afterSec: Math.round((Date.now() - c.requestedAt) / 1000) });
    }
    if (active && c.id) {
      for (const name of ['roster-relay.mjs', 'native-relay.mjs'])
        if (!c.relays.has(name) || c.relays.get(name).exitCode !== null) startRelay(name);
    }
    if (c.id) {
      const step = exitStep(c.exit || {}, { listed: Boolean(active), now: Date.now() });
      c.exit = step;
      if (!active) log('meeting.not_listed', { no: c.no, missing: step.missing });
      if (step.confirm) {
        let verdict = 'unknown';
        try {
          verdict = exitVerdict(
            (await cli(['vc', 'meeting', 'get', '--as', 'user', '--meeting-id', c.id, '--with-participants']))?.meeting,
          );
        } catch {}
        if (current !== c || c.joinIntent !== intent) return;
        if (verdict === 'ended') {
          await finish('meeting_over');
          return;
        }
        if (verdict === 'removed') {
          await finish('removed');
          return;
        }
        if (verdict === 'unknown' && Date.now() - step.since >= EXIT_GIVEUP_MS) {
          await finish('meeting_over_unconfirmed');
          return;
        }
        log('meeting.exit_held', { no: c.no, verdict, missing: step.missing });
      }
    }
    if ((!active || !c.joinIntent) && !c.id) {
      if (Date.now() >= c.end) {
        log('join.gave_up', { no: c.no });
        await finish('not_joined_before_end');
        return;
      }
      // Retry only shortly after the calendar start or a direct-message request, never forever.
      const retryAllowed = Date.now() - Math.max(c.start, c.forcedAt || 0) < CALENDAR_JOIN_WINDOW_MS;
      if (!retryAllowed) {
        log('join.window_closed', { no: c.no });
        await finish('join_window_closed');
        return;
      }
      if (Date.now() - c.requestedAt > JOIN_RETRY_MS) {
        c.requestedAt = Date.now();
        await requestJoin(c, 'calendar_retry');
        log('join.retried', { no: c.no });
      }
    }
  } catch (error) {
    log('poll.failed', { code: error.code, message: String(error.message).slice(0, 120) });
  }
  pollTimer = setTimeout(poll, ACTIVE_POLL_MS);
}

async function finish(reason) {
  const c = current;
  if (!c) return;
  current = null;
  clearTimeout(pollTimer);
  for (const child of c.relays.values()) if (child.exitCode === null) child.kill('SIGTERM');
  // Stopping the watcher must never pull Nexus out of a meeting.
  if (reason !== 'watcher_stopped' && c.joinIntent) {
    try {
      await transport.send('/leave', { meetingNo: c.no, joinIntent: c.joinIntent });
    } catch {}
  }
  scheduled.delete(c.no);
  recentlyLeft.set(c.no, Date.now());
  log('meeting.finished', { no: c.no, reason });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await cli.verify();
  log('watcher.started', { scanMinutes: SCAN_MS / 60000, messagePollSeconds: MESSAGE_POLL_MS / 1000 });
  await scan();
  // Restarted while Nexus is already in a meeting: adopt it (bind id, restart relays) instead of ignoring it.
  // Right after a container restart (deploy), Feishu still lists Nexus for about a minute but its browser has
  // left: rejoin that meeting instead of waiting for someone to invite it again. Removal by the host is
  // still respected, because a removed Nexus is no longer listed as active.
  const freshContainer = Date.now() / 1000 - Number(process.env.NEXUS_CONTAINER_STARTED_AT || 0) < 300;
  try {
    const active = (await activeMeetings())[0];
    if (active && !current) {
      if (freshContainer) {
        log('meeting.rejoin_after_restart', { no: active.no });
        await join(
          { no: active.no, start: Date.now(), end: Date.now() + 3 * 3600_000, title: '重启后回到会议' },
          { force: true },
        );
      } else {
        log('meeting.adopted', { no: active.no });
        await join(
          { no: active.no, start: Date.now(), end: Date.now() + 3 * 3600_000, title: '已在会中' },
          { force: true },
        );
      }
    }
  } catch {}
  const scanTimer = setInterval(() => scan().catch(() => {}), SCAN_MS);
  const messageTimer = setInterval(() => {
    pollMessages().catch(() => {});
    pollCards().catch(() => {});
  }, MESSAGE_POLL_MS);
  const ringTimer = setInterval(() => {
    pollRing().catch(() => {});
  }, RING_POLL_MS);
  const stop = async () => {
    closing = true;
    clearInterval(scanTimer);
    clearInterval(messageTimer);
    clearInterval(ringTimer);
    for (const s of scheduled.values()) clearTimeout(s.timer);
    await finish('watcher_stopped');
    transport.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
