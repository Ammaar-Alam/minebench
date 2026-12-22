# MineBench Local Development

Use this guide to run MineBench locally, configure provider keys, and work on the app without digging through the top-level README.

## Prerequisites

- Node.js `18+`
- `pnpm`
- Docker (for local Postgres)

## Install Dependencies

```bash
pnpm install
```

## Create an Env File

```bash
cp .env.example .env
```

## Start the App and Database

```bash
pnpm dev:setup
```

`pnpm dev:setup` will:
- ensure `.env` exists
- build the texture atlas
- reset local Docker Postgres volume
- run Prisma migrations
- start Next.js dev server on `http://localhost:3000`

## Seed the Local Database

In a second terminal:

```bash
pnpm prompt --import
```

Then open:
- `http://localhost:3000/` (Arena)
- `http://localhost:3000/sandbox`
- `http://localhost:3000/leaderboard`

## Alternative Startup

If you do not want to reset the DB volume each time:

```bash
pnpm db:up
pnpm prisma:migrate
pnpm dev
```

## Live Generation

To generate fresh builds in `/sandbox`:

1. Open `http://localhost:3000/sandbox`
2. Switch to `Generate`
3. Enter either:
   - an `OpenRouter` key, or
   - provider-specific keys (OpenAI, Anthropic, Gemini, Moonshot, DeepSeek, MiniMax, xAI)
4. Pick 2 models and click `Generate`

Notes:
- Keys entered in Sandbox are stored in browser `localStorage` and sent only with that request.
- In production, `/api/generate` requires request keys unless `MINEBENCH_ALLOW_SERVER_KEYS=1`.

## Environment Variables

Copy `.env.example` to `.env` and set what you need.

### Core

- `DATABASE_URL` (required): pooled/runtime Postgres URL
- `DIRECT_URL` (required): direct Postgres URL for Prisma migrations
- `ADMIN_TOKEN` (required for `/api/admin/*`)
- `CRON_SECRET` (recommended if using Vercel Cron for `/api/admin/rank-snapshots/capture`)
- `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` (required for large build upload/download via Supabase Storage)
- `SUPABASE_STORAGE_BUCKET` (optional, default `builds`)
- `SUPABASE_STORAGE_PREFIX` (optional, default `imports`)

### Provider Keys

- `OPENAI_API_KEY`
- `ANTHROPIC_API_KEY`
- `GOOGLE_AI_API_KEY`
- `MOONSHOT_API_KEY`
- `DEEPSEEK_API_KEY`
- `MINIMAX_API_KEY`
- `XAI_API_KEY`
- `META_MODEL_API_KEY`
- `ZAI_API_KEY`
- `OPENROUTER_API_KEY`
- `MINEBENCH_FREE_OPENROUTER_API_KEY` (server-only key for the signed-in Gemini 3.8 Flash promotion)

### Optional Provider and Runtime Tuning

`pnpm batch:generate --generate --model opus-5-5 --reasoning xhigh --task_budget 100000`
sets an advisory task budget independently of reasoning effort and the output cap.
Batch generation, Sandbox, and MineBench Gallery runs default to 128000 on supported
native Anthropic models (Opus 4.7, 4.8, 5, 5.5, 5.6, Sonnet 5.5, 5.6, Haiku 5.5 and Fable 5, 5.1, 5.2); Sandbox
users can change it in request settings. Other models and OpenRouter routes retain their
existing settings; an explicit budget on an unsupported Anthropic route fails before generation.
The budget must be an integer of at least 20000. It is recorded in the accepted
request configuration; no thinking/answer token split is guaranteed. See [task budgets](https://platform.claude.com/docs/en/build-with-claude/task-budgets).

- `MINEBENCH_ALLOW_SERVER_KEYS=1` (production opt-in for server env keys in `/api/generate`)
- `ANTHROPIC_FABLE_5_2_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_FABLE_5_1_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_FABLE_5_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_OPUS_5_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_OPUS_5_6_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_SONNET_5_6_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_OPUS_5_5_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_SONNET_5_5_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_HAIKU_5_5_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_SONNET_5_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_OPUS_4_8_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_OPUS_4_7_EFFORT=low|medium|high|xhigh|max`
- `ANTHROPIC_OPUS_4_6_EFFORT=low|medium|high|max`
- `ANTHROPIC_SONNET_4_6_EFFORT=low|medium|high|max` (runtime falls back automatically if provider rejects `max`)
- `ANTHROPIC_STREAM_RESPONSES=1`
- `OPENAI_STREAM_RESPONSES=1` (applies to live-delta callers; batch generation uses non-streamed Responses JSON)
- `OPENAI_USE_BACKGROUND_MODE=1` (recommended for long-running Responses jobs; defaults on for `gpt-5*` and `gpt-6*` when not streaming deltas)
- `OPENAI_BACKGROUND_POLL_MS=2000` (poll interval for background mode)
- `ANTHROPIC_ENABLE_1M_CONTEXT_BETA=1`
- `ANTHROPIC_THINKING_BUDGET` (legacy/manual thinking models)
- GPT 6.3 Astra uses `gpt-6.3-astra` through Responses in standard reasoning mode (it has no Pro mode) with `reasoning.effort=max`, high text verbosity, strict structured output, and provider-default sampling. It has 1050000-token context and a 128000-token combined reasoning/output cap; accepted efforts are `max`, `xhigh`, `high`, `medium`, and `low`. Its OpenRouter route is `openai/gpt-6.3-astra`. See the [model contract](https://developers.openai.com/api/docs/models/gpt-6.3-astra) and [migration notes](https://developers.openai.com/api/docs/guides/latest-model#migrating-from-gpt-62-astra).
- GPT 6.2 Astra Pro and Sol Pro use native IDs `gpt-6.2-astra` and `gpt-6.2-sol` through Responses with `reasoning.mode=pro`, `reasoning.effort=max`, high text verbosity, strict structured output, and provider-default sampling. Both have 1050000-token context and a 128000-token combined reasoning/output cap; accepted efforts are `max`, `xhigh`, `high`, `medium`, and `low` (`none` is rejected). OpenRouter routes are `openai/gpt-6.2-astra-pro` and `openai/gpt-6.2-sol-pro`. See the [Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra), [Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol), and [Pro mode](https://developers.openai.com/api/docs/guides/reasoning#reasoning-mode) contracts.
- GPT 6.1 Sol Pro uses `gpt-6.1-sol` through Responses with `reasoning.mode=pro`, `reasoning.effort=max`, high text verbosity, strict structured output, and provider-default sampling. It has 1050000-token context and a 128000-token combined reasoning/output cap; accepted efforts are `max`, `xhigh`, `high`, `medium`, and `low` (`none` and `minimal` are unsupported). Its OpenRouter route is `openai/gpt-6.1-sol-pro`. See the [model contract](https://developers.openai.com/api/docs/models/gpt-6.1-sol) and [Pro mode](https://developers.openai.com/api/docs/guides/reasoning#reasoning-mode).
- GPT 6 Sol Pro and Luna Pro use native IDs `gpt-6-sol` and `gpt-6-luna` through Responses with `reasoning.mode=pro`, `reasoning.effort=max`, high text verbosity, strict structured output, and provider-default sampling. Both have 1050000-token context and a 128000-token combined reasoning/output cap; accepted efforts are `max`, `xhigh`, `high`, `medium`, `low`, and `none`. OpenRouter routes are `openai/gpt-6-sol-pro` and `openai/gpt-6-luna-pro`. See the [Sol](https://developers.openai.com/api/docs/models/gpt-6-sol), [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna), and [Pro mode](https://developers.openai.com/api/docs/guides/reasoning#reasoning-mode) contracts.
- [Claude Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/overview) (`claude-opus-5-6`) and [Claude Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/overview) (`claude-sonnet-5-6`) use always-on adaptive thinking. MineBench sets `max` effort, omits sampling parameters, and requests strict structured output with a 128000-token Messages cap. OpenRouter uses `anthropic/claude-opus-5.6` and `anthropic/claude-sonnet-5.6` with the same cap and required reasoning. Opus requires 30-day retention unless the organization qualifies for zero data retention.
- Claude Opus 5.5 uses `claude-opus-5-5` with always-on adaptive thinking, `output_config.effort=max`, provider-default sampling, strict structured output, and a 128000-token Messages output cap. It supports `max`, `xhigh`, `high`, `medium`, and `low`; forced tool choice and disabled thinking are unsupported. OpenRouter uses `anthropic/claude-opus-5.5`. See the [model contract](https://platform.claude.com/docs/en/models/opus-5-5/overview) and [effort levels](https://platform.claude.com/docs/en/build-with-claude/effort).
- Claude Sonnet 5.5 uses `claude-sonnet-5-5` with adaptive thinking, `output_config.effort=max`, provider-default sampling, strict structured output, and a 128000-token Messages output cap. It supports `max`, `xhigh`, `high`, `medium`, and `low`; forced tool choice is unsupported. OpenRouter uses `anthropic/claude-sonnet-5.5`. See the [model contract](https://platform.claude.com/docs/en/models/sonnet-5-5/overview) and [effort levels](https://platform.claude.com/docs/en/build-with-claude/effort).
- Claude Haiku 5.5 uses `claude-haiku-5-5` with adaptive thinking, `output_config.effort=max` (the API default is `medium`), provider-default sampling, strict structured output, and a 128000-token Messages output cap. It supports `max`, `xhigh`, `high`, `medium`, and `low`. OpenRouter uses `anthropic/claude-haiku-5.5`. See the [model contract](https://platform.claude.com/docs/en/models/haiku-5-5/overview) and [effort levels](https://platform.claude.com/docs/en/build-with-claude/effort).
- GPT 6 Astra Pro uses `gpt-6-astra` through the Responses API with `reasoning.mode=pro`, `reasoning.effort=max`, high text verbosity, strict structured output, and provider-default sampling. Its context window is 1050000 tokens and its combined reasoning/output cap is 128000 tokens. Supported efforts are `max`, `xhigh`, `high`, `medium`, and `low`; `none` and `minimal` are unsupported. Its OpenRouter fallback uses `openai/gpt-6-astra-pro` with max effort and strict structured output. See the [model contract](https://developers.openai.com/api/docs/models/gpt-6-astra) and [migration guide](https://developers.openai.com/api/docs/guides/latest-model).
- GPT 5.6 Sol uses the native OpenAI model ID `gpt-5.6-sol` through the Responses API with `reasoning.mode=pro`, defaults to `reasoning.effort=max`, and uses the model's 128000-token combined reasoning and output cap. Its OpenRouter fallback uses `openai/gpt-5.6-sol-pro` with max effort and strict structured output.
- GPT 5.6 Luna uses the native OpenAI model ID `gpt-5.6-luna` through the Responses API with `reasoning.mode=pro`, defaults to `reasoning.effort=max`, and uses its 1050000-token context window and 128000-token combined reasoning and output cap. Its OpenRouter fallback uses `openai/gpt-5.6-luna-pro` with max effort and strict structured output.
- Kimi K3.1 Pro uses the native Moonshot model ID `kimi-k3.1-pro` with the same request contract as Kimi K3: `reasoning_effort=max` (the API also accepts `high` and `low`; thinking is always on), the 1048576-token completion ceiling, omitted fixed sampling parameters, and strict structured output. `kimi-k3.1-pro-highspeed` is the same model at a higher price and is not catalogued. Its OpenRouter fallback uses `moonshotai/kimi-k3.1-pro` with max effort and fails closed if that effort is rejected. See the [quickstart](https://platform.kimi.ai/docs/guide/kimi-k3-1-pro-quickstart) and [reasoning effort](https://platform.kimi.ai/docs/guide/use-reasoning-effort).
- Kimi K3 uses the native Moonshot model ID `kimi-k3`, always reasons with `reasoning_effort=max`, uses its 1048576-token completion ceiling, and omits its fixed sampling parameters. Its OpenRouter fallback uses `moonshotai/kimi-k3` with max effort and fails closed if that effort is rejected.
- Claude Fable 5.2 uses the native Anthropic model ID `claude-fable-5-2`, supports always-on adaptive thinking with effort `low|medium|high|xhigh|max`, and MineBench defaults it to `max` with its 1M-token context window and 128000-token output cap. It omits sampling controls and uses native structured output without forced tool choice. Its OpenRouter fallback is `anthropic/claude-fable-5.2` with the same cap and effort ladder.
- Claude Fable 5.1 uses the native Anthropic model ID `claude-fable-5-1`, supports always-on adaptive thinking with effort `low|medium|high|xhigh|max`, and MineBench defaults it to `max` with its 1M-token context window and 128000-token output cap. It omits sampling controls and uses native structured output without forced tool choice. Its OpenRouter fallback is `anthropic/claude-fable-5.1` with the same cap and effort ladder.
- Claude Fable 5 uses the native Anthropic model ID `claude-fable-5`, supports always-on adaptive thinking with effort `low|medium|high|xhigh|max`, and MineBench defaults it to `max` with a 128000-token output cap.
- Claude Opus 5 uses the native Anthropic model ID `claude-opus-5`, reaches its 1M-token context window without a beta header, supports adaptive thinking with effort `low|medium|high|xhigh|max`, and MineBench defaults it to `max` with a 128000-token output cap. Its OpenRouter fallback uses `anthropic/claude-opus-5` with the same cap and effort ladder.
- Claude Sonnet 5 uses the native Anthropic model ID `claude-sonnet-5`, supports adaptive thinking with effort `low|medium|high|xhigh|max`, and MineBench defaults it to `max` with a 128000-token output cap.
- Claude 4.8 Opus uses the native Anthropic model ID `claude-opus-4-8`, supports adaptive effort `low|medium|high|xhigh|max`, and MineBench defaults it to `max` with a 128000-token output cap.
- [Gemini Helium](https://aistudio.google.com/docs/models/gemini-helium) uses `gemini-helium` with `thinking_level=xhigh` by default. Both routes support `xhigh|high|medium|low|minimal` and omit sampling parameters. Native requests stream with `includeThoughts=true` and [continue](https://aistudio.google.com/docs/long-decode) in 65536-token hops within the shared 1048576-token window. OpenRouter uses `google/gemini-helium` with required reasoning and a 65536-token cap.
- Gemini 4 Neon uses the native Google AI model ID `gemini-4-neon` and the same request contract as Gemini 4 Hydrogen: `thinking_level=xhigh|high|medium|low` (`minimal` is rejected), MineBench default `xhigh`, provider-default sampling, a 1048576-token output cap, always-streamed requests with `includeThoughts=true`, and `continuationToken` hops past 65536 tokens. OpenRouter fallback uses `google/gemini-4-neon` with mandatory reasoning and steps the token budget down to what the route accepts.
- Gemini 4 Hydrogen uses the native Google AI model ID `gemini-4-hydrogen` and the Gemini 4 Argon streaming contract, with one extra thinking level: `thinking_level=xhigh|high|medium|low` (`minimal` is rejected), MineBench default `xhigh`, provider-default sampling, a 1048576-token output cap, always-streamed requests with `includeThoughts=true`, and `continuationToken` hops past 65536 tokens. OpenRouter fallback uses `google/gemini-4-hydrogen` with mandatory reasoning and steps the token budget down to what the route accepts.
- Gemini 4 Carbon uses the native Google AI model ID `gemini-4-carbon` and the same request contract as Gemini 4 Argon: `thinking_level=high|medium|low` (`minimal` is rejected), MineBench default `high`, provider-default sampling, a 1048576-token output cap, always-streamed requests with `includeThoughts=true`, and `continuationToken` hops past 65536 tokens. OpenRouter fallback uses `google/gemini-4-carbon` with mandatory reasoning and steps the token budget down to what the route accepts.
- Gemini 4 Argon uses the native Google AI model ID `gemini-4-argon`, supports `thinking_level=high|medium|low` (`minimal` is rejected), and MineBench defaults it to `high` with provider-default sampling and a 1048576-token output cap. Argon requests always stream with `includeThoughts=true` so thinking longer than five minutes keeps the connection active, and thought parts are excluded from the build text. Each streamed request stops at 65536 tokens with `finishReason=CONTINUATION`, and MineBench resends the identical request with the returned `continuationToken` until generation finishes. Streams also carry checkpoint tokens every 5000 tokens after the first 32768, so a dropped stream resumes from the last checkpoint and discards the text after it. OpenRouter fallback uses `google/gemini-4-argon` with mandatory reasoning and steps the token budget down to what the route accepts.
- Gemini 3.8 Flash uses the native Google AI model ID `gemini-3.8-flash`, supports `thinking_level=high|medium|low`, and MineBench defaults it to `high` with a 65536-token output cap. OpenRouter fallback uses `google/gemini-3.8-flash` with the same cap and mandatory reasoning.
- Gemini 3.7 Flash uses the native Google AI model ID `gemini-3.7-flash`, supports `thinking_level=high|medium|low`, and MineBench defaults it to `high` with a 65536-token output cap. OpenRouter fallback uses `google/gemini-3.7-flash` with the same cap and mandatory reasoning.
- Gemini 3.6 Flash uses the native Google AI model ID `gemini-3.6-flash`, supports `thinking_level=high|medium|low|minimal`, and MineBench defaults it to `high` with a 65536-token output cap. OpenRouter fallback uses `google/gemini-3.6-flash` with the same cap and highest reasoning effort.
- Gemini 3.5 Flash-Lite uses the native Google AI model ID `gemini-3.5-flash-lite`, supports `thinking_level=high|medium|low|minimal`, and MineBench defaults it to `high` with a 65536-token output cap. OpenRouter fallback uses `google/gemini-3.5-flash-lite` with the same cap and highest reasoning effort.
- Gemini 3.5 Flash uses the native Google AI model ID `gemini-3.5-flash`, supports `thinking_level=high|medium|low|minimal`, and MineBench defaults it to `high` with a 65536-token output cap.
- Grok 4.3 uses the native xAI API, reasons automatically, rejects `reasoning_effort`, and uses a `max_tokens` request of up to 1000000 unless `MINEBENCH_MAX_OUTPUT_TOKENS` lowers it; MineBench does not send a thinking override for this model.
- Grok 4.7 uses the native xAI API with `reasoning_effort=xhigh`, provider-default sampling, and `max_completion_tokens=500000`. xAI publishes no separate output limit and accepts the request at any size, so the cap is bounded by the model's 500000-token context window; `max` effort is rejected. OpenRouter fallback uses `x-ai/grok-4.7` with the same cap, effort, sampling policy, and strict `voxel.exec` schema.
- Grok 4.6 uses the native xAI API with `reasoning_effort=xhigh`, provider-default sampling, and `max_completion_tokens=496000`. The model has a 500000-token context window; live validation rejected a 500000-token output request and accepted 496000, so MineBench uses 496000 as the observed accepted request ceiling. OpenRouter fallback uses `x-ai/grok-4.6` with the same cap, effort, sampling policy, and strict `voxel.exec` schema.
- Grok 4.5 uses the native xAI API with `reasoning_effort=high` and `max_completion_tokens=500000`. The token request is bounded by the model's 500000-token context window, so input and reasoning reduce the visible output available. OpenRouter fallback uses `x-ai/grok-4.5` with the same reasoning level and `max_tokens` request.
- DeepSeek V4 Pro Preview uses the native DeepSeek API with JSON Output mode, defaults to `thinking=max` and `max_tokens=384000`; use `pnpm batch:generate --reasoning high` only when intentionally lowering effort.
- DeepSeek V4 Flash 0731 requires OpenRouter and uses the exact `deepseek/deepseek-v4-flash-0731` route with a 384000-token output cap and `max -> high -> low` reasoning. Its former native ID now serves V4.1 Flash, so native DeepSeek keys cannot generate the 0731 revision.
- DeepSeek V4.1 Flash uses `deepseek-flash` with thinking enabled, `max` effort, provider-default sampling, and the [393216-token output ceiling](https://api-docs.deepseek.com/api/create-chat-completion/). Override effort with `--reasoning low|high|max`. OpenRouter uses `deepseek/deepseek-v4.1-flash`, requests the same token budget with `max -> high -> low` effort, and retains provider token-budget negotiation; endpoint limits vary. DeepSeek's legacy native `deepseek-v4-flash` ID now also serves V4.1 Flash.
- Qwen 3.8 Max is OpenRouter-only in MineBench and uses `qwen/qwen3.8-max`, with `xhigh|high|medium|low|minimal` reasoning efforts and `xhigh` by default. Its current OpenRouter output cap is 131072 tokens and its context window is 1M tokens.
- GLM 5.3 uses the native Z.AI model ID `glm-5.3` on the OpenAI-compatible `/api/paas/v4` route, always thinks (`thinking.type=disabled` is rejected), supports `reasoning_effort=low|high|max`, and MineBench defaults it to `max` with a 131072-token output cap against its 1M-token context window. Its OpenRouter fallback uses `z-ai/glm-5.3` with the same cap and effort ladder, stepping down to `high` then `low`.
- Muse Wonder uses the native Meta Model API model ID `muse-wonder-1.0`, defaults to mandatory `reasoning_effort=max`, and sends `max_completion_tokens=943718` with strict structured output. If no Meta key is available, or OpenRouter is explicitly preferred, MineBench uses `meta/muse-wonder` with the same cap and effort ladder, never disabling reasoning.
- Muse Spark 1.3 uses the native Meta Model API model ID `muse-spark-1.3`, defaults to mandatory `reasoning_effort=xhigh`, and sends `max_completion_tokens=131072` with strict structured output. If no Meta key is available, or OpenRouter is explicitly preferred, MineBench uses `meta/muse-spark-1.3` without ever disabling reasoning.
- Muse Spark 1.2 uses the native Meta Model API model ID `muse-spark-1.2`, defaults to mandatory `reasoning_effort=xhigh`, and sends `max_completion_tokens=131072` with strict structured output. If no Meta key is available, or OpenRouter is explicitly preferred, MineBench uses `meta/muse-spark-1.2` without ever disabling reasoning.
- `OPENROUTER_BASE_URL`, `MOONSHOT_BASE_URL`, `DEEPSEEK_BASE_URL`, `MINIMAX_BASE_URL`, `XAI_BASE_URL`, `META_MODEL_API_BASE_URL`, `ZAI_BASE_URL`
- `AI_DEBUG=1` (logs raw model output on failures)
- `MINEBENCH_TOOL_OUTPUT_DIR`, `MINEBENCH_TOOL_TIMEOUT_MS`, `MINEBENCH_TOOL_MAX_*` (advanced `voxel.exec` controls)

## Useful Scripts

- `pnpm dev:setup`: full local bootstrap
- `pnpm dev`: start Next.js dev server
- `pnpm build` / `pnpm start`: production build and serve
- `pnpm lint`: ESLint
- `pnpm test`: run the automated regression suite in `tests/`
- `pnpm check`: run lint, tests, and a production build before pushing larger changes
- `pnpm db:up` / `pnpm db:down` / `pnpm db:reset`
- `pnpm prisma:migrate` / `pnpm prisma:dev` / `pnpm prisma:generate`
- `pnpm atlas`: rebuild texture atlas
- `pnpm prompt`: inspect or import prompt build files from `uploads/`
- `pnpm batch:generate`: batch-generate and or upload build files
- `pnpm elo:reset --yes [--keep-history]`: reset arena rating and leaderboard stats
- `pnpm arena:load --base-url http://localhost:3000 --users 12 --duration 90`: simulate concurrent arena users

## Quality Checks

- `pnpm lint` for static checks
- `pnpm test` for fast automated regression tests
- `pnpm check` before pushing changes that should clear the full local gate

## Arena Load Testing

Use the load harness to reproduce the real arena path under concurrency:

1. fetch `/api/arena/matchup?payload=adaptive`
2. wait for both full builds to finish loading
3. submit `/api/arena/vote`
4. repeat with separate session cookies per virtual user

Example runs:

```bash
pnpm arena:load --base-url http://localhost:3000 --users 12 --duration 90
pnpm arena:load --base-url https://your-preview-url.vercel.app --users 16 --duration 120
```

Useful flags:

- `--payload adaptive|inline|shell`
- `--prompt-id` with a seeded prompt id if you want to pin the run to one prompt
- `--think-ms 150`
- `--matchup-timeout-ms 12000`
- `--vote-timeout-ms 12000`
- `--build-timeout-ms 35000`

The summary includes:

- round, matchup, vote, and full-hydration latency percentiles
- timeout and error counts by stage
- `Server-Timing` breakdowns from matchup, vote, and build responses
- build source counts so you can see whether full hydration came from artifacts, live streams, or snapshot fallback

For the most realistic production test:

- point `--base-url` at the deployed preview or production URL
- make sure the deployment is using the pooled runtime `DATABASE_URL`
- precompute large build artifacts before the run so you measure the intended fast path

## Project Structure

```text
assets/             source texture pack and other build inputs
app/                Next.js App Router pages and API routes
components/         UI and voxel viewer components
lib/ai/             generation pipeline and provider adapters
lib/arena/          matchup sampling and rating logic
lib/blocks/         palette and texture atlas mapping
lib/voxel/          voxel types, validation, mesh helpers
prisma/             schema and migrations
scripts/            setup, import, generation, maintenance utilities
uploads/            local build JSON files and prompt folders
```

## Troubleshooting

- `No seeded prompts found` on Arena:
  - Run `pnpm prompt --import` or use `/api/admin/seed`.
- `Missing ADMIN_TOKEN` or `Invalid token` on admin endpoints:
  - Set `ADMIN_TOKEN` in `.env` and send `Authorization: Bearer $ADMIN_TOKEN`.
- `/api/generate` returns no-key error in production:
  - send `providerKeys` from client or set `MINEBENCH_ALLOW_SERVER_KEYS=1`.
- large upload fails and script falls back to direct API body upload:
  - set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and optionally `SUPABASE_STORAGE_BUCKET`.
- DB connection errors:
  - ensure Docker is running, `DATABASE_URL` and `DIRECT_URL` are valid, then run `pnpm db:up`.
- missing or broken block textures:
  - run `pnpm atlas` to rebuild `public/textures/atlas.png` from `assets/texture-pack/`.
