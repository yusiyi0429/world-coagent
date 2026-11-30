# StartLux 4B decision service

This isolated service performs turn-completion and reasoning-effort classification.
It does not generate meeting answers, retrieve ontology data, or control the meeting.
GPT 6.1 remains the answering model. The company-ontology default and audience gates
remain in the meeting client.

Pinned weights: `startlux-models/StartLux-Decision-v1.1-4B-Instant-GGUF`, revision
`a9ab4199fdff586f86e3baf8c9557f6c5ca0fdc0`, Q8_0, SHA256
`176523f7a73459b4bc6a23b708407ec97a63031d406d0f3e0a2caaa38208368a`.
Transport mirrors are accepted only with this official digest. The decoder must use
the model's bidirectional prompt attention; ordinary causal inference is invalid.
Source runtime: StartLux commit `cb1d11f1ac9e9b43b95ef3a6468fa29b607c40fd`,
llama.cpp b11549 commit `aa94f2086147cd4bfbcff818ce998dffce5fcb39`.

`compose.yaml` gives inference a private project network, no host port, 2 CPU cores
and 7 GiB RAM. It mounts only public model files. The image is built in a separate,
resource-limited container; no model files or compilers are installed into the live
meeting container. `serve-cpu.py` supervises the backend and official API frontend.

The client opt-in is `NEXUS_DECISION_BASE_URL=http://nexus-startlux-4b:18490/`.
Without this variable, behavior stays on the previous classifiers. With it, the
adapter verifies model size/kind/attention, uses a fixed 0.9 confidence threshold,
and respects cancellation. Classifier errors fall back to the previous semantic
route; generation errors cannot reroute and replay an answer already spoken.
The existing 3-second silence guard remains. Explicit direct requests to wait take
precedence over a completion score; quoted discussion of those words does not.

Before enabling this variable, verify the official digest, real inference latency,
classification accuracy, and startup health on the target host. Mock/unit tests do
not establish live meeting acceptance. Local M5 MLX measurements do not establish
cloud CPU performance. `tools/verify-startlux-integration.mjs` uses public fixtures
and the production adapter; it makes no GPT or ontology requests.

The user initially selected independent cloud testing, then clarified that speed
and quality take priority over using this model. The CPU download and pending
probe were stopped on 2026-10-16 before inference. There are no cloud CPU latency
or accuracy results; this is not evidence that CPU inference failed or was slow.
The live demo continues to use the existing TokenHub classifiers and GPT 6.1.
The opt-in variable remains unset. `STOPPED.json` in the cloud work directory
records the stop. Public partial model files and standby images are retained;
there is no running StartLux inference service or automatic pending CPU test.

If this experiment is explicitly resumed, verify the official SHA256 and inspect
`cpu-smoke.jsonl`, `cpu-smoke.stderr`, and `cpu-probe-background.log` before any
live change. Absence of results never means a passed benchmark.

Weights use CC BY-NC 4.0; the runtime code uses Apache 2.0. A commercial release
requires resolving the weights' commercial license with the publisher.
