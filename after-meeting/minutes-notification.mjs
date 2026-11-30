import { digest, executeEffectOnce, effectDiagnostics } from './queue.mjs';
import { nexusMeetingIdentity } from '@nexus/meeting/meeting-identity.mjs';
const fail = (code) => Object.assign(Error(code), { code });
export function createMinutesNotificationAdapter({ cli }) {
  const call = async (args, signal) => {
    const r = await cli([...args, '--as', 'user', '--format', 'json'], { signal });
    if (r?.ok !== true || r.identity !== 'user') throw fail('MINUTES_NOTIFICATION_IDENTITY_INVALID');
    return r.data;
  };
  return {
    async send({ recipient, text, idempotencyKey }, { signal } = {}) {
      const d = await call(
        ['im', '+messages-send', '--user-id', recipient, '--text', text, '--idempotency-key', idempotencyKey],
        signal,
      );
      if (!/^om_[A-Za-z0-9_]+$/u.test(d?.message_id || '')) throw fail('MINUTES_NOTIFICATION_RECEIPT_INVALID');
      return { remoteId: d.message_id, messageId: d.message_id };
    },
    async verify(receipt, { text }, { signal } = {}) {
      const d = await call(['im', '+messages-mget', '--message-ids', receipt.messageId, '--no-reactions'], signal);
      const m = d?.messages?.find((m) => m.message_id === receipt.messageId);
      return (
        !!m &&
        m.msg_type === 'text' &&
        m.content === text &&
        (m.sender?.open_id || m.sender?.id) === nexusMeetingIdentity.openId
      );
    },
  };
}
// The caller supplies only the fresh publication result (including its current actual attendee list).
export async function notifyPublishedMinutes(queue, adapter, publication, { enabled = false, signal } = {}) {
  if (!enabled) return { status: 'notifications_disabled', externalWrites: false };
  const n = publication?.notification;
  if (
    publication?.status !== 'published' ||
    publication.contentVerified !== true ||
    !n ||
    !n.planKey ||
    !Array.isArray(n.recipients) ||
    !n.recipients.length ||
    new Set(n.recipients).size !== n.recipients.length ||
    n.recipients.some((id) => !/^ou_[A-Za-z0-9_]+$/u.test(id) || id === nexusMeetingIdentity.openId) ||
    !/^https:\/\/example\.feishu\.cn\/wiki\/[A-Za-z0-9]+$/u.test(n.url || '') ||
    n.url !== 'https://example.feishu.cn/wiki/' + publication.nodeToken
  )
    throw fail('MINUTES_NOTIFICATION_PUBLICATION_INVALID');
  const text =
      '会议纪要已整理：' +
      String(n.title || '会议纪要')
        .replace(/[\r\n]/gu, ' ')
        .slice(0, 180) +
      '\n' +
      n.url,
    receipts = [],
    pending = [];
  for (const recipient of n.recipients) {
    signal?.throwIfAborted();
    const key = n.planKey + ':notify:' + recipient,
      request = { recipient, text, idempotencyKey: 'after-' + digest([n.planKey, recipient]).slice(0, 40) },
      existing = queue.effect(key);
    if (existing && existing.request_hash !== digest(request)) throw fail('NOTIFICATION_PLAN_CHANGED');
    try {
      if (existing?.receipt?.messageId) {
        if (await adapter.verify(existing.receipt, request, { signal })) {
          queue.settleEffect(key, digest(request), 'verified', existing.receipt);
          receipts.push({ recipient, messageId: existing.receipt.messageId });
          continue;
        }
        pending.push({ recipient, code: 'NOTIFICATION_READBACK_MISMATCH' });
        continue;
      }
      const result = await executeEffectOnce(queue, {
        key,
        request,
        enabled: true,
        perform: () => adapter.send(request, { signal }),
        readBack: async (receipt) => ({
          verified: await adapter.verify(receipt, request, { signal }),
          remoteId: receipt.remoteId,
          requestHash: digest(request),
        }),
      });
      if (result.status === 'verified') receipts.push({ recipient, messageId: result.receipt.messageId });
      else pending.push({ recipient, ...effectDiagnostics(result) });
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      pending.push({ recipient, ...effectDiagnostics(error) });
    }
  }
  return { status: pending.length ? 'notifications_incomplete' : 'notified', receipts, pending, externalWrites: true };
}
