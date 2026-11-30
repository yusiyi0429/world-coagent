import { PersistenceError } from '@nexus/session/persistence.mjs';
import { settleDurableCommand } from '@nexus/session/durable-command.mjs';

// /native-events 的 ACK 语义（方案 6.1/6.2）：
// 顺序为「整批验证 → 查原 receipt → 复核 bindingGeneration → 同步接纳 → 等待 durable → 200」。
// 旧世代的历史批次若已有原 receipt，返回该批次既有结果语义，不改写新世代状态；
// 只有无原 receipt 的旧世代批次才 409 STALE_BINDING。
// 200 仅表示该批完整验证后的权威输入、receipt 与 checkpoint 已原子提交。
// durable 等待与错误映射复用 durable-command.mjs 的共用实现，避免第二份 ACK 语义：
// unknown → 503 COMMIT_UNKNOWN（可重试，operationId 稳定）；确定拒绝 → 503 携带引擎错误码。
// 无引擎（部署未配置 NEXUS_STORAGE_BACKEND=postgres）时保持旧行为：
// 内存投影，响应不含持久化声明；部署模式开关由 T6 配置门控统一接线。
export const NATIVE_ACK_TIMEOUT_MS = 5000;

export async function handleNativeEvents({
  body,
  captions,
  materials,
  engine,
  getBindingGeneration,
  timeoutMs = NATIVE_ACK_TIMEOUT_MS,
}) {
  if (engine && body?.protocolVersion === 2) {
    // 1. 整批验证（含跨会身份）：任何一条非法都在产生副作用之前失败。
    const verified = captions.verifyBatch(body);
    // 2. 查原 receipt：命中即返回既有结果语义，不重新接纳。
    const known = captions.batchOf(body.operationId);
    const generation = getBindingGeneration();
    // 3. 复核 generation：仅无原 receipt 的旧世代批次判 409。
    if (!known && Number.isInteger(body.bindingGeneration) && body.bindingGeneration !== generation) {
      return { status: 409, payload: { code: 'STALE_BINDING', retryable: false } };
    }
    if (known) {
      return settleDurableCommand({
        engine,
        receipt: known.receipt,
        generation: known.bindingGeneration ?? generation,
        status: 200,
        success: { ok: true },
        timeoutMs,
      });
    }
    // 4. 同步接纳：整批（含 checkpoint）一次原子接纳；被引擎拒绝时整批不宣称持久化。
    let result;
    try {
      result = captions.acceptBatch(body, verified.captions);
    } catch (error) {
      if (error instanceof PersistenceError) {
        return { status: 503, payload: { code: error.code, retryable: error.retryable === true } };
      }
      throw error;
    }
    // materials/roster 是可重建投影，随批次一同验证，但不纳入持久化 ACK 声明
    materials.ingest(body);
    if (result.receipt) {
      // 5. 等待 durable → 200
      return settleDurableCommand({
        engine,
        receipt: result.receipt,
        generation,
        status: 200,
        success: { ok: true },
        timeoutMs,
      });
    }
    // 零新增且无原 receipt（如全新批次全被过滤）：无可等待的权威写，不宣称持久化
    return { status: 200, payload: { ok: true, persisted: false, bindingGeneration: generation } };
  }
  // v1 兼容边界：旧形状与无引擎部署都走内存投影，不等待持久化
  captions.ingest(body);
  materials.ingest(body);
  return { status: 200, payload: { ok: true } };
}
