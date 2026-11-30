"""Supervise a private, text-only, single-slot Instant decision service."""
import os
import signal
import subprocess
import time
import urllib.request

os.environ.update(STARTLUX_LLAMACPP_BIDIR='server', HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1',
                  TOKENIZERS_PARALLELISM='false', OMP_NUM_THREADS='2', OPENBLAS_NUM_THREADS='1')
children = []

def cleanup():
    for child in reversed(children):
        if child.poll() is None:
            child.terminate()
    for child in children:
        try:
            child.wait(timeout=10)
        except subprocess.TimeoutExpired:
            child.kill()

def stop(*args):
    cleanup()
    raise SystemExit(0)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
try:
    children.append(subprocess.Popen([
        '/opt/startlux/llama/build/bin/llama-server', '-m', '/models/StartLux-Decision-v1.1-4B-Instant-Q8_0.gguf',
        '--host', '127.0.0.1', '--port', '18491', '--parallel', '1', '--ctx-checkpoints', '0',
        '-c', '4096', '-b', '16384', '-ub', '16384', '-t', '2', '-tb', '2', '-ngl', '0',
        '--no-webui', '--no-warmup',
    ]))
    for attempt in range(120):
        if children[0].poll() is not None:
            raise RuntimeError('llama-server failed to start')
        try:
            with urllib.request.urlopen('http://127.0.0.1:18491/health', timeout=1) as response:
                if response.status == 200:
                    break
        except OSError:
            pass
        time.sleep(1)
    else:
        raise TimeoutError('llama-server did not become ready')
    children.append(subprocess.Popen([
        '/opt/startlux/venv/bin/startlux-decide', 'serve', '--model', '/models', '--backend', 'llamacpp',
        '--llamacpp-url', 'http://127.0.0.1:18491', '--host', '0.0.0.0', '--port', '18490',
        '--name', 'StartLux-Decision-v1.1-4B-Instant-Q8_0', '--no-images', '--no-none-check', '--max-inflight', '1',
    ]))
    while all(child.poll() is None for child in children):
        time.sleep(1)
    raise RuntimeError('Decision service process exited')
finally:
    cleanup()
