export const CALENDAR_DISCOVERY_WINDOW_MS = 20_000;

export function calendarDiscoveryPending(status) {
  return !status || status === 'not_linked' || status === 'calendar_unavailable';
}

const meetingNumber = (url) => {
  try {
    const u = new URL(url);
    return /(?:^|\.)(?:feishu\.cn|larksuite\.com)$/.test(u.hostname)
      ? u.pathname.match(/^\/j\/(\d{9,12})\/?$/)?.[1]
      : null;
  } catch {
    return null;
  }
};

// Metadata uses the caller's verified Nexus-only meeting relay identity.
// Calendar candidates are never sent to the agent until +meeting binds them to
// this exact occurrence. Equal titles or a reused room URL are insufficient.
export async function collectMeetingContext({ meetingId, meetingNo, cli, clock = Date.now }) {
  const data = await cli(['vc', 'meeting', 'get', '--meeting-id', meetingId, '--with-participants', '--as', 'user']);
  let meeting = data.meeting;
  const acquiredAt = clock();
  if (meeting?.id !== meetingId || meeting.meeting_no !== meetingNo || meeting.status !== 2)
    throw Error('Meeting context is not live');
  let calendar = { meetingId, status: 'not_linked' },
    participantNames = new Map();
  try {
    const at = clock(),
      start = new Date(at - 12 * 3600000).toISOString(),
      end = new Date(at + 12 * 3600000).toISOString();
    const agenda = await cli(['calendar', '+agenda', '--start', start, '--end', end, '--as', 'user']);
    const candidates = (Array.isArray(agenda) ? agenda : agenda.events || agenda.items || [])
      .filter((e) => meetingNumber(e.vchat?.meeting_url) === meetingNo)
      .slice(0, 10);
    const matches = [];
    for (const candidate of candidates) {
      const eventId = candidate.event_id || candidate.id;
      if (typeof eventId !== 'string') continue;
      const calendarId = candidate.calendar_id || 'primary';
      const links = await cli([
        'calendar',
        '+meeting',
        '--event-ids',
        eventId,
        '--calendar-id',
        calendarId,
        '--as',
        'user',
      ]);
      const rows = Array.isArray(links)
        ? links
        : links.event_id
          ? [links]
          : links.meetings || links.items || links.events || links.event_meetings || [];
      const linked = rows.find((r) => r.event_id === eventId && String(r.meeting_id) === meetingId);
      if (!linked) continue;
      const detail = await cli([
        'calendar',
        'events',
        'get',
        '--calendar-id',
        calendarId,
        '--event-id',
        eventId,
        '--as',
        'user',
      ]);
      const event = detail.event || detail;
      matches.push({
        meetingId,
        status: 'matched',
        eventId,
        calendarId,
        summary: event.summary,
        description: event.description,
        meetingNote: linked.meeting_note,
        attachments: event.attachments,
      });
    }
    if (matches.length === 1) {
      calendar = matches[0];
      const { calendarId } = calendar;
      try {
        let cursor;
        for (let page = 0; page < 5; page++) {
          const attendees = await cli([
            'calendar',
            'event.attendees',
            'list',
            '--calendar-id',
            calendarId,
            '--event-id',
            calendar.eventId,
            '--user-id-type',
            'open_id',
            '--page-size',
            '100',
            ...(cursor ? ['--page-token', cursor] : []),
            '--as',
            'user',
          ]);
          for (const p of attendees.items || [])
            if (p.type === 'user' && p.user_id && p.display_name) participantNames.set(p.user_id, p.display_name);
          if (!attendees.has_more || !attendees.page_token || attendees.page_token === cursor) break;
          cursor = attendees.page_token;
        }
      } catch {
        /* Missing optional names must not discard the matched documents. */
      }
    } else if (matches.length > 1) calendar = { meetingId, status: 'ambiguous_calendar_binding' };
  } catch (error) {
    let details;
    try {
      details = JSON.parse(error.stderr)?.error;
    } catch {}
    calendar = {
      meetingId,
      status: details?.missing_scopes?.length ? 'calendar_scope_missing' : 'calendar_unavailable',
    };
  }
  if (clock() - acquiredAt > 5000) {
    meeting = (await cli(['vc', 'meeting', 'get', '--meeting-id', meetingId, '--with-participants', '--as', 'user']))
      .meeting;
    if (meeting?.id !== meetingId || meeting.meeting_no !== meetingNo || meeting.status !== 2)
      throw Error('Meeting ended during context preparation');
  }
  // Calendar invitations only supply names for people actually in the roster.
  // An invited person is never promoted to a present meeting participant.
  meeting = {
    ...meeting,
    participants: meeting.participants?.map((p) => ({
      ...p,
      ...(participantNames.has(p.id) ? { name: participantNames.get(p.id) } : {}),
    })),
    host_user: {
      ...meeting.host_user,
      ...(participantNames.has(meeting.host_user?.id) ? { name: participantNames.get(meeting.host_user.id) } : {}),
    },
  };
  return { meetingId, meetingNo, meeting, calendar, observedAt: clock() };
}

export async function collectSharedHistory({ meetingId, cli, onBatch }) {
  const data = await cli(['vc', 'meeting', 'get', '--meeting-id', meetingId, '--as', 'user']);
  if (data.meeting?.id !== meetingId || data.meeting.status !== 2)
    return { status: 'partial', code: 'HISTORY_MEETING_UNVERIFIED' };
  const startTime = String(data.meeting.start_time ?? '');
  if (!/^\d{10}$/.test(startTime)) return { status: 'partial', code: 'HISTORY_START_INVALID' };

  const cursors = new Set();
  let cursor;
  for (let page = 0; page < 10; page++) {
    const params = {
      meeting_id: meetingId,
      page_size: 100,
      user_id_type: 'open_id',
      ...(cursor ? { page_token: cursor } : { start_time: startTime }),
    };
    const result = await cli([
      'api',
      'GET',
      '/open-apis/vc/v1/bots/events',
      '--as',
      'user',
      '--params',
      JSON.stringify(params),
    ]);
    if (!Array.isArray(result?.events) || typeof result.has_more !== 'boolean')
      return { status: 'partial', code: 'HISTORY_PAGE_INVALID' };
    const events = result.events.filter((event) => {
      const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
      return ['magic_share_started', 'magic_share_ended', 'document_context_changed'].includes(
        payload?.activity_event_type,
      );
    });
    if (events.length) await onBatch({ meetingId, events, history: true });
    if (!result.has_more) return { status: 'complete', pages: page + 1 };
    if (typeof result.page_token !== 'string' || !result.page_token || cursors.has(result.page_token))
      return { status: 'partial', code: 'HISTORY_CURSOR_INVALID' };
    cursor = result.page_token;
    cursors.add(cursor);
  }
  return { status: 'partial', code: 'HISTORY_PAGE_LIMIT' };
}
