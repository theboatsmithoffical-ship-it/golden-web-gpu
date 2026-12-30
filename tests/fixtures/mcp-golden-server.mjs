// Minimal MCP stdio server used only by the adapter tests.
// Uses the official @modelcontextprotocol/server v2 SDK.
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';

function createServer() {
  const server = new McpServer({ name: 'golden-fixture', version: '0.1.0' });

  server.registerTool(
    'echo',
    {
      description: 'Echo the given text back with a prefix',
      inputSchema: z.object({ text: z.string().describe('Text to echo') }),
    },
    async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] })
  );

  server.registerTool(
    'fail',
    {
      description: 'Always return a tool error',
      inputSchema: z.object({}),
    },
    async () => ({ content: [{ type: 'text', text: 'boom' }], isError: true })
  );

  return server;
}

void serveStdio(createServer);
