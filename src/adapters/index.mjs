// Adapter registry: one place to build, check and describe every integration seam.
import { ADAPTER_NAMES, CONTRACTS, assertContract } from './contracts.mjs';
import { createElectronBridgeAdapter, createUnavailableBrowserEngineAdapter, createBrowserAutomationAdapter } from './browser.mjs';
import { createModelProviderAdapter, createAgentRuntimeAdapter } from './ai.mjs';
import { createLocalToolAdapter, createMcpStdioToolAdapter, createCompositeToolAdapter } from './tools.mjs';
import { createComputeWorkerAdapter, createComputeSchedulerAdapter, createWhitelistedSandboxAdapter } from './compute.mjs';
import { createStorageAdapter, createDocumentProcessorAdapter, createObservabilityAdapter } from './storage.mjs';

export { ADAPTER_NAMES, CONTRACTS, AdapterError, assertContract } from './contracts.mjs';
export * from './browser.mjs';
export * from './ai.mjs';
export * from './tools.mjs';
export * from './compute.mjs';
export * from './storage.mjs';

// Build all adapters. Everything is optional except { db, cfg }.
export function createAdapters({
  db, cfg,
  env = process.env,
  fetchImpl = fetch,
  requester,
  bridge = null,              // Electron preload bridge (window.gw) when running in the desktop shell
  automationDriver = null,    // Playwright driver, when installed
  mcpServers = [],            // [{ name, command, args, env, cwd }]
  localTools = [],
  worker = null,              // createWorker() instance, when a worker runs in-process
  sandbox = {},
  observabilitySink = null,
  observabilityLimit = 500,
} = {}) {
  if (!db || !cfg) throw new Error('createAdapters needs { db, cfg }');

  const toolSources = [];
  if (localTools.length > 0) toolSources.push(localTools);
  for (const s of mcpServers) toolSources.push(createMcpStdioToolAdapter(s));
  let toolIntegration;
  if (toolSources.length === 0) {
    toolIntegration = createLocalToolAdapter([]);
  } else if (toolSources.length === 1 && !mcpServers.length) {
    toolIntegration = createLocalToolAdapter(localTools);
  } else {
    const entries = [];
    if (localTools.length > 0) entries.push({ prefix: 'local', adapter: createLocalToolAdapter(localTools) });
    for (const s of mcpServers) entries.push({ prefix: s.name, adapter: createMcpStdioToolAdapter(s) });
    toolIntegration = createCompositeToolAdapter(entries);
  }

  const adapters = {
    browserEngine: bridge ? createElectronBridgeAdapter(bridge) : createUnavailableBrowserEngineAdapter(),
    browserAutomation: createBrowserAutomationAdapter({ driver: automationDriver }),
    modelProvider: createModelProviderAdapter({ db, env, fetchImpl }),
    agentRuntime: createAgentRuntimeAdapter({ db, cfg, env, fetchImpl, requester, toolIntegration, mcpAllow: env?.GW_MCP_ALLOW }),
    toolIntegration,
    computeWorker: createComputeWorkerAdapter(worker || {
      state: { running: false, tasksDone: 0, tasksFailed: 0, note: 'no in-process worker; external workers connect over HTTP' },
      start: async () => { throw new Error('No in-process worker configured. Start one with: node src/worker.mjs'); },
      stop: async () => ({}), pause: () => ({}), resume: () => ({}),
    }),
    computeScheduler: createComputeSchedulerAdapter({ db, cfg }),
    sandbox: createWhitelistedSandboxAdapter(sandbox),
    storage: createStorageAdapter(db),
    documentProcessor: createDocumentProcessorAdapter(),
    observability: createObservabilityAdapter({ limit: observabilityLimit, sink: observabilitySink }),
  };

  for (const name of ADAPTER_NAMES) assertContract(name, adapters[name]);
  return adapters;
}

export function describeAdapters(adapters) {
  return ADAPTER_NAMES.map((name) => ({
    name,
    implementation: adapters[name].meta.implementation,
    available: adapters[name].meta.available,
    notes: adapters[name].meta.notes || '',
    methods: CONTRACTS[name],
  }));
}

export async function closeAdapters(adapters) {
  try { await adapters.toolIntegration?.close?.(); } catch { /* ignore */ }
}

// Kill switch for every tool source (MCP child processes stop now and stay blocked).
export async function killAdapters(adapters) {
  try { return await adapters.toolIntegration?.kill?.(); } catch (err) { return { error: err?.message || String(err) }; }
}

// Reset control: allow MCP servers to start again after the kill switch.
export async function resetAdapters(adapters) {
  try { return await adapters.toolIntegration?.reset?.(); } catch (err) { return { error: err?.message || String(err) }; }
}
