import { readFileSync } from 'node:fs';
import { MeetingStore } from '../../packages/session/src/store.mjs';
import { MeetingSession } from '../../packages/session/src/session.mjs';
import { readExecutionFromStore } from '../../packages/session/src/execution-archive.mjs';
import { FastSlowAgent } from '../../packages/dialogue/src/fast-slow.mjs';
import { useRealtime } from '../helpers/fast-slow-internals.mjs';
import { createSlowBrain } from '../../packages/dialogue/src/slow-brain.mjs';
import { validateMeetingInput } from '../../packages/knowledge/src/input-scope.mjs';
import { fastslowRecordedEventTypes } from '../../packages/dialogue/src/fastslow-event-policy.mjs';

const input = JSON.parse(readFileSync(0, 'utf8'));
let externalCalls = 0;
globalThis.fetch = async () => {
  externalCalls++;
  throw Error('Unexpected external call');
};
const persistence = {
  driver: {
    readConversationEvents: async () => ({
      events: input.events.filter((event) => event.payload?.scope),
      truncated: false,
    }),
  },
  loadMeeting: async () => ({ committedThroughSeq: input.events.at(-1).seq }),
  readEvents: async (_id, { page }) => {
    const events = input.events.filter((event) => event.seq > Number(page ?? 0)).slice(0, 256);
    const high = events.at(-1)?.seq;
    return { events, nextPage: high < input.events.at(-1).seq ? String(high) : null };
  },
  submit: () => ({ receipt: { operationId: 'synthetic-recovery-receipt' } }),
};
const store = new MeetingStore(':memory:', { persistence });
const restored = await store.prepareRestore(input.meeting);
store.installRestore(restored);
const session = new MeetingSession(store, input.meeting.id, { projectMessages: true });
const validate = (scope, sources) =>
  validateMeetingInput({
    scope,
    current: input.current,
    sources,
    companyAllowed: input.allowed,
    objectVersion: () => input.currentVersion,
  });
let evidence = null;
try {
  evidence = await readExecutionFromStore(session, input.callId, { authorize: validate });
} catch (error) {
  evidence = { code: error.code };
}
const bodies = [];
const slowBrain = createSlowBrain({
  key: 'synthetic',
  base: 'https://synthetic.invalid/v1',
  model: 'claude-synthetic',
  transport: async (_url, { body }) => {
    bodies.push(JSON.parse(body));
    const text = JSON.stringify({ supplement: false, speech: '', chat: '' });
    return new Response(
      'data: ' +
        JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } }) +
        '\n\n' +
        'data: ' +
        JSON.stringify({ type: 'message_stop' }) +
        '\n\n',
    );
  },
});
const agent = new FastSlowAgent({
  createRealtime: () => {
    throw Error('Unexpected realtime');
  },
  player: {},
  retrieve: async () => [],
  transcript: () => [],
  slowBrain,
  messageWindow: () => session.messageWindow(),
  capturePreparedContext: () => input.current,
  validatePreparedContext: validate,
  timers: {
    setTimeout() {
      return 0;
    },
    clearTimeout() {},
  },
  onEvent: (type, payload) => {
    if (type.startsWith('slow.')) session.recordReasoningTool(type, payload);
    if (fastslowRecordedEventTypes.includes(type)) session.append('fastslow.' + type, payload);
  },
});
useRealtime(agent, { ready: true, ragText() {} });
await agent.handleQuestion('恢复后新的合成问题', { byButton: true });
await new Promise((resolve) => setImmediate(resolve));
const restoredTool = session.messageWindow().toolCalls.find((call) => call.id === input.toolCallId);
process.stdout.write(JSON.stringify({ bodies, evidence, externalCalls, restoredToolStatus: restoredTool?.status }));
