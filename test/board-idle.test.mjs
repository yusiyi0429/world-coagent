import test from 'node:test';
import assert from 'node:assert/strict';
import { MeetingBoard, hasContent as boardHasContent } from '../packages/dialogue/src/board.mjs';

// The camera draws the Nexus orb only when the board has no content (camera/render-board.js hasContent).
const hasContent = (s) => {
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

test('a new meeting starts from the orb, not the last answer of an earlier one', () => {
  const board = new MeetingBoard();
  assert.equal(hasContent(board.snapshot()), false, 'fresh board shows the orb');
  // What the fast/slow agent leaves after an answer, then agent.stop('meeting_left') only patches the phase.
  board.set({
    phase: 'speaking',
    label: '我的看法',
    kind: 'points',
    question: '推理要不要开',
    title: '先分清拼接还是判断',
    points: [{ text: '若只是检索、拼接上下文，优先保证准确和低延迟。' }],
  });
  board.set({ phase: 'listening', label: '好的，继续听会' });
  assert.equal(hasContent(board.snapshot()), true, 'stopping alone keeps the old answer on screen');
  const before = board.value.revision;
  board.idle();
  const s = board.snapshot();
  assert.equal(hasContent(s), false);
  assert.equal(s.title, 'Nexus');
  assert.equal(s.question, '');
  assert.equal(s.phase, 'listening');
  assert.equal(s.label, '正在听会');
  assert.ok(s.revision > before, 'the camera sees a new revision and redraws');
  // Charts and Gantt boards are cleared too.
  board.set({ kind: 'gantt', tasks: [{ name: 'a' }], data: [{ label: 'x', value: 1 }] });
  board.idle();
  assert.equal(hasContent(board.snapshot()), false);
});

test('20 s without activity after an answer returns the screen to the orb', () => {
  let now = 0;
  const board = new MeetingBoard({ clock: () => now });
  assert.equal(board.idleIfQuiet(), false, 'already resting: nothing to do');
  board.set({
    phase: 'speaking',
    label: '我的看法',
    kind: 'points',
    question: '推理要不要开',
    title: '先分清拼接还是判断',
    points: [{ text: '先保证准确和低延迟。' }],
  });
  // Nexus keeps talking for 30 s: busy is activity, the answer stays.
  for (now = 1000; now <= 30000; now += 200) assert.equal(board.idleIfQuiet({ busy: true }), false);
  board.set({ phase: 'listening', label: '继续听会' });
  now += 19800;
  assert.equal(board.idleIfQuiet(), false, '19.8 s after the last change: still shown');
  assert.ok(boardHasContent(board.snapshot()));
  now += 400;
  assert.equal(board.idleIfQuiet(), true, 'past 20 s: back to the orb');
  const s = board.snapshot();
  assert.equal(boardHasContent(s), false);
  assert.equal(s.title, 'Nexus');
  assert.equal(s.label, '正在听会');
  const revision = s.revision;
  now += 60000;
  assert.equal(board.idleIfQuiet(), false);
  assert.equal(board.value.revision, revision, 'no redraw churn while resting');
  // A late slow-brain board counts as new activity and gets its own 20 s.
  board.set({ kind: 'bar', data: [{ label: 'A', value: 1 }], title: '对比' });
  now += 10000;
  assert.equal(board.idleIfQuiet(), false);
  now += 10001;
  assert.equal(board.idleIfQuiet(), true);
  assert.equal(hasContent(board.snapshot()), false);
});
