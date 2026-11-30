import { readConfig, validateLiveConfig } from '@nexus/config/env.mjs';
import { createSlowBrain } from '@nexus/dialogue/slow-brain.mjs';
import { SpeechClient } from '@nexus/session/speech.mjs';
import { RealtimeDialog } from '@nexus/dialogue/realtime-dialog.mjs';
import { sessionConfig, fastSystemRole, baseSpeakingStyle } from '@nexus/dialogue/fast-slow.mjs';

const config = readConfig();
validateLiveConfig(config);
const report = { input: 'public_synthetic_fixture', model: 'not_run', tts: 'not_run', realtime: 'not_run' };
const signal = AbortSignal.timeout(90000);
try {
  const slow = createSlowBrain({
    key: config.MEETING_MODEL_API_KEY,
    base: config.MEETING_MODEL_BASE_URL,
    model: config.NEXUS_SLOW_MODEL || 'wangsu/claude-sonnet-5-5',
  });
  const result = await slow({
    question: '测试接口计划何时交付？只回答资料明确写出的计划时间。',
    sources: [
      {
        id: 'public-smoke@1',
        title: '公开测试资料',
        text: '测试接口计划周五交付。',
        origin: 'feishu_meeting_document',
      },
    ],
    transcript: '',
    signal,
    initialAnswerPending: true,
  });
  if (!result.speech?.includes('周五'))
    throw Object.assign(new Error('Unexpected public-fixture answer'), { code: 'SMOKE_ANSWER_MISMATCH' });
  report.model = 'passed';
  const speech = new SpeechClient({
    key: config.VOLC_SPEECH_API_KEY,
    ttsResource: config.VOLC_TTS_RESOURCE_ID,
    speaker: 'zh_male_yuanboxiaoshu_uranus_bigtts',
    sampleRate: 24000,
  });
  let bytes = 0;
  await speech.synthesize('你好，这是本地语音测试。', {
    signal,
    onAudio: (pcm) => {
      bytes += pcm.length;
    },
  });
  if (!bytes) throw Object.assign(new Error('No PCM received'), { code: 'SMOKE_AUDIO_EMPTY' });
  report.tts = 'passed';
  report.audioBytes = bytes;
  if (process.argv.includes('--voice')) {
    const dialog = new RealtimeDialog({
      apiKey: config.VOLC_REALTIME_API_KEY || config.VOLC_SPEECH_API_KEY,
      appId: config.VOLC_REALTIME_APP_ID,
      accessKey: config.VOLC_REALTIME_ACCESS_KEY,
      session: sessionConfig({
        systemRole: fastSystemRole(),
        speakingStyle: baseSpeakingStyle,
        speaker: config.VOLC_REALTIME_SPEAKER || 'zh_male_yuanboxiaoshu_uranus_bigtts',
      }),
    });
    try {
      await dialog.open();
      report.realtime = 'handshake_passed';
    } finally {
      await dialog.close();
    }
  }
} catch (error) {
  report.error = /^[A-Z0-9_]{1,80}$/.test(error.code || '') ? error.code : 'LIVE_SMOKE_FAILED';
  process.exitCode = 1;
}
console.log(JSON.stringify(report));
