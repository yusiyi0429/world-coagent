import { documentBriefs } from '../packages/knowledge/src/standing-brief.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingMaterials } from '../packages/knowledge/src/meeting-materials.mjs';
import { MeetingDocumentReader, documentReference } from '../packages/knowledge/src/meeting-documents.mjs';
import { collectMeetingContext, collectSharedHistory } from '../packages/feishu/src/meeting-context-collector.mjs';
import { requestsExternalKnowledge, useMeetingDocuments } from '../packages/knowledge/src/source-policy.mjs';
const id = '7700000000000000104',
  no = '100000010';
const next = () => new Promise((r) => setImmediate(r));
const snapshot = (now, extra = {}) => ({
  meetingId: id,
  meetingNo: no,
  observedAt: now,
  meeting: { id, meeting_no: no, topic: '交付评审', status: 2, participants: [{ id: 'human', status: 2 }] },
  ...extra,
});
const event = (kind, body, eventId = kind) => ({
  event_id: eventId,
  payload: { meeting: { id, meeting_no: no }, activity_event_type: kind, ...body },
});
function fixture() {
  let now = 100000,
    allowed = true,
    version = '7';
  const calls = [];
  const reader = {
    read: async (ref) => {
      calls.push(ref);
      return {
        objectId: ref.token,
        version,
        title: ref.title || '本场报告',
        text: '接口周五交付。',
        contentDigest: 'public-fixture',
      };
    },
    validate: async (ref, source) => source.documentVersion === version,
  };
  const materials = new MeetingMaterials({
    meetingId: id,
    meetingNo: no,
    reader,
    allowed: () => allowed,
    clock: () => now,
  });
  return {
    materials,
    calls,
    reader,
    at: (value) => (now = value),
    allow: (value) => (allowed = value),
    version: (value) => (version = value),
  };
}
test('pre-read is on by default, exact links only, no link crawl or broad library request', async () => {
  const s = fixture();
  s.materials.observe(
    snapshot(100000, {
      calendar: {
        meetingId: id,
        status: 'matched',
        description: '读 https://example.feishu.cn/docx/AttachedDoc1 ，无关 https://example.com/private',
      },
    }),
  );
  await next();
  assert.equal(s.materials.state().defaultPreRead, true);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].token, 'AttachedDoc1');
  const sources = s.materials.sources('哪天交付？');
  assert.equal(sources.length, 2);
  assert.match(sources[1].text, /周五/);
  assert.equal(requestsExternalKnowledge('这份报告里面说哪天交付？', { hasMeetingDocuments: true }), false);
  assert.equal(requestsExternalKnowledge('请查知识库里的其他报告。', { hasMeetingDocuments: true }), true);
  assert.equal(requestsExternalKnowledge('不要查知识库，按这份报告回答。', { hasMeetingDocuments: true }), false);
  assert.equal(useMeetingDocuments('只读本体，不看会议文档。'), false);
  assert.equal(useMeetingDocuments('结合这份报告回答。'), true);
  assert.equal(
    s.materials.sources('只读本体', { documents: false }).some((s) => s.origin === 'feishu_meeting_document'),
    false,
  );
});
test('wrong instance or stale snapshots never fetch, and a reused room number does not match', async () => {
  const s = fixture();
  assert.throws(() => s.materials.observe({ ...snapshot(100000), meetingId: 'other' }));
  assert.throws(() => s.materials.observe(snapshot(1000)));
  assert.throws(() =>
    s.materials.observe(
      snapshot(100000, {
        calendar: { meetingId: 'other', status: 'matched', description: 'https://example.feishu.cn/docx/OtherDoc1' },
      }),
    ),
  );
  assert.equal(s.calls.length, 0);
  assert.equal(s.materials.metadata, null);
});
test('only explicit document sharing adds a document; chats and quoted links are context, not a crawl', async () => {
  const s = fixture();
  s.materials.observe(snapshot(100000));
  s.materials.ingest({
    meetingId: id,
    events: [
      event('chat_received', {
        chat_received_items: [{ content: '看看 https://example.feishu.cn/docx/ChatDoc1', message_type: 1 }],
      }),
      event('magic_share_started', {
        magic_share_started_items: [
          { share_id: 'share-a', share_doc: { url: 'https://example.feishu.cn/wiki/SharedDoc1', title: '本场共享' } },
        ],
      }),
    ],
  });
  await next();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].token, 'SharedDoc1');
  assert.equal(s.materials.state().chatCount, 1);
  const bad = event('magic_share_started', { magic_share_started_items: [] });
  bad.payload.meeting.id = 'other';
  assert.throws(() => s.materials.ingest({ meetingId: id, events: [bad] }));
});
test('new meeting chat becomes next-turn context without invalidating an accepted context snapshot', async () => {
  const s = fixture();
  s.materials.observe(snapshot(100000));
  const sources = s.materials.sources('刚才说什么？');
  s.materials.ingest({
    meetingId: id,
    events: [event('chat_received', { chat_received_items: [{ content: '新的讨论', message_type: 1 }] })],
  });
  assert.equal(await s.materials.revalidate(sources), true);
  s.materials.reset();
  assert.equal(await s.materials.revalidate(sources), false);
  assert.equal(s.materials.state().chatCount, 0);
});
test('revoked audience and changed document versions reject cached content; reset reloads calendar documents', async () => {
  const s = fixture();
  s.materials.observe(
    snapshot(100000, {
      calendar: { meetingId: id, status: 'matched', description: 'https://example.feishu.cn/docx/AttachedDoc1' },
    }),
  );
  await next();
  const sources = s.materials.sources('交付');
  s.version('8');
  assert.equal(await s.materials.revalidate(sources), false);
  s.allow(false);
  assert.deepEqual(s.materials.sources('交付'), []);
  s.materials.reset();
  s.allow(true);
  s.materials.preload();
  await next();
  assert.ok(s.calls.length >= 2);
  assert.equal(s.materials.state().ready, 1);
  assert.equal(await s.materials.revalidate(sources), false);
});
test('pre-reading is bounded, unsupported attachments and failures stay visible instead of becoming facts', async () => {
  const s = fixture();
  s.reader.read = async () => {
    throw Object.assign(Error('Denied'), { code: 'MEETING_DOCUMENT_UNAVAILABLE' });
  };
  s.materials.observe(
    snapshot(100000, {
      calendar: {
        meetingId: id,
        status: 'matched',
        description: 'https://example.feishu.cn/docx/AttachedDoc1',
        attachments: [{ file_token: 'PdfFile1', name: '说明.pdf' }],
      },
    }),
  );
  await next();
  assert.equal(s.materials.state().unavailable.length, 2);
  assert.equal(s.materials.sources('说明').filter((x) => x.origin === 'feishu_meeting_document').length, 0);
});
test('the document reader uses the dedicated bot for exact wiki/docx reads and lightweight version checks', async () => {
  const calls = [];
  let revision = 3;
  const reader = new MeetingDocumentReader({
    run: async (args) => {
      calls.push(args);
      const data = args.includes('+node-get')
        ? { obj_type: 'docx', obj_token: 'TargetDoc1' }
        : args.includes('+fetch')
          ? { document: { document_id: 'TargetDoc1', content: '真实正文', revision_id: 3 } }
          : { document: { revision_id: revision } };
      return JSON.stringify({ ok: true, identity: 'bot', data });
    },
  });
  const ref = documentReference('https://example.feishu.cn/wiki/SharedDoc1'),
    body = await reader.read(ref);
  assert.equal(body.objectId, 'TargetDoc1');
  assert.equal(await reader.validate(ref, { documentId: body.objectId, documentVersion: body.version }), true);
  revision = 4;
  assert.equal(await reader.validate(ref, { documentId: body.objectId, documentVersion: body.version }), false);
  assert.ok(calls.every((a) => a[0] === '--profile' && a[1] === 'nexus-meeting-reader' && a.at(-1) === 'bot'));
  assert.ok(calls.every((a) => !a.includes('+search') && !a.includes('+node-list')));
  assert.equal(documentReference('https://example.feishu.cn.evil.test/docx/TargetDoc1'), null);
  assert.equal(documentReference('https://user:password@example.feishu.cn/docx/TargetDoc1'), null);
});
test('wrong identity, inaccessible bodies and non-docx wiki targets never return cached text', async () => {
  for (const response of [
    { ok: true, identity: 'user', data: { document: { content: 'private', revision_id: 1 } } },
    { ok: false, identity: 'bot' },
    { ok: true, identity: 'bot', data: { obj_type: 'sheet', obj_token: 'SheetDoc1' } },
  ]) {
    const reader = new MeetingDocumentReader({ run: async () => JSON.stringify(response) });
    await assert.rejects(reader.read({ kind: 'wiki', token: 'WikiDoc1' }));
  }
});
test('calendar discovery binds exact meeting ID and never forwards unrelated agenda contents', async () => {
  const calls = [];
  const cli = async (args) => {
    calls.push(args);
    if (args[0] === 'vc') return snapshot(100000).meeting ? { meeting: snapshot(100000).meeting } : null;
    if (args.includes('+agenda'))
      return {
        events: [
          { event_id: 'same-room', vchat: { meeting_url: 'https://vc.feishu.cn/j/' + no } },
          {
            event_id: 'unrelated',
            summary: '不能传给Nexus',
            vchat: { meeting_url: 'https://vc.feishu.cn/j/999999999' },
          },
        ],
      };
    if (args.includes('+meeting')) return { items: [{ event_id: 'same-room', meeting_id: 'other-occurrence' }] };
    throw Error('Must not read an unrelated event');
  };
  const result = await collectMeetingContext({ meetingId: id, meetingNo: no, cli, clock: () => 100000 });
  assert.equal(result.calendar.status, 'not_linked');
  assert.doesNotMatch(JSON.stringify(result), /不能传给Nexus/);
  assert.equal(calls.length, 3);
});
test('calendar agenda array binds only the current occurrence and loads its exact event details', async () => {
  const calls = [];
  const result = await collectMeetingContext({
    meetingId: id,
    meetingNo: no,
    clock: () => 100000,
    cli: async (args) => {
      calls.push(args);
      if (args[0] === 'vc') return { meeting: snapshot(100000).meeting };
      if (args.includes('+agenda'))
        return [
          { event_id: 'current-event', vchat: { meeting_url: 'https://vc.feishu.cn/j/' + no } },
          { event_id: 'unrelated', vchat: { meeting_url: 'https://vc.feishu.cn/j/999999999' } },
        ];
      if (args.includes('+meeting'))
        return [{ event_id: 'current-event', meeting_id: id, meeting_note: 'CurrentNote1' }];
      if (args.includes('get'))
        return {
          event: { summary: '交付评审', description: 'https://example.feishu.cn/docx/AttachedDoc1', attachments: [] },
        };
      throw Error('Unexpected lookup');
    },
  });
  assert.equal(result.calendar.status, 'matched');
  assert.equal(result.calendar.eventId, 'current-event');
  assert.equal(result.calendar.meetingNote, 'CurrentNote1');
  assert.match(result.calendar.description, /AttachedDoc1/);
  assert.equal(calls.filter((args) => args.includes('+meeting')).length, 1);
  assert.equal(calls.filter((args) => args[0] === 'calendar' && args.includes('get')).length, 1);
});
test('a missing calendar scope is reported without stopping other meeting context or switching identity', async () => {
  const result = await collectMeetingContext({
    meetingId: id,
    meetingNo: no,
    clock: () => 100000,
    cli: async (args) => {
      if (args[0] === 'vc') return { meeting: snapshot(100000).meeting };
      throw Object.assign(Error('scope'), {
        stderr: JSON.stringify({ error: { missing_scopes: ['calendar:calendar.event:read'] } }),
      });
    },
  });
  assert.equal(result.meeting.topic, '交付评审');
  assert.equal(result.calendar.status, 'calendar_scope_missing');
});
test('initial history fetch supplies only document-share events and never replays old speech or chat', async () => {
  const batches = [];
  await collectSharedHistory({
    meetingId: id,
    cli: async (args) =>
      args[0] === 'vc'
        ? { meeting: { id, status: 2, start_time: '1792120000' } }
        : {
            events: [
              event('transcript_received', {}),
              event('chat_received', {}),
              event('magic_share_started', { magic_share_started_items: [] }),
            ],
            has_more: false,
          },
    onBatch: (batch) => batches.push(batch),
  });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].events.length, 1);
  assert.equal(batches[0].history, true);
});
test('a late read from before reset cannot overwrite or duplicate the new read', async () => {
  const s = fixture(),
    resolvers = [];
  s.reader.read = () => new Promise((resolve) => resolvers.push(resolve));
  s.materials.observe(
    snapshot(100000, {
      calendar: { meetingId: id, status: 'matched', description: 'https://example.feishu.cn/docx/AttachedDoc1' },
    }),
  );
  s.materials.reset();
  s.materials.preload();
  assert.equal(resolvers.length, 2);
  const value = (text) => ({ objectId: 'AttachedDoc1', version: '1', title: '本场报告', text, contentDigest: text });
  resolvers[0](value('旧正文'));
  await next();
  assert.equal(resolvers.length, 2);
  assert.equal(s.materials.state().ready, 0);
  resolvers[1](value('新正文'));
  await next();
  assert.equal(s.materials.state().ready, 1);
  assert.match(s.materials.sources('报告')[1].text, /新正文/);
});

test('calendar names enrich actual roster only, including host and later attendee pages', async () => {
  const result = await collectMeetingContext({
    meetingId: id,
    meetingNo: no,
    clock: () => 100000,
    cli: async (args) => {
      if (args[0] === 'vc') return { meeting: { ...snapshot(100000).meeting, host_user: { id: 'human' } } };
      if (args.includes('+agenda'))
        return [{ event_id: 'current', vchat: { meeting_url: 'https://vc.feishu.cn/j/' + no } }];
      if (args.includes('+meeting')) return { meetings: [{ event_id: 'current', meeting_id: id }] };
      if (args[1] === 'events') return { event: { summary: '本场' } };
      if (args[1] === 'event.attendees')
        return args.includes('--page-token')
          ? { items: [{ type: 'user', user_id: 'human', display_name: '林知远' }], has_more: false }
          : {
              items: [{ type: 'user', user_id: 'absent', display_name: '未参会的人' }],
              has_more: true,
              page_token: 'next',
            };
      throw Error('Unexpected lookup');
    },
  });
  assert.equal(result.meeting.participants.length, 1);
  assert.equal(result.meeting.participants[0].name, '林知远');
  assert.equal(result.meeting.host_user.name, '林知远');
  assert.doesNotMatch(JSON.stringify(result), /未参会的人/);
});

test('roster refresh retains a verified host name only for the same host ID', () => {
  const s = fixture();
  s.materials.observe(
    snapshot(100000, { meeting: { ...snapshot(100000).meeting, host_user: { id: 'human', name: '林知远' } } }),
  );
  s.materials.observe(snapshot(100000, { meeting: { ...snapshot(100000).meeting, host_user: { id: 'human' } } }));
  assert.equal(s.materials.metadata.host.name, '林知远');
  s.materials.observe(snapshot(100000, { meeting: { ...snapshot(100000).meeting, host_user: { id: 'new-host' } } }));
  assert.equal(s.materials.metadata.host.name, '');
});

test('first briefing waits for explicitly linked attachments and retains their extracted content', async () => {
  const s = fixture();
  let finish;
  const read = new Promise((resolve) => {
    finish = resolve;
  });
  s.reader.read = async (ref) =>
    ref.kind === 'file'
      ? read
      : { objectId: ref.token, version: '3', title: '在线文档', text: '这是在线文档内容', contentDigest: 'online' };
  s.materials.observe(
    snapshot(100000, {
      calendar: {
        meetingId: id,
        status: 'matched',
        calendarId: 'calendar-fixture',
        eventId: 'event-fixture',
        meetingNote: 'OnlineDoc1',
        attachments: [{ file_token: 'WordFile1', file_size: 42, name: '交付材料.docx' }],
      },
    }),
  );
  assert.equal(s.materials.readyForFirstBriefing(), false);
  finish({
    objectId: 'WordFile1',
    version: 'digest',
    title: '交付材料.docx',
    text: '附件独有事实：周五冻结接口。',
    contentDigest: 'digest',
  });
  await next();
  assert.equal(s.materials.readyForFirstBriefing(), true);
  assert.match(s.materials.briefingDocuments().find((d) => d.title === '交付材料.docx').text, /周五冻结接口/);
  assert.match(
    documentBriefs(s.materials.briefingDocuments(), { focus: '接口冻结' }).find((d) => d.title === '交付材料.docx')
      .text,
    /周五冻结接口/,
  );
  assert.match(s.materials.sources('接口').find((d) => d.documentId === 'WordFile1').text, /周五冻结接口/);
  s.materials.observe(
    snapshot(100000, {
      calendar: {
        meetingId: id,
        status: 'matched',
        calendarId: 'calendar-fixture',
        eventId: 'event-fixture',
        meetingNote: 'OnlineDoc1',
        attachments: [],
      },
    }),
  );
  assert.equal(
    s.materials.briefingDocuments().some((d) => d.title === '交付材料.docx'),
    false,
  );
});

test('first briefing gives a delayed calendar association a chance to supply its attachment', async () => {
  const s = fixture();
  s.materials.observe(snapshot(100000, { calendar: { meetingId: id, status: 'not_linked' } }));
  assert.equal(s.materials.readyForFirstBriefing(), false);
  s.at(105000);
  s.materials.observe(snapshot(105000, { calendar: { meetingId: id, status: 'calendar_unavailable' } }));
  assert.equal(s.materials.readyForFirstBriefing(), false);
  s.at(110000);
  s.materials.observe(
    snapshot(110000, {
      calendar: {
        meetingId: id,
        status: 'matched',
        calendarId: 'calendar-fixture',
        eventId: 'event-fixture',
        attachments: [{ file_token: 'WordFile1', file_size: 42, name: '交付材料.docx' }],
      },
    }),
  );
  assert.equal(s.materials.readyForFirstBriefing(), false);
  await next();
  assert.equal(s.materials.readyForFirstBriefing(), true);
  assert.match(s.materials.briefingDocuments()[0].text, /周五交付/);
});

test('first briefing is allowed after the initial calendar wait in a meeting without a calendar event', () => {
  const s = fixture();
  s.materials.observe(snapshot(100000, { calendar: { meetingId: id, status: 'not_linked' } }));
  s.at(120000);
  assert.equal(s.materials.readyForFirstBriefing(), true);
});

test('late explicit meeting attachments take precedence over older shared documents and description links', async () => {
  const s = fixture();
  s.materials.observe(snapshot(100000, { calendar: { meetingId: id, status: 'not_linked' } }));
  s.materials.ingest({
    meetingId: id,
    events: [
      event('magic_share_started', {
        magic_share_started_items: Array.from({ length: 6 }, (_, i) => ({
          share_id: 'share-' + i,
          share_doc: { url: 'https://example.feishu.cn/docx/SharedDoc' + i },
        })),
      }),
    ],
  });
  await next();
  assert.equal(s.materials.state().ready, 6);
  s.at(105000);
  s.materials.observe(
    snapshot(105000, {
      calendar: {
        meetingId: id,
        status: 'matched',
        calendarId: 'calendar',
        eventId: 'event',
        meetingNote: 'LinkedNote',
        description: Array.from({ length: 8 }, (_, i) => 'https://example.feishu.cn/docx/DescriptionDoc' + i).join(' '),
        attachments: [{ file_token: 'OfficialAttachment', file_size: 100, name: '正式附件.docx' }],
      },
    }),
  );
  assert.equal(s.materials.readyForFirstBriefing(), false);
  await next();
  assert.equal(s.materials.readyForFirstBriefing(), true);
  assert.equal(s.materials.state().ready, 6);
  assert.deepEqual(
    s.materials
      .briefingDocuments()
      .map((item) => item.documentId)
      .sort(),
    ['DescriptionDoc0', 'DescriptionDoc1', 'DescriptionDoc2', 'DescriptionDoc3', 'LinkedNote', 'OfficialAttachment'],
  );
  assert.ok(
    documentBriefs(s.materials.briefingDocuments()).some(
      (item) => item.title === '正式附件.docx' && item.status === 'ready',
    ),
  );
});

test('shared history reports an explicit outcome instead of treating missing pages as complete', async () => {
  const outcomes = [];
  for (const page of [
    { events: [], has_more: false },
    { has_more: false },
    { events: [], has_more: true, page_token: 'loop' },
  ]) {
    const result = await collectSharedHistory({
      meetingId: id,
      cli: async (args) => (args[0] === 'vc' ? { meeting: { id, status: 2, start_time: '1792120000' } } : page),
      onBatch: () => assert.fail('no document events'),
    });
    outcomes.push(result?.status);
  }
  assert.deepEqual(outcomes, ['complete', 'partial', 'partial']);
});
