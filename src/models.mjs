// Model providers and the model router.
// Free tiers and limits change often: every value here can be overridden with
// environment variables, and no paid provider is required for basic use.

// ruff: noqa
export const PROVIDERS = [
  {
    id: 'ollama',
    name: 'Ollama (local)',
    local: true,
    free: true,
    tier: 2,
    privacy: 'local',
    baseUrl: (env) => env.OLLAMA_URL || 'http://127.0.0.1:11434',
    modelEnv: 'OLLAMA_MODEL',
    defaultModel: '',
    limits: { rpm: null, rpd: null },
    note: 'Runs fully offline on your own hardware. No API key needed.',
  },
  {
    id: 'groq',
    name: 'Groq',
    local: false,
    free: true,
    tier: 3,
    privacy: 'cloud',
    keyEnv: 'GROQ_API_KEY',
    baseUrl: () => 'https://api.groq.com/openai/v1',
    modelEnv: 'GROQ_MODEL',
    defaultModel: 'openai/gpt-oss-20b',
    limits: { rpm: 10, rpd: 100 },
    note: 'Free plan limits researched Dec 2026: about 10 req/min, 100 req/day per model. Check your console.',
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    local: false,
    free: true,
    tier: 3,
    privacy: 'cloud',
    keyEnv: 'GEMINI_API_KEY',
    baseUrl: () => 'https://generativelanguage.googleapis.com/v1beta/openai',
    modelEnv: 'GEMINI_MODEL',
    defaultModel: 'gemini-flash-latest',
    limits: { rpm: null, rpd: null },
    note: 'Free tier limits are shown per project in AI Studio. Free-tier data may be used to improve Google products.',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    local: false,
    free: true,
    tier: 3,
    privacy: 'cloud',
    keyEnv: 'OPENROUTER_API_KEY',
    baseUrl: () => 'https://openrouter.ai/api/v1',
    modelEnv: 'OPENROUTER_MODEL',
    defaultModel: 'openrouter/free',
    limits: { rpm: 20, rpd: 50 },
    note: 'Free models: about 20 req/min and 50 req/day. Model list rotates.',
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare Workers AI',
    local: false,
    free: true,
    tier: 2,
    privacy: 'cloud',
    keyEnv: 'CLOUDFLARE_API_TOKEN',
    extraEnv: ['CLOUDFLARE_ACCOUNT_ID'],
    baseUrl: (env) => `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID || 'missing'}/ai/v1`,
    modelEnv: 'CLOUDFLARE_MODEL',
    defaultModel: '@cf/openai/gpt-oss-20b',
    limits: { rpm: 300, rpd: null },
    note: 'Free allocation: 10,000 Neurons per day. Per-day neuron budget is not tracked here.',
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    local: false,
    free: true,
    tier: 4,
    privacy: 'cloud',
    keyEnv: 'NVIDIA_API_KEY',
    baseUrl: () => 'https://integrate.api.nvidia.com/v1',
    modelEnv: 'NVIDIA_MODEL',
    defaultModel: 'meta/llama-3.3-70b-instruct',
    limits: { rpm: 40, rpd: null },
    note: 'Free prototyping access. Production use needs an NVIDIA AI Enterprise licence.',
  },
  {
    id: 'cohere',
    name: 'Cohere',
    local: false,
    free: true,
    tier: 2,
    privacy: 'cloud',
    keyEnv: 'COHERE_API_KEY',
    baseUrl: () => 'https://api.cohere.ai/compatibility/v1',
    modelEnv: 'COHERE_MODEL',
    defaultModel: 'command-a-03-2025',
    limits: { rpm: 20, rpd: null, monthly: 1000 },
    note: 'Trial key: 1,000 calls/month, non-commercial use only. Trial data may be used by Cohere.',
  },
];

export const MODES = ['local_only', 'free_cloud', 'hybrid', 'best_available', 'privacy_first', 'custom'];

const dayOf = (now) => new Date(now).toISOString().slice(0, 10);

export function providerInfo(p, env = {}) {
  const baseUrl = typeof p.baseUrl === 'function' ? p.baseUrl(env) : p.baseUrl;
  const apiKey = p.keyEnv ? env[p.keyEnv] || null : null;
  const model = (p.modelEnv ? env[p.modelEnv] : '') || p.defaultModel || '';
  let configured;
  if (p.local) configured = Boolean(baseUrl);
  else configured = Boolean(apiKey) && (!p.extraEnv || p.extraEnv.every((k) => Boolean(env[k])));
  return {
    id: p.id, name: p.name, local: p.local, free: p.free, tier: p.tier, privacy: p.privacy,
    configured, baseUrl, model, apiKey, limits: p.limits, note: p.note,
  };
}

export function orderCandidates({ mode = 'hybrid', taskType = 'general', env = {} } = {}) {
  if (!MODES.includes(mode)) throw new Error(`Unknown routing mode: ${mode}`);
  const infos = PROVIDERS.map((p) => providerInfo(p, env));
  const byId = new Map(infos.map((i) => [i.id, i]));
  const complex = ['coding', 'reasoning', 'analysis', 'research'].includes(taskType);
  const cloud = infos
    .filter((i) => !i.local && i.configured)
    .sort((a, b) => b.tier - a.tier || (a.limits.rpm ?? 999) - (b.limits.rpm ?? 999) || a.id.localeCompare(b.id));
  const local = infos.filter((i) => i.local && i.configured);

  switch (mode) {
    case 'local_only':
    case 'privacy_first':
      return local;
    case 'free_cloud':
      return cloud;
    case 'hybrid':
      return complex ? [...cloud, ...local] : [...local, ...cloud];
    case 'best_available':
      return [...infos.filter((i) => i.configured)].sort((a, b) => b.tier - a.tier || Number(b.local) - Number(a.local) || a.id.localeCompare(b.id));
    case 'custom': {
      const pref = String(env.GW_ROUTER_PREFERENCE || '')
        .split(',').map((s) => s.trim()).filter(Boolean);
      const ordered = pref.map((id) => byId.get(id)).filter((i) => i && i.configured);
      return ordered.length > 0 ? ordered : cloud;
    }
    default:
      return [];
  }
}

function getUsage(db, provider, now) {
  const row = db.prepare('SELECT requests, tokens FROM provider_usage WHERE provider = ? AND day = ?').get(provider, dayOf(now));
  return row ? { requests: Number(row.requests), tokens: Number(row.tokens) } : { requests: 0, tokens: 0 };
}

function addUsage(db, provider, now, requestDelta, tokenDelta) {
  db.prepare(
    `INSERT INTO provider_usage(provider, day, requests, tokens) VALUES (?, ?, ?, ?)
     ON CONFLICT(provider, day) DO UPDATE SET requests = requests + excluded.requests, tokens = tokens + excluded.tokens`
  ).run(provider, dayOf(now), requestDelta, tokenDelta);
}

export function quotaExhausted(db, info, now = Date.now()) {
  const u = getUsage(db, info.id, now);
  if (info.limits.rpd && u.requests >= info.limits.rpd) return true;
  if (info.limits.monthly) {
    const month = dayOf(now).slice(0, 7);
    const row = db.prepare(`SELECT COALESCE(SUM(requests), 0) AS r FROM provider_usage WHERE provider = ? AND day LIKE ?`).get(info.id, `${month}-%`);
    if (Number(row.r) >= info.limits.monthly) return true;
  }
  return false;
}

export function status(db, env = {}, now = Date.now()) {
  return PROVIDERS.map((p) => {
    const info = providerInfo(p, env);
    const u = getUsage(db, info.id, now);
    return {
      id: info.id, name: info.name, local: info.local, free: info.free, tier: info.tier,
      configured: info.configured, model: info.model, limits: info.limits, note: info.note,
      usedToday: u, quotaLeftToday: info.limits.rpd ? Math.max(0, info.limits.rpd - u.requests) : null,
    };
  });
}

function estimateTokens(messages, text) {
  const chars = messages.reduce((n, m) => n + String(m.content || '').length, 0) + String(text || '').length;
  return Math.ceil(chars / 4);
}

async function callOllama(info, messages, maxTokens, fetchImpl) {
  let model = info.model;
  const base = info.baseUrl.replace(/\/$/, '');
  if (!model) {
    const tagsRes = await fetchImpl(`${base}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!tagsRes.ok) throw new Error(`Ollama tags request failed (${tagsRes.status})`);
    const tags = await tagsRes.json();
    const first = tags?.models?.[0];
    if (!first) throw new Error('Ollama is running but has no model installed. Run: ollama pull llama3.2');
    model = first.name;
  }
  const res = await fetchImpl(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: false, options: { num_predict: maxTokens } }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(`Ollama returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  const text = json?.message?.content ?? '';
  if (!text) throw new Error('Ollama returned an empty answer');
  const tokens = (json.prompt_eval_count || 0) + (json.eval_count || 0) || estimateTokens(messages, text);
  return { text, model, tokens };
}

async function callOpenAiCompatible(info, messages, maxTokens, fetchImpl) {
  const base = info.baseUrl.replace(/\/$/, '');
  const res = await fetchImpl(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${info.apiKey}` },
    body: JSON.stringify({ model: info.model, messages, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`${info.name} returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const json = await res.json();
  const text = json?.choices?.[0]?.message?.content ?? '';
  if (!text) throw new Error(`${info.name} returned an empty answer`);
  return { text, model: json.model || info.model, tokens: json.usage?.total_tokens || estimateTokens(messages, text) };
}

function noProviderError(mode, attempts) {
  const err = new Error(
    `No model provider is available for mode "${mode}". Start Ollama for local AI, or set one free API key (for example GROQ_API_KEY). ` +
    `Tried: ${attempts.map((a) => `${a.provider}: ${a.error}`).join('; ') || 'none configured'}`
  );
  err.code = 'NO_PROVIDER';
  err.attempts = attempts;
  return err;
}

// Ask the router for an answer. Tries candidates in order and falls back on failure.
export async function chat(db, { messages, mode = 'hybrid', taskType = 'general', maxTokens = 512, env = process.env, fetchImpl = fetch, now = Date.now() }) {
  const candidates = orderCandidates({ mode, taskType, env });
  if (candidates.length === 0) throw noProviderError(mode, []);
  const attempts = [];
  for (const info of candidates) {
    if (quotaExhausted(db, info, now)) {
      attempts.push({ provider: info.id, error: 'daily free quota reached (local counter)' });
      continue;
    }
    const started = Date.now();
    addUsage(db, info.id, now, 1, 0);
    try {
      const out = info.local
        ? await callOllama(info, messages, maxTokens, fetchImpl)
        : await callOpenAiCompatible(info, messages, maxTokens, fetchImpl);
      addUsage(db, info.id, now, 0, out.tokens);
      return {
        text: out.text,
        provider: info.id,
        providerName: info.name,
        model: out.model,
        local: info.local,
        latencyMs: Date.now() - started,
        attempts,
        fallback: attempts.length,
      };
    } catch (err) {
      attempts.push({ provider: info.id, error: String(err?.message || err).slice(0, 200) });
    }
  }
  throw noProviderError(mode, attempts);
}
