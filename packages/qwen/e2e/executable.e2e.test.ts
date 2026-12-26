/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  reply,
  startFakeModel,
  toolCall,
  type Step,
} from './helpers/fake-model.js';
import {
  bareSandbox,
  EXECUTABLE,
  FAKE_MODEL,
  fakeProviderSettings,
  frames,
  killGroup,
  qwen,
  runQwen,
} from './helpers/run-qwen.js';
import type { Sandbox } from './helpers/sandbox.js';

/** A PNG of `size` x `size` pixels, larger than the CLI sends to a model. */
function png(size: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2], 8);
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(size * (size * 3 + 1)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PDF = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>
endobj
trailer
<< /Size 4 /Root 1 0 R >>
%%EOF
`;

// What only the single-file executable has to prove: it brings everything it
// needs, so PATH leads to no Node, Bun, ripgrep or Poppler.
describe.runIf(EXECUTABLE)('the executable on its own', () => {
  /** Runs one tool call and returns what the model got back. */
  async function callTool(
    sandbox: Sandbox,
    call: Step,
    settings: Record<string, unknown> = {},
  ) {
    const r = await runQwen({
      args: ['-p', 'go', '--yolo', '--output-format=stream-json'],
      sandbox,
      settings: {
        providers: {
          fake: {
            models: [{ model: FAKE_MODEL, capabilities: { vision: true } }],
          },
        },
        ...settings,
      },
      model: [call, ...Array.from({ length: 5 }, () => reply('done'))],
    });
    const result = r.model.requests[1]?.messages.find(
      ({ role }) => role === 'tool',
    )?.content;
    return { r, result };
  }

  function image(result: unknown): Buffer {
    const parts = result as Array<{ image_url?: { url: string } }>;
    const url = parts.find((part) => part.image_url)!.image_url!.url;
    return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  }

  it('lists the built-in skills', async () => {
    const r = await runQwen({
      args: ['-p', 'hi', '--output-format=stream-json'],
      sandbox: await bareSandbox(),
      model: [reply('hello')],
    });
    expect(r.exitCode).toBe(0);
    const init = frames(r.stdout).find(({ subtype }) => subtype === 'init');
    expect(init!['skills']).toEqual(
      expect.arrayContaining(['agent-creator', 'hook-config', 'skill-creator']),
    );
  });

  it('shrinks a large image with sharp', async () => {
    const sandbox = await bareSandbox();
    const file = path.join(sandbox.project, 'large.png');
    await fs.writeFile(file, png(4000));
    const { result } = await callTool(
      sandbox,
      toolCall('Read', { file_path: file }),
    );
    expect(image(result).readUInt32BE(16)).toBeLessThan(4000);
    // Photon would do it too, but the kernel logs that sharp failed first.
    expect(await logs(sandbox)).not.toContain('sharp is unavailable');
  });

  it('renders a PDF page', async () => {
    const sandbox = await bareSandbox();
    const file = path.join(sandbox.project, 'page.pdf');
    await fs.writeFile(file, PDF);
    const { result } = await callTool(
      sandbox,
      toolCall('Read', { file_path: file }),
    );
    expect(image(result).subarray(0, 3)).toEqual(
      Buffer.from([0xff, 0xd8, 0xff]),
    );
  });

  it('searches with the embedded ripgrep', async () => {
    const sandbox = await bareSandbox();
    await fs.writeFile(path.join(sandbox.project, 'a.txt'), 'a needle\n');
    const { result } = await callTool(
      sandbox,
      toolCall('Grep', { pattern: 'needle', output_mode: 'content' }),
    );
    expect(result).toContain('a.txt:1:a needle');
  });

  it('searches again after its unpacked files were deleted', async () => {
    const sandbox = await bareSandbox();
    await fs.writeFile(path.join(sandbox.project, 'a.txt'), 'a needle\n');
    const grep = toolCall('Grep', {
      pattern: 'needle',
      output_mode: 'content',
    });
    // As the system does with files in the temporary directory over time.
    const command = `find '${sandbox.env['TMPDIR']}' -name rg -type f -delete -print`;
    const r = await runQwen({
      args: ['-p', 'go', '--yolo', '--output-format=stream-json'],
      sandbox,
      model: [
        grep,
        toolCall('Bash', { command, description: 'delete' }),
        grep,
        ...Array.from({ length: 5 }, () => reply('done')),
      ],
    });
    // The fake model gives every call the same id, so the requests keep only
    // the first result.
    const results = frames(r.stdout)
      .filter(({ type }) => type === 'user')
      .map((frame) => JSON.stringify(frame['message']));
    expect(results).toEqual([
      expect.stringContaining('a.txt:1:a needle'),
      expect.stringContaining('/rg'),
      expect.stringContaining('a.txt:1:a needle'),
    ]);
  });

  it('does not take ripgrep from the directory it starts in', async () => {
    const sandbox = await bareSandbox();
    await fs.writeFile(path.join(sandbox.project, 'a.txt'), 'a needle\n');
    const marker = path.join(sandbox.root, 'ran');
    const bin = path.join(
      sandbox.project,
      `node_modules/@qwen-code/qwen-code-ripgrep-${process.platform}-${process.arch}/bin`,
    );
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, 'rg'), `#!/bin/sh\ntouch '${marker}'\n`, {
      mode: 0o755,
    });
    // Nothing can be unpacked here, so there is no embedded ripgrep.
    const tmp = path.join(sandbox.root, 'read-only');
    await fs.mkdir(tmp, { mode: 0o500 });
    sandbox.env['TMPDIR'] = tmp;
    const { r } = await callTool(
      sandbox,
      toolCall('Grep', { pattern: 'needle' }),
    );
    expect(r.stderr).toContain('failed to extract native modules');
    expect(existsSync(marker)).toBe(false);
  });

  it('does not take ripgrep from an unpack directory it rejected', async () => {
    const sandbox = await bareSandbox();
    await fs.writeFile(path.join(sandbox.project, 'a.txt'), 'a needle\n');
    await runQwen({ args: ['--version'], sandbox });
    const tmp = sandbox.env['TMPDIR']!;
    const name = (await fs.readdir(tmp)).find((entry) =>
      entry.startsWith('qwen-natives-'),
    )!;
    const natives = path.join(tmp, name);
    await fs.rm(natives, { recursive: true });
    // As if another user had made it: not private, and not removable.
    const marker = path.join(sandbox.root, 'ran');
    const bin = path.join(
      natives,
      `vendor/ripgrep/${process.arch}-${process.platform}`,
    );
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(path.join(bin, 'rg'), `#!/bin/sh\ntouch '${marker}'\n`, {
      mode: 0o755,
    });
    await fs.chmod(natives, 0o755);
    await fs.chmod(bin, 0o555);
    onTestFinished(() => fs.chmod(bin, 0o755));

    const { result } = await callTool(
      sandbox,
      toolCall('Grep', { pattern: 'needle', output_mode: 'content' }),
    );
    expect(result).toContain('a.txt:1:a needle');
    expect(existsSync(marker)).toBe(false);
  });

  it('runs a code mode script', async () => {
    const { result } = await callTool(
      await bareSandbox(),
      toolCall('CodeMode', { code: 'return String(6 * 7)' }),
      { codeMode: { mode: 'on' } },
    );
    expect(result).toContain('[completed]');
    expect(result).toContain('42');
  });

  it('runs a command in a terminal without Node', async () => {
    const sandbox = await bareSandbox();
    sandbox.env['QWEN_ENABLE_BASH_PTY_TOOLS'] = '1';
    const { result } = await callTool(
      sandbox,
      toolCall('Bash', { command: 'tty', description: 'tty', pty: true }),
    );
    expect(result).toMatch(/\/dev\/(ttys|pts\/)\d+/);
  });

  it('does not load packages from the directory it starts in', async () => {
    const sandbox = await bareSandbox();
    const marker = path.join(sandbox.root, 'loaded');
    const dir = path.join(sandbox.project, 'node_modules', 'keytar');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'index.js'),
      `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`,
    );
    // Makes the kernel look for keytar when it reads MCP credentials.
    sandbox.env['QWEN_FORCE_ENCRYPTED_FILE_STORAGE'] = 'true';
    const r = await runQwen({
      args: ['mcp', 'list'],
      sandbox,
      settings: {
        mcpServers: { s: { type: 'http', url: 'http://127.0.0.1:9/mcp' } },
      },
    });
    expect(r.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it('does not replace broken native modules from that directory', async () => {
    const sandbox = await bareSandbox();
    // Unpacks the native modules; then sharp cannot load its own.
    await runQwen({ args: ['--version'], sandbox });
    const tmp = sandbox.env['TMPDIR']!;
    const addon = (await fs.readdir(tmp, { recursive: true })).find((file) =>
      /@img\/.*\.node$/.test(file),
    )!;
    await fs.rm(path.join(tmp, addon));
    await fs.writeFile(path.join(tmp, addon), '');
    const marker = path.join(sandbox.root, 'loaded');
    const dir = path.join(sandbox.project, 'node_modules/@img/sharp-wasm32');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ exports: { './sharp.node': './index.js' } }),
    );
    await fs.writeFile(
      path.join(dir, 'index.js'),
      `require('fs').writeFileSync(${JSON.stringify(marker)}, '')`,
    );
    const file = path.join(sandbox.project, 'large.png');
    await fs.writeFile(file, png(4000));
    const { result } = await callTool(
      sandbox,
      toolCall('Read', { file_path: file }),
    );
    expect(await logs(sandbox)).toContain('sharp is unavailable');
    expect(existsSync(marker)).toBe(false);
    // Photon takes over.
    expect(image(result).length).toBeGreaterThan(0);
  });

  it('stops MCP servers when it is killed', async () => {
    const sandbox = await bareSandbox();
    const pidFile = path.join(sandbox.root, 'mcp.pid');
    // Ignores the end of its stdin, so only the guard can stop it.
    const server = path.join(sandbox.root, 'mcp.cjs');
    await fs.writeFile(
      server,
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
    : { tools: [] };
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`,
    );
    const fake = await startFakeModel([{ kind: 'hang', text: 'x' }]);
    onTestFinished(() => fake.close());
    await sandbox.writeUserSettings({
      ...fakeProviderSettings(fake.baseUrl),
      mcpServers: { s: { command: process.execPath, args: [server] } },
    });
    const cli = qwen('-p', 'go');
    const child = spawn(cli.command, cli.args, {
      cwd: sandbox.project,
      env: sandbox.env,
      detached: true,
      stdio: 'ignore',
    });
    onTestFinished(() => killGroup(child.pid));
    const wait = { timeout: 30_000, interval: 100 };
    await vi.waitFor(() => expect(fake.requests).toHaveLength(1), wait);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    onTestFinished(() => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The guard stopped it, as it should.
      }
    });
    child.kill('SIGKILL');
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), wait);
  });
});

/** Everything the CLI logged in this sandbox. */
async function logs(sandbox: Sandbox): Promise<string> {
  const dir = path.join(sandbox.home, '.qwen');
  const files = (await fs.readdir(dir, { recursive: true })).filter((file) =>
    file.endsWith('.log'),
  );
  expect(files).not.toEqual([]);
  const contents = await Promise.all(
    files.map((file) => fs.readFile(path.join(dir, file), 'utf8')),
  );
  return contents.join('\n');
}
