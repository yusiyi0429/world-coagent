"""Download the pinned official Q8_0 model; no account or secret is needed."""
import concurrent.futures
import hashlib
import json
import os
import random
import sys
import time
import threading
import urllib.request
import urllib.error
import urllib.parse
from pathlib import Path

root = Path(sys.argv[1])
root.mkdir(parents=True, exist_ok=True)
model = 'startlux-models/StartLux-Decision-v1.1-4B-Instant-GGUF'
revision = 'a9ab4199fdff586f86e3baf8c9557f6c5ca0fdc0'
name = 'StartLux-Decision-v1.1-4B-Instant-Q8_0.gguf'
expected = '176523f7a73459b4bc6a23b708407ec97a63031d406d0f3e0a2caaa38208368a'
size = 4482402784
parts = root / '.ranges'
parts.mkdir(exist_ok=True)
target = root / name

def digest(path):
    h = hashlib.sha256()
    with path.open('rb') as f:
        for chunk in iter(lambda: f.read(2**20), b''):
            h.update(chunk)
    return h.hexdigest()

if target.exists() and digest(target) == expected:
    print('Pinned official model already verified', flush=True)
    sys.exit(0)

origin = os.environ.get('STARTLUX_DOWNLOAD_ORIGIN', 'https://huggingface.co')
if origin not in ('https://huggingface.co', 'https://hf-mirror.com'):
    raise ValueError('Unexpected model download origin')
url = origin + '/' + model + '/resolve/' + revision + '/' + name
redirect_file = os.environ.get('STARTLUX_MODEL_REDIRECT_FILE')
if redirect_file:
    # A redirect obtained from the pinned public Hugging Face file on a host
    # that can reach its metadata endpoint. Never accept arbitrary download URLs.
    url = json.loads(Path(redirect_file).read_text())['url']
    location = urllib.parse.urlsplit(url)
    if location.scheme != 'https' or location.hostname not in ('us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co') or location.username or location.password or location.fragment:
        raise ValueError('Unexpected public model CDN')
    origin = 'https://' + location.hostname
step = 32 * 2**20
intervals = [(i, min(i + step, size) - 1) for i in range(0, size, step)]
redirect_lock = threading.Lock()
rate_lock = threading.Lock()
next_chunk_at = 0.0
bytes_per_second = float(os.environ.get('STARTLUX_DOWNLOAD_MIBPS', '4')) * 2**20
if not 0 < bytes_per_second <= 8 * 2**20:
    raise ValueError('Download cap must be positive and at most 8 MiB/s')

def throttle(count):
    global next_chunk_at
    with rate_lock:
        now = time.monotonic()
        permitted = max(now, next_chunk_at)
        next_chunk_at = permitted + count / bytes_per_second
    delay = permitted - time.monotonic()
    if delay > 0:
        time.sleep(delay)

def refresh_redirect(old_url):
    global url, origin
    with redirect_lock:
        if url != old_url:
            return
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args):
                return None
        metadata = 'https://hf-mirror.com/' + model + '/resolve/' + revision + '/' + name + '?download=true&refresh=' + str(int(time.time()))
        try:
            urllib.request.build_opener(NoRedirect).open(urllib.request.Request(metadata, method='HEAD'), timeout=15)
        except urllib.error.HTTPError as error:
            candidate = error.headers.get('Location', '')
            location = urllib.parse.urlsplit(candidate)
            if error.code not in (302, 307) or location.scheme != 'https' or location.hostname not in ('us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co') or location.username or location.password or location.fragment:
                raise ValueError('Unexpected model redirect refresh') from None
            url = candidate
            origin = 'https://' + location.hostname
            Path(redirect_file).write_text(json.dumps({'url': url}))

def piece(interval):
    start, end = interval
    part = parts / str(start)
    temporary = parts / (str(start) + '.part')
    if part.exists() and part.stat().st_size == end - start + 1:
        return part
    for attempt in range(8):
        try:
            present = temporary.stat().st_size if temporary.exists() else 0
            if present > end - start + 1:
                temporary.unlink()
                present = 0
            if present == end - start + 1:
                temporary.replace(part)
                return part
            resume = start + present
            ranged_url = url if redirect_file else url + '?download=true&start=' + str(start)
            request = urllib.request.Request(ranged_url, headers={'Range': f'bytes={resume}-{end}'})
            with urllib.request.urlopen(request, timeout=45) as response, temporary.open('ab') as f:
                if response.status != 206 or response.headers.get('Content-Range') != f'bytes {resume}-{end}/{size}':
                    raise ValueError('Invalid byte range')
                for chunk in iter(lambda: response.read(2**20), b''):
                    throttle(len(chunk))
                    f.write(chunk)
            if temporary.stat().st_size != end - start + 1:
                raise ValueError('Incomplete byte range')
            temporary.replace(part)
            return part
        except Exception as error:
            if attempt == 7:
                raise
            if redirect_file and isinstance(error, urllib.error.HTTPError) and error.code in (401, 403):
                refresh_redirect(ranged_url)
            # Mirrors can rate limit range requests. Back off without a retry storm.
            rate_limited = isinstance(error, urllib.error.HTTPError) and error.code == 429
            time.sleep(min(120, (15 if rate_limited else 2) * 2**attempt) + random.random())

workers = int(os.environ.get('STARTLUX_DOWNLOAD_WORKERS', '4'))
if not 1 <= workers <= (64 if redirect_file else 16):
    raise ValueError('At most 16 metadata workers, or 64 direct CDN workers')
with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
    for i, part in enumerate(pool.map(piece, intervals), 1):
        if i % 8 == 0:
            print(json.dumps({'completed_ranges': i, 'total_ranges': len(intervals)}), flush=True)
with target.with_suffix('.assembled').open('wb') as f:
    for start, end in intervals:
        with (parts / str(start)).open('rb') as source:
            for chunk in iter(lambda: source.read(2**20), b''):
                f.write(chunk)
if digest(target.with_suffix('.assembled')) != expected:
    raise ValueError('Official SHA256 mismatch')
target.with_suffix('.assembled').replace(target)
(root / 'gguf-manifest.json').write_text(json.dumps({'model': model, 'revision': revision, 'file': name, 'sha256': expected, 'bytes': size, 'transport_origin': origin}, indent=2) + '\n')
print(json.dumps({'verified': True, 'bytes': size}), flush=True)
