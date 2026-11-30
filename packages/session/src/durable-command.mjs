import { PersistenceError } from './persistence.mjs';

// 保存型 HTTP 端点的共用 ACK 语义（方案 6.1）：同步接纳后等待 durable，成功码由端点传入。
// 无引擎时保持现行为：不等待、不声明持久化（persisted:false），也不伪造 operationId。
export const COMMAND_TIMEOUT_MS = 5000;

// 6.1 旧 generation 命令一律 409：任何副作用都不得发生。
// 未携带 bindingGeneration 的调用方不参与世代判定（保持该端点现行为）。
export function staleGeneration({ body, generation, expectedGeneration }) {
  if (body?.bindingGeneration == null) return false;
  if (!Number.isInteger(generation) || !Number.isInteger(expectedGeneration)) return false;
  return body.bindingGeneration !== expectedGeneration;
}

// committed → 端点原成功码 + persisted/operationId；unknown 或确定拒绝 → 503；
// 错误只携带稳定错误码与 retryable，不泄漏 URL/凭据/原始 stderr。
// success 为该端点的原成功响应体（如 {saved:true}），不把请求体回显给调用方。
export async function settleDurableCommand({
  engine,
  receipt,
  generation = null,
  status = 200,
  success = {},
  timeoutMs = COMMAND_TIMEOUT_MS,
}) {
  const operationId = receipt?.operationId ?? null;
  const payload = { ...success, operationId, ...(generation == null ? {} : { bindingGeneration: generation }) };
  if (!engine || !operationId) return { status, payload: { ...payload, persisted: false } };
  try {
    const outcome = await engine.durable(receipt, { timeoutMs });
    if (outcome.status === 'unknown')
      return { status: 503, payload: { code: 'COMMIT_UNKNOWN', operationId, retryable: true } };
    return { status, payload: { ...payload, persisted: true } };
  } catch (error) {
    const code = error instanceof PersistenceError && error.code ? error.code : 'PERSISTENCE_REJECTED';
    return {
      status: 503,
      payload: { code, operationId, retryable: error instanceof PersistenceError && error.retryable === true },
    };
  }
}

// 单个保存型操作的完整顺序：复核 generation → 同步执行本地接纳（execute 返回该操作的 receipt）
// → 等待 durable → 映射端点成功码。
// execute 抛出的 PersistenceError 说明引擎确定拒绝（投影零变更）：直接映射 503，不伪装成端点成功码。
export async function handleDurableCommand({
  engine,
  body = {},
  generation = null,
  expectedGeneration = null,
  status = 200,
  success = {},
  timeoutMs = COMMAND_TIMEOUT_MS,
  execute,
}) {
  if (staleGeneration({ body, generation, expectedGeneration })) {
    return { status: 409, payload: { code: 'STALE_BINDING', retryable: false } };
  }
  let receipt = null;
  try {
    receipt = (await execute()) ?? null;
  } catch (error) {
    if (error instanceof PersistenceError) {
      return {
        status: 503,
        payload: { code: error.code, operationId: receipt?.operationId ?? null, retryable: error.retryable === true },
      };
    }
    throw error;
  }
  return settleDurableCommand({ engine, receipt, generation, status, success, timeoutMs });
}
