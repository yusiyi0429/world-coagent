export type BoardPoint = { label: string; text: string };

export type BoardValue = {
  revision: number;
  kind: string;
  phase: string;
  label: string;
  title: string;
  question: string;
  points: unknown[];
  panels?: unknown[];
  rows?: unknown[];
  tasks?: unknown[];
  values?: unknown[];
  data?: unknown[];
  hand?: unknown;
  evidence?: unknown[];
  [field: string]: unknown;
};

type BoardPatch = Partial<BoardValue> & { clearAnswer?: boolean; explicit?: boolean };

type ModelBoard = { title?: unknown; points?: { label?: unknown; text?: unknown }[] };

type BoardEvent = {
  type: string;
  payload: {
    question?: string;
    stage?: string;
    text?: string;
    code?: string;
    metrics?: { streaming?: boolean };
    board?: BoardPatch & ModelBoard;
  };
};

const clean = (value: unknown, max: number) =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f]/g, ' ')
        .trim()
        .slice(0, max)
    : '';
export function answerBoard(answer: { text?: unknown; board?: ModelBoard | null }, question: unknown = '') {
  const value = answer.board,
    spoken = String(answer.text || '');
  const points = Array.isArray(value?.points)
    ? value.points
        .slice(0, 3)
        .map((point, index) => ({
          label: spoken.includes(clean(point.label, 14)) ? clean(point.label, 14) : String(index + 1).padStart(2, '0'),
          text: clean(point.text, 90),
        }))
        .filter((point) => point.text && spoken.includes(point.text))
    : [];
  if (points.length) {
    const title = clean(value?.title, 30);
    return { title: title && spoken.includes(title) ? title : '我的判断', points };
  }
  // No extra model request. Fall back to exact answer sentences, never invent claims.
  const sentences = String(answer.text || '').match(/[^。！？!?\n]+[。！？!?]?/g) || [];
  return {
    title: clean(question, 26) || '回应',
    points: sentences
      .slice(0, 3)
      .map((text, index) => ({ label: String(index + 1).padStart(2, '0'), text: clean(text, 120) })),
  };
}

// Same test as camera/render-board.js: the orb is drawn only when the board has no content.
export const hasContent = (s: Partial<BoardValue>) => {
  const k = s.kind || 'points';
  return k === 'scene'
    ? (s.panels || []).length > 0
    : k === 'points'
      ? (s.points || []).length > 0
      : k === 'table'
        ? (s.rows || []).length > 0
        : k === 'gantt'
          ? (s.tasks || []).length > 0
          : k === 'grid'
            ? (s.values || []).length > 0
            : (s.data || []).length > 0;
};
export class MeetingBoard {
  declare clock: () => number;
  declare value: BoardValue;
  declare changedAt: number;
  declare chatSeq: number;
  constructor({ clock = Date.now }: { clock?: () => number } = {}) {
    this.clock = clock;
    this.reset();
  }
  reset() {
    this.value = {
      revision: (this.value?.revision || 0) + 1,
      kind: 'points',
      data: [],
      rows: [],
      columns: [],
      caption: '',
      phase: 'listening',
      label: '正在听会',
      title: 'Nexus',
      points: [],
      question: '',
      companyAccess: false,
    };
  }
  clear() {
    return {
      evidence: [],
      evidenceAnswerId: null,
      hand: null,
      kind: 'points',
      data: [],
      rows: [],
      columns: [],
      panels: [],
      xs: [],
      ys: [],
      values: [],
      tasks: [],
      more: 0,
      focus: null,
      expression: '',
      caption: '',
      points: [],
      title: '',
      question: '',
    };
  }
  set({ clearAnswer = false, ...patch }: BoardPatch) {
    const cleared = clearAnswer ? { ...this.clear(), hand: this.value.hand, visualStartedAt: null } : {};
    this.value = { ...this.value, ...cleared, ...patch, revision: this.value.revision + 1 };
    this.changedAt = this.clock();
  }
  // Outbox for the meeting chat: the browser extension posts each new id once. Kept apart from the canvas fields.
  postChat(text: unknown, question: unknown = '') {
    const id = (this.chatSeq = (this.chatSeq || 0) + 1) + '-' + Date.now();
    const head = clean(question, 40);
    this.value = {
      ...this.value,
      chat: { id, text: (head ? '关于「' + head + '」：\n' : '') + String(text).slice(0, 1800) },
      revision: this.value.revision + 1,
    };
    return id;
  }
  // Back to the default screen (the Nexus orb): no leftover answer from an earlier question or meeting.
  idle(label = '正在听会') {
    this.set({ ...this.clear(), phase: 'listening', label, title: 'Nexus', visualStartedAt: null });
  }
  // After an answer, the screen goes back to the orb once nothing has happened for quietMs.
  // busy (Nexus talking, a question being asked or answered) counts as activity.
  idleIfQuiet({ quietMs = 20000, busy = false }: { quietMs?: number; busy?: boolean } = {}) {
    const now = this.clock();
    if (busy || this.value.hand) {
      this.changedAt = now;
      return false;
    } // a raised hand stays on screen
    const v = this.value,
      resting = v.phase === 'listening' && !hasContent(v) && v.title === 'Nexus' && !v.question;
    if (resting || now - (this.changedAt ?? now) < quietMs) return false;
    this.idle();
    return true;
  }
  event(event: BoardEvent) {
    const p = event.payload;
    if (event.type === 'answer.started')
      this.set({ ...this.clear(), phase: 'thinking', label: '正在整理思路', question: clean(p.question, 90) });
    if (event.type === 'answer.stage')
      this.set({ phase: p.stage, label: p.stage === 'retrieving' ? '正在对照公司资料' : '正在整理思路' });
    // Called only after source/context checks passed.
    if (event.type === 'answer.generated' && !p.metrics?.streaming)
      this.set({ phase: 'preparing', label: '准备回答', ...answerBoard(p, this.value.question) });
    if (event.type === 'answer.segment') {
      const next = p.board || { kind: 'points', ...answerBoard(p) };
      if (
        ['bar', 'line', 'pie', 'table', 'grid', 'scene'].includes(this.value.kind) &&
        next.kind === 'points' &&
        !next.explicit
      )
        this.set({ phase: 'speaking', label: '我的看法' });
      else
        this.set({
          ...next,
          points:
            next.kind === 'points'
              ? [...(this.value.kind === 'points' ? this.value.points : []), ...(next.points || [])].slice(0, 3)
              : [],
          phase: 'speaking',
          label: '我的看法',
        });
    }
    if (event.type === 'answer.visual')
      this.set({ ...p.board, phase: 'speaking', label: '一起看', visualStartedAt: Date.now() });
    if (event.type === 'answer.completed') this.set({ phase: 'listening', label: '继续听会' });
    if (event.type === 'answer.stopped') this.set({ ...this.clear(), phase: 'listening', label: '已暂停，继续听会' });
    if (event.type === 'answer.waiting') this.set({ label: '还在处理，稍等一下' });
    if (event.type === 'answer.failed')
      this.set({
        ...this.clear(),
        phase: 'error',
        label: p.code?.includes('TIMEOUT') ? '回答超时，这次没有完成' : '这次没答完，请再叫我一次',
      });
    if (event.type === 'context.reset') this.reset();
  }
  snapshot({ companyAccess = false, clearAnswer = false }: { companyAccess?: boolean; clearAnswer?: boolean } = {}) {
    return {
      ...this.value,
      companyAccess,
      evidence: companyAccess ? this.value.evidence || [] : [],
      ...(clearAnswer ? { ...this.clear(), phase: 'listening', label: '正在听会', title: 'Nexus' } : {}),
    };
  }
}
