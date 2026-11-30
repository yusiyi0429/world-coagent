// Read as Nexus from its isolated local authorization. Only target meeting data
// cross SSH; the operator's CLI login is never a fallback.
import { RelayTransport, relayBackoff, relayDiagnostic } from './relay-transport.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { NativeEventCursor } from './native-cursor.mjs';
import { appendFile, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { CALENDAR_DISCOVERY_WINDOW_MS, calendarDiscoveryPending } from '@nexus/knowledge/calendar-discovery.mjs';
import { collectMeetingContext, collectSharedHistory } from './meeting-context-collector.mjs';
import { createNexusMeetingCli } from './meeting-identity.mjs';
import { pathToFileURL } from 'node:url';

// 发送方页面流（协议 v2）：未确认页面保留不可变 envelope，失败先重发原对象，operationId 不变；
// 收到包含持久化确认的 200 后才 cursor.accept() 推进游标与 checkpoint 版本。
// transport correlation ID 与 operationId 分开：RelayTransport 每次请求自行生成随机 id，
// operationId 只属于 envelope，重发时逐字段复用。
// ownerEpoch 来源（账户单 writer fence）尚未接线，先恒为 0，由 T6/后续切片补齐。
export function createRelayPageFlow({
  cursor,
  meetingId,
  instanceId = randomUUID(),
  getBinding = () => null,
  ownerEpoch = 0,
  newId = randomUUID,
}) {
  const state = { pending: null, page: null, checkpointVersion: 0 };
  return {
    get checkpointVersion() {
      return state.checkpointVersion;
    },
    get pending() {
      return state.pending;
    },
    // 为当前页面构造（或复用未确认的）envelope：重试必须复用原对象，不得改写任何字段。
    // 原始页面数据只留在本地 page，游标推进基于它；envelope 不含规格外字段（如 raw）。
    envelopeFor(data) {
      if (!state.pending) {
        const cursorBefore = cursor.params();
        state.page = data;
        state.pending = {
          protocolVersion: 2,
          meetingId,
          instanceId,
          bindingGeneration: getBinding(),
          ownerEpoch,
          operationId: newId(),
          expectedCheckpointVersion: state.checkpointVersion + 1,
          cursorBefore,
          cursorAfter: cursor.preview(data),
          events: data.events,
        };
      }
      return state.pending;
    },
    // 仅在收到 200 确认后调用：按原始页面推进游标与 checkpoint 版本，释放未确认页面。
    confirm() {
      if (!state.pending) throw Error('No pending caption page');
      cursor.accept(state.page);
      state.checkpointVersion = state.pending.expectedCheckpointVersion;
      state.pending = null;
      state.page = null;
    },
    // 接收端换代（409 STALE_BINDING）等场景：放弃未确认页面，用新世代重建。
    discard() {
      state.pending = null;
      state.page = null;
    },
  };
}

export async function runNativeRelay([meetingId, meetingNo] = process.argv.slice(2)) {
  if (!/^\d{15,22}$/.test(meetingId || '') || !/^\d{9,12}$/.test(meetingNo || ''))
    throw Error('Usage: node native-relay.mjs <meeting_id> <meeting_no>');
  const cli = createNexusMeetingCli();
  const requireActive = async () => {
    const data = await cli(['vc', '+meeting-list-active', '--as', 'user']);
    if (
      !(data.meetings || []).some(
        (m) => String(m.meeting_id ?? m.id) === meetingId && String(m.meeting_no ?? m.meeting_number) === meetingNo,
      )
    ) {
      const details = await cli(['vc', 'meeting', 'get', '--as', 'user', '--meeting-id', meetingId]);
      if (details.meeting?.status === 3) throw Object.assign(Error('Meeting ended'), { code: 'MEETING_ENDED' });
      throw Error('Nexus temporarily absent from meeting');
    }
  };
  const transport = new RelayTransport({
    paths: ['/native-start', '/native-events', '/native-stop', '/meeting-context', '/meeting-context-events'],
    onEvent: (e) => console.log(JSON.stringify({ ...e, at: Date.now(), role: 'native' })),
  });
  const send = (path, body = {}) => transport.send(path, body);
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => {
      closing = true;
    });
  let verifiedAt = 0,
    failures = 0,
    ready = false;
  let contextJob = null,
    contextStartedAt = null,
    nextContextAt = 0,
    historyDone = false,
    historyAttempts = 0;
  const INITIAL_CONTEXT_RETRY_MS = 5_000,
    CONTEXT_REFRESH_MS = 60_000;
  // 重启恢复依赖持久 checkpoint 接线：当前先从 now 开始（无注入恢复对象）。
  const cursor = new NativeEventCursor(meetingId);
  let bindingGeneration = null;
  const flow = createRelayPageFlow({
    cursor,
    meetingId,
    getBinding: () => bindingGeneration,
    instanceId: randomUUID(),
  });
  let metricsFile = process.env.NEXUS_NATIVE_METRICS_FILE;
  const metricsStartedAt = Date.now(),
    metricsSeen = new Set();
  if (metricsFile)
    await writeFile(
      metricsFile,
      JSON.stringify({ type: 'metrics.started', startedAt: metricsStartedAt, meetingNo }) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
  const timestamp = (value) =>
    /^\d+$/.test(String(value)) ? Number(value) * (String(value).length === 10 ? 1000 : 1) : Date.parse(value);
  try {
    while (!closing) {
      const started = Date.now();
      let phase = 'verify_active';
      if (ready && !contextJob && started >= nextContextAt) {
        contextStartedAt ??= started;
        let calendarStatus;
        contextJob = (async () => {
          const context = await collectMeetingContext({ meetingId, meetingNo, cli });
          if (closing) return;
          await send('/meeting-context', context);
          calendarStatus = context.calendar.status;
          if (!historyDone && historyAttempts < 3) {
            historyAttempts++;
            let outcome;
            try {
              outcome = await collectSharedHistory({
                meetingId,
                cli,
                onBatch: (body) => (closing ? Promise.resolve() : send('/meeting-context-events', body)),
              });
            } catch (error) {
              let code = error.code;
              try {
                code = JSON.parse(error.stderr)?.error?.code ?? code;
              } catch {}
              outcome = {
                status: 'partial',
                code: /^[A-Z0-9_]{1,80}$/.test(String(code ?? '')) ? String(code) : 'HISTORY_READ_FAILED',
              };
            }
            historyDone = outcome.status === 'complete';
            if (!closing)
              console.log(JSON.stringify({ type: 'meeting_context.history', attempt: historyAttempts, ...outcome }));
          }
          console.log(JSON.stringify({ type: 'meeting_context.updated', calendarStatus: context.calendar.status }));
        })()
          .catch(() => {
            console.error(JSON.stringify({ type: 'meeting_context.unavailable' }));
          })
          .finally(() => {
            const retryAt = started + INITIAL_CONTEXT_RETRY_MS;
            const canRetryDiscovery =
              calendarDiscoveryPending(calendarStatus) && retryAt < contextStartedAt + CALENDAR_DISCOVERY_WINDOW_MS;
            nextContextAt = canRetryDiscovery ? retryAt : started + CONTEXT_REFRESH_MS;
            contextJob = null;
          });
      }
      try {
        if (Date.now() - verifiedAt > 10000) {
          await requireActive();
          verifiedAt = Date.now();
        }
        phase = 'register';
        const registered = await send('/native-start', {
          meetingId,
          meetingNo,
          instanceId: flow.pending ? flow.pending.instanceId : undefined,
        });
        // 接收端世代随注册响应返回；未返回（旧接收端）时降级为 v1 形状
        bindingGeneration = registered.body?.bindingGeneration ?? null;
        if (!ready) {
          ready = true;
          console.log(
            JSON.stringify({ type: 'native_relay.ready', meetingNo, sourceIdentity: 'nexus_dedicated_user' }),
          );
        }
        const params = cursor.params(),
          pollStarted = Date.now();
        phase = 'read_events';
        const data = await cli([
          'api',
          'GET',
          '/open-apis/vc/v1/bots/events',
          '--as',
          'user',
          '--params',
          JSON.stringify(params),
        ]);
        if (!Array.isArray(data?.events))
          throw Object.assign(Error('Invalid event response'), { code: 'NATIVE_EVENTS_SHAPE' });
        const receivedAt = Date.now();
        // 只有投递被确认后才推进游标。投递失败时重发同一个不可变 envelope（operationId 不变）；
        // 接收端按句 ID 与修订去重，并等待原 receipt——重复不等于成功。
        phase = 'forward_events';
        const envelope = flow.envelopeFor(data);
        const body = envelope.bindingGeneration == null ? { meetingId, events: data.events } : envelope;
        try {
          await send('/native-events', body);
        } catch (error) {
          if (error.status === 409) {
            flow.discard();
          }
          throw error;
        }
        if (failures) console.log(JSON.stringify({ type: 'native_relay.recovered', at: Date.now(), failures }));
        failures = 0;
        flow.confirm();
        if (metricsFile && Date.now() - metricsStartedAt < 30 * 60000) {
          const captions = [];
          for (const event of data.events || []) {
            const p = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
            if (p?.meeting?.id !== meetingId || p.activity_event_type !== 'transcript_received') continue;
            for (const c of p.transcript_received_items || []) {
              const key = createHash('sha256')
                .update(c.speaker?.id + ':' + c.sentence_id + ':' + c.text)
                .digest('hex')
                .slice(0, 20);
              if (metricsSeen.has(key)) continue;
              metricsSeen.add(key);
              const endMs = timestamp(c.end_time_ms);
              captions.push({
                key,
                startMs: timestamp(c.start_time_ms),
                endMs,
                eventAt: timestamp(event.event_time),
                receivedAt,
                lagMs: receivedAt - endMs,
                eligible: endMs >= metricsStartedAt,
                chars: String(c.text || '').length,
              });
            }
          }
          try {
            await appendFile(
              metricsFile,
              JSON.stringify({
                type: 'poll',
                started,
                receivedAt,
                apiMs: receivedAt - pollStarted,
                forwardMs: Date.now() - receivedAt,
                events: data.events?.length || 0,
                hasMore: Boolean(data.has_more),
                captions,
              }) + '\n',
            );
          } catch {
            metricsFile = null;
          }
        }
        console.log(
          JSON.stringify({
            type: 'native_relay.batch',
            receivedAt,
            apiMs: receivedAt - pollStarted,
            forwardMs: Date.now() - receivedAt,
            events: data.events.length,
            hasMore: Boolean(data.has_more),
            cursorAdvanced: JSON.stringify(params) !== JSON.stringify(cursor.params()),
          }),
        );
      } catch (error) {
        let code = error.code;
        try {
          code = JSON.parse(error.stderr)?.error?.code || code;
        } catch {}
        console.error(
          JSON.stringify(
            relayDiagnostic({
              type: 'native_relay.poll_failed',
              at: Date.now(),
              phase,
              count: ++failures,
              code: String(code || 'NATIVE_READ_FAILED'),
              status: error.status,
              durationMs: Date.now() - started,
            }),
          ),
        );
        if (error.code === 'MEETING_ENDED') break;
      }
      await delay(failures ? relayBackoff(failures) : Math.max(700, 1000 - (Date.now() - started)));
    }
  } finally {
    try {
      await send('/native-stop', { meetingId, bindingGeneration });
    } catch {}
    transport.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runNativeRelay();
