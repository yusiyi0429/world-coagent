// Login service for the keyboard-mic helper (macOS launchd) and the wake-mode policy it runs with.

export const LABEL = 'com.tkos.nexus-ptt';
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// keytap is the launchd program (it alone needs Accessibility) and runs the node helper as its child.
export function buildPlist({
  keytap,
  node,
  script,
  args,
  workingDirectory,
  log,
  path = '/usr/bin:/bin:/usr/sbin:/sbin',
  env = {},
}) {
  const program = [keytap, ...args, '--spawn', node, script, '--from-stdin', '--keep-voice-wake', ...args];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>${program.map((a) => '<string>' + xml(a) + '</string>').join('')}</array>
  <key>WorkingDirectory</key><string>${xml(workingDirectory)}</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${xml(path)}</string>${Object.entries(env)
    .map(([k, v]) => '<key>' + xml(k) + '</key><string>' + xml(v) + '</string>')
    .join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

// Which wake mode Nexus should be in.
// Manual run (keepVoice false): push-to-talk for as long as the helper runs, re-asserted every tick
// (a Nexus restart falls back to voice).
// Login service (keepVoice true): calling the name stays the default for everyone in the meeting;
// the first button press switches to push-to-talk, and idleMs without a press switches back.
export function createModeKeeper({ send, keepVoice = false, idleMs = 10 * 60_000, clock = Date.now }) {
  let mode = keepVoice ? 'voice' : null,
    lastPress = -Infinity;
  return {
    get mode() {
      return mode;
    },
    async start() {
      if (!keepVoice) {
        mode = 'ptt';
        return send('/wake-mode', { mode: 'ptt' });
      }
    },
    async beforePress() {
      lastPress = clock();
      if (mode !== 'ptt') {
        mode = 'ptt';
        await send('/wake-mode', { mode: 'ptt' });
      }
    },
    async tick({ open = false } = {}) {
      if (mode !== 'ptt' || open) return;
      if (keepVoice && clock() - lastPress >= idleMs) {
        mode = 'voice';
        return send('/wake-mode', { mode: 'voice' });
      }
      return send('/wake-mode', { mode: 'ptt' });
    },
    async stop() {
      if (mode === 'ptt') {
        mode = 'voice';
        return send('/wake-mode', { mode: 'voice' });
      }
    },
  };
}
