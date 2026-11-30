import process from 'node:process';
import { realpathSync, statSync } from 'node:fs';

// 发布只接受不可变镜像摘要，避免同名 tag 在构建后被替换。
const image = (process.env.NEXUS_DEMO_IMAGE ?? '').trim();
const data = (process.env.NEXUS_DEMO_DATA ?? '').trim();
const envFile = (process.env.NEXUS_DEMO_ENV ?? '').trim();
let code = null;
if (!/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image)) code = 'DEMO_IMAGE_DIGEST_REQUIRED';
else if (!data.startsWith('/') || data === '/') code = 'DEMO_DATA_PATH_INVALID';
else if (!envFile.startsWith('/') || envFile === '/') code = 'DEMO_ENV_PATH_INVALID';
else if (data === envFile || envFile.startsWith(data + '/')) code = 'DEMO_SECRET_PATH_UNSAFE';
else {
  try {
    const envStat = statSync(envFile);
    if (!envStat.isFile() || (envStat.mode & 0o077) !== 0) code = 'DEMO_ENV_PERMISSIONS_INVALID';
    const realData = realpathSync(data);
    const realEnv = realpathSync(envFile);
    if (!code && (realData === realEnv || realEnv.startsWith(realData + '/'))) code = 'DEMO_SECRET_PATH_UNSAFE';
    const dataStat = statSync(data);
    if (!code && !dataStat.isDirectory()) code = 'DEMO_DATA_PATH_INVALID';
  } catch {
    code = 'DEMO_PATH_NOT_FOUND';
  }
}
if (code) {
  console.error(JSON.stringify({ type: 'release.invalid', code }));
  process.exitCode = 1;
} else {
  console.log(
    JSON.stringify({
      ready: true,
      image: image.replace(/@sha256:.+$/, '@sha256:<redacted>'),
      data: true,
      envFile: true,
    }),
  );
}
