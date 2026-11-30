"""Fetch large public wheels concurrently; verify official PyPI SHA256."""
import concurrent.futures
import hashlib
import json
import time
import urllib.request
from pathlib import Path
from pip._vendor.packaging.tags import sys_tags
from pip._vendor.packaging.utils import parse_wheel_filename

tag_rank = {tag: i for i, tag in enumerate(sys_tags())}
tags = set(tag_rank)
base = Path('.codex-tmp/meeting-coagent-demo/startlux-benchmark/wheels')
base.mkdir(exist_ok=True)

def download(package):
    name, version = package
    with urllib.request.urlopen(f'https://pypi.org/pypi/{name}/{version}/json', timeout=30) as r:
        data = json.load(r)
    compatible = [e for e in data['urls'] if e['filename'].endswith('.whl') and set(parse_wheel_filename(e['filename'])[3]) & tags]
    entry = min(compatible, key=lambda e: min(tag_rank[t] for t in parse_wheel_filename(e['filename'])[3] if t in tag_rank))
    # Use a nearer mirror for transport; the expected hash still comes from PyPI.
    transport_url = entry['url'].replace('https://files.pythonhosted.org/', 'https://mirrors.aliyun.com/pypi/')
    target = base / entry['filename']
    if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() == entry['digests']['sha256']:
        return
    size = entry['size']
    step = 4 * 2**20
    def piece(start):
        end = min(start + step, size) - 1
        for attempt in range(3):
            try:
                req = urllib.request.Request(transport_url, headers={'Range': f'bytes={start}-{end}'})
                with urllib.request.urlopen(req, timeout=30) as r:
                    if r.status != 206 or r.headers.get('Content-Range') != f'bytes {start}-{end}/{size}':
                        raise ValueError('Invalid wheel byte range')
                    raw = r.read()
                if len(raw) != end - start + 1:
                    raise ValueError('Wheel range length mismatch')
                return raw
            except Exception:
                if attempt == 2:
                    raise
                time.sleep(1)
    with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
        raw = b''.join(pool.map(piece, range(0, size, step)))
    if hashlib.sha256(raw).hexdigest() != entry['digests']['sha256']:
        raise ValueError('Official PyPI SHA256 mismatch')
    target.write_bytes(raw)
    print(json.dumps({'wheel': target.name, 'sha256_verified': True, 'bytes': size}), flush=True)

with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
    list(pool.map(download, [('mlx-metal', '0.32.4'), ('scipy', '1.18.1'), ('pandas', '3.0.6')]))
