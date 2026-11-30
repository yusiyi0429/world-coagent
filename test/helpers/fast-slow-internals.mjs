export function useRealtime(agent, realtime) {
  agent.rt = realtime;
}

export function setCurrentTurn(agent, turn) {
  agent.turn = turn;
}

export function markSpeaking(agent) {
  agent.speaking = true;
}

export function finishSpokenAnswer(agent, { replyId = 'audio' } = {}) {
  const turn = agent.turn;
  turn.firstAudioAt = agent.clock();
  agent.audioStats(turn).writtenBytes = 640;
  agent.speaking = true;
  agent.allowedReplies.add(replyId);
  agent.onTtsEnded({ reply_id: replyId }, true);
}

export async function settlePreparedSpeech(agent) {
  await agent.turn.preparedPending;
  await agent.audioChain;
}

export function receiveAsrInfo(agent, payload) {
  agent.intake.onAsrInfo(payload);
}

export function receiveAsr(agent, payload) {
  agent.intake.onAsr(payload);
}

export function receiveAsrEnded(agent) {
  agent.intake.onAsrEnded();
}

export function isPttHeld(agent) {
  return agent.intake.pttHeld;
}

export function bufferedAudioFrames(agent) {
  return agent.capture.bufferedFrames;
}

export function openQuestionWindow(agent, at, reason) {
  return agent.intake.openWindow(at, reason);
}

export function interceptQuestionWindow(agent, openWindow) {
  agent.intake.openWindow = openWindow;
}

export function prefetchedRetrieval(agent) {
  return agent.prefetch.lookup;
}

export function replacePrefetchedRetrieval(agent, prefetched) {
  agent.prefetch.lookup = prefetched;
}

export function interject(agent, segment) {
  agent.beginInterjection(segment);
  agent.checkInterjection();
}

export function raiseCorrection(agent, correction) {
  return agent.raiseCorrection(correction);
}

export function postToChat(agent, job, text, reason) {
  agent.toChat(job, text, reason);
}

export function sendSupplementToChat(agent, supplement, reason) {
  agent.supplementToChat(supplement, reason);
}

export function speakQueued(agent, item, options) {
  agent.speakQueued(item, options);
}

export function startVisual(agent, turn, visualGen) {
  agent.visualGen = visualGen;
  agent.latestAnswerId = turn.id;
  agent.startVisual(turn, { sources: [], entries: [] });
}

export function rememberHeard(agent, heard) {
  agent.played.lastHeard = heard;
}

export function recentHeard(agent) {
  return agent.played.recentHeard();
}

export function updateEarlierSummary(agent, entries) {
  agent.updateEarlier(entries);
}

export function resetEarlierSummary(agent) {
  agent.resetEarlier();
}

export function earlierSummary(agent) {
  return agent.earlier;
}

export function isEarlierSummaryBusy(agent) {
  return agent.earlierBusy;
}

export function emitEvent(agent, type, payload) {
  agent.emit(type, payload);
}
