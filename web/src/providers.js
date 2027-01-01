/* Provider registry.
 *
 * Adding a provider is a data edit.
 *
 * `browserDirect` is the field that matters for the hosted demo. The static
 * site calls providers straight from the page with the visitor's own key, so a
 * provider is only usable here if it sends CORS headers. Measured from Chrome
 * on the live origin, 2027-01-01: everything below does except Cerebras, whose
 * preflight passes but whose POST response carries no allow-origin header. It
 * works in the local Python app, where the server makes the call.
 *
 * Model ids go stale: providers retire them every few months. So the ids here
 * are only a starting point. Where a provider has a model list, the page loads
 * it and `pickModel` swaps out a default that is no longer offered.
 *
 * Keys never reach a server belonging to this project. There is no server.
 */

const textOnly = (m) => {
  const out = m.architecture?.output_modalities;
  return !out || (out.length === 1 && out[0] === 'text');
};

export const PROVIDERS = [
  {
    id: 'openrouter',
    label: 'OpenRouter',
    browserDirect: true,
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
    publicList: true, // readable without a key
    keyUrl: 'https://openrouter.ai/keys',
    keyPrefix: 'sk-or-',
    defaultModel: 'nvidia/nemotron-3-ultra-550b-a55b:free',
    fallbackModels: [
      'nvidia/nemotron-3-ultra-550b-a55b:free',
      'google/gemma-4-31b-it:free',
      'nvidia/nemotron-3.5-lightning:free',
      // OpenRouter's own router: picks any free model that is up.
      'openrouter/free',
    ],
    freeNote: 'Free models, up to 50 requests a day. They may store your text or train on it.',
    // OpenRouter asks callers to identify themselves; harmless and public.
    extraHeaders: () => ({
      // Guarded: this module is also imported by the Node test runner,
      // where `location` does not exist.
      'HTTP-Referer': typeof location === 'undefined' ? '' : location.origin,
      'X-Title': 'scrubai Layer B',
    }),
    // A rewrite gains nothing from a long think, and thinking is counted
    // against the output limit. Some models refuse to have it switched off.
    tuning: (model, info) => {
      if (!info?.reasoning) return {};
      if (!info.reasoning.mandatory) return { reasoning: { enabled: false } };
      return info.reasoning.supported_efforts?.includes('low')
        ? { reasoning: { effort: 'low' } } : {};
    },
    filterModels: (list) =>
      list
        .filter((m) => m.id.endsWith(':free') || Number(m.pricing?.prompt) === 0)
        // "~vendor/name" entries are moving aliases with no endpoint of their own.
        .filter((m) => textOnly(m) && !m.id.startsWith('~'))
        .map((m) => m.id)
        .sort(),
  },
  {
    id: 'groq',
    label: 'Groq',
    browserDirect: true,
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    modelsUrl: 'https://api.groq.com/openai/v1/models',
    keyUrl: 'https://console.groq.com/keys',
    keyPrefix: 'gsk_',
    defaultModel: 'qwen/qwen3.8-27b',
    fallbackModels: ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
    freeNote: 'Fast, with a free plan of up to 100 requests a day.',
    // The free plan allows 8,000 tokens a minute and counts the output limit
    // towards it, so a large allowance would be refused outright.
    headroom: 1500,
    tuning: (model) => {
      if (model.startsWith('qwen/qwen3.8')) return { reasoning_effort: 'none' };
      if (model.startsWith('openai/gpt-oss')) return { reasoning_effort: 'low' };
      return {};
    },
    filterModels: (list) =>
      list.map((m) => m.id).filter((id) => !/whisper|orpheus|guard/i.test(id)).sort(),
  },
  {
    id: 'google',
    label: 'Google AI Studio',
    browserDirect: true,
    endpoint:
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    modelsUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/models',
    keyUrl: 'https://aistudio.google.com/apikey',
    // No keyPrefix: Google has been moving to a new key format since May 2026.
    // An alias Google repoints itself, so it outlives any one version.
    defaultModel: 'gemini-flash-latest',
    fallbackModels: ['gemini-flash-latest', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    freeNote: 'Has a free tier. Google may use free-tier text to improve its products.',
    filterModels: (list) =>
      list
        .map((m) => m.id.replace(/^models\//, ''))
        .filter((id) => /^gem(ini|ma)-/.test(id) &&
          !/tts|image|live|audio|embedding|transcribe|robotics|computer-use|vision/.test(id))
        .sort(),
  },
  {
    id: 'mistral',
    label: 'Mistral',
    browserDirect: true,
    endpoint: 'https://api.mistral.ai/v1/chat/completions',
    modelsUrl: 'https://api.mistral.ai/v1/models',
    keyUrl: 'https://console.mistral.ai/api-keys',
    defaultModel: 'mistral-small-latest',
    fallbackModels: ['mistral-small-latest', 'mistral-medium-latest', 'ministral-8b-latest'],
    freeNote: 'Has a free tier.',
    filterModels: (list) =>
      [...new Set(list.map((m) => m.id))]
        .filter((id) => !/embed|moderation|ocr|voxtral|transcribe|tts/i.test(id)).sort(),
  },
  {
    id: 'huggingface',
    label: 'Hugging Face',
    browserDirect: true,
    endpoint: 'https://router.huggingface.co/v1/chat/completions',
    modelsUrl: 'https://router.huggingface.co/v1/models',
    publicList: true,
    keyUrl: 'https://huggingface.co/settings/tokens',
    keyPrefix: 'hf_',
    defaultModel: 'meta-llama/Llama-3.1-8B-Instruct',
    fallbackModels: ['meta-llama/Llama-3.1-8B-Instruct', 'google/gemma-4-31B-it'],
    freeNote: 'Monthly free inference credits on a free account.',
    filterModels: (list) => list.filter(textOnly).map((m) => m.id).sort().slice(0, 200),
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    browserDirect: true,
    endpoint: 'https://api.deepseek.com/v1/chat/completions',
    modelsUrl: 'https://api.deepseek.com/v1/models',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyPrefix: 'sk-',
    defaultModel: 'deepseek-flash',
    fallbackModels: ['deepseek-flash', 'deepseek-v4-pro'],
    freeNote: 'Paid, at low prices.',
    tuning: () => ({ thinking: { type: 'disabled' } }),
    filterModels: (list) => list.map((m) => m.id).sort(),
  },
  {
    id: 'together',
    label: 'Together',
    browserDirect: true,
    endpoint: 'https://api.together.xyz/v1/chat/completions',
    modelsUrl: 'https://api.together.xyz/v1/models',
    keyUrl: 'https://api.together.ai/settings/api-keys',
    defaultModel: 'Qwen/Qwen3.5-9B',
    fallbackModels: ['Qwen/Qwen3.5-9B'],
    freeNote: 'Paid. Needs credit on the account first.',
    filterModels: (list) =>
      list.filter((m) => !m.type || m.type === 'chat').map((m) => m.id).sort(),
  },
  {
    id: 'openai-compatible',
    label: 'Custom OpenAI-compatible',
    browserDirect: true,
    endpoint: null, // supplied by the user
    editableEndpoint: true,
    modelsUrl: null,
    keyUrl: null,
    defaultModel: '',
    fallbackModels: [],
    freeNote:
      'Point at any OpenAI-compatible endpoint, including one running on your own machine.',
  },

  /* ── Not reachable from a browser ──────────────────────────────────────
   * Listed so the UI can explain why, and point at the local app where it
   * does work.
   */
  {
    id: 'cerebras',
    label: 'Cerebras',
    browserDirect: false,
    endpoint: 'https://api.cerebras.ai/v1/chat/completions',
    keyUrl: 'https://cloud.cerebras.ai/',
    defaultModel: 'gpt-oss-120b',
    freeNote: 'Blocks requests from web pages. Use the local app.',
  },
];

export const byId = (id) => PROVIDERS.find((p) => p.id === id);
export const browserProviders = () => PROVIDERS.filter((p) => p.browserDirect);
export const blockedProviders = () => PROVIDERS.filter((p) => !p.browserDirect);

const asOptions = (ids) => (ids || []).map((id) => ({ id, label: id, info: null }));

/** True when the live list can be read with what the visitor has given us. */
export const canList = (provider, key) =>
  Boolean(provider.modelsUrl && (key || provider.publicList));

/**
 * The models a provider offers, as {id, label, info}. `live` is false when the
 * list could not be read and the built-in one is standing in for it.
 */
export async function listModels(provider, key, { timeout = 8000 } = {}) {
  const builtIn = { live: false, models: asOptions(provider.fallbackModels) };
  if (!canList(provider, key)) return builtIn;
  try {
    const resp = await fetch(provider.modelsUrl, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      credentials: 'omit',
      signal: AbortSignal.timeout(timeout),
    });
    if (!resp.ok) return builtIn;
    const body = await resp.json();
    const list = Array.isArray(body) ? body : body.data || body.models || [];
    const ids = provider.filterModels ? provider.filterModels(list) : list.map((m) => m.id);
    if (!ids.length) return builtIn;
    const info = new Map(list.map((m) => [m.id, m]));
    return {
      live: true,
      models: ids.map((id) => {
        const m = info.get(id) || null;
        return { id, label: m?.name || m?.display_name || id, info: m };
      }),
    };
  } catch {
    return builtIn;
  }
}

/** Keep `wanted` if it is offered, otherwise the best of our defaults that is. */
export function pickModel(provider, models, wanted = '') {
  const ids = new Set(models.map((m) => m.id));
  return [wanted, provider.defaultModel, ...(provider.fallbackModels || [])]
    .find((id) => id && ids.has(id)) || models[0]?.id || provider.defaultModel || '';
}
