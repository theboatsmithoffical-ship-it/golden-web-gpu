// ModelProviderAdapter and AgentRuntimeAdapter (wrap the existing router and orchestrator).
import { chat as routerChat, status as providerStatus, MODES, PROVIDERS, providerInfo } from '../models.mjs';
import { AGENTS, startRun, decideStep, getRun, listRuns } from '../agents.mjs';

export function createModelProviderAdapter({ db, env = process.env, fetchImpl = fetch, defaultMode = 'hybrid' } = {}) {
  return {
    meta: {
      name: 'modelProvider', implementation: 'golden-router', available: true,
      notes: 'Wraps src/models.mjs: Ollama plus OpenAI-compatible free cloud providers, fallback and quota counter.',
    },
    // No API keys in provider listings.
    providers() {
      return PROVIDERS.map((p) => {
        const i = providerInfo(p, env);
        return { id: i.id, name: i.name, local: i.local, free: i.free, tier: i.tier, configured: i.configured, model: i.model, limits: i.limits };
      });
    },
    status(options = {}) { return providerStatus(db, options.env || env, options.now ?? Date.now()); },
    modes() { return [...MODES]; },
    async chat({ messages, prompt, mode = defaultMode, taskType = 'general', maxTokens = 512, now = Date.now(), env: envOverride, fetchImpl: fetchOverride } = {}) {
      const list = Array.isArray(messages) && messages.length ? messages : [{ role: 'user', content: String(prompt || '') }];
      if (!list.some((m) => m.role === 'user' && String(m.content || '').trim())) {
        throw Object.assign(new Error('A user message is required'), { code: 'BAD_REQUEST' });
      }
      return routerChat(db, { messages: list, mode, taskType, maxTokens, env: envOverride || env, fetchImpl: fetchOverride || fetchImpl, now });
    },
  };
}

export function createAgentRuntimeAdapter({ db, cfg, env = process.env, fetchImpl = fetch, requester, toolIntegration = null, mcpAllow } = {}) {
  const baseCtx = (extra = {}) => ({ requester: extra.requester || requester || cfg.defaultUser, env, fetchImpl, toolIntegration, ...(mcpAllow !== undefined ? { mcpAllow } : {}), ...extra });
  return {
    meta: {
      name: 'agentRuntime', implementation: 'golden-orchestrator', available: true,
      notes: 'Wraps src/agents.mjs: deterministic planner, tool allow-list per agent, approval gate. MCP tool steps always need approval and an allow-list entry.'
    },
    agents() { return AGENTS; },
    async start({ goal, mode = 'hybrid' } = {}, ctx = {}) {
      return startRun(db, { goal, mode }, cfg, { env, fetchImpl, ...baseCtx(ctx) });
    },
    async decide(runId, idx, approve, ctx = {}) {
      return decideStep(db, runId, idx, Boolean(approve), cfg, { env, fetchImpl, ...baseCtx(ctx) });
    },
    getRun(runId) { return getRun(db, runId); },
    listRuns(limit = 20) { return listRuns(db, limit); },
  };
}
