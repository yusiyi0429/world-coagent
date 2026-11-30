"""Resume independent verified byte ranges of the official 4B release."""
import concurrent.futures
import hashlib
import json
import time
import urllib.parse
import urllib.request
from pathlib import Path

model = 'startlux-models/StartLux-Decision-v1.1-4B-Instant-MLX-8bit'
info = json.load(urllib.request.urlopen('https://huggingface.co/api/models/' + model + '?blobs=true', timeout=30))
revision = info['sha']
base = Path('.codex-tmp/meeting-coagent-demo/startlux-benchmark/models') / model.split('/')[-1]
base.mkdir(parents=True, exist_ok=True)
parts = base / '.ranges'
parts.mkdir(exist_ok=True)
manifest = {'model': model, 'revision': revision, 'source': 'official Hugging Face, anonymous verified ranged download', 'files': []}

def digest(p):
    h = hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda: f.read(2**20), b''):
            h.update(chunk)
    return h.hexdigest()

for entry in info['siblings']:
    name = entry['rfilename']
    if not name.endswith(('.json', '.safetensors', '.txt', '.model', '.jinja', '.md')) and name not in ('LICENSE', 'NOTICE'):
        continue
    if '..' in Path(name).parts or name.startswith('/'):
        raise ValueError('Unexpected path')
    target = base / name
    target.parent.mkdir(parents=True, exist_ok=True)
    expected = entry.get('lfs', {}).get('sha256')
    url = 'https://huggingface.co/' + model + '/resolve/' + revision + '/' + urllib.parse.quote(name, safe='/')
    if not (target.exists() and (not expected or digest(target) == expected)):
        size = entry.get('lfs', {}).get('size', entry.get('size', 0))
        if size > 32 * 2**20:
            step = 32 * 2**20
            intervals = [(start, min(start + step - 1, size - 1)) for start in range(0, size, step)]
            def piece(interval):
                start, end = interval
                part = parts / f'{target.name}.{start}'
                temporary = part.with_name(part.name + '.tmp')
                if part.exists() and part.stat().st_size == end - start + 1:
                    return part
                for attempt in range(4):
                    try:
                        req = urllib.request.Request(url + '?download=true&range_start=' + str(start), headers={'Range': f'bytes={start}-{end}'})
                        with urllib.request.urlopen(req, timeout=45) as r, temporary.open('wb') as f:
                            if r.status != 206 or r.headers.get('Content-Range') != f'bytes {start}-{end}/{size}':
                                raise ValueError('Server did not honor byte range')
                            for chunk in iter(lambda: r.read(2**20), b''):
                                f.write(chunk)
                        if temporary.stat().st_size != end - start + 1:
                            raise ValueError('Range length mismatch')
                        temporary.replace(part)
                        return part
                    except Exception:
                        if attempt == 3:
                            raise
                        time.sleep(1 + attempt)
            with concurrent.futures.ThreadPoolExecutor(max_workers=32) as pool:
                count = 0
                for part in pool.map(piece, intervals):
                    count += 1
                    if count % 8 == 0:
                        print(json.dumps({'file': name, 'ranges': count, 'total_ranges': len(intervals)}), flush=True)
            with target.with_suffix('.assembled').open('wb') as f:
                for start, end in intervals:
                    with (parts / f'{target.name}.{start}').open('rb') as inp:
                        for chunk in iter(lambda: inp.read(2**20), b''):
                            f.write(chunk)
            if digest(target.with_suffix('.assembled')) != expected:
                raise ValueError('Official SHA256 mismatch')
            target.with_suffix('.assembled').replace(target)
        else:
            with urllib.request.urlopen(url, timeout=60) as r:
                target.write_bytes(r.read())
    actual = digest(target)
    if expected and actual != expected:
        raise ValueError('Official checksum mismatch')
    manifest['files'].append({'name': name, 'sha256': actual, 'bytes': target.stat().st_size})
    print(json.dumps({'file': name, 'bytes': target.stat().st_size}), flush=True)
(base / 'download-manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
print(json.dumps({'completed': model, 'revision': revision}), flush=True)
