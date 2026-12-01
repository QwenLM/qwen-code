import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import {
  fakeToolCall,
  startFakeOpenAIServer,
} from '../../../../integration-tests/fake-openai-server.ts';

const model = await startFakeOpenAIServer(
  ({ body }) => {
    const messages = body.messages ?? [];
    if (JSON.stringify(messages).includes('EXAMPLE_ONE_TURN_')) {
      return { content: 'EXAMPLE_SINGLE_TURN_OK' };
    }
    if (JSON.stringify(messages).includes('EXAMPLE_AGENT_CAPABILITIES_')) {
      return agentDefinitionTurn(body);
    }
    if (JSON.stringify(messages).includes('EXAMPLE_HARNESS_CAPABILITIES_')) {
      return harnessToolTurn(body);
    }
    if (JSON.stringify(messages).includes('EXAMPLE_EXTERNAL_FILES_')) {
      return externalFilesTurn(body);
    }
    if (JSON.stringify(messages).includes('EXAMPLE_EXTERNAL_SHELL_')) {
      return externalShellTurn(body);
    }
    if (
      messages.some(
        (message) =>
          message.role === 'user' &&
          JSON.stringify(message).includes('EXAMPLE_SKILL_SINGLE_TURN'),
      )
    ) {
      const toolResults = messages.filter((message) => message.role === 'tool');
      if (toolResults.length === 0) {
        return {
          toolCalls: [fakeToolCall('skill', { skill: 'native-proof' })],
          finishReason: 'tool_calls',
        };
      }
      assert.ok(
        JSON.stringify(toolResults).includes('EXAMPLE_NATIVE_SKILL_LOADED'),
      );
      return { content: 'EXAMPLE_NATIVE_SKILL_TURN_OK' };
    }
    const toolResults = messages.filter((message) => message.role === 'tool');
    const toolNames = (body.tools ?? []).map((tool) => tool.function?.name);
    assert.ok(toolNames.includes('skill'));
    if (toolResults.length === 0) {
      return {
        toolCalls: [
          fakeToolCall('skill', { skill: 'direct-proof:direct-proof' }),
        ],
        finishReason: 'tool_calls',
      };
    }
    const evidence = JSON.stringify(toolResults);
    if (toolResults.length === 1) {
      assert.ok(evidence.includes('EXAMPLE_DIRECT_SKILL_LOADED'));
      return {
        toolCalls: [
          fakeToolCall('skill', { skill: 'example-suite:suite-proof' }),
        ],
        finishReason: 'tool_calls',
      };
    }
    if (toolResults.length === 2) {
      assert.ok(evidence.includes('EXAMPLE_SUITE_SKILL_LOADED'));
      const mcpTools = (body.tools ?? []).filter((tool) =>
        tool.function?.description?.includes('real MCP service'),
      );
      assert.equal(mcpTools.length, 1);
      return {
        toolCalls: [
          fakeToolCall(mcpTools[0].function.name, {
            value: 'EXAMPLE_MCP_PAYLOAD',
          }),
        ],
        finishReason: 'tool_calls',
      };
    }
    assert.ok(evidence.includes('EXAMPLE_MCP_RESULT:EXAMPLE_MCP_PAYLOAD'));
    return { content: 'EXAMPLE_EXTENSIONS_OK' };
  },
  { listenHost: '0.0.0.0', baseUrlHost: 'model' },
);

function agentDefinitionTurn(body) {
  const results = body.messages.filter((message) => message.role === 'tool');
  if (results.length === 0) {
    assert.ok(body.tools.some((tool) => tool.function?.name === 'skill'));
    return {
      toolCalls: [fakeToolCall('skill', { skill: 'native-proof' })],
      finishReason: 'tool_calls',
    };
  }
  if (results.length === 1) {
    assert.ok(JSON.stringify(results).includes('EXAMPLE_NATIVE_SKILL_LOADED'));
    const mcp = body.tools.filter((tool) =>
      tool.function?.description?.includes('real MCP service'),
    );
    assert.equal(mcp.length, 1);
    return {
      toolCalls: [
        fakeToolCall(mcp[0].function.name, {
          value: 'EXAMPLE_MCP_PAYLOAD',
        }),
      ],
      finishReason: 'tool_calls',
    };
  }
  assert.equal(results.length, 2);
  assert.ok(
    JSON.stringify(results).includes('EXAMPLE_MCP_RESULT:EXAMPLE_MCP_PAYLOAD'),
  );
  return { content: 'EXAMPLE_AGENT_CAPABILITIES_OK' };
}

function externalFilesTurn(body) {
  const latestUser = body.messages.findLastIndex(({ role }) => role === 'user');
  const turn = body.messages.slice(Math.max(0, latestUser));
  const marker = JSON.stringify(turn[0]).match(
    /EXAMPLE_EXTERNAL_FILES_[0-9a-f]{32}_[AB]_[AB]/,
  )?.[0];
  assert.ok(marker);
  const results = turn.filter((message) => message.role === 'tool');
  if (results.length === 0) {
    const names = body.tools.map((tool) => tool.function?.name).sort();
    assert.deepEqual(names, ['edit', 'glob', 'read_file', 'write_file']);
    return {
      toolCalls: [
        fakeToolCall('write_file', {
          file_path: `${marker}.txt`,
          content: `${marker}_FILE_CONTENT`,
        }),
      ],
      finishReason: 'tool_calls',
    };
  }
  if (results.length === 1) {
    return {
      toolCalls: [fakeToolCall('read_file', { file_path: `${marker}.txt` })],
      finishReason: 'tool_calls',
    };
  }
  assert.equal(results.length, 2);
  assert.ok(JSON.stringify(results).includes(`${marker}_FILE_CONTENT`));
  return { content: 'EXAMPLE_EXTERNAL_FILES_OK' };
}

function externalShellTurn(body) {
  const latestUser = body.messages.findLastIndex(({ role }) => role === 'user');
  const turn = body.messages.slice(Math.max(0, latestUser));
  const marker = JSON.stringify(turn[0]).match(
    /EXAMPLE_EXTERNAL_SHELL_[0-9a-f]{32}_[AB]_[AB]/,
  )?.[0];
  assert.ok(marker);
  const results = turn.filter((message) => message.role === 'tool');
  if (results.length === 0) {
    const names = body.tools.map((tool) => tool.function?.name).sort();
    assert.deepEqual(names, [
      'edit',
      'glob',
      'read_file',
      'run_shell_command',
      'write_file',
    ]);
    return {
      toolCalls: [
        fakeToolCall('write_file', {
          file_path: `${marker}.write.txt`,
          content: `${marker}_FILE_CONTENT`,
        }),
      ],
      finishReason: 'tool_calls',
    };
  }
  if (results.length === 1) {
    return {
      toolCalls: [
        fakeToolCall('read_file', { file_path: `${marker}.write.txt` }),
      ],
      finishReason: 'tool_calls',
    };
  }
  if (results.length === 2) {
    assert.ok(JSON.stringify(results).includes(`${marker}_FILE_CONTENT`));
    return {
      toolCalls: [
        fakeToolCall('run_shell_command', {
          command: `printf '${marker}_SHELL_STDOUT\\n'; printf '${marker}_SHELL_FILE' > ${marker}.shell.txt`,
          description: 'Verify the external Workspace foreground Shell path',
        }),
      ],
      finishReason: 'tool_calls',
    };
  }
  assert.equal(results.length, 3);
  assert.ok(JSON.stringify(results).includes(`${marker}_SHELL_STDOUT`));
  return { content: 'EXAMPLE_EXTERNAL_SHELL_OK' };
}

function harnessToolTurn(body) {
  const marker = JSON.stringify(body.messages).match(
    /EXAMPLE_HARNESS_CAPABILITIES_[0-9a-f-]{36}/,
  )?.[0];
  assert.ok(marker);
  const results = body.messages.filter((message) => message.role === 'tool');
  if (results.length === 0) {
    for (const name of ['read_file', 'write_file', 'run_shell_command']) {
      assert.ok(
        body.tools.some((tool) => tool.function?.name === name),
        name,
      );
    }
    return {
      toolCalls: [
        fakeToolCall('write_file', {
          file_path: `${marker}.write.txt`,
          content: `${marker}_FILE_CONTENT`,
        }),
      ],
      finishReason: 'tool_calls',
    };
  }
  if (results.length === 1) {
    return {
      toolCalls: [
        fakeToolCall('read_file', { file_path: `${marker}.write.txt` }),
      ],
      finishReason: 'tool_calls',
    };
  }
  if (results.length === 2) {
    assert.ok(JSON.stringify(results).includes(`${marker}_FILE_CONTENT`));
    return {
      toolCalls: [
        fakeToolCall('run_shell_command', {
          command: `printf '${marker}_SHELL_STDOUT\\n'; printf '${marker}_SHELL_FILE' > ${marker}.shell.txt`,
          description: 'Verify the Managed Harness Shell execution path',
        }),
      ],
      finishReason: 'tool_calls',
    };
  }
  assert.equal(results.length, 3);
  assert.ok(JSON.stringify(results).includes(`${marker}_SHELL_STDOUT`));
  return { content: 'EXAMPLE_HARNESS_CAPABILITIES_OK' };
}

const proxy = createServer((request, response) => {
  const upstream = httpRequest(
    new URL(request.url, model.baseUrl),
    { method: request.method, headers: request.headers },
    (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    },
  );
  upstream.once('error', () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstream);
});
proxy.listen(3190, '0.0.0.0');
const admin = createServer((request, response) => {
  if (request.url !== '/__example/requests') {
    response.writeHead(404);
    response.end();
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(
    JSON.stringify({
      count: model.requests.length,
      requests: model.requests.map(({ body }) => ({
        messages: body.messages,
        tools: body.tools,
      })),
    }),
  );
});
admin.listen(3191, '0.0.0.0');

async function close() {
  await model.close();
  for (const server of [admin, proxy]) {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
process.once('SIGTERM', () => void close().then(() => process.exit(0)));
process.once('SIGINT', () => void close().then(() => process.exit(0)));
console.log(`Example model listening at ${model.baseUrl}`);
