// FastSlow 生命周期事件分类策略：飞书与本地 live 模式共用同一份记录清单，
// 保证两侧 session（含持久化投影）对同一事件流有一致的接纳边界。
// 只记录生命周期事实；trace/record 等大体量诊断字段不进入 session。
export const fastslowRecordedEventTypes = [
  'question.accepted','answer.generated','answer.delivered','answer.failed','answer.stopped','answer.first_audio',
  'answer.first_audio_timeout','answer.rag_sent','answer.supplement_spoken','slow.finished','slow.failed',
  'slow.dropped','realtime.connected','realtime.connect_failed','realtime.closed','realtime.dialog_error',
  'briefing.updated','briefing.anticipated','briefing.refreshed','answer.superseded',
  'question.waiting_continuation','window.opened','window.closed','slow.started','tts.sentence','tts.ended',
  'audio.playback','audio.write_failed','audio.dropped_while_speaking','visual.started','visual.shown',
  'visual.failed','answer.interrupted','bargein.duck','bargein.resumed','bargein.ignored',
  'bargein.finishing_sentence','slow.kept','slow.cancelled','slow.to_chat','slow.retry',
  'interjection.started','interjection.dropped','bargein.failed','ptt.down','ptt.up','ptt.rejoined',
  'answer.correction_ready','slow.hedged','visual.retry','question.dropped','slow.outcome','slow.deferred',
  'question.corrected','question.recaptioned','handoff.made','handoff.kept','handoff.fallback',
  'earlier.summarized','earlier.failed','slow.hand_raised','slow.hand_called','supplement.filler',
  'supplement.filler_spoken','question.waiting_release','wake_mode','chat.queued','chat.posted','chat.failed','slow.closed',
  'answer.check_folded','note.posted','notice.queued','notice.started','notice.outcome',
];
