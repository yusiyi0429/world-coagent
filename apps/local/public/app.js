const $ = (id) => document.getElementById(id);
const socket = new WebSocket('ws://' + location.host + '/events');
let audio = null;
let gain = null;
let scheduledUntil = 0;
let playing = new Set();
let microphone = null;
let capture = null;
let voice = false;
let generation = 0;
let activeAudioId = null;
let scheduledSamples = 0;
let playbackTimers = new Set();
let promptScope = null;
let inputScope = null;
const inputKinds = ['briefing', 'sources', 'transcript', 'summary', 'intermediate', 'anticipation', 'history'];
const inputLabels = {
  briefing: '简报',
  sources: '资料',
  transcript: '会议记录',
  summary: '前半场摘要',
  intermediate: '快答或研究结果',
  anticipation: '滚动预判',
  history: '合法已播历史',
};
$('input-save').onclick = async () => {
  try {
    await post('/api/inputs', {
      action: 'save',
      expectedScope: inputScope,
      briefingOverride: $('briefing-use-override').checked ? $('briefing-override').value : null,
      excluded: inputKinds.filter((kind) => !$('include-' + kind).checked),
    });
    $('input-message').textContent = '本场设置已保存，下一次新请求使用；实际采用请看调用记录。';
  } catch (error) {
    $('input-message').textContent = error.message;
  }
};
$('input-restore').onclick = async () => {
  try {
    await post('/api/inputs', { action: 'restore', expectedScope: inputScope });
    $('input-message').textContent = '下一次新请求恢复默认材料。编辑框保留未提交草稿。';
  } catch (error) {
    $('input-message').textContent = error.message;
  }
};
function showExecution(record, envelope) {
  const root = $('execution-detail');
  root.replaceChildren();
  const view = (title, value) => {
    const item = document.createElement('details'),
      heading = document.createElement('summary'),
      body = document.createElement('pre');
    heading.textContent = title;
    body.textContent = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    item.append(heading, body);
    root.append(item);
  };
  view('执行身份与状态', {
    callId: record.callId,
    status: record.status,
    attempt: record.attempt,
    channel: record.channel,
    persistence: envelope.persistence,
    prompt: record.prompt,
    inputPolicy: record.inputPolicy,
    omissions: record.omissions,
  });
  if (!record.request) {
    view('请求未完整采集', record.omissions);
    return;
  }
  const request = record.request,
    messages = request.messages ?? request.input ?? [];
  view('真正发送的 system', request.system ?? request.instructions ?? '');
  for (const part of record.inputComposition?.system?.parts ?? []) view('本地只读底稿 · ' + part.name, part.text);
  for (const message of messages.slice(0, -1)) view('实际历史 · ' + message.role, message.content);
  for (const block of record.inputComposition?.blocks ?? []) {
    const loc = block.location,
      content = messages[loc.messageIndex]?.content;
    const text = Array.isArray(content)
      ? content[loc.contentIndex]?.text
      : String(content ?? '').slice(loc.start, loc.end);
    view(block.title, text ?? '本块未完整采集');
    view(block.title + ' · 来源、版本与范围', block);
  }
  const last = messages.at(-1)?.content;
  view(
    Array.isArray(last) ? '本次问题（实际请求）' : '末条用户输入（旧协议含参考材料）',
    Array.isArray(last) ? last.at(-1)?.text : last,
  );
  view(
    '取舍与本场设置',
    record.inputComposition
      ? { control: record.inputComposition.control, omissions: record.inputComposition.omissions }
      : '旧记录未采集分块信息，查看原始请求',
  );
  view('原始发送体', request);
}
$('load-executions').onclick = async () => {
  try {
    const scope = inputScope,
      response = await fetch('/api/executions'),
      data = await response.json();
    if (!response.ok) throw Error(data.code);
    if (scope !== inputScope) return;
    const root = $('execution-list');
    root.replaceChildren();
    if (!data.executions.length) paragraph('本场尚无可读的实际模型调用。', root);
    for (const execution of data.executions.slice().reverse()) {
      const button = document.createElement('button');
      button.className = 'quiet';
      button.textContent = execution.callId;
      button.onclick = async () => {
        try {
          const response = await fetch('/api/executions/' + execution.callId),
            data = await response.json();
          if (scope !== inputScope) return;
          if (!response.ok) {
            $('execution-detail').replaceChildren();
            throw Error(data.code);
          }
          showExecution(data.record, data);
        } catch (error) {
          $('input-message').textContent = error.message;
        }
      };
      root.append(button);
    }
  } catch (error) {
    $('input-message').textContent = error.message;
  }
};

$('prompt-select').onclick = async () => {
  try {
    const selector = { name: $('prompt-name').value.trim() };
    const value = $('prompt-version').value.trim();
    selector[$('prompt-kind').value] = $('prompt-kind').value === 'version' ? Number(value) : value;
    await post('/api/prompts', {
      action: 'select',
      role: $('prompt-role').value,
      selector,
      expectedScope: promptScope,
    });
    $('prompt-message').textContent = '本场选择已保存。是否使用成功请看解析结果和执行快照。';
  } catch (error) {
    $('prompt-message').textContent = error.message;
  }
};
$('prompt-restore').onclick = async () => {
  try {
    await post('/api/prompts', { action: 'restore', expectedScope: promptScope });
    $('prompt-message').textContent = '已恢复本场默认。慢思考从下一题使用，快口从下次重连使用。';
  } catch (error) {
    $('prompt-message').textContent = error.message;
  }
};

async function enableAudio() {
  audio ||= new AudioContext();
  if (!gain) {
    gain = audio.createGain();
    gain.connect(audio.destination);
  }
  await audio.resume();
}

function stopAudio() {
  generation++;
  for (const timer of playbackTimers) clearTimeout(timer);
  playbackTimers.clear();
  for (const source of playing) {
    try {
      source.stop();
    } catch {}
  }
  playing.clear();
  scheduledUntil = 0;
  activeAudioId = null;
  scheduledSamples = 0;
  if (gain) gain.gain.value = 1;
}

socket.onmessage = async (event) => {
  const message = JSON.parse(event.data);
  if (message.type === 'audio.stop') return stopAudio();
  if (message.type === 'audio.gain' && gain) {
    gain.gain.value = message.value;
    return;
  }
  if (message.type === 'audio') {
    if (!audio || audio.state !== 'running') {
      $('message').textContent = '请点击发送问题，启用浏览器音频。';
      return;
    }
    if (activeAudioId !== message.id) scheduledSamples = 0;
    activeAudioId = message.id;
    const bytes = Uint8Array.from(atob(message.pcm), (c) => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    const buffer = audio.createBuffer(1, bytes.length / 2, message.rate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < channel.length; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);
    playing.add(source);
    scheduledSamples += channel.length;
    const completedSamples = scheduledSamples;
    const version = generation;
    source.onended = () => {
      playing.delete(source);
      if (version === generation && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'audio.progress', id: message.id, samples: completedSamples }));
      }
    };
    const start = Math.max(audio.currentTime + 0.03, scheduledUntil);
    source.start(start);
    scheduledUntil = start + buffer.duration;
  }
  if (message.type === 'audio.end' && activeAudioId === message.id) {
    const version = generation;
    const acknowledge = () => {
      if (version !== generation || socket.readyState !== WebSocket.OPEN) return;
      if (audio.state !== 'running' || audio.currentTime < scheduledUntil) {
        const timer = setTimeout(() => {
          playbackTimers.delete(timer);
          acknowledge();
        }, 100);
        playbackTimers.add(timer);
        return;
      }
      socket.send(JSON.stringify({ type: 'audio.played', id: message.id }));
    };
    acknowledge();
  }
};

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.code || '请求失败');
  return data;
}

function report(error) {
  $('message').textContent = error.message || '操作失败';
}

$('ask').onclick = async () => {
  try {
    await enableAudio();
    await post('/api/question', { text: $('question').value });
    $('message').textContent = '问题已提交';
  } catch (error) {
    report(error);
  }
};
$('add-context').onclick = async () => {
  try {
    await post('/api/context', { text: $('context').value });
    $('context').value = '';
  } catch (error) {
    report(error);
  }
};
$('stop').onclick = async () => {
  stopAudio();
  try {
    await post('/api/stop', {});
  } catch (error) {
    report(error);
  }
};
$('reset').onclick = async () => {
  stopAudio();
  try {
    await post('/api/reset', {});
    $('message').textContent = '当前上下文已清空';
  } catch (error) {
    report(error);
  }
};
$('voice').onclick = async () => {
  try {
    if (voice) {
      capture?.disconnect();
      microphone?.getTracks().forEach((track) => track.stop());
      await post('/api/input', { mode: 'text' });
      voice = false;
    } else {
      await enableAudio();
      microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      await post('/api/input', { mode: 'voice' });
      await audio.audioWorklet.addModule('/capture-worklet.js');
      capture = new AudioWorkletNode(audio, 'pcm-capture');
      capture.port.onmessage = (event) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(event.data);
      };
      const source = audio.createMediaStreamSource(microphone);
      source.connect(capture);
      capture.connect(audio.destination);
      voice = true;
    }
    $('voice').textContent = voice ? '结束语音' : '开始语音';
    $('message').textContent = voice ? '麦克风已开启，叫 Nexus 后提问。建议使用耳机。' : '麦克风已关闭';
  } catch (error) {
    microphone?.getTracks().forEach((track) => track.stop());
    report(error);
  }
};

function paragraph(text, parent) {
  const p = document.createElement('p');
  p.textContent = text;
  parent.append(p);
}

async function refresh() {
  try {
    const state = await (await fetch('/api/state')).json();
    if (state.inputs) {
      if (inputScope !== state.inputs.scopeKey) {
        $('execution-list').replaceChildren();
        $('execution-detail').replaceChildren();
      }
      inputScope = state.inputs.scopeKey;
      $('input-status').textContent =
        '当前已保存设置：' +
        (state.inputs.briefingOverride === null ? '自动简报' : '本场人工简报') +
        '；不带：' +
        (state.inputs.excluded.map((kind) => inputLabels[kind]).join('、') || '无') +
        '；修订 ' +
        state.inputs.revision +
        (state.mode === 'mock' ? '。当前离线夹具不证明材料设置已进入真实模型。' : '');
    }
    if (state.prompts) {
      promptScope = state.prompts.scopeKey;
      $('prompt-status').textContent =
        (state.prompts.configured ? 'Prompt Management 已配置' : 'Prompt Management 未配置，使用内置默认') +
        (state.prompts.issue ? ' · ' + state.prompts.issue : '') +
        (['fixture', 'injected'].includes(state.prompts.executionMode)
          ? ' · 当前夹具不验证平台提示词生效'
          : state.prompts.executionMode === 'text'
            ? ' · 文字模式不调用语音快口'
            : '');
      $('prompt-proof').textContent = JSON.stringify(
        { selections: state.prompts.selections, activeFast: state.prompts.activeFast, last: state.prompts.last },
        null,
        2,
      );
    }
    $('mode').textContent = state.mode === 'mock' ? '离线夹具' : '真实服务';
    $('description').textContent =
      state.mode === 'mock'
        ? '公开测试资料：测试接口计划周五交付，周四可以先做只读演示。可验证快答、慢思考、停止和上下文。'
        : '当前使用真实模型与语音服务。文字输入采用审核后 TTS；语音输入连接火山实时对话。';
    $('voice').disabled = state.mode !== 'live';
    $('board').replaceChildren();
    paragraph(state.board.label || '等待提问', $('board'));
    for (const point of state.board.points || []) paragraph(point.text || '', $('board'));
    for (const row of state.board.rows || []) paragraph(JSON.stringify(row), $('board'));
    window.NexusMeetingBoard?.draw($('canvas').getContext('2d'), state.board, performance.now());
    $('answers').replaceChildren();
    for (const event of state.events
      .filter((e) => ['answer.generated', 'answer.supplement_spoken'].includes(e.type))
      .slice(-5)) {
      paragraph(event.payload.text || '', $('answers'));
    }
    $('evidence').replaceChildren();
    for (const evidence of state.board.evidence || []) {
      const quote = document.createElement('blockquote');
      quote.textContent = evidence.title + ' · ' + (evidence.version || evidence.date || '') + '\n' + evidence.quote;
      $('evidence').append(quote);
    }
    $('chat').textContent = state.board.chat?.text || '';
    $('transcript').replaceChildren();
    for (const line of state.transcript.slice(-12))
      paragraph((line.participantName || '混音') + '：' + line.text, $('transcript'));
    $('status').textContent =
      '后台思考 ' + state.agent.slowThinking + ' · 待播 ' + state.agent.slowQueue + ' · ' + state.configuration.model;
    $('events').replaceChildren();
    for (const event of state.events.slice(-40).reverse()) {
      const li = document.createElement('li');
      li.textContent =
        new Date(event.at).toLocaleTimeString() +
        '  ' +
        event.type +
        (event.payload.reason ? '  ' + event.payload.reason : '');
      $('events').append(li);
    }
  } catch (error) {
    report(error);
  }
}
socket.onclose = () => {
  stopAudio();
  microphone?.getTracks().forEach((track) => track.stop());
  $('message').textContent = '本地连接已断开，请刷新页面。';
};
setInterval(refresh, 500);
refresh();
