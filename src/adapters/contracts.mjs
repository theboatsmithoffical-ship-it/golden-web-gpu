// Golden Web integration layer: stable contracts.
// Every component behind an adapter can be replaced without changing the app.
// Adapters must expose `meta = { name, implementation, available, notes }`
// and every method listed in CONTRACTS[name].

export const ADAPTER_NAMES = [
  'browserEngine',
  'browserAutomation',
  'modelProvider',
  'agentRuntime',
  'toolIntegration',
  'computeWorker',
  'computeScheduler',
  'sandbox',
  'storage',
  'documentProcessor',
  'observability',
];

export const CONTRACTS = {
  browserEngine: ['capabilities', 'createTab', 'closeTab', 'activateTab', 'navigate', 'reload', 'back', 'forward', 'setBounds', 'getPageContext'],
  browserAutomation: ['available', 'open', 'close', 'act', 'observe', 'extract'],
  modelProvider: ['chat', 'providers', 'status', 'modes'],
  agentRuntime: ['agents', 'start', 'decide', 'getRun', 'listRuns'],
  toolIntegration: ['listTools', 'callTool'],
  computeWorker: ['state', 'start', 'stop', 'pause', 'resume'],
  computeScheduler: ['demand', 'quote', 'submit', 'getJob', 'listJobs', 'cancel', 'marketplace'],
  sandbox: ['describe', 'run'],
  storage: ['get', 'all', 'run', 'transaction', 'close'],
  documentProcessor: ['supports', 'extract'],
  observability: ['event', 'span', 'recent', 'metrics'],
};

export class AdapterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AdapterError';
    this.code = code;
    this.details = details;
  }
}

export function assertContract(name, adapter) {
  const required = CONTRACTS[name];
  if (!required) throw new AdapterError('E_UNKNOWN_ADAPTER', `Unknown adapter: ${name}`);
  if (!adapter || typeof adapter !== 'object') throw new AdapterError('E_CONTRACT', `Adapter ${name} must be an object`);
  const missing = required.filter((m) => typeof adapter[m] !== 'function');
  if (missing.length) {
    throw new AdapterError('E_CONTRACT', `Adapter ${name} is missing methods: ${missing.join(', ')}`);
  }
  if (!adapter.meta || adapter.meta.name !== name) {
    throw new AdapterError('E_CONTRACT', `Adapter ${name} must declare meta.name = "${name}"`);
  }
  return adapter;
}

export function notAvailable(adapterName, reason) {
  return new AdapterError('E_NOT_AVAILABLE', `${adapterName} is not available: ${reason}`);
}

export function notIntegrated(adapterName, feature, hint) {
  return new AdapterError('E_NOT_INTEGRATED', `${adapterName}.${feature} is not integrated yet.${hint ? ' ' + hint : ''}`);
}

// Build a stub that satisfies the contract but refuses work with a clear error.
export function stubAdapter(adapterName, implementation, reason, methodNames = CONTRACTS[adapterName]) {
  const adapter = { meta: { name: adapterName, implementation, available: false, notes: reason } };
  for (const m of methodNames) {
    adapter[m] = () => { throw notAvailable(adapterName, reason); };
  }
  return adapter;
}
