import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { notifyPublishedMinutes } from '../after-meeting/minutes-notification.mjs';
import { AfterMeetingQueue } from '../after-meeting/queue.mjs';
import { publishWikiMinutes } from '../after-meeting/wiki-publication.mjs';

test('minutes delivery retries confirmed unstarted effects after restart without repeating completed writes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-minutes-delivery-'));
  const file = join(dir, 'queue.sqlite');
  let queue = new AfterMeetingQueue(file);
  t.after(() => {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const plan = {
    key: 'meeting-minutes',
    title: '项目进展',
    body: '<h1>确认事项</h1>',
    meetingId: '1234567890123456',
    sourceRevision: '1',
    sourceFingerprint: 'source-v1',
    parentNodeToken: 'Parent',
    recipients: ['ou_first', 'ou_second'],
    unresolved: [],
  };
  const node = { remoteId: 'MinutesNode', nodeToken: 'MinutesNode', docId: 'MinutesDoc' };
  const members = [];
  const calls = [];
  const messages = new Map();
  let body;
  let grantReady = false;
  let sendReady = false;
  const missingPermission = () =>
    Object.assign(Error('permission check failed'), {
      code: 'NEXUS_PUBLICATION_CLI_FAILED',
      executionStatus: 'not_started',
    });
  const wiki = {
    async inspect() {
      return { node_token: 'Parent', space_id: 'Space' };
    },
    async create() {
      calls.push('create');
      return node;
    },
    async verifyNode(receipt) {
      return receipt.nodeToken === node.nodeToken;
    },
    async append(receipt, draft) {
      calls.push('append');
      body = draft.body;
      return { remoteId: receipt.docId };
    },
    async read() {
      return body;
    },
    matches(actual, draft) {
      return actual === draft.body;
    },
    async members() {
      return members.slice();
    },
    async grant(receipt, id) {
      calls.push('grant:' + id);
      if (id === 'ou_second' && !grantReady) throw missingPermission();
      members.push({ member_type: 'openid', member_id: id, perm: 'view' });
      return { remoteId: receipt.nodeToken + ':' + id };
    },
  };
  const im = {
    async send(request) {
      calls.push('send:' + request.recipient);
      if (request.recipient === 'ou_second' && !sendReady) throw missingPermission();
      const messageId = 'om_' + request.recipient;
      messages.set(messageId, request);
      return { remoteId: messageId, messageId };
    },
    async verify({ messageId }, request) {
      assert.deepEqual(messages.get(messageId), request);
      return true;
    },
  };
  const publish = () => publishWikiMinutes(queue, wiki, plan, { enabled: true });
  const notify = (publication) =>
    notifyPublishedMinutes(
      queue,
      im,
      {
        ...publication,
        notification: {
          planKey: plan.key,
          title: plan.title,
          recipients: plan.recipients,
          url: 'https://example.feishu.cn/wiki/' + node.nodeToken,
        },
      },
      { enabled: true },
    );
  const restart = () => {
    queue.close();
    queue = new AfterMeetingQueue(file);
  };

  const incomplete = await publish();
  assert.equal(incomplete.status, 'partially_published');
  assert.deepEqual(incomplete.pendingMembers, ['ou_second']);
  await assert.rejects(notify(incomplete), { code: 'MINUTES_NOTIFICATION_PUBLICATION_INVALID' });
  assert.equal(messages.size, 0);

  grantReady = true;
  restart();
  const published = await publish();
  assert.equal(published.status, 'published');
  assert.equal(published.nodeToken, node.nodeToken);
  const partial = await notify(published);
  assert.equal(partial.status, 'notifications_incomplete');
  assert.deepEqual(partial.receipts, [{ recipient: 'ou_first', messageId: 'om_ou_first' }]);

  sendReady = true;
  restart();
  const delivered = await notify(await publish());
  assert.equal(delivered.status, 'notified');
  assert.deepEqual(delivered.receipts, [
    { recipient: 'ou_first', messageId: 'om_ou_first' },
    { recipient: 'ou_second', messageId: 'om_ou_second' },
  ]);
  assert.deepEqual(await notify(await publish()), delivered);
  assert.deepEqual(calls, [
    'create',
    'append',
    'grant:ou_first',
    'grant:ou_second',
    'grant:ou_second',
    'send:ou_first',
    'send:ou_second',
    'send:ou_second',
  ]);
});

test('minutes notifications do not repeat sends with unknown outcomes', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-minutes-unknown-'));
  const queue = new AfterMeetingQueue(join(dir, 'queue.sqlite'));
  t.after(() => {
    queue.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let attempts = 0;
  const adapter = {
    async send() {
      attempts++;
      throw Error('connection lost before response');
    },
  };
  const publication = {
    status: 'published',
    contentVerified: true,
    nodeToken: 'MinutesNode',
    notification: {
      planKey: 'meeting-minutes',
      title: '项目进展',
      recipients: ['ou_first'],
      url: 'https://example.feishu.cn/wiki/MinutesNode',
    },
  };
  for (let round = 0; round < 2; round++) {
    const result = await notifyPublishedMinutes(queue, adapter, publication, { enabled: true });
    assert.equal(result.status, 'notifications_incomplete');
    assert.equal(result.pending[0].executionStatus, 'unknown');
  }
  assert.equal(attempts, 1);
});
