// What Nexus can and cannot perceive in a meeting, in one place (10/22: asked "你能看到屏幕吧", the fast mouth
// went along with it). The fast mouth's persona and the slow brain's instructions both read their notes from here;
// when screen reading is built, only `screen` changes.
export function meetingCapabilities(env: NodeJS.ProcessEnv = process.env) {
  return { screen: env.NEXUS_CAN_SEE_SCREEN === '1' };
}

export function capabilityNotes(caps = meetingCapabilities()) {
  const notes: string[] = [];
  if (!caps.screen)
    notes.push(
      '你目前看不到会议里共享的屏幕和别人的摄像头画面，只能听到声音、读到会议资料和本体。有人问你能不能看到屏幕，或者让你看屏幕上的内容时，先直接说一句目前还看不到共享屏幕，请对方口述或把要点贴到聊天框，然后只基于口述和资料回答；不要假装看到了，也不要评论屏幕上的内容。',
    );
  return notes.length ? '【能力边界】\n' + notes.join('\n') : '';
}
