import { mkdir, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';

export function initialMeeting(config) {
  if (!config.NEXUS_MEETING_NO) {
    if (config.NEXUS_MEETING_ID) throw new Error('Meeting instance requires a meeting number');
    return { no: '', id: '', title: 'Nexus 等待入会' };
  }
  if (!/^\d{9,12}$/.test(config.NEXUS_MEETING_NO)) throw new Error('Invalid meeting number');
  if (config.NEXUS_MEETING_ID && !/^\d{15,22}$/.test(config.NEXUS_MEETING_ID))
    throw new Error('Invalid meeting instance');
  return { no: config.NEXUS_MEETING_NO, id: config.NEXUS_MEETING_ID || '', title: config.NEXUS_MEETING_TITLE || '' };
}

export async function writeControlFiles(config) {
  await mkdir(config.NEXUS_DATA_DIR, { recursive: true, mode: 0o700 });
  for (const [name, key] of [
    ['control-token', 'NEXUS_CONTROL_TOKEN'],
    ['camera-token', 'NEXUS_CAMERA_TOKEN'],
  ]) {
    if (!/^[a-f0-9]{64}$/.test(config[key] || '')) throw new Error('Invalid ' + key);
    const path = join(config.NEXUS_DATA_DIR, name);
    await writeFile(path, config[key], { mode: 0o600 });
    await chmod(path, 0o600);
  }
}
