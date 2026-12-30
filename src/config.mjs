// Golden Web configuration. All values can be overridden with environment variables.
import path from 'node:path';

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 3000),
    host: env.HOST || '0.0.0.0',
    dbPath: env.GW_DB_PATH || path.resolve(process.cwd(), 'data', 'goldenweb.db'),
    // Demo/local mode: one trusted local user. Real accounts come in a later phase.
    defaultUser: env.GW_USER || 'local',
    ollamaUrl: env.OLLAMA_URL || 'http://127.0.0.1:11434',
    ollamaModel: env.OLLAMA_MODEL || '',
    leaseSeconds: Number(env.GW_LEASE_SECONDS || 45),
    maxAttempts: Number(env.GW_MAX_ATTEMPTS || 3),
    sweepMs: Number(env.GW_SWEEP_MS || 2000),
    workerTokenPepper: env.GW_TOKEN_PEPPER || 'golden-web-dev-pepper',
    workerTokenTtlSeconds: Number(env.GW_WORKER_TOKEN_TTL_SECONDS || 30 * 24 * 60 * 60),
    // Migration default: token auth works. Set to 1 to require signed worker requests.
    requireSignedWorkers: env.GW_REQUIRE_SIGNED_WORKERS === '1' || env.GW_REQUIRE_SIGNED_WORKERS === 'true',
    tlsCertPath: env.GW_TLS_CERT || '',
    tlsKeyPath: env.GW_TLS_KEY || '',
    tlsCaPath: env.GW_TLS_CA || '',
    tlsSelfSigned: env.GW_TLS_SELF_SIGNED === '1' || env.GW_TLS_SELF_SIGNED === 'true',
    tlsDir: env.GW_TLS_DIR || '',
    tlsCommonName: env.GW_TLS_CN || 'localhost',
    tlsDays: Number(env.GW_TLS_DAYS || 365),
    tlsInsecure: env.GW_TLS_INSECURE === '1' || env.GW_TLS_INSECURE === 'true',
    env,
  };
}
