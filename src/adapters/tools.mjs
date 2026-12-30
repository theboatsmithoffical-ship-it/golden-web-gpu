// ToolIntegrationAdapter: local tools and MCP (Model Context Protocol) servers.
// Remote tools are exposed through the official MCP TypeScript SDK v2
// (@modelcontextprotocol/client 2.6.0, Apache-2.0). The module is loaded lazily,
// so Golden Web still starts when the optional SDK is not installed.
//
// Safety features of the MCP stdio adapter:
// - connect timeout: a server that does not finish the handshake is stopped and the child is closed.
// - call timeout: a hung listTools/callTool is reported as E_MCP_TIMEOUT.
// - kill switch: kill() closes the connection, ends the child process, and blocks further use (E_MCP_KILLED).
import { AdapterError } from './contracts.mjs';

function withTimeout(promise, ms, message) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new AdapterError('E_MCP_TIMEOUT', message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); });

export function createLocalToolAdapter(tools = []) {
  const map = new Map(tools.map((t) => [t.name, t]));
  return {
    meta: { name: 'toolIntegration', implementation: 'local-tools', available: true, notes: `${tools.length} local tool(s)` },
    async listTools() {
      return [...map.values()].map((t) => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || null, source: 'local' }));
    },
    async callTool(name, args = {}) {
      const t = map.get(name);
      if (!t) throw new AdapterError('E_TOOL_NOT_FOUND', `Unknown local tool: ${name}`);
      const out = await t.handler(args);
      if (typeof out === 'string') return { text: out, isError: false };
      return { text: String(out?.text ?? ''), isError: Boolean(out?.isError), raw: out?.raw };
    },
    status() { return { connected: false, closed: false, killed: false }; },
    async kill() { return this.status(); },
    async reset() { return this.status(); },
    async close() { /* nothing to close */ },
  };
}

export function createMcpStdioToolAdapter({
  name, command, args = [], env = {}, cwd,
  connectTimeoutMs = 5000, callTimeoutMs = 30000,
} = {}) {
  if (!name || !command) throw new AdapterError('E_CONFIG', 'MCP adapter needs at least name and command');
  let client = null;
  let transport = null;
  let connecting = null;
  let closed = false;
  let killed = false;
  let sdk = null;

  function status() {
    return { connected: Boolean(client), closed, killed, pid: transport?.pid ?? null };
  }

  function killedError() {
    return new AdapterError('E_MCP_KILLED', `MCP server "${name}" is stopped by the kill switch. Use the reset control to allow it again.`);
  }

  async function loadSdk() {
    if (sdk) return sdk;
    try {
      const { Client } = await import('@modelcontextprotocol/client');
      const { StdioClientTransport, getDefaultEnvironment } = await import('@modelcontextprotocol/client/stdio');
      sdk = { Client, StdioClientTransport, getDefaultEnvironment };
      return sdk;
    } catch (err) {
      throw new AdapterError('E_DEPENDENCY_MISSING', `MCP SDK is not installed. Run: npm install --omit=optional (${err?.code || err?.message || 'import failed'})`);
    }
  }

  async function connect() {
    if (killed) throw killedError();
    if (closed) throw new AdapterError('E_MCP_CLOSED', `MCP adapter "${name}" is closed`);
    if (client) return client;
    if (!connecting) {
      connecting = (async () => {
        const { Client, StdioClientTransport, getDefaultEnvironment } = await loadSdk();
        const t = new StdioClientTransport({ command, args, cwd, env: { ...getDefaultEnvironment(), ...env } });
        transport = t;
        const c = new Client({ name: 'golden-web', version: '0.1.0' });
        try {
          await withTimeout(c.connect(t), connectTimeoutMs, `MCP server "${name}" did not finish the handshake in ${connectTimeoutMs} ms`);
        } catch (err) {
          try { await Promise.race([t.close(), sleep(1000)]); } catch { /* child already gone */ }
          try { await Promise.race([c.close(), sleep(1000)]); } catch { /* not connected */ }
          if (transport === t) transport = null;
          if (killed) throw killedError();
          if (err instanceof AdapterError) throw err;
          throw new AdapterError('E_MCP_CONNECT', `Cannot connect to MCP server "${name}": ${err?.message || err}`);
        }
        if (killed || closed) {
          try { await c.close(); } catch { /* ignore */ }
          if (transport === t) transport = null;
          throw killed ? killedError() : new AdapterError('E_MCP_CLOSED', `MCP adapter "${name}" is closed`);
        }
        client = c;
        return c;
      })();
    }
    try { return await connecting; } catch (err) { connecting = null; throw err; }
  }

  // End the child process and clear state. `byKill` makes the stop permanent for this adapter.
  async function shutdown(byKill) {
    if (byKill) killed = true;
    closed = true;
    const c = client; client = null;
    const t = transport; transport = null;
    connecting = null;
    if (c) {
      try { await Promise.race([c.close(), sleep(1000)]); } catch { /* ignore */ }
    }
    if (t) {
      try { await Promise.race([t.close(), sleep(1000)]); } catch { /* ignore */ }
    }
    return status();
  }

  return {
    meta: {
      name: 'toolIntegration', implementation: `mcp-stdio:${name}`, available: true,
      notes: 'Official MCP TypeScript SDK v2 (@modelcontextprotocol/client 2.6.0, Apache-2.0). Child process over stdio.',
    },
    async listTools() {
      const c = await connect();
      try {
        const { tools } = await withTimeout(c.listTools(), callTimeoutMs, `MCP server "${name}" did not list tools in ${callTimeoutMs} ms`);
        return (tools || []).map((t) => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || null, source: 'mcp', server: name }));
      } catch (err) {
        if (killed) throw killedError();
        if (err instanceof AdapterError) throw err;
        throw new AdapterError('E_MCP_LIST', `MCP server "${name}" could not list tools: ${err?.message || err}`);
      }
    },
    async callTool(toolName, toolArgs = {}) {
      const c = await connect();
      let res;
      try {
        res = await withTimeout(c.callTool({ name: toolName, arguments: toolArgs || {} }), callTimeoutMs, `MCP call "${name}/${toolName}" did not finish in ${callTimeoutMs} ms`);
      } catch (err) {
        if (killed) throw killedError();
        if (err instanceof AdapterError) throw err;
        throw new AdapterError('E_MCP_CALL', `MCP call "${name}/${toolName}" failed: ${err?.message || err}`);
      }
      const blocks = Array.isArray(res?.content) ? res.content : [];
      const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
      return { text, isError: Boolean(res?.isError), raw: res };
    },
    status,
    // Kill switch: stop the child now and block every later call.
    async kill() { return shutdown(true); },
    // Reset control: arm the adapter again after the kill switch. The next call starts a fresh child.
    async reset() {
      if (client || transport || connecting) await shutdown(false);
      killed = false;
      closed = false;
      connecting = null;
      return status();
    },
    async close() { return shutdown(false); },
  };
}

// Combine several tool adapters behind "prefix:tool" names.
export function createCompositeToolAdapter(entries = []) {
  const byPrefix = new Map(entries.map((e) => [e.prefix, e.adapter]));
  let killed = false;
  const composite = {
    meta: {
      name: 'toolIntegration', implementation: 'composite', available: true,
      notes: `Sources: ${entries.map((e) => e.prefix).join(', ') || 'none'}`,
    },
    async listTools() {
      if (killed) throw new AdapterError('E_MCP_KILLED', 'MCP servers are stopped by the kill switch. Restart the server to use them again.');
      const out = [];
      for (const { prefix, adapter } of entries) {
        const tools = await adapter.listTools();
        for (const t of tools) out.push({ ...t, name: `${prefix}:${t.name}`, localName: t.name, server: prefix });
      }
      return out;
    },
    async callTool(fullName, args = {}) {
      if (killed) throw new AdapterError('E_MCP_KILLED', 'MCP servers are stopped by the kill switch. Restart the server to use them again.');
      const i = String(fullName).indexOf(':');
      if (i <= 0) throw new AdapterError('E_TOOL_NOT_FOUND', `Tool name must look like prefix:tool, got: ${fullName}`);
      const prefix = fullName.slice(0, i);
      const localName = fullName.slice(i + 1);
      const adapter = byPrefix.get(prefix);
      if (!adapter) throw new AdapterError('E_TOOL_NOT_FOUND', `Unknown tool source: ${prefix}`);
      return adapter.callTool(localName, args);
    },
    status() {
      return {
        killed,
        entries: entries.map(({ prefix, adapter }) => ({ prefix, ...(adapter.status?.() || {}) })),
      };
    },
    // Kill switch across every source.
    async kill() {
      for (const { adapter } of entries) {
        try { await (typeof adapter.kill === 'function' ? adapter.kill() : adapter.close?.()); } catch { /* keep stopping the rest */ }
      }
      killed = true;
      return composite.status();
    },
    // Reset control: arm every source again after the kill switch.
    async reset() {
      for (const { adapter } of entries) {
        try { await (typeof adapter.reset === 'function' ? adapter.reset() : adapter.close?.()); } catch { /* keep resetting the rest */ }
      }
      killed = false;
      return composite.status();
    },
    async close() {
      for (const { adapter } of entries) { try { await adapter.close?.(); } catch { /* ignore */ } }
    },
  };
  return composite;
}
