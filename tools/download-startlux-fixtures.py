"""Anonymous official model downloads. No private prompts, tokens or Python files."""
import concurrent.futures
import hashlib
import json
import time
import urllib.parse
import urllib.request
from pathlib import Path

base = Path('.codex-tmp/meeting-coagent-demo/startlux-benchmark/models').resolve()
base.mkdir(parents=True, exist_ok=True)

def download(size):
    model = f'startlux-models/StartLux-Decision-v1.1-{size}-Instant-MLX-8bit'
    with urllib.request.urlopen('https://huggingface.co/api/models/' + model + '?blobs=true', timeout=30) as response:
        info = json.load(response)
    revision = info['sha']
    directory = base / model.split('/')[-1]
    directory.mkdir(exist_ok=True)
    manifest = {'model': model, 'revision': revision, 'files': [], 'source': 'official Hugging Face, anonymous download'}
    for entry in info['siblings']:
        name = entry['rfilename']
        if not name.endswith(('.json', '.safetensors', '.txt', '.model', '.jinja', '.md')) and name not in ('LICENSE', 'NOTICE'):
            continue
        if '..' in Path(name).parts or name.startswith('/'):
            raise ValueError('Unexpected model path')
        target = directory / name
        target.parent.mkdir(parents=True, exist_ok=True)
        expected = entry.get('lfs', {}).get('sha256')
        def digest(path):
            hasher = hashlib.sha256()
            with path.open('rb') as f:
                for chunk in iter(lambda: f.read(2**20), b''):
                    hasher.update(chunk)
            return hasher.hexdigest()
        if target.exists() and expected and digest(target) == expected:
            manifest['files'].append({'name': name, 'sha256': expected, 'bytes': target.stat().st_size})
            continue
        url = 'https://huggingface.co/' + model + '/resolve/' + revision + '/' + urllib.parse.quote(name, safe='/')
        for attempt in range(2):
            try:
                part = target.with_name(target.name + '.part')
                count = 0
                report_at = time.monotonic()
                with urllib.request.urlopen(url, timeout=60) as response, part.open('wb') as f:
                    for chunk in iter(lambda: response.read(2**20), b''):
                        f.write(chunk)
                        count += len(chunk)
                        if time.monotonic() - report_at > 20:
                            print(json.dumps({'model': size, 'file': name, 'downloaded_mb': round(count / 2**20)}), flush=True)
                            report_at = time.monotonic()
                actual = digest(part)
                if expected and actual != expected:
                    raise ValueError('Official model checksum mismatch')
                part.replace(target)
                manifest['files'].append({'name': name, 'sha256': actual, 'bytes': count})
                break
            except Exception as error:
                if attempt:
                    raise RuntimeError(f'{size} download failed: {type(error).__name__}') from None
        print(json.dumps({'model': size, 'file': name, 'bytes': target.stat().st_size}), flush=True)
    (directory / 'download-manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    return {'model': size, 'revision': revision, 'bytes': sum(f['bytes'] for f in manifest['files']), 'directory': str(directory)}

with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    results = list(pool.map(download, ['0.8B', '4B']))
print(json.dumps({'completed': results}), flush=True)
