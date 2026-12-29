import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [fixturePath, driverPath, root] = process.argv.slice(2);
assert.ok(
  [fixturePath, driverPath, root].every((path) => path && isAbsolute(path)),
);
const client = new Client({ name: 'skydive-draft-fixture', version: '1' });
const transport = new StdioClientTransport({
  command: driverPath,
  args: ['mcp', '--direct', '--embedded', '--no-overlay', '--no-pip'],
  env: {
    PATH: '/usr/bin:/bin',
    CUA_DRIVER_EXTRA_TOOLS: '1',
    CUA_DRIVER_RS_HOME: join(root, 'driver'),
    CUA_DRIVER_RS_TELEMETRY_ENABLED: '0',
    CUA_DRIVER_RS_UPDATE_CHECK: '0',
  },
  stderr: 'inherit',
});
const fixture = spawn(fixturePath, [root], {
  stdio: ['pipe', 'pipe', 'inherit'],
});
const exited = once(fixture, 'exit');
void exited.catch(() => {});
fixture.stdin.on('error', () => {});
const lines = createInterface({ input: fixture.stdout });
// Subscribe before MCP initialization so early lines and EOF are retained.
const pendingLines = lines[Symbol.asyncIterator]();
const watchdog = setTimeout(() => {
  fixture.kill('SIGKILL');
  void client.close().catch(() => {});
}, 25_000);

const first = '7984f3e5-5682-48a9-ac61-1807d5c4c733';
const second = '4b842813-b5da-4503-b7f5-d2a3e1fc71d8';
let target;
let prepared;
let expected = 'Draft: ';
let writes = 0;
let receipts;

function reply(type) {
  fixture.stdin.write(JSON.stringify({ type }) + '\n');
}

async function tool(name, args) {
  const response = await client.callTool({ name, arguments: args }, undefined, {
    timeout: 2500,
  });
  if (response.isError || !response.structuredContent) {
    throw new Error(
      `${name} failed for the isolated editor: ${JSON.stringify(response.content)}`,
    );
  }
  assert.ok(response.content.every((item) => item.type !== 'image'));
  return response.structuredContent;
}

async function verify(value) {
  const result = await tool('verify_state', {
    pid: target.pid,
    window_id: target.window_id,
    expect: [
      {
        element: {
          selector: { role: 'AXTextField', label_contains: target.label },
          value_equals: value,
        },
      },
    ],
    include_screenshot: false,
    timeout_ms: 600,
    stable_samples: 2,
  });
  assert.equal(result.status, 'satisfied', JSON.stringify(result));
}

try {
  await client.connect(transport);
  for await (const line of pendingLines) {
    assert.ok(line.length < 2048);
    const message = JSON.parse(line);
    switch (message.type) {
      case 'target': {
        assert.ok(!target && Number.isInteger(fixture.pid));
        assert.ok(Number.isInteger(message.windowId) && message.windowId > 0);
        assert.match(message.label, /^Skydive draft [0-9A-F-]{36}$/);
        assert.equal(message.expected, expected);
        target = {
          pid: fixture.pid,
          window_id: message.windowId,
          label: message.label,
        };
        break;
      }
      case 'prepare': {
        assert.ok(target && !prepared && (writes === 0 || writes === 1));
        assert.equal(message.commandId, writes === 0 ? first : second);
        assert.equal(message.before, expected);
        assert.ok(
          typeof message.segment === 'string' &&
            message.segment.length > 0 &&
            !/[\p{Cc}\p{Cf}]/u.test(message.segment),
        );
        await verify(expected);
        const snapshot = await tool('get_window_state', {
          pid: target.pid,
          window_id: target.window_id,
          include_screenshot: false,
          max_elements: 32,
          max_depth: 12,
        });
        assert.equal(snapshot.pid, target.pid);
        assert.equal(snapshot.window_id, target.window_id);
        const elements = snapshot.elements.filter(
          ({ role, label }) => role === 'AXTextField' && label === target.label,
        );
        assert.equal(elements.length, 1, JSON.stringify(snapshot.elements));
        const [editor] = elements;
        assert.ok(
          !editor.in_web_content &&
            typeof editor.element_token === 'string' &&
            editor.element_token,
        );
        assert.equal(editor.value, expected);
        prepared = {
          commandId: message.commandId,
          token: editor.element_token,
          value: expected + message.segment,
        };
        reply('prepared');
        break;
      }
      case 'commit': {
        assert.ok(
          target &&
            prepared &&
            fixture.exitCode === null &&
            fixture.signalCode === null,
        );
        assert.equal(message.commandId, prepared.commandId);
        assert.equal(
          writes,
          0,
          'The revoked second segment reached the driver',
        );
        writes++;
        const changed = await tool('set_value', {
          pid: target.pid,
          window_id: target.window_id,
          element_token: prepared.token,
          value: prepared.value,
        });
        assert.equal(changed.effect, 'confirmed', JSON.stringify(changed));
        assert.equal(changed.route, 'accessibility', JSON.stringify(changed));
        await verify(prepared.value);
        expected = prepared.value;
        prepared = undefined;
        reply('observed');
        break;
      }
      case 'receipts': {
        assert.ok(!receipts && writes === 1 && prepared?.commandId === second);
        assert.deepEqual(message.receipts, [
          { commandId: first, seq: 1, disposition: 'observed' },
          { commandId: second, seq: 2, disposition: 'skipped' },
        ]);
        receipts = message.receipts;
        break;
      }
      default:
        throw new Error('Unsupported fixture event');
    }
  }
  assert.deepEqual(await exited, [0, null]);
  assert.ok(receipts);
  console.log(JSON.stringify(receipts));
} finally {
  clearTimeout(watchdog);
  lines.close();
  if (fixture.exitCode === null && fixture.signalCode === null)
    fixture.kill('SIGKILL');
  fixture.stdin.destroy();
  await Promise.allSettled([exited, client.close()]);
}
