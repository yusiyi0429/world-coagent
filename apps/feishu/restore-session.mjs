export async function prepareMeetingRestore({ store, findSession, currentBinding }) {
  const expected = currentBinding();
  const match = await findSession();
  const restored = match && (await store.prepareRestore(match));
  const current = currentBinding();
  if (
    expected.target !== current.target ||
    expected.target?.meetingId ||
    expected.session !== current.session ||
    expected.generation !== current.generation ||
    expected.contextId !== current.contextId
  )
    throw Object.assign(Error('Meeting restore binding changed'), { code: 'STALE_BINDING' });
  return restored;
}
