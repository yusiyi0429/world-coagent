const EXCLUDABLE = new Set(['briefing', 'sources', 'transcript', 'summary', 'intermediate', 'anticipation', 'history']);
const fail = (code) => Object.assign(Error(code), { code });

// 仅控制当前 context 的输入子集；不存正式事实、不写平台、不恢复跨进程覆盖。
export function createInputControls({ getScope, redact = (text) => text, clock = Date.now } = {}) {
  let scopeKey,
    revision = 0,
    briefingOverride = null,
    excluded = [],
    savedAt = null;
  const state = () => {
    const scope = getScope();
    const key = scope?.meetingId ? JSON.stringify([scope.meetingId, scope.contextId ?? null]) : null;
    if (key !== scopeKey) {
      scopeKey = key;
      revision++;
      briefingOverride = null;
      excluded = [];
      savedAt = null;
    }
    return {
      scopeKey,
      revision,
      briefingOverride,
      excluded: [...excluded],
      savedAt,
      persistence: 'temporary_process_context',
    };
  };
  const command = (body) => {
    const current = state();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('INPUT_COMMAND_INVALID');
    if (!current.scopeKey || body.expectedScope !== current.scopeKey) throw fail('INPUT_SCOPE_CHANGED');
    if (body.action === 'restore') {
      briefingOverride = null;
      excluded = [];
    } else if (body.action === 'save') {
      if (
        (body.briefingOverride !== null &&
          (typeof body.briefingOverride !== 'string' || body.briefingOverride.length > 6000)) ||
        !Array.isArray(body.excluded) ||
        body.excluded.some((kind) => !EXCLUDABLE.has(kind))
      )
        throw fail('INPUT_SETTINGS_INVALID');
      briefingOverride = body.briefingOverride === null ? null : redact(body.briefingOverride);
      excluded = [...new Set(body.excluded)];
    } else throw fail('INPUT_COMMAND_INVALID');
    revision++;
    savedAt = clock();
    return state();
  };
  return { state, command };
}
