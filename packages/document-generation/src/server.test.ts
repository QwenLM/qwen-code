/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let fixture: string;

beforeEach(async () => {
  await mkdir(path.resolve('../../.qwen'), { recursive: true });
  fixture = await mkdtemp(path.resolve('../../.qwen/docx-runtime-'));
});

afterEach(async () => {
  await rm(fixture, { recursive: true, force: true });
});

describe('packaged document server', () => {
  it('starts from the packed extension without reading repository dependencies', async () => {
    const packed = JSON.parse(
      execFileSync(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        ['pack', '--pack-destination', fixture, '--json'],
        { encoding: 'utf8', shell: process.platform === 'win32' },
      ),
    );
    const files = packed[0].files.map((file: { path: string }) => file.path);
    expect(files).toEqual(
      expect.arrayContaining([
        'dist/server.js',
        'dist/server.js.LEGAL.txt',
        'dist/NOTICES.txt',
        'qwen-extension.json',
        'skills/generate-document/SKILL.md',
      ]),
    );
    expect(
      files.some(
        (file: string) =>
          file.includes('node_modules') || file.endsWith('.test.ts'),
      ),
    ).toBe(false);
    execFileSync('tar', [
      '-xzf',
      path.join(fixture, packed[0].filename),
      '-C',
      fixture,
    ]);
    const extension = path.join(fixture, 'package');
    const manifest = JSON.parse(
      await readFile(path.join(extension, 'qwen-extension.json'), 'utf8'),
    );
    const server = manifest.mcpServers.documents;
    expect(server).toMatchObject({
      command: 'node',
      args: [
        '${extensionPath}${/}dist${/}server.js',
        '--workspace',
        '${workspacePath}',
      ],
      cwd: '${workspacePath}',
    });
    const workspace = path.join(fixture, 'workspace');
    await mkdir(workspace);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        process.allowedNodeEnvironmentFlags.has('--permission')
          ? '--permission'
          : '--experimental-permission',
        `--allow-fs-read=${fixture}`,
        `--allow-fs-write=${workspace}`,
        path.join(extension, 'dist', 'server.js'),
        '--workspace',
        workspace,
      ],
      cwd: workspace,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'packed-docx-test', version: '1.0.0' });
    let diagnostics = '';
    transport.stderr?.on('data', (chunk) => {
      diagnostics += chunk.toString();
    });
    try {
      await client.connect(transport);
      expect(client.getServerVersion()).toMatchObject({
        name: manifest.name,
        version: manifest.version,
      });
      const { tools } = await client.listTools();
      expect(server.includeTools).toEqual(['generate_docx']);
      expect(tools.map((tool) => tool.name)).toEqual(server.includeTools);
      const result = await client.callTool({
        name: 'generate_docx',
        arguments: {
          outputPath: 'packed.docx',
          title: 'Packed',
          paragraphs: ['Self-contained runtime'],
        },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        resolvedPath: path.join(workspace, 'packed.docx'),
      });
      expect(
        (await readFile(path.join(workspace, 'packed.docx'))).length,
      ).toBeGreaterThan(0);
    } catch (error) {
      throw new Error(`Packed server failed: ${diagnostics}`, { cause: error });
    } finally {
      await client.close();
    }
  }, 15_000);

  it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'] as const)(
    'closes cleanly on %s with stdin still open',
    async (signal) => {
      const child = spawn(
        process.execPath,
        [path.resolve('dist/server.js'), '--workspace', fixture],
        { timeout: 5000, killSignal: 'SIGKILL' },
      );
      const exit = once(child, 'exit');
      child.stdout.once('data', () => child.kill(signal));
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
      await expect(exit).resolves.toEqual([0, null]);
      expect(child.killed).toBe(true);
    },
    10_000,
  );

  it.each([{ args: [] }, { args: ['--workspace', 'relative'] }])(
    'fails startup with invalid workspace arguments $args',
    ({ args }) => {
      const result = spawnSync(
        process.execPath,
        [path.resolve('dist/server.js'), ...args],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(/workspace|Usage/);
    },
  );
});
