"""Start only local benchmark servers, run serially, and always stop them."""
import argparse
import json
import os
import signal
import socket
import subprocess
import time
import urllib.request
from pathlib import Path

base = Path('.codex-tmp/meeting-coagent-demo/startlux-benchmark').resolve()
root = Path('apps/meeting-coagent-demo/verification/startlux-benchmark-20261016').resolve()
parser = argparse.ArgumentParser()
parser.add_argument('--size', action='append', choices=['0.8B', '4B'])
options = parser.parse_args()
python = str(base / 'venv/bin/python')
deadline = time.monotonic() + 2700
while not (base / 'venv/bin/startlux-decide').exists():
    if time.monotonic() > deadline:
        raise TimeoutError('Isolated MLX environment not ready')
    time.sleep(5)

for size in options.size or ('0.8B', '4B'):
    model = base / ('models/StartLux-Decision-v1.1-' + size + '-Instant-MLX-8bit')
    while not (model / 'download-manifest.json').exists():
        if time.monotonic() > deadline:
            raise TimeoutError(size + ' official model not ready')
        time.sleep(5)
    port = 18490 if size == '0.8B' else 18491
    with socket.socket() as s:
        s.bind(('127.0.0.1', port))  # Fail instead of touching an occupied service.
    label = 'startlux-' + size.lower()
    command = [str(base / 'venv/bin/startlux-decide'), 'serve', '--model', str(model), '--backend', 'mlx',
               '--host', '127.0.0.1', '--port', str(port), '--no-images', '--no-none-check', '--max-inflight', '1']
    start = time.perf_counter()
    with (root / (label + '-server.log')).open('w') as log:
        child = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            while True:
                if child.poll() is not None:
                    raise RuntimeError(label + ' server failed; see isolated server log')
                try:
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=2) as r:
                        health = json.load(r)
                    if health.get('status') in ('ok', 'ready') or health.get('engine'):
                        break
                except (OSError, ValueError):
                    pass
                if time.perf_counter() - start > 300:
                    raise TimeoutError('Model startup exceeded five minutes')
                time.sleep(.5)
            metadata = {
                'startup_seconds': time.perf_counter() - start,
                'health': health, 'weights': json.loads((model / 'download-manifest.json').read_text()),
                'repo_commit': subprocess.check_output(['git', '-C', str(base / 'repo'), 'rev-parse', 'HEAD'], text=True).strip(),
                'hardware': {'cpu': subprocess.check_output(['sysctl', '-n', 'machdep.cpu.brand_string'], text=True).strip(),
                             'memory_bytes': int(subprocess.check_output(['sysctl', '-n', 'hw.memsize'], text=True))},
                'packages': json.loads(subprocess.check_output([python, '-m', 'pip', 'list', '--format=json'], text=True)),
            }
            (root / (label + '-metadata.json')).write_text(json.dumps(metadata, indent=2) + '\n')
            print(json.dumps({'model': label, 'ready': True, 'startup_seconds': metadata['startup_seconds']}), flush=True)
            subprocess.run([python, 'apps/meeting-coagent-demo/tools/benchmark-startlux-decisions.py',
                            '--url', f'http://127.0.0.1:{port}', '--label', label, '--out', str(root / (label + '.jsonl'))], check=True)
        finally:
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
            print(json.dumps({'model': label, 'server_stopped': True}), flush=True)
