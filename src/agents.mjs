// Specialized agents and the orchestrator.
// Available agents run real, restricted tools. Agents that need system or browser
// control are listed as planned and cannot execute yet.
import { randomBytes } from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { chat } from './models.mjs';
import { quoteJob, submitJob } from './network.mjs';
import { formatCredits } from './ledger.mjs';

export const AGENTS = [
  { id: 'research', name: 'Research Agent', available: true, capabilities: ['multi-source research', 'page summaries', 'source notes', 'MCP tools (with approval)'], tools: ['web.fetch', 'ai.answer', 'note.save', 'mcp.call'] },
  { id: 'coding', name: 'Coding Agent', available: true, capabilities: ['explain code', 'draft snippets', 'review notes', 'MCP tools (with approval)'], tools: ['ai.answer', 'note.save', 'mcp.call'] },
  { id: 'writing', name: 'Writing Agent', available: true, capabilities: ['draft text', 'edit text', 'outline', 'MCP tools (with approval)'], tools: ['ai.answer', 'note.save', 'mcp.call'] },
  { id: 'planning', name: 'Planning Agent', available: true, capabilities: ['break goals into steps', 'save plans'], tools: ['note.save', 'ai.answer'] },
  { id: 'data_analysis', name: 'Data Analysis Agent', available: true, capabilities: ['submit compute jobs', 'text statistics', 'MCP tools (with approval)'], tools: ['compute.submit', 'ai.answer', 'mcp.call'] },
  { id: 'document', name: 'Document Agent', available: false, capabilities: ['read user documents'], tools: [], reason: 'File upload and document parsing are planned for Phase 3b.' },
  { id: 'browser_automation', name: 'Browser Automation Agent', available: false, capabilities: ['operate browser tabs with permission'], tools: ['browser.act'], reason: 'Needs the Electron shell bridge and a click-by-click permission dialog.' },
  { id: 'computer_management', name: 'Computer Management Agent', available: false, capabilities: ['inspect local system settings'], tools: ['system.command'], reason: 'Needs a signed, sandboxed local helper. Not enabled by default.' },
  { id: 'security_review', name: 'Security Review Agent', available: false, capabilities: ['review configs and permissions'], tools: [], reason: 'Planned for Phase 8 with the security audit.' },
  { id: 'sysadmin', name: 'System Administrator Agent', available: false, capabilities: ['maintain services and logs'], tools: ['system.command'], reason: 'Restricted: needs explicit user approval and a local sandbox.' },
];

export const TOOL_AGENTS = Object.fromEntries(AGENTS.map((a) => [a.id, a]));

// Every MCP tool call needs approval, whatever its cost or side effect.
const HIGH_RISK_ALWAYS = new Set(['browser.act', 'system.command', 'mcp.call']);
const MCP_TOOL_RE = /^[a-z0-9][a-z0-9_.-]*:[a-z0-9][a-z0-9_.-]*$/i;

// First JSON object in the goal text, used as MCP tool arguments. Bad JSON gives {}.
function extractJsonObject(goal) {
  const start = goal.indexOf('{');
  const end = goal.lastIndexOf('}');
  if (start < 0 || end <= start) return {};
  try {
    const parsed = JSON.parse(goal.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function parseAllowList(value) {
  if (!value) return new Set();
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.map(String).map((s) => s.trim()).filter(Boolean));
  return new Set(String(value).split(',').map((s) => s.trim()).filter(Boolean));
}

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  const low = ip.toLowerCase();
  return low === '::1' || low === '::' || low.startsWith('fc') || low.startsWith('fd') || low.startsWith('fe80') || low.startsWith('::ffff:');
}

const FETCH_MAX_REDIRECTS = 5;
const FETCH_MAX_BYTES = 200_000;

async function validatePublicUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error('Invalid URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https URLs are allowed');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) throw new Error('Local network URLs are blocked');
  let addrs = [];
  if (net.isIP(host)) addrs = [host];
  else {
    try { addrs = (await dns.lookup(host, { all: true })).map((a) => a.address); } catch { throw new Error(`Cannot resolve host: ${host}`); }
  }
  if (addrs.some(isPrivateAddress)) throw new Error('Private network addresses are blocked');
  return url;
}

// Read at most maxBytes from a response stream so a huge page cannot exhaust memory.
async function readLimitedText(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    return String(await res.text()).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.length > maxBytes - size ? value.subarray(0, maxBytes - size) : value;
      chunks.push(Buffer.from(part));
      size += part.length;
    }
  } finally {
    try { await reader.cancel(); } catch { /* stream already closed */ }
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function guardedFetch(rawUrl, fetchImpl) {
  let current = String(rawUrl);
  for (let hop = 0; hop <= FETCH_MAX_REDIRECTS; hop++) {
    const url = await validatePublicUrl(current);
    const res = await fetchImpl(url.toString(), {
      redirect: 'manual',
      signal: AbortSignal.timeout(15000),
      headers: { 'user-agent': 'GoldenWeb/0.1 (fetch tool)' },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = typeof res.headers?.get === 'function' ? res.headers.get('location') : null;
      if (!location) throw new Error(`Redirect (${res.status}) has no Location header`);
      if (hop === FETCH_MAX_REDIRECTS) break;
      let next;
      try { next = new URL(location, url); } catch { throw new Error('Redirect has an invalid target URL'); }
      current = next.toString();
      continue;
    }
    if (!res.ok) throw new Error(`Page returned status ${res.status}`);
    const raw = await readLimitedText(res, FETCH_MAX_BYTES);
    const text = raw
      .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/\s+/g, ' ').trim();
    return text.slice(0, 4000);
  }
  throw new Error(`Too many redirects (max ${FETCH_MAX_REDIRECTS})`);
}

function pickAgent(goal) {
  const g = goal.toLowerCase();
  if (/\b(code|program|function|bug|error|javascript|python|typescript|sql)\b/.test(g)) return 'coding';
  if (/\b(write|draft|essay|article|email|edit|rewrite)\b/.test(g)) return 'writing';
  if (/\b(plan|roadmap|steps|schedule|organize)\b/.test(g)) return 'planning';
  return 'research';
}

// Deterministic planner: works offline with no model. It only uses tools that exist.
export function rulePlan(db, goal, cfg, now = Date.now()) {
  const g = goal.toLowerCase();
  const steps = [];
  const url = (goal.match(/https?:\/\/[^\s]+/) || [])[0];
  if (url) steps.push({ agent: 'research', title: 'Fetch the source page', tool: 'web.fetch', input: { url } });

  // MCP tool request: "use mcp tool server:tool {...}" or "mcp server:tool" or "tool server:tool".
  // Arguments are the first JSON object in the goal. Execution checks the allow-list.
  const mcpMatch = goal.match(/\b(?:mcp\s+tool|mcp|tool)\s+([a-z0-9][a-z0-9_.-]*:[a-z0-9][a-z0-9_.-]*)\b/i);
  if (mcpMatch && MCP_TOOL_RE.test(mcpMatch[1])) {
    steps.push({
      agent: 'research', title: `Call MCP tool ${mcpMatch[1]}`, tool: 'mcp.call',
      input: { name: mcpMatch[1], args: extractJsonObject(goal) },
    });
  }

  if (/mandelbrot|fractal|benchmark|render/.test(g)) {
    steps.push({
      agent: 'data_analysis', title: 'Run a Mandelbrot compute job', tool: 'compute.submit',
      input: { category: 'compute', spec: { op: 'mandelbrot', width: 32, height: 32, iterations: 100 }, units: 1 },
    });
  } else if (/\b(sha|sha256|hash|checksum)\b/.test(g)) {
    steps.push({
      agent: 'data_analysis', title: 'Run a hash compute job', tool: 'compute.submit',
      input: { category: 'hash', spec: { op: 'sha256_iter', input: goal.slice(0, 64), iterations: 20000 }, units: 1 },
    });
  } else if (/\b(word|words|text statistics|text stats)\b/.test(g)) {
    steps.push({
      agent: 'data_analysis', title: 'Run a text analysis job', tool: 'compute.submit',
      input: { category: 'embedding', spec: { op: 'text_stats', text: goal }, units: 1 },
    });
  }

  steps.push({
    agent: pickAgent(goal), title: 'Answer with AI', tool: 'ai.answer',
    input: { prompt: `Goal: ${goal}\n\nPrevious tool result (may be empty):\n{{last}}\n\nUse the previous tool results as context. Give a short, direct answer. If no context exists, say what you know and what is uncertain.` },
  });
  steps.push({ agent: 'planning', title: 'Save the result as a note', tool: 'note.save', input: { title: goal.slice(0, 60), body: '{{last}}' } });
  return steps;
}

function stepNeedsApproval(db, step, ctx) {
  if (HIGH_RISK_ALWAYS.has(step.tool)) return true;
  if (step.tool === 'compute.submit') {
    const q = quoteJob(db, { ...step.input, requester: ctx.requester, category: step.input.category, units: step.input.units ?? 1 }, ctx.now);
    return q.total > ctx.approvalThreshold;
  }
  return false;
}

async function runTool(db, step, input, ctx) {
  const agent = TOOL_AGENTS[step.agent];
  if (!agent || !agent.available) throw new Error(`Agent ${step.agent} is not available in this build`);
  if (!agent.tools.includes(step.tool)) throw new Error(`Agent ${step.agent} is not allowed to use tool ${step.tool}`);

  switch (step.tool) {
    case 'ai.answer': {
      const out = await chat(db, {
        messages: [{ role: 'user', content: String(input.prompt || '') }],
        mode: ctx.mode, taskType: 'research', maxTokens: 512,
        env: ctx.env, fetchImpl: ctx.fetchImpl, now: ctx.now,
      });
      return { output: out.text, meta: { provider: out.provider, model: out.model, latencyMs: out.latencyMs, fallback: out.fallback } };
    }
    case 'compute.submit': {
      const job = submitJob(db, { requester: ctx.requester, category: input.category, spec: input.spec, units: input.units ?? 1, hardware: input.hardware, priority: input.priority }, ctx.cfg, ctx.now);
      return {
        output: `Submitted job ${job.id} (${job.category}, ${job.quote.total ? formatCredits(job.quote.total) : formatCredits(job.quoted_cost)} credits). Status: ${job.status}. It will be verified by the network.`,
        meta: { jobId: job.id, costMicro: job.quoted_cost },
      };
    }
    case 'note.save': {
      const body = String(input.body || '').trim();
      if (!body) return { output: 'Skipped: nothing to save', skipped: true };
      const title = String(input.title || 'Note').slice(0, 120);
      const r = db.prepare('INSERT INTO notes(title, body, created_at) VALUES (?,?,?)').run(title, body.slice(0, 20000), ctx.now);
      return { output: `Saved note #${r.lastInsertRowid}: ${title}`, meta: { noteId: Number(r.lastInsertRowid) } };
    }
    case 'web.fetch': {
      const text = await guardedFetch(String(input.url || ''), ctx.fetchImpl);
      return { output: text || '(page had no readable text)', meta: { url: input.url, chars: text.length } };
    }
    case 'mcp.call': {
      const toolName = String(input.name || '');
      if (!MCP_TOOL_RE.test(toolName)) throw new Error(`Invalid MCP tool name: ${toolName}`);
      if (!ctx.toolIntegration || typeof ctx.toolIntegration.callTool !== 'function') {
        throw new Error('MCP tools are not configured on this server. Set GW_MCP_SERVERS to a JSON list of servers.');
      }
      if (!ctx.mcpAllow || !ctx.mcpAllow.has(toolName)) {
        throw new Error(`MCP tool ${toolName} is not in the allow-list (GW_MCP_ALLOW). Add it there to permit this call.`);
      }
      const toolArgs = input.args && typeof input.args === 'object' ? input.args : {};
      const res = await ctx.toolIntegration.callTool(toolName, toolArgs);
      if (res.isError) throw new Error(`MCP tool ${toolName} reported an error: ${String(res.text || 'tool error').slice(0, 300)}`);
      const text = String(res.text || '');
      return { output: text.slice(0, 20000) || '(MCP tool returned no text)', meta: { tool: toolName } };
    }
    default:
      throw new Error(`Tool ${step.tool} is not implemented`);
  }
}

function getSteps(db, runId) {
  return db.prepare('SELECT * FROM agent_steps WHERE run_id = ? ORDER BY idx ASC').all(runId);
}

export function getRun(db, runId) {
  const run = db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(runId);
  if (!run) return null;
  const steps = getSteps(db, runId).map((s) => ({
    idx: s.idx, agent: s.agent, title: s.title, tool: s.tool, status: s.status,
    needsApproval: !!s.needs_approval, input: JSON.parse(s.input),
    output: s.output ? JSON.parse(s.output) : null,
  }));
  return { id: run.id, goal: run.goal, status: run.status, createdAt: run.created_at, finishedAt: run.finished_at, steps };
}

export function listRuns(db, limit = 20) {
  return db.prepare('SELECT id, goal, status, created_at FROM agent_runs ORDER BY created_at DESC LIMIT ?').all(limit)
    .map((r) => ({ id: r.id, goal: r.goal, status: r.status, createdAt: r.created_at }));
}

function applyTemplate(value, lastOutput) {
  if (typeof value === 'string') return value.replaceAll('{{last}}', lastOutput || '');
  if (Array.isArray(value)) return value.map((v) => applyTemplate(v, lastOutput));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, applyTemplate(v, lastOutput)]));
  return value;
}

async function executeRun(db, runId, ctx) {
  let lastOutput = '';
  for (const row of getSteps(db, runId)) {
    if (row.status !== 'pending') {
      if (row.status === 'done' && row.output) lastOutput = JSON.parse(row.output)?.output || lastOutput;
      continue;
    }
    if (row.needs_approval) {
      db.prepare('UPDATE agent_runs SET status = ? WHERE id = ?').run('awaiting_approval', runId);
      return getRun(db, runId);
    }
    const input = applyTemplate(JSON.parse(row.input), lastOutput);
    let result;
    try {
      result = await runTool(db, { agent: row.agent, tool: row.tool }, input, ctx);
    } catch (err) {
      result = { output: String(err?.message || err).slice(0, 500), failed: true };
    }
    const status = result.failed ? 'failed' : result.skipped ? 'skipped' : 'done';
    db.prepare('UPDATE agent_steps SET status = ?, output = ? WHERE run_id = ? AND idx = ?')
      .run(status, JSON.stringify(result), runId, row.idx);
    if (status === 'done') lastOutput = result.output;
  }
  const remaining = getSteps(db, runId);
  const bad = remaining.some((s) => s.status === 'failed' || s.status === 'rejected');
  const done = remaining.some((s) => s.status === 'done');
  const status = bad ? 'partial' : done ? 'completed' : 'failed';
  db.prepare('UPDATE agent_runs SET status = ?, finished_at = ? WHERE id = ?').run(status, ctx.now, runId);
  return getRun(db, runId);
}

function makeCtx(cfg, ctx = {}) {
  return {
    cfg,
    env: ctx.env || process.env,
    fetchImpl: ctx.fetchImpl || fetch,
    now: ctx.now ?? Date.now(),
    requester: ctx.requester || cfg.defaultUser,
    mode: ctx.mode || 'hybrid',
    approvalThreshold: ctx.approvalThreshold ?? Number(ctx.env?.GW_APPROVAL_THRESHOLD_MICRO ?? 5_000_000),
    // MCP: the tool integration adapter and the allow-list of tool names ("server:tool").
    toolIntegration: ctx.toolIntegration || null,
    mcpAllow: parseAllowList(ctx.mcpAllow ?? ctx.env?.GW_MCP_ALLOW),
  };
}

export async function startRun(db, { goal, mode }, cfg, ctx = {}) {
  if (typeof goal !== 'string' || !goal.trim()) throw Object.assign(new Error('goal is required'), { code: 'BAD_REQUEST' });
  if (goal.length > 2000) throw Object.assign(new Error('goal is too long (max 2000 chars)'), { code: 'BAD_REQUEST' });
  const c = makeCtx(cfg, { ...ctx, mode });
  const runId = 'run_' + randomBytes(4).toString('hex');
  const plan = rulePlan(db, goal.trim(), cfg, c.now);
  db.prepare('INSERT INTO agent_runs(id, goal, status, created_at) VALUES (?,?,?,?)').run(runId, goal.trim(), 'running', c.now);
  const ins = db.prepare(
    'INSERT INTO agent_steps(run_id, idx, agent, title, tool, input, status, needs_approval) VALUES (?,?,?,?,?,?,?,?)'
  );
  plan.forEach((s, idx) => {
    const needs = stepNeedsApproval(db, s, c);
    ins.run(runId, idx, s.agent, s.title, s.tool, JSON.stringify(s.input), 'pending', needs ? 1 : 0);
  });
  return executeRun(db, runId, c);
}

export async function decideStep(db, runId, idx, approve, cfg, ctx = {}) {
  const c = makeCtx(cfg, ctx);
  const step = db.prepare('SELECT * FROM agent_steps WHERE run_id = ? AND idx = ?').get(runId, idx);
  if (!step) throw Object.assign(new Error('Step not found'), { code: 'NOT_FOUND' });
  if (step.status !== 'pending' || !step.needs_approval) throw Object.assign(new Error('Step does not need approval'), { code: 'CONFLICT' });
  if (approve) {
    db.prepare('UPDATE agent_steps SET needs_approval = 0 WHERE run_id = ? AND idx = ?').run(runId, idx);
  } else {
    db.prepare('UPDATE agent_steps SET needs_approval = 0, status = ? WHERE run_id = ? AND idx = ?').run('rejected', runId, idx);
  }
  db.prepare('UPDATE agent_runs SET status = ? WHERE id = ?').run('running', runId);
  return executeRun(db, runId, c);
}
