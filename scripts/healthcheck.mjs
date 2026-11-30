// 容器 HEALTHCHECK timeout 为 5s：三个子检查并发且共享 4s 总预算，避免串行请求超出总 deadline。
// /healthz 为缓存存活，/readyz 为存储就绪（内存模式恒 ready；有引擎时 lane 未知/关闭即 503）。
// 存储未就绪不算容器存活失败之外的额外信号：这里据实把 readyz 纳入健康判定。
const deadline = AbortSignal.timeout(4000);
const [response, desktop, readyResponse] = await Promise.all([
  fetch('http://127.0.0.1:14682/healthz', { signal: deadline }),
  fetch('http://127.0.0.1:6080/', { signal: deadline }),
  fetch('http://127.0.0.1:14682/readyz', { signal: deadline }),
]);
const state = await response.json();
if (!response.ok || !state.ok || state.agentMode !== 'fast_slow' || !desktop.ok || !readyResponse.ok)
  process.exitCode = 1;
