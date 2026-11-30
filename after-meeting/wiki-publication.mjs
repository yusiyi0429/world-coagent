import { digest, executeEffectOnce, effectDiagnostics } from './queue.mjs';
import { validateSources, validateStatements } from './contracts.mjs';
const fail = (code) => Object.assign(Error(code), { code });
const xml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
const plain = (s) =>
  String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .normalize('NFC')
    .replace(/\s+/gu, '');
const defaultTarget = 'https://example.feishu.cn/wiki/ExampleWikiNodeToken0000001';
export function resolveWikiTarget(target = defaultTarget) {
  const root = typeof target === 'object' && target !== null;
  if (
    root &&
    (Object.keys(target).sort().join(',') !== 'anchor,mode,spaceId' ||
      target.mode !== 'space_root' ||
      !/^\d{15,22}$/u.test(target.spaceId || ''))
  )
    throw fail('WIKI_ROOT_TARGET_INVALID');
  let url;
  try {
    url = new URL(root ? target.anchor : target);
  } catch {
    throw fail('WIKI_TARGET_INVALID');
  }
  if (
    url.origin !== 'https://example.feishu.cn' ||
    !/^\/wiki\/[A-Za-z0-9]+$/u.test(url.pathname) ||
    url.username ||
    url.password
  )
    throw fail('WIKI_TARGET_INVALID');
  const token = url.pathname.split('/').at(-1);
  return root
    ? {
        target: url.origin + url.pathname,
        targetMode: 'space_root',
        spaceId: target.spaceId,
        anchorNodeToken: token,
        parentNodeToken: '',
      }
    : { target: url.origin + url.pathname, parentNodeToken: token };
}
export const wikiDestinationKey = (meetingId, destination) =>
  digest(
    destination.targetMode === 'space_root'
      ? ['meeting-wiki-space-root', meetingId, destination.spaceId]
      : ['meeting-wiki', meetingId, new URL(destination.target).pathname],
  );
const sections = [
  ['decision', '会议决定'],
  ['fact', '讨论事实'],
  ['proposal', '建议与责任安排'],
  ['rejection', '否定与撤回'],
  ['correction', '更正'],
  ['open_question', '未决问题'],
];
export function makeWikiPublication({
  meeting,
  statements,
  sources,
  sourceRevision,
  operatorId,
  target = defaultTarget,
}) {
  const url = new URL(target);
  if (url.origin !== 'https://example.feishu.cn' || !/^\/wiki\/[A-Za-z0-9]+$/u.test(url.pathname))
    throw fail('WIKI_TARGET_INVALID');
  if (!/^\d{15,22}$/u.test(meeting?.id || '') || ![3, 'ended'].includes(meeting.status))
    throw fail('MEETING_NOT_ENDED');
  if (!sourceRevision || !sources?.length || sources.some((s) => s.meetingId !== meeting.id || !s.id || !s.version))
    throw fail('PUBLICATION_SOURCE_INVALID');
  const records = statements?.accepted || [];
  if (!records.length) throw fail('NO_VERIFIED_MINUTES');
  if (validateSources(sources, meeting.id)) throw fail('PUBLICATION_SOURCE_INVALID');
  const checked = validateStatements({ items: records }, sources, {
    participants: meeting.participants,
    meetingStart: meeting.startedAt,
    meetingEnd: meeting.endedAt,
  });
  if (
    checked.accepted.length !== records.length ||
    checked.accepted.some((s, i) => s.text !== records[i].text || digest(s.evidence) !== digest(records[i].evidence))
  )
    throw fail('MINUTES_EVIDENCE_INVALID');
  if (!Array.isArray(meeting.participants) || !meeting.participants.some((p) => p.attended === true && !p.agent))
    throw fail('MEETING_ATTENDEES_UNAVAILABLE');
  if (
    !Number.isFinite(Date.parse(meeting.startedAt)) ||
    !Number.isFinite(Date.parse(meeting.endedAt)) ||
    Date.parse(meeting.startedAt) > Date.parse(meeting.endedAt)
  )
    throw fail('MEETING_TIME_INVALID');
  const participants = meeting.participants,
    recipients = [],
    unresolved = [];
  for (const p of participants.filter((p) => p.attended === true && !p.agent && p.id !== operatorId)) {
    if (p.idType !== 'open_id' || !/^ou_[a-zA-Z0-9_]+$/u.test(p.id || '') || p.room === true) {
      unresolved.push(p.id || 'unresolved');
      continue;
    }
    if (!recipients.includes(p.id)) recipients.push(p.id);
  }
  const date = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(meeting.startedAt)),
    title = date + ' ' + String(meeting.title || '会议') + ' 会议纪要';
  const paragraphs = [
    '会议纪要草稿（未经参会人审阅确认）；建议、决定和待确认事项分别列示。',
    '会议时间：' + meeting.startedAt + ' 至 ' + meeting.endedAt,
  ];
  let body = paragraphs.map((s) => '<p>' + xml(s) + '</p>').join('');
  for (const [kind, label] of sections) {
    const items = records.filter((s) => s.kind === kind);
    if (!items.length) continue;
    body += '<h1 seq="auto">' + label + '</h1>';
    for (const item of items) {
      if (
        !item.evidence?.length ||
        item.evidence.some(
          (e) => !e.quote || !e.sourceId || !sources.some((s) => s.id === e.sourceId && s.version === e.sourceVersion),
        )
      )
        throw fail('MINUTES_EVIDENCE_INVALID');
      body += '<p>' + xml(item.text) + '</p>';
      for (const e of item.evidence)
        body += '<p>' + xml('原话｜' + e.speakerId + '｜' + e.at + '：' + e.quote) + '</p>';
    }
  }
  if (statements.review?.length)
    body +=
      '<h1 seq="auto">待核对</h1><p>' +
      xml('另有' + statements.review.length + '项仍需核对来源、身份或表述，不列为已确认结论。') +
      '</p>';
  body += '<h1 seq="auto">来源</h1>';
  for (const source of sources) {
    body += '<p>' + xml((source.title || source.id) + '；来源版本：' + source.version) + '</p>';
    if (source.url) {
      const u = new URL(source.url);
      if (u.protocol !== 'https:' || !/(^|\.)feishu\.cn$/u.test(u.hostname)) throw fail('SOURCE_LINK_INVALID');
      body += '<p><a href="' + xml(source.url) + '">查看原始会议记录</a></p>';
    }
  }
  const fullXml = '<title>' + xml(title) + '</title>' + body;
  return {
    key: digest(['meeting-wiki', meeting.id, url.pathname]),
    meetingId: meeting.id,
    parentNodeToken: url.pathname.split('/').at(-1),
    target: url.origin + url.pathname,
    title,
    sourceRevision,
    sourceFingerprint: digest(
      sources.map((s) => ({ id: s.id, version: s.version, hash: s.hash || digest(s.turns || []) })),
    ),
    body,
    fullXml,
    recipients,
    unresolved,
    operatorId,
    externalWrites: false,
  };
}
export function createWikiPublicationAdapter({ cli }) {
  const call = async (args, options) => {
    const result = await cli([...args, '--as', 'user', '--format', 'json'], options);
    if (result?.ok !== true || result.identity !== 'user')
      throw Object.assign(fail('WIKI_CLI_FAILED'), { missingScopes: result?.error?.missing_scopes || [] });
    return result.data;
  };
  return {
    withSignal(signal) {
      return createWikiPublicationAdapter({ cli: (args, options) => cli(args, { ...options, signal }) });
    },
    async inspect(parent) {
      return call(['wiki', '+node-get', '--node-token', parent]);
    },
    async create(plan) {
      const destination =
        plan.targetMode === 'space_root' ? ['--space-id', plan.spaceId] : ['--parent-node-token', plan.parentNodeToken];
      const d = await call(['wiki', '+node-create', ...destination, '--obj-type', 'docx', '--title', plan.title]);
      if (!d?.node_token || !d.obj_token || d.obj_type !== 'docx') throw fail('WIKI_CREATE_RECEIPT_INVALID');
      return {
        remoteId: d.node_token,
        nodeToken: d.node_token,
        docId: d.obj_token,
        url: 'https://example.feishu.cn/wiki/' + d.node_token,
      };
    },
    async verifyNode(receipt, plan) {
      const d = await call(['wiki', '+node-get', '--node-token', receipt.nodeToken]);
      return (
        d.obj_token === receipt.docId &&
        d.parent_node_token === plan.parentNodeToken &&
        d.title === plan.title &&
        (plan.targetMode !== 'space_root' || (d.space_id === plan.spaceId && d.obj_type === 'docx'))
      );
    },
    async read(receipt) {
      const d = await call(['docs', '+fetch', '--doc', receipt.docId, '--detail', 'full']);
      if (!d.document?.content) throw fail('DOCUMENT_READBACK_EMPTY');
      return d.document;
    },
    async append(receipt, plan) {
      const existing = await this.read(receipt);
      if (this.matches(existing, plan)) return { remoteId: receipt.docId };
      if (plain(existing.content) !== plain(plan.title)) throw fail('DOCUMENT_HAS_OTHER_CONTENT');
      const d = await call(
        ['docs', '+update', '--doc', receipt.docId, '--command', 'append', '--doc-format', 'xml', '--content', '-'],
        { input: plan.body },
      );
      if (d.result !== 'success' || d.warnings?.length) throw fail('DOCUMENT_WRITE_NOT_COMPLETE');
      return { remoteId: receipt.docId, revisionId: d.document?.revision_id ?? null };
    },
    matches(document, plan) {
      return plain(document.content).includes(plain(plan.body));
    },
    async members(receipt) {
      const d = await call([
        'drive',
        '+member-list',
        '--token',
        receipt.nodeToken,
        '--type',
        'wiki',
        '--perm-type',
        'single_page',
      ]);
      if (!Array.isArray(d.items) || d.has_more === true) throw fail('MEMBER_READBACK_INCOMPLETE');
      return d.items;
    },
    async grant(receipt, id) {
      await call([
        'drive',
        '+member-add',
        '--token',
        receipt.nodeToken,
        '--type',
        'wiki',
        '--perm-type',
        'single_page',
        '--member-id',
        id,
        '--member-type',
        'openid',
        '--perm',
        'view',
        '--need-notification=false',
        '--yes',
      ]);
      return { remoteId: receipt.nodeToken + ':' + id };
    },
  };
}
const readable = (members, id) =>
  members.some(
    (m) => m.member_type === 'openid' && m.member_id === id && ['view', 'edit', 'full_access'].includes(m.perm),
  );
async function effect(queue, key, request, perform, verify, reconciliationReceipt = null) {
  const hash = digest(request),
    existing = queue.effect(key);
  if (existing && existing.request_hash !== hash) throw fail('PUBLICATION_PLAN_CHANGED');
  if (existing?.state === 'verified')
    return (await verify(existing.receipt))
      ? { status: 'verified', receipt: existing.receipt }
      : { status: 'needs_reconciliation', key };
  if (existing?.receipt?.remoteId) {
    if (await verify(existing.receipt)) {
      queue.settleEffect(key, hash, 'verified', existing.receipt);
      return { status: 'verified', receipt: existing.receipt };
    }
    return { status: 'needs_reconciliation', key };
  }
  if (existing && reconciliationReceipt && (await verify(reconciliationReceipt))) {
    queue.settleEffect(key, hash, 'verified', reconciliationReceipt);
    return { status: 'verified', receipt: reconciliationReceipt };
  }
  return executeEffectOnce(queue, {
    key,
    request,
    enabled: true,
    perform,
    readBack: async (receipt) => ({ verified: await verify(receipt), remoteId: receipt.remoteId, requestHash: hash }),
  });
}
// Explicit opt-in only. Content and ACL have separate durable receipts; a failed
// ACL never recreates the document. A changed source is reviewed, not overwritten.
export async function publishWikiMinutes(queue, adapter, plan, { enabled = false, signal } = {}) {
  if (!enabled)
    return {
      status: 'dry_run',
      key: plan.key,
      recipients: plan.recipients,
      unresolved: plan.unresolved,
      externalWrites: false,
    };
  if (signal && adapter.withSignal) adapter = adapter.withSignal(signal);
  try {
    signal?.throwIfAborted();
    const root = plan.targetMode === 'space_root',
      anchor = root ? plan.anchorNodeToken : plan.parentNodeToken;
    if (root && (!/^\d{15,22}$/u.test(plan.spaceId || '') || plan.parentNodeToken !== '' || !anchor))
      throw fail('WIKI_ROOT_TARGET_INVALID');
    const parent = await adapter.inspect(anchor);
    signal?.throwIfAborted();
    if (parent.node_token !== anchor || !parent.space_id || (root && parent.space_id !== plan.spaceId))
      throw fail('WIKI_PARENT_MISMATCH');
    const create = await effect(
      queue,
      plan.key + ':create',
      {
        parent: plan.parentNodeToken,
        ...(root ? { spaceId: plan.spaceId, targetMode: 'space_root' } : {}),
        title: plan.title,
        meetingId: plan.meetingId,
        sourceRevision: plan.sourceRevision,
        sourceFingerprint: plan.sourceFingerprint,
      },
      () => adapter.create(plan),
      (receipt) => adapter.verifyNode(receipt, plan),
    );
    signal?.throwIfAborted();
    if (create.status !== 'verified')
      return { status: 'needs_reconciliation', phase: 'create', key: plan.key, ...effectDiagnostics(create) };
    const receipt = create.receipt;
    const bodyHash = digest(plan.body),
      written = await effect(
        queue,
        plan.key + ':content',
        { docId: receipt.docId, bodyHash },
        () => adapter.append(receipt, plan),
        async () => adapter.matches(await adapter.read(receipt), plan),
        { remoteId: receipt.docId },
      );
    signal?.throwIfAborted();
    if (written.status !== 'verified')
      return { status: 'needs_reconciliation', phase: 'content', ...receipt, ...effectDiagnostics(written) };
    let members = await adapter.members(receipt);
    const pending = [],
      failures = [];
    for (const id of plan.recipients) {
      signal?.throwIfAborted();
      if (readable(members, id)) continue;
      const granted = await effect(
        queue,
        plan.key + ':grant:' + id,
        { nodeToken: receipt.nodeToken, id, perm: 'view', permType: 'single_page' },
        () => adapter.grant(receipt, id),
        async () => readable(await adapter.members(receipt), id),
        { remoteId: receipt.nodeToken + ':' + id },
      );
      if (granted.status !== 'verified') {
        pending.push(id);
        failures.push({ memberId: id, ...effectDiagnostics(granted) });
      }
    }
    members = await adapter.members(receipt);
    for (const id of plan.recipients) if (!readable(members, id) && !pending.includes(id)) pending.push(id);
    signal?.throwIfAborted();
    return {
      status: pending.length || plan.unresolved.length ? 'partially_published' : 'published',
      ...receipt,
      contentVerified: true,
      pendingMembers: pending,
      unresolvedMembers: plan.unresolved,
      externalWrites: true,
      ...(failures.length ? { failures, ...effectDiagnostics(failures[0]) } : {}),
    };
  } catch (error) {
    return {
      status: 'blocked',
      ...effectDiagnostics(error),
      code: signal?.aborted
        ? 'CANCELLED'
        : /^[A-Z0-9_]{1,100}$/u.test(error?.code || '')
          ? error.code
          : 'WIKI_PUBLICATION_FAILED',
      key: plan.key,
    };
  }
}
