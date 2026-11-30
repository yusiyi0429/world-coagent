# OpenUI parser

`openui-parser.mjs` bundles the parser exports of `@openuidev/lang-core@1.0.1` (MIT), including its Zod dependency. It is used at runtime by `openui-visual.mjs`; this is an actual parser integration, not a claim that OpenAI's own implementation is public.

Source: https://github.com/thesysdev/openui/tree/main/packages/lang-core

Rebuild from `../genui-build` with `npm ci --ignore-scripts --no-audit --no-fund`, then `npm run build`. Versions and package integrity hashes are in the lockfile. Installation scripts are disabled; runtime telemetry is disabled before using the parser. No OpenUI Cloud account, external model loop, tool registration, queries, state evaluation, or HTML execution is involved.

Licenses: `OpenUI-LICENSE.txt`; bundled dependency license notices remain in the generated file. The original package license files should be retained on regeneration.
