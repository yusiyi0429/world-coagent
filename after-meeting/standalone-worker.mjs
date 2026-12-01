import { createPostgresAfterMeetingSource } from '@nexus/session/after-meeting-events.mjs';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createMeetingObjectReader } from './object-association.mjs';
import { createWorldClient } from '@nexus/world/client.ts';
import { getObject } from '@nexus/world/read.ts';
import { worldOrigin } from '@nexus/config/env.mjs';
import { createWorldSourceReturn } from './world-source-return.mjs';
import { sourceUploadFingerprint } from './official-minutes.mjs';
import { AfterMeetingQueue, digest } from './queue.mjs';
import { createAfterMeetingRuntime } from './runtime-bridge.mjs';
import { createFactReadback } from './world-return-runtime.mjs';
import { createFeishuSourceAdapter } from './feishu-source-adapter.mjs';
import { createNexusPublicationCli } from './nexus-publication-cli.mjs';
import { createMinutesSelector } from './minutes-selector.mjs';
import { createWikiPublicationAdapter } from './wiki-publication.mjs';
import { resolveWikiTarget } from './wiki-publication.mjs';
import { ModelGuard, loadSensitiveRules } from '@nexus/dialogue/redaction.ts';
import { createMinutesNotificationAdapter, notifyPublishedMinutes } from './minutes-notification.mjs';
import { CLUE_EVENT, parseClue } from '@nexus/claims/meeting-clues.ts';

const fail = (code) => Object.assign(Error(code), { code });
const valid = (id) => /^\d{15,22}$/u.test(id || '');
const MAX_CLUES_PER_MEETING = 500;
// Dedicated queue only. The event DB is opened read-only; the meeting client is never imported.
export function createStandaloneWorker({
  queue,
  eventDb = null,
  eventSourceId = null,
  postgresEvents = null,
  sourceAdapter,
  objectReader = null,
  selector = null,
  enableSelection = false,
  publicationAdapter = null,
  publicationEnabled = false,
  notificationAdapter = null,
  notificationsEnabled = false,
  clock = Date.now,
  pollMs = 15000,
  artifactWaitMs = 300000,
  target,
  worldReturn = null,
  readFact = null,
} = {}) {
  if (!queue || !sourceAdapter || (eventDb && postgresEvents)) throw fail('STANDALONE_CONFIG_INVALID');
  if (notificationsEnabled && (!publicationEnabled || !notificationAdapter))
    throw fail('STANDALONE_NOTIFICATION_CONFIG_INVALID');
  const exists = queue.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='standalone_meta'").get();
  if (!exists) {
    const watches = queue.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meeting_watches'")
      .get();
    if (
      queue.db.prepare('SELECT count(*) AS n FROM jobs').get().n ||
      queue.db.prepare('SELECT count(*) AS n FROM effects').get().n ||
      (watches && queue.db.prepare('SELECT count(*) AS n FROM meeting_watches').get().n)
    )
      throw fail('STANDALONE_REQUIRES_FRESH_QUEUE');
  }
  queue.db.exec(
    'CREATE TABLE IF NOT EXISTS standalone_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS standalone_registrations (meeting_id TEXT PRIMARY KEY,reason TEXT NOT NULL,registered_at INTEGER NOT NULL)',
  );
  queue.db.exec(
    'CREATE TABLE IF NOT EXISTS standalone_notifications (meeting_id TEXT PRIMARY KEY,state TEXT NOT NULL,due_at INTEGER NOT NULL,error TEXT)',
  );
  const authorizeNotification = (id) => {
    if (notificationsEnabled)
      queue.db.prepare("INSERT OR IGNORE INTO standalone_notifications VALUES (?,'pending',?,NULL)").run(id, clock());
  };
  const get = (k) => queue.db.prepare('SELECT value FROM standalone_meta WHERE key=?').get(k)?.value;
  const set = (k, v) => queue.db.prepare('INSERT OR REPLACE INTO standalone_meta VALUES (?,?)').run(k, String(v));
  if (postgresEvents) {
    const previous = get('event_source');
    if (previous && previous !== postgresEvents.sourceId) throw fail('STANDALONE_EVENT_SOURCE_CHANGED');
  }
  if (eventDb) {
    if (!eventSourceId) throw fail('STANDALONE_EVENT_SOURCE_ID_REQUIRED');
    const previous = get('event_source');
    if (previous && previous !== eventSourceId) throw fail('STANDALONE_EVENT_SOURCE_CHANGED');
    const max = eventDb.prepare('SELECT COALESCE(max(seq),0) AS n FROM events').get().n;
    if (get('event_cursor') === undefined)
      queue.transaction(() => {
        set('event_source', eventSourceId);
        set('event_cursor', max);
      });
    if (max < Number(get('event_cursor'))) throw fail('STANDALONE_EVENT_SOURCE_REWOUND');
  }
  queue.db.exec(
    'CREATE TABLE IF NOT EXISTS meeting_object_anchors (meeting_id TEXT PRIMARY KEY,payload TEXT NOT NULL)',
  );
  queue.db.exec(
    'CREATE TABLE IF NOT EXISTS meeting_clues (meeting_id TEXT NOT NULL,clue_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY (meeting_id,clue_id))',
  );
  const readClues = (id) =>
    queue.db
      .prepare('SELECT payload FROM meeting_clues WHERE meeting_id=? ORDER BY rowid LIMIT ?')
      .all(id, MAX_CLUES_PER_MEETING)
      .map((row) => JSON.parse(row.payload));
  const meetingClues = async (meetingId, signal) => {
    if (!postgresEvents) return readClues(meetingId);
    try {
      const rows = await postgresEvents.clues({ meetingId, limit: MAX_CLUES_PER_MEETING, signal });
      const clues = rows.map(parseClue).filter((clue) => clue?.meetingId === meetingId);
      return [...new Map(clues.map((clue) => [clue.id, clue])).values()];
    } catch (error) {
      if (signal?.aborted) throw error;
      return [];
    }
  };
  const readAnchors = (id) =>
    JSON.parse(
      queue.db.prepare('SELECT payload FROM meeting_object_anchors WHERE meeting_id=?').get(id)?.payload || '[]',
    );
  const ids = () =>
    queue.db
      .prepare('SELECT meeting_id FROM standalone_registrations ORDER BY meeting_id')
      .all()
      .map((r) => r.meeting_id);
  const observed = new Map();
  const wrappedSource = {
    sourceEvidenceHint: (id) => sourceAdapter.sourceEvidenceHint?.(id),
    getMeeting: (...args) => sourceAdapter.getMeeting(...args),
    artifacts: async (...args) => {
      const packet = await sourceAdapter.artifacts(...args);
      if (
        packet?.status === 'ready' &&
        packet.source?.meetingId === packet.meeting?.id &&
        ids().includes(packet.meeting.id)
      ) {
        if (objectReader) {
          try {
            const linked = await objectReader({
              meeting: packet.meeting,
              anchors: postgresEvents
                ? await postgresEvents.anchors({ meetingId: packet.meeting.id, signal: args[1]?.signal })
                : readAnchors(packet.meeting.id),
              signal: args[1]?.signal,
            });
            packet.objectCandidates = linked.candidates || [];
            packet.objectReview = linked.review || [];
          } catch (error) {
            if (args[1]?.signal?.aborted) throw error;
            packet.objectCandidates = [];
            packet.objectReview = [{ code: 'OBJECT_READER_UNAVAILABLE' }];
          }
        }
        packet.clues = await meetingClues(packet.meeting.id, args[1]?.signal);
        observed.set(packet.meeting.id, packet);
      }
      return packet;
    },
  };
  const runtime = () =>
    createAfterMeetingRuntime({
      queue,
      sourceAdapter: wrappedSource,
      selector,
      enableSelection,
      publicationAdapter,
      publicationEnabled,
      allowedMeetingIds: ids(),
      clock,
      pollMs,
      artifactWaitMs,
      target,
      worldReturn,
      readFact,
    });
  let bridge = runtime();
  // A supplied selector can check the exact durable packet, not a global upload permission.
  const authorizeSources = ({ meetingId, fingerprint }) => {
    if (!ids().includes(meetingId)) return false;
    const payload = bridge.status(meetingId)?.payload;
    const packet = observed.get(meetingId) || payload?.minutesRefresh?.packet || payload?.packet;
    return (
      !!packet &&
      fingerprint ===
        sourceUploadFingerprint([packet.source], packet.officialSummary || null, packet.objectCandidates || [])
    );
  };
  const register = (meetingId, reason = 'explicit') => {
    if (!valid(meetingId)) throw fail('STANDALONE_MEETING_ID_INVALID');
    queue.transaction(() => {
      queue.db.prepare('INSERT OR IGNORE INTO standalone_registrations VALUES (?,?,?)').run(meetingId, reason, clock());
      bridge.register(meetingId);
      authorizeNotification(meetingId);
    });
  };
  const scan = () => {
    if (!eventDb) return 0;
    const cursor = Number(get('event_cursor')),
      rows = eventDb.prepare('SELECT seq,type,payload FROM events WHERE seq>? ORDER BY seq LIMIT 1000').all(cursor);
    let registered = 0;
    queue.transaction(() => {
      for (const row of rows) {
        if (row.type === 'meeting.instance_bound') {
          let p;
          try {
            p = JSON.parse(row.payload);
          } catch {
            throw fail('STANDALONE_EVENT_PAYLOAD_INVALID');
          }
          if (!valid(p.meetingId) || !/^\d{9,12}$/u.test(p.meetingNo || '')) throw fail('STANDALONE_BINDING_INVALID');
          queue.db
            .prepare('INSERT OR IGNORE INTO standalone_registrations VALUES (?,?,?)')
            .run(p.meetingId, 'new_instance_bound', clock());
          bridge.register(p.meetingId);
          authorizeNotification(p.meetingId);
          registered++;
        }
        if (row.type === 'meeting.object_anchors') {
          let p;
          try {
            p = JSON.parse(row.payload);
          } catch {
            throw fail('STANDALONE_EVENT_PAYLOAD_INVALID');
          }
          if (valid(p.meetingId) && ids().includes(p.meetingId) && Array.isArray(p.anchors))
            queue.db
              .prepare('INSERT OR REPLACE INTO meeting_object_anchors VALUES (?,?)')
              .run(p.meetingId, JSON.stringify(p.anchors.slice(0, 30)));
        }
        if (row.type === CLUE_EVENT) {
          let raw;
          try {
            raw = JSON.parse(row.payload);
          } catch {
            throw fail('STANDALONE_EVENT_PAYLOAD_INVALID');
          }
          const clue = parseClue(raw);
          if (clue && ids().includes(clue.meetingId))
            queue.db
              .prepare('INSERT OR IGNORE INTO meeting_clues VALUES (?,?,?)')
              .run(clue.meetingId, clue.id, JSON.stringify(clue));
        }
        set('event_cursor', row.seq);
      }
    });
    return registered;
  };
  const scanPostgres = async (signal) => {
    let since = get('event_started_at');
    if (!since) {
      since = await postgresEvents.time();
      queue.transaction(() => {
        set('event_source', postgresEvents.sourceId);
        set('event_started_at', since);
      });
    }
    const rows = await postgresEvents.bindings({ since, registered: ids(), signal });
    for (const row of rows)
      if (!valid(row.meetingId) || !/^\d{9,12}$/u.test(row.meetingNo || '')) throw fail('STANDALONE_BINDING_INVALID');
    for (const row of rows) register(row.meetingId, 'new_postgres_instance_bound');
    return rows.length;
  };
  // Never consume an old watch left in a database not owned by this worker.
  for (const row of queue.db.prepare('SELECT meeting_id FROM meeting_watches').all())
    if (!ids().includes(row.meeting_id)) throw fail('STANDALONE_UNREGISTERED_WATCH');
  let ticking = false;
  return {
    register,
    authorizeSources,
    readAnchors,
    status: (id) => bridge.status(id),
    async tick({ signal } = {}) {
      signal?.throwIfAborted();
      if (ticking) throw fail('STANDALONE_TICK_BUSY');
      ticking = true;
      try {
        const registrations = postgresEvents ? await scanPostgres(signal) : scan();
        bridge = runtime();
        const results = await bridge.run({ maxPolls: 1, signal });
        if (notificationsEnabled) {
          const row = queue.db
            .prepare(
              "SELECT n.meeting_id FROM standalone_notifications n JOIN meeting_watches w ON w.meeting_id=n.meeting_id JOIN standalone_registrations r ON r.meeting_id=n.meeting_id WHERE n.state IN ('pending','retry') AND n.due_at<=? AND w.state='published' ORDER BY n.due_at,n.meeting_id LIMIT 1",
            )
            .get(clock());
          if (row) {
            try {
              // Recheck body, source and actual-attendee ACL before a message, even after a restart.
              const published = await bridge.publishReady(row.meeting_id, { signal });
              const result =
                published.status === 'publication_waiting_for_sources'
                  ? published
                  : await notifyPublishedMinutes(queue, notificationAdapter, published, { enabled: true, signal });
              queue.db
                .prepare('UPDATE standalone_notifications SET state=?,due_at=?,error=? WHERE meeting_id=?')
                .run(
                  result.status === 'notified' ? 'notified' : 'retry',
                  clock() + 60000,
                  result.code || result.pending?.[0]?.code || null,
                  row.meeting_id,
                );
              results.push({ ...result, meetingId: row.meeting_id });
            } catch (error) {
              if (signal?.aborted) signal.throwIfAborted();
              const diagnostic = /^[A-Z0-9_]{1,100}$/u.test(error?.code || '')
                ? error.code
                : 'MINUTES_NOTIFICATION_FAILED';
              queue.db
                .prepare("UPDATE standalone_notifications SET state='retry',due_at=?,error=? WHERE meeting_id=?")
                .run(clock() + 60000, diagnostic, row.meeting_id);
              results.push({ status: 'notifications_incomplete', code: diagnostic, meetingId: row.meeting_id });
            }
          }
        }
        return { registrations, results };
      } finally {
        ticking = false;
      }
    },
  };
}

// Each request is a GET for an exact ID: a material-bound anchor or a Task the source grant targets. Never
// WorldReader.list/current-month search.
export function createWorldObjectReader({ world, worldReturn = null, contextAnchors = () => [] }) {
  return ({ meeting, anchors, signal }) =>
    createMeetingObjectReader({
      getHead: (id, options) => getObject(world, id, options.signal),
      bindings: async () => [...anchors, ...contextAnchors(meeting.id)],
      targets: async () => (worldReturn ? worldReturn.targetTaskIds({ signal }) : []),
    })({ meeting, signal });
}

export async function runStandaloneCli(args = process.argv.slice(2)) {
  const options = { meetingIds: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (
      [
        '--enable-selection',
        '--enable-publication',
        '--enable-notifications',
        '--enable-world-return',
        '--once',
      ].includes(arg)
    ) {
      if (options[arg]) throw fail('STANDALONE_ARGUMENT_INVALID');
      options[arg] = true;
      continue;
    }
    if (
      ![
        '--data-dir',
        '--queue',
        '--events-db',
        '--events-pg-url-file',
        '--events-pg-account',
        '--config-dir',
        '--meeting-id',
        '--poll-ms',
        '--wiki-root-space-id',
        '--wiki-anchor',
        '--meeting-context-file',
        '--world-config-file',
      ].includes(arg) ||
      !args[i + 1] ||
      args[i + 1].startsWith('--')
    )
      throw fail('STANDALONE_ARGUMENT_INVALID');
    const value = args[++i];
    if (arg === '--meeting-id') options.meetingIds.push(value);
    else {
      if (options[arg]) throw fail('STANDALONE_ARGUMENT_INVALID');
      options[arg] = value;
    }
  }
  const pgFile = options['--events-pg-url-file'],
    pgAccount = options['--events-pg-account'];
  if (
    !options['--queue'] ||
    (!options['--events-db'] && !pgFile && !options.meetingIds.length) ||
    Boolean(pgFile) !== Boolean(pgAccount) ||
    (pgFile && options['--events-db'])
  )
    throw fail('STANDALONE_ARGUMENT_INVALID');
  const pollMs = Number(options['--poll-ms'] || 15000);
  if (!Number.isSafeInteger(pollMs) || pollMs < 1000 || pollMs > 300000) throw fail('STANDALONE_POLL_INVALID');
  const queuePath = resolve(options['--queue']),
    eventPath = options['--events-db'] && resolve(options['--events-db']);
  if (queuePath === eventPath) throw fail('STANDALONE_QUEUE_IS_EVENT_DB');
  const selection = options['--enable-selection'] === true,
    publication = options['--enable-publication'] === true;
  const notifications = options['--enable-notifications'] === true;
  if (notifications && !publication) throw fail('STANDALONE_NOTIFICATION_CONFIG_INVALID');
  if (publication && !selection) throw fail('STANDALONE_PUBLICATION_REQUIRES_SELECTION');
  if (options['--enable-world-return'] && (!selection || !options['--world-config-file']))
    throw fail('STANDALONE_WORLD_RETURN_CONFIG_REQUIRED');
  let target;
  if (options['--wiki-root-space-id'] || options['--wiki-anchor']) {
    target = { mode: 'space_root', spaceId: options['--wiki-root-space-id'], anchor: options['--wiki-anchor'] };
    resolveWikiTarget(target);
  }
  const env = JSON.parse(
    await readFile(join(options['--data-dir'] || process.env.NEXUS_DATA_DIR || '/data', 'providers.json'), 'utf8'),
  );
  const cli = createNexusPublicationCli({
    env: { ...process.env, ...env },
    configDir: options['--config-dir'],
    allowWrites: publication,
    allowNotifications: notifications,
    allowedRootSpaceIds: target ? [target.spaceId] : [],
  });
  let redactor = null;
  if (selection) {
    const rules = loadSensitiveRules();
    if (!rules.rules.length) throw fail('STANDALONE_REDACTION_UNAVAILABLE');
    redactor = new ModelGuard(rules).redactor('after_meeting');
  }
  const controller = new AbortController(),
    stop = () => controller.abort();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let queue, eventDb, postgresEvents;
  try {
    if (pgFile)
      postgresEvents = createPostgresAfterMeetingSource({
        connectionString: (await readFile(resolve(pgFile), 'utf8')).trim(),
        accountId: pgAccount,
      });
    eventDb = eventPath ? new DatabaseSync(eventPath, { readOnly: true }) : null;
    queue = new AfterMeetingQueue(queuePath);
    const worldUrl = worldOrigin({ ...process.env, ...env });
    const returnConfig = options['--enable-world-return']
      ? JSON.parse(await readFile(resolve(options['--world-config-file']), 'utf8'))
      : null;
    const worldReturn = returnConfig
      ? createWorldSourceReturn({
          queue,
          tokenFile: returnConfig.token_file,
          binding: returnConfig.binding,
          sourceId: returnConfig.source_id,
          client: createWorldClient({ origin: worldUrl }),
        })
      : null;
    let worker;
    const transport = (url, options) => {
      const u = new URL(url),
        host = u.host;
      if (u.hostname === 'host.docker.internal' && isIP(env.NEXUS_MODEL_GATEWAY_IP) === 4) {
        u.hostname = env.NEXUS_MODEL_GATEWAY_IP;
        return fetch(u, { ...options, headers: { ...options.headers, Host: host } });
      }
      return fetch(url, options);
    };
    const selector = createMinutesSelector({
      key: env.MEETING_MODEL_API_KEY,
      base: env.MEETING_MODEL_BASE_URL,
      enabled: selection,
      redact: redactor,
      transport,
      enableWorldCandidates: !!worldReturn,
      authorizeSources: (params) => worker.authorizeSources(params),
    });
    const context = options['--meeting-context-file']
      ? JSON.parse(await readFile(resolve(options['--meeting-context-file']), 'utf8'))
      : {};
    const sourceEvidence = async ({ meetingId }) => {
      const current = options['--meeting-context-file']
        ? JSON.parse(await readFile(resolve(options['--meeting-context-file']), 'utf8'))
        : context;
      return current.meetings?.[meetingId]?.verbatimEvidence || null;
    };
    const world = createWorldClient({ origin: worldUrl, token: env.MEETING_WORLD_READ_TOKEN });
    const objectReader = createWorldObjectReader({
      world,
      worldReturn,
      contextAnchors: (meetingId) => context.meetings?.[meetingId]?.anchors || [],
    });
    worker = createStandaloneWorker({
      queue,
      eventDb,
      eventSourceId: eventPath,
      postgresEvents,
      sourceAdapter: createFeishuSourceAdapter({ cli, sourceEvidence }),
      objectReader,
      selector,
      enableSelection: selection,
      publicationEnabled: publication,
      publicationAdapter: publication ? createWikiPublicationAdapter({ cli }) : null,
      notificationsEnabled: notifications,
      notificationAdapter: notifications ? createMinutesNotificationAdapter({ cli }) : null,
      pollMs,
      target,
      worldReturn,
      readFact: env.MEETING_WORLD_READ_TOKEN ? createFactReadback(world) : null,
    });
    for (const id of options.meetingIds) worker.register(id);
    console.log(
      JSON.stringify({
        type: 'after_worker.started',
        selection,
        publication,
        notifications,
        worldReturn: !!worldReturn,
        eventWatching: !!(eventDb || postgresEvents),
        explicitMeetings: options.meetingIds.length,
      }),
    );
    do {
      const result = await worker.tick({ signal: controller.signal });
      // Only fixed bridge outcomes, never source packets, provider configs or model errors.
      for (const r of result.results.filter(Boolean))
        console.log(
          JSON.stringify({
            type: 'after_worker.progress',
            status: r.status,
            code: r.code || null,
            phase: r.phase || null,
            missingScopes: r.missingScopes || [],
            executionStatus: r.executionStatus || null,
            exitCode: r.exitCode ?? null,
            apiCode: r.apiCode ?? null,
            subtype: r.subtype ?? null,
            meetingId: r.meetingId || null,
            metrics: r.metrics,
            url: r.status === 'published' ? r.url || null : undefined,
          }),
        );
      if (options['--once']) break;
      await delay(pollMs, undefined, { signal: controller.signal });
    } while (!controller.signal.aborted);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    queue?.close();
    eventDb?.close();
    await postgresEvents?.close();
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  runStandaloneCli().catch((error) => {
    console.error(
      JSON.stringify({
        type: 'after_worker.failed',
        code: /^[A-Z0-9_]{1,100}$/u.test(error?.code || '') ? error.code : 'STANDALONE_FAILED',
      }),
    );
    process.exitCode = 1;
  });
