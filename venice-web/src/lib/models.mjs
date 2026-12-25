/**
 * Models that venice.ai serves over the web on every plan, i.e. the models the
 * web catalogue flags as `usesCredits: false`. A Pro/Max subscription is
 * unlimited for these in the web chat, and the web inference endpoint does not
 * bill them to the API balance - which is the whole point of this proxy.
 *
 * Models that DO cost credits are deliberately left out: on the agent endpoint
 * Venice may silently route them to a free model anyway, so advertising them
 * would be misleading.
 *
 * `reasoning: true` marks models that emit reasoning deltas. `context`/`output`
 * are the web catalogue limits. `window` is how much of a prompt the model's
 * route really reads, in the proxy's own tokens (characters / 4), measured
 * with markers on 2026-12-12 and rounded down (docs/PROTOCOL.md §2d): the
 * classic route keeps only the end of a longer prompt and says nothing, so
 * OpenCode gets `window`, not `context`, as the model's limit
 * (`openCodeLimit()`). The system prompt and the tool list count against it.
 * On the agent route `window` is the longest prompt seen to arrive whole;
 * past it Venice compacts the conversation into a summary (DeepSeek V4.1
 * Flash Uncensored: whole at 240k, compacted at 320k).
 * `vision: true` marks models measured to answer about an attached image
 * themselves (docs/PROTOCOL.md §2b, §2d); OpenCode only sends images to
 * those. On the classic route Venice answers an image request for a model
 * without image input with Qwen 3.5 35B A3B instead, so a right answer is not
 * enough: the stream must also name the model that was asked for.
 * `route: 'agent'` marks the models Venice's agent route really runs
 * (`routeFor()`). `classicWindow` is what the classic route reads of the same
 * model's prompt, measured the same way; only the classic-route fallback of a
 * looped agent turn uses it (`shouldTryClassicRoute()` in server.mjs), and an
 * agent model without it gets no fallback.
 */
export const MODELS = {
  'deepseek-v4-1-flash-uncensored': { name: 'DeepSeek V4.1 Flash Uncensored (web)', route: 'agent', context: 524288, window: 240000, classicWindow: 34000, output: 32768, reasoning: true, vision: true },
  'claude-sonnet-5': { name: 'Claude Sonnet 5 (web)', route: 'agent', context: 200000, window: 100000, classicWindow: 32000, output: 32000, reasoning: true, vision: true },
  'claude-sonnet-4-6': { name: 'Claude Sonnet 4.6 (web)', route: 'agent', context: 200000, window: 100000, classicWindow: 32000, output: 32000, reasoning: true, vision: true },
  'claude-opus-4-7': { name: 'Claude Opus 4.7 (web)', route: 'agent', context: 200000, window: 100000, classicWindow: 32000, output: 32000, reasoning: true, vision: true },
  'grok-4-6': { name: 'Grok 4.6 (web)', route: 'agent', context: 256000, window: 100000, classicWindow: 32000, output: 32000, reasoning: true, vision: true },
  'kimi-k3': { name: 'Kimi K3 (web)', route: 'agent', context: 256000, window: 100000, classicWindow: 32000, output: 32000, reasoning: true, vision: false },
  'deepseek-v4-pro-0813': { name: 'DeepSeek V4 Pro 0813 (web)', route: 'agent', context: 256000, window: 100000, classicWindow: 32000, output: 32000, reasoning: true, vision: false },
  'openai-gpt-53-codex': { name: 'GPT-5.3 Codex (web)', route: 'agent', context: 256000, window: 100000, classicWindow: 32000, output: 32000, reasoning: true, vision: false },
  'deepseek-v4-1-flash-free': { name: 'DeepSeek V4.1 Flash Uncensored (web)', route: 'agent', context: 524288, window: 240000, classicWindow: 34000, output: 32768, reasoning: true, vision: true },
  'deepseek-v4-1-flash': { name: 'DeepSeek V4.1 Flash 1017 (web)', route: 'agent', context: 1000000, window: 600000, output: 131072, reasoning: true, vision: true },
  'z-ai-glm-5-3-flash': { name: 'GLM 5.3 Flash (web)', route: 'agent', context: 1048576, window: 400000, output: 131072, reasoning: true, vision: true },
  'qwen-3-8-27b': { name: 'Qwen 3.8 27B (web)', context: 262144, window: 130000, output: 65536, reasoning: true, vision: true },
  'qwen3-6-27b': { name: 'Qwen 3.6 27B (web)', context: 256000, window: 32000, output: 65536, reasoning: true, vision: true },
  'qwen3-5-35b-a3b': { name: 'Qwen 3.5 35B A3B (web)', context: 256000, window: 32000, output: 16384, reasoning: true, vision: true },
  'zai-org-glm-5.2': { name: 'GLM 5.2 (web)', context: 1000000, window: 240000, output: 131072, reasoning: true, vision: false },
  'zai-org-glm-4.7-app': { name: 'GLM 4.7 (web)', context: 198000, window: 32000, output: 16384, reasoning: false, vision: false },
  'olafangensan-glm-4.7-flash-heretic': { name: 'GLM 4.7 Flash Heretic (web)', context: 200000, window: 32000, output: 24000, reasoning: true, vision: false },
  'qwen3-coder-480b-a35b-instruct-turbo': { name: 'Qwen 3 Coder 480B Turbo (web)', context: 256000, window: 32000, output: 65536, reasoning: false, vision: false },
  'qwen3-vl-235b-a22b': { name: 'Qwen3 VL 235B (web)', context: 128000, window: 32000, output: 16384, reasoning: false, vision: true },
  'nvidia-nemotron-3-ultra-550b-a55b': { name: 'NVIDIA Nemotron 3 Ultra (web)', context: 256000, window: 32000, output: 32768, reasoning: true, vision: false },
  'nvidia-nemotron-3-5-lightning-30b-a3b': { name: 'NVIDIA Nemotron 3.5 Lightning 30B (web)', context: 262144, window: 32000, output: 32768, reasoning: true, vision: false },
  'venice-uncensored-role-play': { name: 'Venice Role Play Uncensored (web)', context: 128000, window: 32000, output: 4096, reasoning: false, vision: false },
  'venice-uncensored-1-2': { name: 'Venice Uncensored 1.2 (web)', context: 128000, window: 32000, output: 8192, reasoning: false, vision: true },
  'google-gemma-4-31b-it': { name: 'Gemma 4 31B Instruct (web)', context: 256000, window: 32000, output: 8192, reasoning: true, vision: true },
  'google-gemma-4-26b-a4b-it': { name: 'Gemma 4 26B A4B Instruct (web)', context: 256000, window: 32000, output: 8192, reasoning: true, vision: true },
  'aion-labs-aion-3-0': { name: 'Aion 3.0 (web)', context: 128000, window: 32000, output: 32768, reasoning: true, vision: false },
  'aion-labs-aion-3-0-mini': { name: 'Aion 3.0 Mini (web)', context: 128000, window: 32000, output: 32768, reasoning: true, vision: false },
  'deepseek-ai-DeepSeek-V3.2': { name: 'DeepSeek V3.2 (web)', context: 160000, window: 32000, output: 32768, reasoning: true, vision: false },
  'e2ee-qwen3-8-27b': { name: 'Qwen 3.8 27B TEE (web)', context: 262144, window: 32000, output: 8192, reasoning: true, vision: true },
  'e2ee-qwen3-6-35b-a3b': { name: 'Qwen 3.6 35B A3B FP8 TEE (web)', context: 32000, window: 16000, output: 4096, reasoning: true, vision: false },
  'e2ee-gemma-4-26b-a4b-uncensored-p': { name: 'Gemma 4 26B A4B Uncensored TEE (web)', context: 64000, window: 32000, output: 4096, reasoning: false, vision: false },
  'e2ee-qwen-2-5-7b-p': { name: 'Qwen 2.5 7B TEE (web)', context: 32000, window: 6000, output: 4096, reasoning: false, vision: false },
  'e2ee-qwen3-vl-30b-a3b-p': { name: 'Qwen3 VL 30B A3B TEE (web)', context: 128000, window: 22000, output: 4096, reasoning: false, vision: true },
  'deepseek-v4-1-flash-1214': { name: 'DeepSeek V4.1 Flash 1214 (web)', context: 1000000, window: 240000, output: 32768, reasoning: true, vision: true },
  'deepseek-v4-1-flash-1214-unrestricted': { name: 'DeepSeek V4.1 Flash 1214 Unrestricted (web)', context: 1000000, window: 240000, output: 32768, reasoning: true, vision: true },
}

/** Default model, used by the installer and `sync --default`. */
export const DEFAULT_MODEL = 'deepseek-v4-1-flash-free'

/**
 * Ids Venice renamed: what the proxy still calls a model -> the id Venice
 * reports for it in the stream (`deepseek-v4-1-flash-free` answered as
 * `deepseek-v4-1-flash-uncensored` on 2026-12-11). Used so the served-model
 * check does not warn about a rename.
 */
export const MODEL_ALIASES = {
  'deepseek-v4-1-flash-free': 'deepseek-v4-1-flash-uncensored',
}

/** True when Venice answered with another model than the one asked for. */
export const servedAnother = (asked, served) => !!served && served !== asked && served !== MODEL_ALIASES[asked]

/**
 * Which chat route a model's requests take. Venice's agent route runs only its
 * own short list of models and answers every other id with DeepSeek V4.1 Flash
 * Uncensored (2026-12-12: 19 of 19 catalogue ids, docs/PROTOCOL.md §2d), so only
 * models marked `route: 'agent'` go there; the rest go to the classic route,
 * which serves the model that was asked for. `override` (`agent` or `classic`,
 * from `VENICE_WEB_CHAT_ROUTE`) sends every model down one route.
 */
export function routeFor(id, override) {
  if (override === 'agent' || override === 'classic') return override
  return MODELS[id]?.route === 'agent' ? 'agent' : 'classic'
}

/**
 * The limits OpenCode is told for a model. OpenCode compacts the conversation
 * at `context - output`, so with a measured `window` the output share is capped
 * at a fifth of it; the catalogue's full output limit would leave no room for
 * the conversation.
 */
export function openCodeLimit(model) {
  if (!model.window) return { context: model.context, output: model.output }
  return { context: model.window, output: Math.min(model.output, Math.floor(model.window / 5)) }
}

/** Cheap model for titles/summaries. */
export const DEFAULT_SMALL_MODEL = 'qwen3-5-35b-a3b'

export const modelIds = Object.keys(MODELS)

/**
 * Image models that are free (`GET /api/app/models`, section `image`,
 * `usesCredits: false`) *and* that Venice's agent actually runs. The catalogue
 * also lists `stable-diffusion-3.5-rev2`, `lustify-sdxl` and `lustify-v8` as
 * free, but the agent's `generate_image` tool rejects them and falls back to
 * another model ("isn't available", checked 2026-11-16), so they are left out.
 * Images run on the agent route with `paidImagesMode=block` (docs/PROTOCOL.md §5b).
 */
export const IMAGE_MODELS = {
  'z-image-turbo': { name: 'Z-Image Turbo' },
  chroma: { name: 'Chroma' },
  'wai-illu': { name: 'Anime (WAI)' },
}

export const DEFAULT_IMAGE_MODEL = 'z-image-turbo'

/** Free image *editing* models (the catalogue's `inpaint` section). */
export const EDIT_MODELS = {
  'firered-image-edit': { name: 'FireRed' },
  'qwen-edit-uncensored': { name: 'Qwen Edit Uncensored' },
}

export const DEFAULT_EDIT_MODEL = 'firered-image-edit'
