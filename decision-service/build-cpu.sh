#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends ca-certificates git cmake g++ make python3-venv
mkdir -p /opt/startlux
if test -f /work/llama-cpu-source.tar.gz; then
  (cd /work && sha256sum --check llama-cpu-source.tar.sha256)
  mkdir -p /opt/startlux/llama
  tar -xzf /work/llama-cpu-source.tar.gz -C /opt/startlux/llama
else
  git clone --depth 1 --branch b11549 https://github.com/ggml-org/llama.cpp.git /opt/startlux/llama
  test "$(git -C /opt/startlux/llama rev-parse HEAD)" = aa94f2086147cd4bfbcff818ce998dffce5fcb39
fi
cmake -S /opt/startlux/llama -B /opt/startlux/llama/build \
  -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=ON -DGGML_CUDA=OFF \
  -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF -DBUILD_SHARED_LIBS=OFF
cmake --build /opt/startlux/llama/build --target llama-server -j 2
cp -a /work/runtime-source /opt/startlux/decide
python3 -m venv /opt/startlux/venv
/opt/startlux/venv/bin/python -m pip install --index-url https://mirrors.aliyun.com/pypi/simple/ /opt/startlux/decide
cp /work/serve-cpu.py /opt/startlux/serve-cpu.py
/opt/startlux/llama/build/bin/llama-server --version
/opt/startlux/venv/bin/python -m pip check
printf 'STARTLUX_CPU_BUILD_COMPLETE\n'
