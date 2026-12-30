// Golden Web local server: JSON API for the browser shell / web UI, the worker
// protocol, and static files for the control panel.
import http from 'node:http';
import https from 'node:https';
import { resolveTls } from './tls.mjs';
import { createRamCoordinator } from './ram/coordinator.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicKey, randomUUID } from 'node:crypto';
import { loadConfig } from './config.mjs';
import { openDb } from './db.mjs';
import { ensureAccount, balance, claimAllowance, history, TREASURY, toCredits, ALLOWANCE } from './ledger.mjs';
import {
  registerWorker, heartbeat, setWorkerStatus, listWorkers, demandSnapshot, quoteJob, submitJob,
  getJob, listJobs, claimTask, completeTask, failTask, recoverSettlements, cancelJob, marketplace,
  verifyWorkerRequest, rotateWorkerToken, reconcileSettlements, withdrawWorkerEarnings,
} from './network.mjs';
import { listAudit } from './audit.mjs';
import { chat, status as modelStatus, MODES } from './models.mjs';
import { buildAnalytics } from './analytics.mjs';
import { AGENTS, startRun, decideStep, getRun, listRuns } from './agents.mjs';
import { createMcpStdioToolAdapter, createCompositeToolAdapter } from './adapters/tools.mjs';
import { redact, redactError, redactString } from './redact.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(HERE, '..', 'web');
const MAX_BODY = 1_000_000;

class HttpError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || 'ERROR'; }
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(data);
}

async function readRaw(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJson(raw) {
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch { throw new HttpError(400, 'Invalid JSON body'); }
}

async function readJson(req) {
  return parseJson(await readRaw(req));
}

function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

// MCP servers come from GW_MCP_SERVERS (JSON list of { name, command, args, env, cwd })
// and the allow-list GW_MCP_ALLOW (comma-separated "server:tool" names).
// No servers are started at boot: a child process starts on the first tool call.
function buildMcp(env) {
  const allow = new Set(String(env.GW_MCP_ALLOW || '').split(',').map((s) => s.trim()).filter(Boolean));
  let raw = [];
  if (env.GW_MCP_SERVERS) {
    try {
      raw = JSON.parse(env.GW_MCP_SERVERS);
      if (!Array.isArray(raw)) throw new Error('must be a JSON array');
    } catch (e) {
      console.error('[mcp] GW_MCP_SERVERS is not valid JSON:', redactString(e.message));
      raw = [];
    }
  }
  const servers = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const name = String(s.name || '');
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(name) || name === 'local') { console.error('[mcp] skipped server with invalid name:', name); continue; }
    if (typeof s.command !== 'string' || !s.command.trim()) { console.error(`[mcp] skipped server "${name}": command is required`); continue; }
    servers.push({
      name, command: s.command.trim(),
      args: Array.isArray(s.args) ? s.args.map(String) : [],
      env: s.env && typeof s.env === 'object' ? s.env : {},
      cwd: typeof s.cwd === 'string' ? s.cwd : undefined,
      connectTimeoutMs: Number.isFinite(Number(s.connectTimeoutMs)) && Number(s.connectTimeoutMs) > 0 ? Number(s.connectTimeoutMs) : 5000,
      callTimeoutMs: Number.isFinite(Number(s.callTimeoutMs)) && Number(s.callTimeoutMs) > 0 ? Number(s.callTimeoutMs) : 30000,
    });
  }
  const names = new Set(servers.map((s) => s.name));
  for (const t of allow) {
    const prefix = t.split(':')[0];
    if (!names.has(prefix)) console.error(`[mcp] GW_MCP_ALLOW entry "${t}" has no configured server "${prefix}" and will never match.`);
  }
  let toolIntegration = null;
  if (servers.length > 0) {
    // Always composite so tool names are stable: "<server>:<tool>".
    const entries = servers.map((s) => ({ prefix: s.name, adapter: createMcpStdioToolAdapter(s) }));
    toolIntegration = createCompositeToolAdapter(entries);
  }
  return { toolIntegration, mcpAllow: allow, servers };
}

export function createServer({ db, cfg, env = process.env }) {
  ensureAccount(db, TREASURY, 'treasury', 'Golden Web Treasury');
  ensureAccount(db, cfg.defaultUser, 'user', cfg.defaultUser);

  const mcp = buildMcp(env);
  const agentCtx = (user) => ({ requester: user, env, toolIntegration: mcp.toolIntegration, mcpAllow: mcp.mcpAllow });
  const mcpView = () => ({
    servers: mcp.servers.map((s) => ({ name: s.name, command: s.command, args: s.args, cwd: s.cwd || null, connectTimeoutMs: s.connectTimeoutMs, callTimeoutMs: s.callTimeoutMs })),
    allow: [...mcp.mcpAllow],
    status: mcp.toolIntegration ? mcp.toolIntegration.status() : null,
  });

  const userOf = (req) => String(req.headers['x-gw-user'] || cfg.defaultUser).slice(0, 64);

  // Signed requests require all signature headers. No signature headers means legacy token auth.
  // Partial signature headers are rejected instead of silently falling back to the token.
  function workerAuth(req, workerId, method, path, raw) {
    const sig = req.headers['x-gw-sig'];
    const ts = req.headers['x-gw-ts'];
    const nonce = req.headers['x-gw-nonce'];
    const token = bearer(req);
    if (!sig && !ts && !nonce) return { token, opts: {} };
    const worker = verifyWorkerRequest(db, workerId, method, path, ts, nonce, raw, sig);
    const signedRamTls = env.GW_RAM_ENABLED === '1' && req.socket?.encrypted === true &&
      createPublicKey(worker.public_key).asymmetricKeyType === 'ed25519';
    return { token, opts: { worker, signedRamTls } };
  }

  function dashboard(user) {
    const bal = balance(db, user);
    const rows = db.prepare(
      `SELECT kind,
              SUM(CASE WHEN to_acct = ? THEN amount ELSE 0 END) AS earned,
              SUM(CASE WHEN from_acct = ? THEN amount ELSE 0 END) AS spent
       FROM ledger_entries WHERE to_acct = ? OR from_acct = ? GROUP BY kind`
    ).all(user, user, user, user);
    const earned = rows.filter((r) => r.kind === 'worker_reward').reduce((n, r) => n + Number(r.earned), 0);
    const spent = rows.filter((r) => ['job_escrow'].includes(r.kind)).reduce((n, r) => n + Number(r.spent), 0);
    const refunded = rows.filter((r) => r.kind === 'job_refund').reduce((n, r) => n + Number(r.earned), 0);
    const grants = rows.filter((r) => r.kind === 'welcome_grant').reduce((n, r) => n + Number(r.earned), 0);
    const jobs = db.prepare(`SELECT status, COUNT(*) AS c FROM jobs WHERE requester = ? GROUP BY status`).all(user);
    return {
      balanceMicro: bal,
      credits: toCredits(bal),
      flow: { earnedMicro: earned, spentMicro: spent, refundedMicro: refunded, grantsMicro: grants },
      demand: demandSnapshot(db),
      workers: { total: listWorkers(db).length, online: listWorkers(db).filter((w) => w.online).length },
      jobs: Object.fromEntries(jobs.map((j) => [j.status, Number(j.c)])),
      allowance: { welcomeMicro: ALLOWANCE.welcomeMicro },
      network: 'local-devnet',
    };
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const m = req.method;
    const user = userOf(req);

    if (m === 'GET' && p in STATIC) {
      const [file, type] = STATIC[p];
      const full = path.join(WEB_DIR, file);
      if (!fs.existsSync(full)) throw new HttpError(404, 'Not found');
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
      res.end(fs.readFileSync(full));
      return;
    }

    // ---- health and dashboard ----
    if (m === 'GET' && p === '/api/status') {
      return send(res, 200, { name: 'Golden Web', version: '0.1.0', time: Date.now(), demand: demandSnapshot(db) });
    }
    if (m === 'GET' && p === '/api/health') {
      const settlement = reconcileSettlements(db);
      return send(res, settlement.ok ? 200 : 503, {
        ok: settlement.ok,
        time: Date.now(),
        demand: demandSnapshot(db),
        settlement,
      });
    }
    if (m === 'GET' && p === '/api/audit') {
      return send(res, 200, { entries: listAudit(db, url.searchParams.get('limit')) });
    }
    if (m === 'GET' && p === '/api/dashboard') return send(res, 200, dashboard(user));
    if (m === 'GET' && p === '/api/analytics') {
      const minutes = Number(url.searchParams.get('minutes') || 60);
      return send(res, 200, buildAnalytics(db, user, { windowMinutes: Number.isFinite(minutes) ? minutes : 60 }));
    }

    if (m === 'POST' && p === '/api/allowance/claim') {
      ensureAccount(db, user, 'user');
      return send(res, 200, claimAllowance(db, user));
    }
    if (m === 'GET' && p === '/api/ledger') {
      const rows = history(db, user, Math.min(200, Number(url.searchParams.get('limit') || 100)));
      return send(res, 200, {
        balanceMicro: balance(db, user),
        entries: rows.map((r) => ({
          id: r.id, txId: r.tx_id, from: r.from_acct, to: r.to_acct, amountMicro: r.amount,
          direction: r.to_acct === user ? 'in' : 'out', kind: r.kind, memo: r.memo, createdAt: r.created_at,
        })),
      });
    }
    if (m === 'GET' && p === '/api/notes') {
      return send(res, 200, { notes: db.prepare('SELECT * FROM notes ORDER BY id DESC LIMIT 50').all() });
    }

    const withdrawMatch = p.match(/^\/api\/workers\/([\w-]+)\/withdraw$/);
    if (m === 'POST' && withdrawMatch) {
      const body = await readJson(req);
      try {
        return send(res, 200, withdrawWorkerEarnings(db, withdrawMatch[1], user, body, Date.now()));
      } catch (e) {
        const status = e.code === 'NOT_FOUND' ? 404 : e.code === 'FORBIDDEN' ? 403 : e.code === 'INSUFFICIENT_FUNDS' ? 402 : 400;
        throw new HttpError(status, e.message, e.code);
      }
    }

    // ---- marketplace / pricing / jobs ----
    if (m === 'GET' && p === '/api/marketplace') return send(res, 200, marketplace(db));
    if (m === 'GET' && p === '/api/workers') return send(res, 200, { workers: listWorkers(db) });

    if (m === 'POST' && p === '/api/quote') {
      const body = await readJson(req);
      try { return send(res, 200, quoteJob(db, body)); }
      catch (e) { throw new HttpError(400, e.message, e.code); }
    }
    if (m === 'POST' && p === '/api/jobs') {
      const body = await readJson(req);
      try { return send(res, 201, submitJob(db, { ...body, requester: user }, cfg)); }
      catch (e) { throw new HttpError(e.code === 'INSUFFICIENT_FUNDS' ? 402 : 400, e.message, e.code); }
    }
    if (m === 'GET' && p === '/api/jobs') {
      const scope = url.searchParams.get('scope');
      return send(res, 200, { jobs: listJobs(db, { requester: scope === 'all' ? undefined : user }) });
    }
    const jobMatch = p.match(/^\/api\/jobs\/([\w-]+)(\/cancel)?$/);
    if (jobMatch) {
      const jobId = jobMatch[1];
      if (m === 'GET' && !jobMatch[2]) {
        const job = getJob(db, jobId);
        if (!job) throw new HttpError(404, 'Job not found');
        return send(res, 200, job);
      }
      if (m === 'POST' && jobMatch[2]) {
        try { return send(res, 200, cancelJob(db, jobId, user)); }
        catch (e) { throw new HttpError(e.code === 'NOT_FOUND' ? 404 : 400, e.message, e.code); }
      }
    }

    // ---- worker protocol ----
    if (m === 'POST' && p === '/api/workers/register') {
      const body = await readJson(req);
      try { return send(res, 201, registerWorker(db, body, cfg, Date.now(), user)); }
      catch (e) { throw new HttpError(400, e.message, e.code); }
    }
    const wMatch = p.match(/^\/api\/workers\/([\w-]+)\/(heartbeat|status|claim|token\/rotate)$/);
    if (m === 'POST' && wMatch) {
      const [, workerId, action] = wMatch;
      const raw = await readRaw(req);
      const body = parseJson(raw);
      // Migration: accept a valid Ed25519 signature when present, else fall back to the worker token.
      try {
        const { token, opts } = workerAuth(req, workerId, m, p, raw);
        if (action === 'heartbeat') return send(res, 200, heartbeat(db, workerId, token, cfg, Date.now(), opts));
        if (action === 'status') return send(res, 200, setWorkerStatus(db, workerId, token, cfg, body.status, Date.now(), opts));
        if (action === 'claim') {
          if (opts.signedRamTls && body?.ramCheckpoints === true) opts.ramCheckpoints = true;
          return send(res, 200, { assignment: claimTask(db, workerId, token, cfg, Date.now(), opts) });
        }
        if (action === 'token/rotate') return send(res, 200, rotateWorkerToken(db, workerId, token, cfg, Date.now(), opts));
      } catch (e) {
        throw new HttpError(e.code === 'UNAUTHORIZED' ? 401 : 400, e.message, e.code);
      }
    }
    const tMatch = p.match(/^\/api\/workers\/([\w-]+)\/tasks\/([\w-]+)\/(result|fail)$/);
    if (m === 'POST' && tMatch) {
      const [, workerId, taskId, action] = tMatch;
      const raw = await readRaw(req);
      const body = parseJson(raw);
      try {
        const { token, opts } = workerAuth(req, workerId, m, p, raw);
        if (opts.signedRamTls) opts.attempt = body?.attempt;
        if (action === 'result') return send(res, 200, completeTask(db, workerId, token, taskId, body, cfg, Date.now(), opts));
        return send(res, 200, failTask(db, workerId, token, taskId, body.reason, cfg, Date.now(), opts));
      } catch (e) {
        throw new HttpError(e.code === 'UNAUTHORIZED' ? 401 : e.code === 'NOT_FOUND' ? 404 : e.code === 'CONFLICT' ? 409 : 400, e.message, e.code);
      }
    }

    // ---- AI ----
    if (m === 'GET' && p === '/api/ai/providers') {
      return send(res, 200, { modes: MODES, providers: modelStatus(db, env) });
    }
    if (m === 'POST' && p === '/api/ai/chat') {
      const body = await readJson(req);
      const mode = body.mode || 'hybrid';
      if (!MODES.includes(mode)) throw new HttpError(400, `Unknown mode: ${mode}`);
      let conversationId = body.conversationId || null;
      if (conversationId) {
        const exists = db.prepare('SELECT 1 FROM conversations WHERE id = ?').get(conversationId);
        if (!exists) conversationId = null;
      }
      if (!conversationId) {
        conversationId = 'c_' + randomUUID().slice(0, 8);
        db.prepare('INSERT INTO conversations(id, title, created_at) VALUES (?,?,?)').run(conversationId, String(body.prompt || 'Chat').slice(0, 60), Date.now());
      }
      const newMessages = Array.isArray(body.messages) && body.messages.length
        ? body.messages
        : [{ role: 'user', content: String(body.prompt || '') }];
      const stored = db.prepare('SELECT role, content FROM messages WHERE conversation_id = ? ORDER BY id ASC LIMIT 20').all(conversationId);
      const previous = stored.map((r) => ({ role: r.role, content: r.content }));
      const messages = [...previous, ...newMessages].slice(-20).map((x) => ({ role: x.role === 'assistant' ? 'assistant' : x.role === 'system' ? 'system' : 'user', content: String(x.content || '') }));
      if (!messages.some((x) => x.role === 'user' && x.content.trim())) throw new HttpError(400, 'Message content is required');
      try {
        const out = await chat(db, { messages, mode, taskType: body.taskType || 'general', maxTokens: Math.min(2048, Number(body.maxTokens) || 512), env });
        const now = Date.now();
        if (typeof body.prompt === 'string' && body.prompt.trim()) {
          db.prepare('INSERT INTO messages(conversation_id, role, content, created_at) VALUES (?,?,?,?)').run(conversationId, 'user', body.prompt.slice(0, 20000), now);
        }
        db.prepare('INSERT INTO messages(conversation_id, role, content, provider, model, created_at) VALUES (?,?,?,?,?,?)')
          .run(conversationId, 'assistant', out.text, out.provider, out.model, now);
        return send(res, 200, { conversationId, ...out });
      } catch (e) {
        return send(res, e.code === 'NO_PROVIDER' ? 503 : 502, {
          error: redactString(String(e.message || 'AI error')),
          code: e.code || 'AI_ERROR',
          attempts: redact(e.attempts || []),
        });
      }
    }
    if (m === 'GET' && p === '/api/ai/conversations') {
      const rows = db.prepare('SELECT id, title, created_at FROM conversations ORDER BY created_at DESC LIMIT 30').all();
      return send(res, 200, { conversations: rows });
    }
    const convMatch = p.match(/^\/api\/ai\/conversations\/([\w-]+)$/);
    if (m === 'GET' && convMatch) {
      const msgs = db.prepare('SELECT role, content, provider, model, created_at FROM messages WHERE conversation_id = ? ORDER BY id ASC').all(convMatch[1]);
      return send(res, 200, { id: convMatch[1], messages: msgs });
    }

    // ---- Agents ----
    if (m === 'GET' && p === '/api/agents') return send(res, 200, { agents: AGENTS });
    if (m === 'POST' && p === '/api/agents/run') {
      const body = await readJson(req);
      try {
        const run = await startRun(db, { goal: body.goal, mode: body.mode }, cfg, agentCtx(user));
        return send(res, 201, run);
      } catch (e) { throw new HttpError(e.code === 'BAD_REQUEST' ? 400 : 500, e.message, e.code); }
    }
    if (m === 'GET' && p === '/api/agents/runs') return send(res, 200, { runs: listRuns(db) });
    const runMatch = p.match(/^\/api\/agents\/runs\/([\w-]+)$/);
    if (m === 'GET' && runMatch) {
      const run = getRun(db, runMatch[1]);
      if (!run) throw new HttpError(404, 'Run not found');
      return send(res, 200, run);
    }
    const stepMatch = p.match(/^\/api\/agents\/runs\/([\w-]+)\/steps\/(\d+)\/decision$/);
    if (m === 'POST' && stepMatch) {
      const body = await readJson(req);
      try {
        const run = await decideStep(db, stepMatch[1], Number(stepMatch[2]), Boolean(body.approve), cfg, agentCtx(user));
        return send(res, 200, run);
      } catch (e) {
        throw new HttpError(e.code === 'NOT_FOUND' ? 404 : e.code === 'CONFLICT' ? 409 : 400, e.message, e.code);
      }
    }

    // ---- MCP tool servers (configured by GW_MCP_SERVERS and GW_MCP_ALLOW) ----
    if (m === 'GET' && p === '/api/mcp') return send(res, 200, mcpView());
    if (m === 'GET' && p === '/api/mcp/tools') {
      if (!mcp.toolIntegration) return send(res, 200, { tools: [], ...mcpView() });
      try {
        const tools = await mcp.toolIntegration.listTools();
        return send(res, 200, { tools, ...mcpView() });
      } catch (e) {
        return send(res, 502, { error: redactString(String(e.message || 'MCP error')), code: e.code || 'MCP_ERROR', ...mcpView() });
      }
    }
    // Kill switch: stops every MCP child process now and blocks further calls until restart.
    if (m === 'POST' && p === '/api/mcp/kill') {
      if (!mcp.toolIntegration) return send(res, 200, { ok: true, note: 'No MCP servers configured.', ...mcpView() });
      await mcp.toolIntegration.kill?.();
      return send(res, 200, { ok: true, ...mcpView() });
    }
    // Reset control: arms MCP servers again after the kill switch (fresh child on the next call).
    if (m === 'POST' && p === '/api/mcp/reset') {
      if (!mcp.toolIntegration) return send(res, 200, { ok: true, note: 'No MCP servers configured.', ...mcpView() });
      await mcp.toolIntegration.reset?.();
      return send(res, 200, { ok: true, ...mcpView() });
    }

    // ---- Browser data (bookmarks / history) ----
    if (p === '/api/bookmarks') {
      if (m === 'GET') return send(res, 200, { bookmarks: db.prepare('SELECT * FROM bookmarks ORDER BY id DESC LIMIT 200').all() });
      if (m === 'POST') {
        const b = await readJson(req);
        if (!b.url || !/^https?:\/\//i.test(b.url)) throw new HttpError(400, 'A valid http(s) url is required');
        const r = db.prepare('INSERT INTO bookmarks(profile, title, url, created_at) VALUES (?,?,?,?)').run(b.profile || 'default', String(b.title || b.url).slice(0, 200), b.url.slice(0, 2000), Date.now());
        return send(res, 201, { id: Number(r.lastInsertRowid) });
      }
      if (m === 'DELETE') {
        const id = Number(url.searchParams.get('id'));
        if (!id) throw new HttpError(400, 'id is required');
        db.prepare('DELETE FROM bookmarks WHERE id = ?').run(id);
        return send(res, 200, { ok: true });
      }
    }
    if (p === '/api/history') {
      if (m === 'GET') return send(res, 200, { history: db.prepare('SELECT * FROM history ORDER BY id DESC LIMIT 200').all() });
      if (m === 'POST') {
        const b = await readJson(req);
        if (!b.url || !/^https?:\/\//i.test(b.url)) throw new HttpError(400, 'A valid http(s) url is required');
        db.prepare('INSERT INTO history(profile, title, url, visited_at) VALUES (?,?,?,?)').run(b.profile || 'default', String(b.title || '').slice(0, 200), b.url.slice(0, 2000), Date.now());
        return send(res, 201, { ok: true });
      }
      if (m === 'DELETE') {
        db.prepare('DELETE FROM history').run();
        return send(res, 200, { ok: true });
      }
    }

    throw new HttpError(404, 'Not found');
  }

  const tlsOpts = resolveTls(cfg, env);
  const requestHandler = async (req, res) => {
    try {
      // The signed binary request must reach the RAM handler before JSON parsing.
      if (req.url.startsWith('/api/ram/') && await ram.handle(req, res)) return;
      await route(req, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error('[server]', redactError(err));
      if (!res.headersSent) send(res, status, { error: redactString(String(err.message || 'Server error')), code: err.code || 'ERROR' });
      else res.end();
    }
  };
  const server = tlsOpts
    ? https.createServer(tlsOpts, requestHandler)
    : http.createServer(requestHandler);
  const ram = createRamCoordinator({ db, cfg, env, tlsOpts });
  if (env.GW_RAM_ENABLED === '1') {
    // 'close' fires only after active responses finish. Wake long polls first.
    const close = server.close;
    server.close = function (...args) {
      ram.close();
      return close.apply(this, args);
    };
  }

  const timer = setInterval(() => {
    try { recoverSettlements(db, Date.now(), cfg); } catch (e) { console.error('[sweep]', redactString(e.message)); }
  }, cfg.sweepMs);
  timer.unref?.();
  server.on('close', () => {
    clearInterval(timer);
    ram.close();
    try { mcp.toolIntegration?.close?.(); } catch { /* ignore */ }
  });
  return server;
}

// CLI entry
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cfg = loadConfig();
  const db = openDb(cfg.dbPath);
  const server = createServer({ db, cfg });
  server.listen(cfg.port, cfg.host, () => {
    const proto = (cfg.tlsCertPath || cfg.tlsKeyPath || cfg.tlsSelfSigned || process.env.GW_TLS_SELF_SIGNED === '1' || process.env.GW_TLS_SELF_SIGNED === 'true') ? 'https' : 'http';
    console.log(`Golden Web server running at ${proto}://localhost:${cfg.port}`);
    console.log(`Database: ${cfg.dbPath}`);
  });
}
