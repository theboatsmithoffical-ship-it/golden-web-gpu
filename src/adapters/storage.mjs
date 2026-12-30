// StorageAdapter, DocumentProcessorAdapter and ObservabilityAdapter.
import { withTx } from '../db.mjs';
import { AdapterError } from './contracts.mjs';

// StorageAdapter over the built-in SQLite database (node:sqlite).
export function createStorageAdapter(db) {
  return {
    meta: { name: 'storage', implementation: 'sqlite-node', available: true, notes: 'node:sqlite, WAL, single file. PostgreSQL is the planned swap for a multi-node coordinator.' },
    get(sql, ...params) { return db.prepare(sql).get(...params) ?? null; },
    all(sql, ...params) { return db.prepare(sql).all(...params).map((r) => ({ ...r })); },
    run(sql, ...params) {
      const r = db.prepare(sql).run(...params);
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    },
    transaction(fn) { return withTx(db, fn); },
    close() { db.close(); },
  };
}

const TEXT_KINDS = ['text', 'markdown', 'html'];

// DocumentProcessorAdapter. Text and HTML work now. PDF, DOCX and images are
// planned through Apache Tika (external service) and PDF.js / Tesseract (later).
export function createDocumentProcessorAdapter() {
  return {
    meta: {
      name: 'documentProcessor', implementation: 'builtin-text', available: true,
      notes: 'Plain text, Markdown and HTML only. PDF/DOCX/OCR are planned: Apache Tika 4.x (Apache-2.0, external), PDF.js (Apache-2.0), Tesseract 5.x (Apache-2.0).',
    },
    supports(kind) { return TEXT_KINDS.includes(String(kind).toLowerCase()); },
    extract({ kind, data = '', maxChars = 100000 } = {}) {
      const k = String(kind || '').toLowerCase();
      if (!TEXT_KINDS.includes(k)) {
        throw new AdapterError('E_UNSUPPORTED', `Document kind "${kind}" is not supported yet. Supported: ${TEXT_KINDS.join(', ')}. PDF/OCR needs the planned Tika or PDF.js integration.`);
      }
      let text = String(data);
      if (k === 'html') {
        text = text
          .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/\s+/g, ' ').trim();
      }
      const truncated = text.length > maxChars;
      text = text.slice(0, maxChars);
      return { text, meta: { kind: k, chars: text.length, words: text.trim() ? text.trim().split(/\s+/).length : 0, truncated } };
    },
  };
}

// ObservabilityAdapter: in-memory events and spans. A sink can forward to Langfuse
// or OpenTelemetry later without changing callers.
export function createObservabilityAdapter({ limit = 500, sink = null } = {}) {
  const events = [];
  const counters = new Map();
  function push(ev) {
    events.push(ev);
    if (events.length > limit) events.shift();
    counters.set(ev.name, (counters.get(ev.name) || 0) + 1);
    if (sink) { try { sink(ev); } catch { /* a sink failure must not break the call */ } }
  }
  return {
    meta: { name: 'observability', implementation: 'in-memory', available: true, notes: 'Ring buffer + optional sink. Langfuse (MIT outside ee/) or OpenTelemetry are the planned backends.' },
    event(name, fields = {}) {
      const ev = { ts: Date.now(), name: String(name), ...fields };
      push(ev);
      return ev;
    },
    async span(name, fn) {
      const started = Date.now();
      try {
        const value = await fn();
        push({ ts: Date.now(), name: String(name), ok: true, durationMs: Date.now() - started });
        return value;
      } catch (err) {
        push({ ts: Date.now(), name: String(name), ok: false, durationMs: Date.now() - started, error: String(err?.message || err) });
        throw err;
      }
    },
    recent(n = 50) { return events.slice(-Math.max(0, n)); },
    metrics() {
      const out = {};
      for (const [name, count] of counters) {
        const list = events.filter((e) => e.name === name);
        const spans = list.filter((e) => typeof e.durationMs === 'number');
        out[name] = {
          count,
          errors: list.filter((e) => e.ok === false).length,
          avgDurationMs: spans.length ? Math.round(spans.reduce((s, e) => s + e.durationMs, 0) / spans.length) : null,
        };
      }
      return out;
    },
  };
}
