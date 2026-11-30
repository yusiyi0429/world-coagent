(() => {
  if (!navigator.mediaDevices || window.__nexusMeetingCamera) return;
  window.__nexusMeetingCamera = true;
  const media = navigator.mediaDevices,
    originalGet = media.getUserMedia.bind(media),
    originalList = media.enumerateDevices.bind(media);
  let state = { phase: 'listening', label: '正在听会', title: 'Nexus', points: [], question: '', companyAccess: false };
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin || event.data?.type !== 'nexus-camera-board')
      return;
    const next = event.data.state;
    if (next && typeof next === 'object') state = next;
  });
  // Diagnostics: what the meeting actually sends (resolution, fps, bitrate, why it is limited).
  const peers = new Set(),
    Native = window.RTCPeerConnection,
    last = new Map();
  if (Native) {
    window.RTCPeerConnection = function (...args) {
      const pc = new Native(...args);
      peers.add(pc);
      pc.addEventListener('connectionstatechange', () => {
        if (pc.connectionState === 'closed') peers.delete(pc);
      });
      return pc;
    };
    window.RTCPeerConnection.prototype = Native.prototype;
    Object.setPrototypeOf(window.RTCPeerConnection, Native);
  }
  // What the meeting asks of our camera and its video sender: requested size/fps, bitrate caps and
  // downscaling. Read on demand with window.__nexusVideoDiag() (tools/video-diag.mjs, over the local debug port).
  const asked = [],
    senderSets = [],
    applied = [],
    tracks = [],
    keep = (list, item) => {
      list.push({ at: Date.now(), ...item });
      if (list.length > 10) list.shift();
    };
  const plain = (v) => {
    try {
      return JSON.parse(JSON.stringify(v ?? null));
    } catch {
      return String(v);
    }
  };
  // Sharper board: the meeting sends our camera as 1280x720 plus layers downscaled 4x and 8x, and
  // outside a maximised view it only sends the 4x one (320x180, 250 kbps), which is what blurs the text.
  // Every layer the meeting configures for our track is raised one step (4x -> 2x = 640x360, 8x -> 4x)
  // with a bitrate floor for its new size; the full-size layer and which layers are on stay as asked.
  const floors = { 2: 600000, 4: 250000 };
  const sharpen = (encodings) =>
    Array.isArray(encodings)
      ? encodings.map((e) => {
          const scale = Number(e?.scaleResolutionDownBy);
          if (!(scale >= 4)) return e;
          const next = scale / 2;
          return {
            ...e,
            scaleResolutionDownBy: next,
            maxBitrate: Math.max(Number(e.maxBitrate) || 0, floors[next] || 0),
          };
        })
      : encodings;
  window.__nexusSharpen = sharpen;
  if (window.RTCRtpSender?.prototype?.setParameters) {
    const set = RTCRtpSender.prototype.setParameters;
    RTCRtpSender.prototype.setParameters = function (params, ...rest) {
      let next = params;
      try {
        if (this.track?.kind === 'video') {
          if (tracks.includes(this.track) && params?.encodings)
            next = { ...params, encodings: sharpen(params.encodings) };
          keep(senderSets, {
            degradation: params?.degradationPreference,
            encodings: plain(params?.encodings),
            applied: next === params ? null : plain(next.encodings),
          });
        }
      } catch {
        next = params;
      }
      return set.call(this, next, ...rest);
    };
  }
  // The first layer setup can come with the transceiver instead of setParameters.
  if (Native?.prototype?.addTransceiver) {
    const add = Native.prototype.addTransceiver;
    Native.prototype.addTransceiver = function (trackOrKind, init, ...rest) {
      try {
        if (tracks.includes(trackOrKind) && init?.sendEncodings)
          init = { ...init, sendEncodings: sharpen(init.sendEncodings) };
      } catch {}
      return add.call(this, trackOrKind, init, ...rest);
    };
  }
  window.__nexusVideoDiag = async () => {
    const out = [];
    for (const pc of peers) {
      const senders = pc
        .getSenders()
        .filter((x) => x.track?.kind === 'video')
        .map((x) => {
          let p = {};
          try {
            p = x.getParameters();
          } catch {}
          return {
            ours: tracks.includes(x.track),
            settings: plain(x.track.getSettings()),
            contentHint: x.track.contentHint,
            degradation: p.degradationPreference,
            encodings: plain(p.encodings),
          };
        });
      const rtp = [],
        pairs = [];
      try {
        (await pc.getStats()).forEach((r) => {
          if (r.type === 'outbound-rtp' && r.kind === 'video')
            rtp.push({
              rid: r.rid,
              width: r.frameWidth,
              height: r.frameHeight,
              fps: r.framesPerSecond,
              targetKbps: r.targetBitrate ? Math.round(r.targetBitrate / 1000) : null,
              limitation: r.qualityLimitationReason,
              limitationMs: plain(r.qualityLimitationDurations),
              encoder: r.encoderImplementation,
              active: r.active,
              scale: r.scaleResolutionDownBy,
            });
          if (r.type === 'candidate-pair' && r.nominated)
            pairs.push({
              outKbps: r.availableOutgoingBitrate ? Math.round(r.availableOutgoingBitrate / 1000) : null,
              rttMs: r.currentRoundTripTime ? Math.round(r.currentRoundTripTime * 1000) : null,
            });
        });
      } catch {}
      if (senders.length || rtp.length) out.push({ state: pc.connectionState, senders, rtp, pairs });
    }
    return {
      at: new Date().toISOString(),
      peers: peers.size,
      connections: out,
      asked,
      senderSets,
      applied,
      encoders: encoders.slice(-5),
      tracks: tracks.map((t) => ({ state: t.readyState, settings: plain(t.getSettings()) })),
    };
  };
  // Some meeting builds encode with WebCodecs instead of WebRTC: record the video encoder configs they ask for.
  const encoders = [];
  if (window.VideoEncoder) {
    const configure = VideoEncoder.prototype.configure;
    VideoEncoder.prototype.configure = function (config) {
      try {
        encoders.push({
          codec: String(config.codec).slice(0, 20),
          width: config.width,
          height: config.height,
          bitrate: config.bitrate,
          framerate: config.framerate,
          mode: config.bitrateMode || config.latencyMode,
        });
        if (encoders.length > 20) encoders.shift();
      } catch {}
      return configure.call(this, config);
    };
  }
  setInterval(async () => {
    const layers = [];
    for (const pc of peers) {
      try {
        (await pc.getStats()).forEach((r) => {
          if (r.type === 'outbound-rtp' && r.kind === 'video' && r.frameWidth) {
            const prev = last.get(r.id);
            last.set(r.id, { bytes: r.bytesSent, t: r.timestamp });
            layers.push({
              width: r.frameWidth,
              height: r.frameHeight,
              fps: r.framesPerSecond,
              kbps: prev ? ((r.bytesSent - prev.bytes) * 8) / (r.timestamp - prev.t) : null,
              targetKbps: r.targetBitrate ? r.targetBitrate / 1000 : null,
              limitation: r.qualityLimitationReason,
              encoder: r.encoderImplementation,
            });
          }
        });
      } catch {}
    }
    layers.sort((a, b) => b.width - a.width);
    const enc = encoders.at(-1);
    window.postMessage(
      {
        type: 'nexus-camera-stats',
        stats: {
          ...(layers[0] || {}),
          layers: layers.length,
          peers: peers.size,
          encoders: encoders.length,
          ...(enc && !layers.length
            ? {
                width: enc.width,
                height: enc.height,
                targetKbps: enc.bitrate ? enc.bitrate / 1000 : null,
                fps: enc.framerate,
                encoder: 'webcodecs:' + enc.codec,
                limitation: enc.mode || '',
              }
            : {}),
        },
      },
      location.origin,
    );
  }, 10000);
  media.enumerateDevices = async () => {
    const devices = await originalList();
    return [
      ...devices,
      {
        kind: 'videoinput',
        deviceId: 'nexus-meeting-board',
        groupId: 'nexus-video',
        label: 'Nexus 会议画面',
        toJSON() {
          return { kind: this.kind, deviceId: this.deviceId, groupId: this.groupId, label: this.label };
        },
      },
    ];
  };
  media.getUserMedia = async (constraints) => {
    if (!constraints?.video) return originalGet(constraints);
    keep(asked, { video: plain(constraints.video) });
    // Audio always uses the original getUserMedia path and PulseAudio device.
    const audio = constraints.audio ? await originalGet({ audio: constraints.audio, video: false }) : null;
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d', { alpha: false });
    window.NexusMeetingBoard.draw(ctx, state, performance.now());
    const stream = canvas.captureStream(12),
      video = stream.getVideoTracks()[0];
    // Text-heavy content: ask the encoder to keep resolution and drop frame rate under pressure.
    try {
      video.contentHint = 'text';
    } catch {}
    tracks.push(video);
    if (tracks.length > 4) tracks.shift();
    const applyConstraints = video.applyConstraints.bind(video);
    video.applyConstraints = (c) => {
      keep(applied, { constraints: plain(c) });
      return applyConstraints(c);
    };
    const timer = setInterval(() => window.NexusMeetingBoard.draw(ctx, state, performance.now()), 83);
    const stop = video.stop.bind(video);
    video.stop = () => {
      clearInterval(timer);
      stop();
    };
    video.addEventListener('ended', () => clearInterval(timer), { once: true });
    for (const track of audio?.getAudioTracks() || []) stream.addTrack(track);
    return stream;
  };
})();
