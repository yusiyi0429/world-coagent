import test from 'node:test';
import assert from 'node:assert/strict';
import { CLUE_EVENT, createClueNoter, detectClue } from '../packages/claims/src/meeting-clues.ts';
import { MeetingCorrector } from '../packages/dialogue/src/correction.ts';
import { measureClues, readLabeledSet } from '../scripts/measure-clues.mjs';

const MEETING_ID = '7123456789012345678';
const caption = (text, extra = {}) => ({
  participantId: 'ou_speaker_a',
  participantName: '刘洋',
  text,
  startMs: 1_764_468_000_000,
  endMs: 1_764_468_004_000,
  final: true,
  ...extra,
});

test('the labeled meeting set keeps clue recall and precision above the floor in both splits', async () => {
  const tuning = measureClues(await readLabeledSet('tuning'));
  const heldOut = measureClues(await readLabeledSet('held-out'));
  assert.ok(tuning.anyClue.recall >= 0.95, 'tuning recall ' + tuning.anyClue.recall);
  assert.ok(heldOut.anyClue.recall >= 0.8, 'held-out recall ' + heldOut.anyClue.recall);
  assert.ok(heldOut.anyClue.precision >= 0.8, 'held-out precision ' + heldOut.anyClue.precision);
  for (const kind of ['decision', 'commitment', 'status_change', 'correction'])
    assert.ok(heldOut.kinds[kind].recall >= 0.7, kind + ' held-out recall ' + heldOut.kinds[kind].recall);
});

test('a status report in a final caption becomes a clue with speaker, quote and time', () => {
  const clue = detectClue(MEETING_ID, caption('接口联调这周已经完成了，测试环境都跑通了。'));
  assert.deepEqual(clue, {
    id: clue.id,
    kind: 'status_change',
    meetingId: MEETING_ID,
    speakerId: 'ou_speaker_a',
    speakerName: '刘洋',
    quote: '接口联调这周已经完成了，测试环境都跑通了。',
    startMs: 1_764_468_000_000,
    endMs: 1_764_468_004_000,
    origin: 'in_meeting',
    basis: 'status_cue',
  });
  assert.match(clue.id, /^clue:[a-f0-9]{32}$/u);
  assert.equal(detectClue(MEETING_ID, caption('接口联调这周已经完成了，测试环境都跑通了。')).id, clue.id);
  assert.notEqual(
    detectClue(MEETING_ID, caption('接口联调这周已经完成了，测试环境都跑通了。', { startMs: 1_764_468_009_000 })).id,
    clue.id,
  );
});

test('questions, hypotheticals, reported speech, backchannel and unfinished captions are not clues', () => {
  for (const text of [
    '接口联调已经完成了吗？',
    '如果周三环境还给不到的话，上线就得往后推。',
    '老李说他们这周五能把新规则配好。',
    '嗯嗯，好的。',
    '我觉得可以把年限要求降到三年。',
  ])
    assert.equal(detectClue(MEETING_ID, caption(text)), null, text);
  assert.equal(detectClue(MEETING_ID, caption('接口联调已经完成了。', { final: false })), null);
});

test('the noter appends one clue event per caption and needs a bound meeting instance', () => {
  const events = [];
  let meetingId = null;
  const noter = createClueNoter({
    meetingId: () => meetingId,
    append: (type, payload) => events.push({ type, payload }),
  });
  assert.equal(noter.noteCaption(caption('那就降到三年，JD今天就改。')), null);
  meetingId = MEETING_ID;
  noter.noteCaption(caption('那就降到三年，JD今天就改。'));
  noter.noteCaption(caption('那就降到三年，JD今天就改。'));
  noter.noteCaption(caption('好的。'));
  assert.deepEqual(
    events.map((event) => [event.type, event.payload.kind, event.payload.meetingId]),
    [[CLUE_EVENT, 'decision', MEETING_ID]],
  );
});

test('a released in-meeting fact correction is noted as a correction clue', () => {
  const events = [];
  const noter = createClueNoter({ meetingId: () => MEETING_ID, append: (type, payload) => events.push(payload) });
  const decision = {
    decision: 'sent',
    utterance: '支付中台下周一上线。',
    speaker: '刘洋',
    speakerId: 'ou_speaker_a',
    startMs: 1_764_468_000_000,
    endMs: 1_764_468_004_000,
  };
  noter.noteCorrection({ ...decision, decision: 'blocked' });
  noter.noteCorrection(decision);
  assert.deepEqual(
    events.map((clue) => [clue.kind, clue.basis, clue.quote, clue.speakerId]),
    [['correction', 'fact_correction', '支付中台下周一上线。', 'ou_speaker_a']],
  );
});

test('the in-meeting fact correction hands its released decision to the clue noter with the caption speaker and time', async () => {
  const clues = [];
  const noter = createClueNoter({ meetingId: () => MEETING_ID, append: (type, payload) => clues.push(payload) });
  const corrector = new MeetingCorrector({
    check: async () => ({
      verdict: {
        type: '说错',
        statement: true,
        correct: '12月8日',
        source: { id: 'task-1', field: '计划上线', updated: '' },
        quote: '12月5日',
        say: '',
        confidence: 0.95,
        reason: '',
      },
    }),
    evidence: async () => [{ id: 'task-1', title: '支付中台', text: '计划上线：12月8日' }],
    postChat: () => {},
    waitTurns: 0,
    onDecision: (decision) => noter.noteCorrection(decision),
  });
  corrector.onUtterance(caption('支付中台计划12月5日上线。'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    clues.map((clue) => [clue.kind, clue.basis, clue.speakerId, clue.startMs, clue.quote]),
    [['correction', 'fact_correction', 'ou_speaker_a', 1_764_468_000_000, '支付中台计划12月5日上线。']],
  );
});
