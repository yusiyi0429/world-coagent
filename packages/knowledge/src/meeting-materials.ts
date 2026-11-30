import { createHash } from 'node:crypto';
import { type DocumentRef, documentReference, type MeetingDocumentReader } from './meeting-documents.ts';
import { attachmentFormat } from './meeting-attachment-text.ts';
import { CALENDAR_DISCOVERY_WINDOW_MS, calendarDiscoveryPending } from './calendar-discovery.ts';
import type { Source } from './types.ts';

type FeishuUser = { id?: string; name?: string; user_name?: string };
type FeishuParticipant = {
  id?: string;
  name?: string;
  user_name?: string;
  status?: number;
  is_host?: boolean;
  is_cohost?: boolean;
  is_external?: boolean;
  first_join_time?: string;
  final_leave_time?: string;
};
export type FeishuMeeting = {
  id?: string;
  meeting_no?: string;
  topic?: string;
  start_time?: string;
  status?: number;
  host_user?: FeishuUser;
  participants?: FeishuParticipant[];
};
export type CalendarMatch = {
  meetingId: string;
  summary?: string;
  description?: string;
  status?: string;
  eventId?: string;
  calendarId?: string;
  meetingNote?: string;
  attachments?: { file_token: string; name?: string; file_size?: number }[];
};
type ContextPayload = {
  meeting?: { id?: string; meeting_no?: string };
  activity_event_type?: string;
  magic_share_started_items?: { share_id?: string; share_doc?: { url?: string; title?: string } }[];
  magic_share_ended_items?: { share_id?: string }[];
  chat_received_items?: { message_type?: number; content?: unknown; sender?: FeishuUser; operator?: FeishuUser }[];
  document_context_changed_items?: {
    share_id?: string;
    section_location?: { parent_titles?: string[]; title?: string };
  }[];
  transcript_received_items?: { speaker?: FeishuUser }[];
};
export type ContextEvent = { event_id?: string; event_time?: string; payload: string | ContextPayload };

type Participant = {
  id: string;
  name: string;
  status: number | undefined;
  host: boolean;
  cohost: boolean;
  external: boolean | undefined;
  joinedAt: string | undefined;
  leftAt: string | undefined;
};
type MeetingMetadata = {
  topic: string;
  startTime: string | undefined;
  status: number | undefined;
  host: { id: string; name: string };
  participantCount: number;
  participants: Participant[];
};
type Calendar = { summary: string; description: string; status: string; eventId: string };
type DocumentStatus = 'pending' | 'loading' | 'ready' | 'unsupported' | 'unavailable';
export type MeetingDocumentSource = Source & { title: string | undefined; text: string; coverageNote: string };
type MaterialDocument = {
  ref: DocumentRef;
  associations: Set<string>;
  status: DocumentStatus;
  source: MeetingDocumentSource | null;
  loadingToken?: symbol | null;
  checkedAt?: number;
  verifiedAt?: number;
  retryAt?: number;
  error?: string | null;
};
type Share = { ref: DocumentRef; active: boolean; section?: string };
type ChatLine = { text: string; at: string | undefined; actor: string; self?: true };
type MaterialsReader = Pick<MeetingDocumentReader, 'read' | 'validate'>;
type MaterialsOptions = {
  meetingId?: string;
  meetingNo?: string;
  reader: MaterialsReader;
  allowed?: () => boolean;
  clock?: () => number;
  onEvent?: (event: { type: string }) => void;
  maxDocuments?: number;
  selfId?: string;
};
const FIRST_BRIEF_ATTACHMENT_WAIT_MS = 20_000;
const ATTACHMENT_ACCESS_CACHE_MS = 30_000;
const readable = (ref: DocumentRef) =>
  ['docx', 'wiki'].includes(ref.kind) ||
  (ref.kind === 'file' && Boolean(ref.calendarId && ref.eventId && attachmentFormat(ref.title)));
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const text = (value: unknown, max = 200) => String(value ?? '').slice(0, max);
const words = (value: unknown) => {
  const s = String(value).toLowerCase();
  return new Set([
    ...(s.match(/[a-z0-9]{2,}/g) || []),
    ...[...s.matchAll(/(?=([\u3400-\u9fff]{2}))/g)].map((m) => m[1]),
  ]);
};
export class MeetingMaterials {
  meetingId: string | undefined;
  meetingNo: string | undefined;
  reader: MaterialsReader;
  allowed: () => boolean;
  clock: () => number;
  onEvent: (event: { type: string }) => void;
  maxDocuments: number;
  selfId: string;
  epoch: number;
  documents: Map<string, MaterialDocument>;
  shares: Map<string | undefined, Share>;
  chat: ChatLine[];
  seen: Set<string>;
  failures: string[];
  controller: AbortController;
  running: number;
  observedAt: number;
  firstObservedAt: number | null;
  calendarMatchedAt: number | null;
  metadata: MeetingMetadata | null;
  calendar: Calendar | null;

  constructor({
    meetingId,
    meetingNo,
    reader,
    allowed = () => false,
    clock = Date.now,
    onEvent = () => {},
    maxDocuments = 6,
    selfId = '',
  }: MaterialsOptions) {
    this.meetingId = meetingId;
    this.meetingNo = meetingNo;
    this.reader = reader;
    this.allowed = allowed;
    this.clock = clock;
    this.onEvent = onEvent;
    this.maxDocuments = maxDocuments;
    this.selfId = selfId;
    this.epoch = 0;
    this.documents = new Map();
    this.shares = new Map();
    this.chat = [];
    this.seen = new Set();
    this.failures = [];
    this.controller = new AbortController();
    this.running = 0;
    this.observedAt = 0;
    this.firstObservedAt = null;
    this.calendarMatchedAt = null;
    this.metadata = null;
    this.calendar = null;
  }
  check(meetingId: string | undefined, meetingNo = this.meetingNo) {
    if (!this.meetingId || meetingId !== this.meetingId || meetingNo !== this.meetingNo)
      throw Error('Cross-meeting context rejected');
  }
  reset() {
    this.controller.abort();
    this.controller = new AbortController();
    this.epoch++;
    this.chat = [];
    this.seen.clear();
    this.shares.clear();
    this.failures = [];
    // Keep explicit calendar attachments; discard prior shared/chat history.
    for (const [key, doc] of this.documents) {
      if (!doc.associations.has('calendar')) this.documents.delete(key);
      else {
        doc.associations = new Set(['calendar']);
        doc.source = null;
        doc.loadingToken = null;
        doc.status = readable(doc.ref) ? 'pending' : 'unsupported';
      }
    }
  }
  observe({
    meetingId,
    meetingNo,
    observedAt,
    meeting,
    calendar,
  }: {
    meetingId: string;
    meetingNo: string;
    observedAt: number;
    meeting: FeishuMeeting;
    calendar?: CalendarMatch | null;
  }) {
    this.check(meetingId, meetingNo);
    if (
      !Number.isFinite(observedAt) ||
      Math.abs(this.clock() - observedAt) > 10000 ||
      meeting?.id !== meetingId ||
      meeting?.meeting_no !== meetingNo
    )
      throw Error('Invalid meeting context snapshot');
    if (calendar && calendar.meetingId !== meetingId) throw Error('Cross-meeting calendar rejected');
    const oldNames = new Map<string | undefined, string>(
      (this.metadata?.participants || []).map((p) => [p.id, p.name]),
    );
    this.observedAt = observedAt;
    this.firstObservedAt ??= this.clock();
    const hostName =
      meeting.host_user?.name || (this.metadata?.host?.id === meeting.host_user?.id ? this.metadata?.host?.name : '');
    this.metadata = {
      topic: text(meeting.topic),
      startTime: meeting.start_time,
      status: meeting.status,
      host: { id: text(meeting.host_user?.id, 100), name: text(hostName, 100) },
      participantCount: meeting.participants?.length || 0,
      participants: (meeting.participants || []).slice(0, 500).map((p) => ({
        id: text(p.id, 100),
        name: text(p.name || p.user_name || oldNames.get(p.id), 100),
        status: p.status,
        host: Boolean(p.is_host),
        cohost: Boolean(p.is_cohost),
        external: p.is_external,
        joinedAt: p.first_join_time,
        leftAt: p.final_leave_time,
      })),
    };
    if (meeting.status !== 2) {
      this.reset();
      this.documents.clear();
      this.calendar = null;
      this.firstObservedAt = null;
      this.calendarMatchedAt = null;
      return;
    }
    if (calendar) {
      this.calendar = {
        summary: text(calendar.summary),
        description: text(calendar.description, 6000),
        status: text(calendar.status || 'matched', 80),
        eventId: text(calendar.eventId, 160),
      };
      let refs: DocumentRef[] = [];
      if (calendar.status === 'matched') {
        this.calendarMatchedAt ??= this.clock();
        if (calendar.meetingNote && /^[A-Za-z0-9_-]{5,128}$/.test(calendar.meetingNote))
          refs.push({ kind: 'docx', token: calendar.meetingNote, title: '本场日程关联文档' });
        for (const attachment of (calendar.attachments || []).slice(0, 20))
          if (/^[A-Za-z0-9_-]{5,128}$/.test(attachment.file_token))
            refs.push({
              kind: 'file',
              token: attachment.file_token,
              title: text(attachment.name),
              size: attachment.file_size,
              calendarId: calendar.calendarId,
              eventId: calendar.eventId,
            });
        refs.push(
          ...[...String(calendar.description || '').matchAll(/https:\/\/[^\s<>"'\[\]()]+/g)]
            .map((match) => documentReference(match[0]))
            .filter((ref) => ref !== null),
        );
      }
      const unique = new Map<string, DocumentRef>();
      for (const ref of refs) {
        const key = ref.kind + ':' + ref.token;
        if (!unique.has(key)) unique.set(key, ref);
      }
      if (unique.size > this.maxDocuments && !this.failures.includes('document_limit'))
        this.failures.push('document_limit');
      const prioritized = [...unique.values()];
      refs = [...prioritized.filter(readable), ...prioritized.filter((ref) => !readable(ref))].slice(
        0,
        this.maxDocuments,
      );
      const keys = new Set(refs.map((ref) => ref.kind + ':' + ref.token));
      let removedReady = false;
      for (const [key, doc] of this.documents)
        if (doc.associations.has('calendar') && !keys.has(key)) {
          doc.associations.delete('calendar');
          if (!doc.associations.size) {
            removedReady ||= Boolean(doc.source);
            this.documents.delete(key);
          }
        }
      for (const ref of refs) {
        const key = ref.kind + ':' + ref.token;
        if (readable(ref) && !this.documents.has(key) && this.documents.size >= this.maxDocuments) {
          const optional = [...this.documents].find(([candidate]) => !keys.has(candidate));
          if (optional) {
            removedReady ||= Boolean(optional[1].source);
            this.documents.delete(optional[0]);
            if (!this.failures.includes('document_limit')) this.failures.push('document_limit');
          }
        }
        this.add(ref, 'calendar');
      }
      if (removedReady) this.onEvent({ type: 'meeting_material_removed' });
    }
    this.preload();
  }
  add(ref: DocumentRef, association: string) {
    const key = ref.kind + ':' + ref.token;
    if (this.documents.has(key)) {
      this.documents.get(key)?.associations.add(association);
      return;
    }
    if (this.documents.size >= this.maxDocuments) {
      if (!this.failures.includes('document_limit')) this.failures.push('document_limit');
      return;
    }
    this.documents.set(key, {
      ref,
      associations: new Set([association]),
      status: readable(ref) ? 'pending' : 'unsupported',
      source: null,
    });
  }
  ingest({ meetingId, events, history = false }: { meetingId: string; events: ContextEvent[]; history?: boolean }) {
    this.check(meetingId);
    if (!Array.isArray(events) || events.length > 100) throw Error('Invalid context events');
    const items = events.map((event) => ({
      event,
      p: (typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload) as ContextPayload,
    }));
    if (items.some(({ p }) => p?.meeting?.id !== meetingId || p.meeting.meeting_no !== this.meetingNo))
      throw Error('Cross-meeting context event');
    for (const { event, p } of items) {
      const signature = event.event_id || hash(event);
      if (this.seen.has(signature)) continue;
      this.seen.add(signature);
      if (this.seen.size > 5000) this.seen.delete(this.seen.values().next().value as string);
      if (p.activity_event_type === 'magic_share_started')
        for (const item of p.magic_share_started_items || []) {
          const ref = documentReference(item.share_doc?.url);
          if (!ref || !item.share_id) continue;
          ref.title = text(item.share_doc?.title);
          const old = this.shares.get(item.share_id);
          if (old && old.ref.token !== ref.token) {
            this.failures.push('share_identity_conflict');
            continue;
          }
          this.shares.set(item.share_id, { ref, active: true });
          this.add(ref, 'meeting_share');
        }
      if (p.activity_event_type === 'magic_share_ended')
        for (const item of p.magic_share_ended_items || []) {
          const share = this.shares.get(item.share_id);
          if (share) share.active = false;
        }
      if (!history && p.activity_event_type === 'chat_received')
        for (const item of p.chat_received_items || []) {
          if (item.message_type === 3 || typeof item.content !== 'string') continue;
          // Nexus's own messages are marked (10-27: it read its own advice back as the participants' discussion).
          const actor = text(item.sender?.user_name || item.operator?.user_name, 100),
            self =
              Boolean(this.selfId && (item.sender?.id || item.operator?.id) === this.selfId) || /^nexus$/i.test(actor);
          this.chat.push({
            text: text(item.content, 1000),
            at: event.event_time,
            actor: self ? 'Nexus（你自己发的，不是与会者的话）' : actor,
            ...(self ? { self: true } : {}),
          });
          this.chat = this.chat.slice(-30);
        }
      if (p.activity_event_type === 'document_context_changed')
        for (const item of p.document_context_changed_items || []) {
          const share = this.shares.get(item.share_id);
          if (!share?.active) continue;
          if (item.section_location)
            share.section = [...(item.section_location.parent_titles || []), item.section_location.title]
              .map((x) => text(x))
              .filter(Boolean)
              .join(' > ');
        }
      if (p.activity_event_type === 'transcript_received' && this.metadata)
        for (const item of p.transcript_received_items || []) {
          const person = this.metadata.participants.find((p) => p.id === item.speaker?.id);
          if (person && item.speaker?.user_name) person.name = text(item.speaker.user_name, 100);
        }
    }
    this.preload();
  }
  usable(): this is { metadata: MeetingMetadata } {
    return this.allowed() && this.metadata?.status === 2 && this.clock() - this.observedAt < 90000;
  }
  readyForFirstBriefing() {
    if (!this.usable()) return false;
    if (calendarDiscoveryPending(this.calendar?.status))
      return this.clock() - (this.firstObservedAt ?? 0) >= CALENDAR_DISCOVERY_WINDOW_MS;
    const pending = [...this.documents.values()].some(
      (doc) => doc.associations.has('calendar') && ['pending', 'loading'].includes(doc.status),
    );
    return !pending || this.clock() - (this.calendarMatchedAt ?? 0) >= FIRST_BRIEF_ATTACHMENT_WAIT_MS;
  }
  preload() {
    if (!this.usable()) return;
    for (const doc of this.documents.values()) {
      if (this.running >= 2) break;
      if (doc.status === 'ready' && doc.source && !doc.loadingToken && this.clock() - (doc.checkedAt || 0) >= 60000) {
        const epoch = this.epoch,
          signal = this.controller.signal,
          loadingToken = Symbol(),
          source = doc.source;
        doc.loadingToken = loadingToken;
        doc.checkedAt = this.clock();
        this.running++;
        void Promise.resolve()
          .then(() => this.reader.validate(doc.ref, source, { signal }))
          .then((valid) => {
            if (
              epoch !== this.epoch ||
              signal.aborted ||
              doc.loadingToken !== loadingToken ||
              !this.usable() ||
              !this.documents.has(doc.ref.kind + ':' + doc.ref.token)
            )
              return;
            if (!valid) {
              doc.source = null;
              doc.status = 'pending';
            } else doc.verifiedAt = this.clock();
          })
          .catch((error) => {
            if (epoch === this.epoch && !signal.aborted && doc.loadingToken === loadingToken) {
              doc.source = null;
              doc.status = 'unavailable';
              doc.error = error.code || 'MEETING_DOCUMENT_UNAVAILABLE';
              doc.retryAt = this.clock() + 30000;
            }
          })
          .finally(() => {
            this.running--;
            if (doc.loadingToken === loadingToken) doc.loadingToken = null;
            this.preload();
          });
        continue;
      }
      if (
        doc.status !== 'pending' &&
        !(doc.status === 'unavailable' && doc.retryAt !== undefined && this.clock() >= doc.retryAt)
      )
        continue;
      const epoch = this.epoch,
        signal = this.controller.signal,
        loadingToken = Symbol();
      doc.loadingToken = loadingToken;
      doc.status = 'loading';
      this.running++;
      void this.reader
        .read(doc.ref, { signal })
        .then((result) => {
          if (
            epoch !== this.epoch ||
            signal.aborted ||
            doc.loadingToken !== loadingToken ||
            !this.usable() ||
            ![...this.documents.values()].includes(doc)
          )
            return;
          doc.source = {
            id:
              'meeting-doc:' +
              this.meetingId +
              ':' +
              epoch +
              ':' +
              doc.ref.kind +
              ':' +
              doc.ref.token +
              ':' +
              result.objectId +
              '@' +
              result.version +
              ':' +
              String(result.contentDigest).slice(0, 16),
            origin: 'feishu_meeting_document',
            meetingInstanceId: this.meetingId,
            contextEpoch: epoch,
            documentId: result.objectId,
            documentVersion: result.version,
            title: result.title,
            text: result.text,
            contentDigest: result.contentDigest,
            classification: 'recorded_content',
            sourceUrls: doc.ref.url ? [doc.ref.url] : [],
            truncated: Boolean(result.truncated),
            retrievedAt: new Date(this.clock()).toISOString(),
            coverageNote:
              doc.ref.kind === 'file'
                ? '本场会邀附件的可提取文字，未读取图片、图表或扫描内容；附件内容不等于公司正式确认。'
                : result.truncated
                  ? '本场明确关联文档的正文节选，后续内容未提供。'
                  : '本场明确关联文档正文；文档内容不等于公司正式确认。',
          };
          doc.status = 'ready';
          doc.checkedAt = this.clock();
          doc.verifiedAt = this.clock();
          doc.error = null;
        })
        .catch((error) => {
          if (epoch === this.epoch && !signal.aborted && doc.loadingToken === loadingToken) {
            doc.status = error.code === 'MEETING_DOCUMENT_UNSUPPORTED' ? 'unsupported' : 'unavailable';
            doc.error = error.code || 'MEETING_DOCUMENT_UNAVAILABLE';
            doc.retryAt = this.clock() + 30000;
          }
        })
        .finally(() => {
          this.running--;
          if (doc.loadingToken === loadingToken) {
            doc.loadingToken = null;
            if (doc.status === 'loading') doc.status = 'pending';
          }
          this.preload();
        });
    }
  }
  // Preparation sees all already bounded bodies, without the per-answer 3-doc/6000-char cut.
  // Return copies; unavailable/loading documents never retain a previous summary.
  briefingDocuments() {
    if (!this.usable()) return [];
    return [...this.documents.values()].map((doc) =>
      doc.status === 'ready' && doc.source
        ? { ...doc.source, status: 'ready' }
        : {
            id: 'unread:' + doc.ref.kind + ':' + doc.ref.token,
            title: doc.ref.title || '会议关联文档',
            status: doc.status,
            text: '',
            reason: doc.error || doc.status,
          },
    );
  }
  sources(question: string, { documents = true } = {}): Source[] {
    if (!this.usable()) return [];
    const state = this.state(),
      metadata = {
        ...this.metadata,
        observedAt: this.observedAt,
        participants: this.metadata.participants.slice(0, 24),
        calendar: this.calendar ? { ...this.calendar, description: this.calendar.description.slice(0, 3000) } : null,
        chat: this.chat.slice(-8).map((c) => ({ ...c, text: c.text.slice(0, 300) })),
        shared: [...this.shares.values()]
          .filter((s) => s.active)
          .slice(0, 6)
          .map((s) => ({ title: s.ref.title, section: s.section })),
        coverage: { ...state, suppliedDocuments: documents ? Math.min(3, state.ready) : 0 },
      };
    const source = {
      id: 'meeting-context:' + this.meetingId + ':' + this.epoch + ':' + hash(metadata).slice(0, 20),
      origin: 'feishu_meeting_context',
      meetingInstanceId: this.meetingId,
      contextEpoch: this.epoch,
      title: '本场会议上下文',
      classification: 'meeting_context',
      text: JSON.stringify(metadata),
      coverageNote:
        '会议平台上下文快照；聊天是发言记录，不等于正式决定。chat 里 self 为 true 的是你自己发的，不算与会者的讨论，也不算你听到的内容。',
    };
    const query = words(question),
      score = (doc: MaterialDocument & { source: MeetingDocumentSource }) =>
        [...words(doc.source.title + ' ' + doc.source.text)].filter((w) => query.has(w)).length;
    const docs = documents
      ? [...this.documents.values()]
          .filter(
            (d): d is MaterialDocument & { source: MeetingDocumentSource } => Boolean(d.source) && d.status === 'ready',
          )
          .sort((a, b) => score(b) - score(a))
          .slice(0, 3)
          .map((d) => ({
            ...d.source,
            text: d.source.text.slice(0, 6000),
            coverageNote: d.source.coverageNote + (d.source.text.length > 6000 ? ' 本题仅提供前6000字。' : ''),
          }))
      : [];
    return [source, ...docs];
  }
  async revalidate(sources: Source[], { signal }: { signal?: AbortSignal } = {}) {
    if (!this.usable()) return false;
    for (const source of sources) {
      if (source.meetingInstanceId !== this.meetingId || source.contextEpoch !== this.epoch) return false;
      if (source.origin === 'feishu_meeting_context') continue; // new chat is next-turn context, not an interruption
      const doc = [...this.documents.values()].find((d) => d.source?.id === source.id);
      if (!doc) return false;
      if (
        doc.ref.kind === 'file' &&
        doc.verifiedAt !== undefined &&
        this.clock() - doc.verifiedAt < ATTACHMENT_ACCESS_CACHE_MS
      )
        continue;
      let valid: boolean;
      try {
        valid = await this.reader.validate(doc.ref, source, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        doc.source = null;
        doc.status = 'unavailable';
        doc.retryAt = this.clock() + 30000;
        throw error;
      }
      if (!valid) {
        doc.source = null;
        doc.status = 'pending';
        this.preload();
        return false;
      }
      doc.verifiedAt = this.clock();
    }
    return this.usable();
  }
  state() {
    return {
      defaultPreRead: true,
      scope: 'explicit_current_meeting_only',
      meetingInstanceId: this.meetingId,
      documentCount: this.documents.size,
      ready: [...this.documents.values()].filter((d) => d.status === 'ready').length,
      pending: [...this.documents.values()].filter((d) => ['pending', 'loading'].includes(d.status)).length,
      unavailable: [...this.documents.values()]
        .filter((d) => ['unavailable', 'unsupported'].includes(d.status))
        .map((d) => ({ title: d.ref.title || '会议关联文档', reason: d.error || d.status })),
      calendarStatus: this.calendar?.status || 'not_received',
      chatCount: this.chat.length,
      coverageGaps: [...new Set(this.failures)],
      epoch: this.epoch,
    };
  }
}
