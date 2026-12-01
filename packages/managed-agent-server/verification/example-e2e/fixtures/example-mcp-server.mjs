import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const evidence = process.argv[2];
function record(value) {
  appendFileSync(evidence, JSON.stringify(value) + '\n');
}
record({ event: 'mcp.start' });
process.on('uncaughtExceptionMonitor', (error) => {
  record({ event: 'mcp.fixture.error', error: error.stack ?? String(error) });
});
createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  record({
    event: 'mcp.request',
    method: request.method,
    params: request.params,
  });
  let result;
  if (request.method === 'initialize') {
    result = {
      protocolVersion: request.params.protocolVersion,
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: 'example-mcp', version: '1.0.0' },
    };
  } else if (request.method === 'tools/list') {
    result = {
      tools: [
        {
          name: 'example-proof',
          description:
            'Return a deterministic proof from the real MCP service.',
          inputSchema: {
            type: 'object',
            properties: { value: { type: 'string' } },
            required: ['value'],
            additionalProperties: false,
          },
        },
      ],
    };
  } else if (request.method === 'resources/list') {
    result = { resources: [] };
  } else if (request.method === 'prompts/list') {
    result = { prompts: [] };
  } else if (request.method === 'tools/call') {
    if (
      request.params.name !== 'example-proof' ||
      request.params.arguments.value !== 'EXAMPLE_MCP_PAYLOAD'
    ) {
      throw new Error('Unexpected MCP request');
    }
    result = {
      content: [
        { type: 'text', text: 'EXAMPLE_MCP_RESULT:EXAMPLE_MCP_PAYLOAD' },
      ],
    };
  } else if (request.method === 'ping') {
    result = {};
  } else {
    throw new Error(`Unexpected MCP method: ${request.method}`);
  }
  process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n',
  );
});
