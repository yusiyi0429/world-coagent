// /readyz 的存储就绪判定（方案 8.4）：只读引擎已发布的缓存状态，不查库、不发起实时依赖检查。
// 无引擎（fixture/内存模式）视为 ready：内存投影没有外部存储依赖。
// 有引擎时任意 lane 冻结（unknown）或故障关闭（closed）都不 ready，并附脱敏原因码。
// 原因码只含 meeting id 与 lane 状态，不含 URL、凭据、驱动原始异常。
export function readinessResponse({ closing = false, engine = null } = {}) {
  if (closing) return { status: 503, payload: { status: 'not_ready', code: 'CLOSING' } };
  if (!engine) return { status: 200, payload: { status: 'ready', mode: 'memory' } };
  if (typeof engine.status !== 'function')
    return { status: 503, payload: { status: 'not_ready', code: 'STORAGE_STATUS_UNAVAILABLE' } };
  let status;
  try {
    status = engine.status();
  } catch {
    // 引擎状态读取异常按 not ready 处理：不吞成 ready，也不把原始异常暴露给调用方。
    return { status: 503, payload: { status: 'not_ready', code: 'STORAGE_STATUS_UNAVAILABLE' } };
  }
  const lanes = Object.entries(status?.lanes ?? {});
  const unknown = lanes.filter(([, lane]) => lane?.state === 'unknown').map(([meetingId]) => meetingId);
  const closed = lanes.filter(([, lane]) => lane?.state === 'closed').map(([meetingId]) => meetingId);
  if (unknown.length) return { status: 503, payload: { status: 'not_ready', code: 'LANE_UNKNOWN', meetings: unknown } };
  if (closed.length) return { status: 503, payload: { status: 'not_ready', code: 'LANE_CLOSED', meetings: closed } };
  return { status: 200, payload: { status: 'ready', mode: 'postgres' } };
}
