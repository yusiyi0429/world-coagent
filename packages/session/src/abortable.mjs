// Enforce cancellation even if an adapter never settles after receiving abort.
export function abortable(operation, parent, timeoutMs) {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timer =
    timeoutMs == null
      ? null
      : setTimeout(
          () =>
            controller.abort(Object.assign(new Error('Operation deadline exceeded'), { code: 'OPERATION_DEADLINE' })),
          timeoutMs,
        );
  return new Promise((resolve, reject) => {
    const finish = (fn, value) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      fn(value);
    };
    const cancel = () => finish(reject, signal.reason || new Error('Operation cancelled'));
    if (signal.aborted) {
      cancel();
      return;
    }
    signal.addEventListener('abort', cancel, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation(signal);
      })
      .then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
  });
}
