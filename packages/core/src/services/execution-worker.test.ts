/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type {
  ExecutionEnvironment,
  ExecutionWorkerMessage,
  ExecutionWorkerReply,
  ExecutionWorkerOptions,
} from './execution-environment.js';
import {
  createExecutionWorkerEnvironment,
  runExecutionWorker,
} from './execution-worker.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { ToolNames } from '../tools/tool-names.js';

/** Prepares one tool call and executes it under the same signal. */
async function run(
  environment: ExecutionEnvironment,
  id: string,
  toolName: string,
  params: Record<string, unknown>,
) {
  const signal = new AbortController().signal;
  await environment.prepare({ id, toolName, params }, signal);
  return environment.execute(id, signal);
}

describe('execution worker protocol', () => {
  it.each([{}, { dedupUnchangedReads: true }])(
    'returns placeholders for repeated full and ranged reads with %j',
    async (options) => {
      const workspace = await mkdtemp(join(tmpdir(), 'execution-reads-'));
      const environment = createExecutionWorkerEnvironment({
        workspace,
        sessionId: 'read-test',
        truncateToolOutputLines: 100,
        fileReadCacheDisabled: false,
        ...options,
      });
      try {
        for (const [name, range] of [
          ['full', {}],
          ['range', { offset: 1, limit: 1 }],
        ] as const) {
          const file = join(workspace, `${name}.txt`);
          await writeFile(file, 'first\nsecond\nthird');
          const params = { file_path: file, ...range };
          const first = await run(
            environment,
            'first',
            ToolNames.READ_FILE,
            params,
          );
          expect(first.llmContent).toContain('second');
          const repeat = await run(
            environment,
            'repeat',
            ToolNames.READ_FILE,
            params,
          );
          expect(repeat.llmContent).toContain(
            'unchanged since it was last read',
          );
          expect(repeat.llmContent).not.toContain('second');
        }
      } finally {
        await environment.dispose();
        await rm(workspace, { recursive: true, force: true });
      }
    },
  );

  it('can repeat full and ranged reads without bypassing write checks', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'execution-reads-'));
    const environment = createExecutionWorkerEnvironment({
      workspace,
      sessionId: 'read-test',
      truncateToolOutputLines: 100,
      fileReadCacheDisabled: false,
      dedupUnchangedReads: false,
    });
    const file = join(workspace, 'data.txt');
    const write = (id: string) =>
      run(environment, id, ToolNames.WRITE_FILE, {
        file_path: file,
        content: 'replacement',
      });
    try {
      await writeFile(file, 'first\nsecond\nthird');
      expect((await write('unread')).error?.type).toBe(
        ToolErrorType.EDIT_REQUIRES_PRIOR_READ,
      );
      for (const range of [{}, { offset: 1, limit: 1 }]) {
        for (let i = 0; i < 2; i++) {
          const result = await run(environment, 'read', ToolNames.READ_FILE, {
            file_path: file,
            ...range,
          });
          expect(result.llmContent).toContain('second');
        }
      }
      await writeFile(file, 'externally changed text');
      expect((await write('stale')).error?.type).toBe(
        ToolErrorType.FILE_CHANGED_SINCE_READ,
      );
      expect(await readFile(file, 'utf8')).toBe('externally changed text');
      await run(environment, 'refresh', ToolNames.READ_FILE, {
        file_path: file,
      });
      expect((await write('fresh')).error).toBeUndefined();
      expect(await readFile(file, 'utf8')).toBe('replacement');
    } finally {
      await environment.dispose();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it.each([undefined, '1'])(
    'does not claim artifact registration with legacy enable override %s',
    async (enableOverride) => {
      vi.stubEnv('QWEN_CODE_ENABLE_ARTIFACT', enableOverride);
      vi.stubEnv('QWEN_CODE_DISABLE_ARTIFACT', undefined);
      const workspace = await mkdtemp(join(tmpdir(), 'execution-artifact-'));
      const environment = createExecutionWorkerEnvironment({
        workspace,
        sessionId: 'artifact-test',
        truncateToolOutputLines: 100,
        fileReadCacheDisabled: false,
      });
      const file = join(workspace, 'report.html');
      const content = '<h1>Report</h1>';
      try {
        const result = await run(environment, 'write', ToolNames.WRITE_FILE, {
          file_path: file,
          content,
          record_as_artifact: true,
        });
        expect(result.error).toBeUndefined();
        expect(result.llmContent).toContain('Successfully created');
        expect(result.llmContent).not.toContain(
          'automatically recorded as a workspace artifact',
        );
        expect(result.artifacts).toBeUndefined();
        expect(await readFile(file, 'utf8')).toBe(content);
        expect(process.env['QWEN_CODE_ENABLE_ARTIFACT']).toBe(enableOverride);
        expect(process.env['QWEN_CODE_DISABLE_ARTIFACT']).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        await environment.dispose();
        await rm(workspace, { recursive: true, force: true });
      }
    },
  );

  it('preserves custom ignore rules and the encoding of newly written files', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'execution-config-'));
    const environment = createExecutionWorkerEnvironment({
      workspace,
      sessionId: 'config-test',
      truncateToolOutputLines: 100,
      fileReadCacheDisabled: false,
      fileFiltering: {
        respectGitIgnore: true,
        respectQwenIgnore: true,
        customIgnoreFiles: ['.customignore'],
      },
      defaultFileEncoding: 'utf-8-bom',
    });
    try {
      await writeFile(join(workspace, '.customignore'), 'hidden.txt\n');
      await writeFile(join(workspace, 'hidden.txt'), 'hidden');
      await writeFile(join(workspace, 'visible.txt'), 'visible');
      const glob = await run(environment, 'glob', ToolNames.GLOB, {
        pattern: '*.txt',
        path: workspace,
      });
      expect(glob.error).toBeUndefined();
      expect(glob.llmContent).toContain('visible.txt');
      expect(glob.llmContent).not.toContain('hidden.txt');
      const file = join(workspace, 'new.txt');
      const write = await run(environment, 'write', ToolNames.WRITE_FILE, {
        file_path: file,
        content: 'new content',
      });
      expect(write.error).toBeUndefined();
      expect((await readFile(file)).subarray(0, 3).toString('hex')).toBe(
        'efbbbf',
      );
    } finally {
      await environment.dispose();
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it.each([undefined, 0, 40000])(
    'preserves default, disabled and explicit shell truncation (threshold=%s)',
    async (threshold) => {
      const workspace = await mkdtemp(join(tmpdir(), 'execution-truncation-'));
      const options: ExecutionWorkerOptions = {
        workspace,
        outputDirectory: workspace,
        sessionId: 'truncation-test',
        truncateToolOutputLines: 0,
        truncateToolOutputThreshold: threshold,
        fileReadCacheDisabled: false,
      };
      const environment = createExecutionWorkerEnvironment(
        JSON.parse(JSON.stringify(options)),
      );
      try {
        const result = await run(environment, 'output', ToolNames.SHELL, {
          command: `node -e "process.stdout.write('x'.repeat(35000))"`,
          is_background: false,
        });
        expect(result.error).toBeUndefined();
        if (threshold === undefined) {
          expect(result.persistedOutputFiles).toHaveLength(1);
          expect(
            await readFile(result.persistedOutputFiles![0], 'utf8'),
          ).toContain('x'.repeat(35000));
        } else {
          expect(result.llmContent).toContain('x'.repeat(35000));
          expect(result.persistedOutputFiles ?? []).toHaveLength(0);
        }
      } finally {
        await environment.dispose();
        await rm(workspace, { recursive: true, force: true });
      }
    },
  );

  it('keeps installation output readable by the primary worker after installation exits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'execution-output-'));
    const workspace = join(root, 'workspace');
    const outputDirectory = join(root, 'output');
    await mkdir(workspace);
    await mkdir(outputDirectory);
    const options = {
      workspace,
      outputDirectory,
      sessionId: 'output-test',
      truncateToolOutputLines: 100,
      truncateToolOutputThreshold: 1000,
      fileReadCacheDisabled: false,
    };
    const primary = createExecutionWorkerEnvironment(options);
    const install = createExecutionWorkerEnvironment({
      ...options,
      sessionId: 'install-test',
    });
    try {
      const result = await run(install, 'install-log', ToolNames.SHELL, {
        command: `node -e "process.stdout.write('log-entry\\n'.repeat(6000))"`,
        is_background: false,
      });
      const outputFile = result.persistedOutputFiles?.[0];
      expect(outputFile).toBeDefined();
      expect(outputFile).toMatch(outputDirectory);
      await install.dispose();
      expect(await readFile(outputFile!, 'utf8')).toContain(
        'log-entry\n'.repeat(6000),
      );
      const read = await run(primary, 'read-log', ToolNames.READ_FILE, {
        file_path: outputFile,
      });
      expect(read.error).toBeUndefined();
      expect(read.llmContent).toContain('log-entry');
    } finally {
      await primary.dispose();
      await install.dispose();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('keeps requests isolated, streams output, cancels by request ID, and disposes on EOF', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const environment: ExecutionEnvironment = {
      prepare: vi.fn(),
      permission: vi.fn(),
      confirmation: vi.fn(),
      confirm: vi.fn(),
      modificationContent: vi.fn(),
      release: vi.fn(),
      invalidateReadCache: vi.fn(),
      dispose: vi.fn().mockResolvedValue(undefined),
      execute: vi.fn(async (id, signal, update) => {
        update?.(`started:${id}`);
        if (id === 'long') {
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => reject(new Error('cancelled long')),
              { once: true },
            );
          });
        }
        if (id === 'bad') throw new Error('tool failed');
        return { llmContent: `done:${id}`, returnDisplay: `done:${id}` };
      }),
    };
    const waiting = new Map<string, (reply: ExecutionWorkerReply) => void>();
    const updates: ExecutionWorkerReply[] = [];
    let buffered = '';
    output.on('data', (chunk: Buffer) => {
      buffered += chunk.toString();
      let newline: number;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const reply: ExecutionWorkerReply = JSON.parse(
          buffered.slice(0, newline),
        );
        buffered = buffered.slice(newline + 1);
        if ('update' in reply) {
          updates.push(reply);
          if (reply.id === 'a')
            input.write(`${JSON.stringify({ cancel: 'a' })}\n`);
        } else {
          waiting.get(reply.id)?.(reply);
        }
      }
    });
    const running = runExecutionWorker(environment, input, output);
    const send = (message: Extract<ExecutionWorkerMessage, { id: string }>) =>
      new Promise<ExecutionWorkerReply>((resolve) => {
        waiting.set(message.id, resolve);
        input.write(`${JSON.stringify(message)}\n`);
      });
    const [cancelled, success, failure] = await Promise.all([
      send({ id: 'a', request: { method: 'execute', invocationId: 'long' } }),
      send({ id: 'b', request: { method: 'execute', invocationId: 'short' } }),
      send({ id: 'c', request: { method: 'execute', invocationId: 'bad' } }),
    ]);
    expect(cancelled).toEqual({ id: 'a', error: 'cancelled long' });
    expect(success).toEqual({
      id: 'b',
      result: { llmContent: 'done:short', returnDisplay: 'done:short' },
    });
    expect(failure).toEqual({ id: 'c', error: 'tool failed' });
    expect(updates).toContainEqual({ id: 'a', update: 'started:long' });
    expect(updates).toContainEqual({ id: 'b', update: 'started:short' });
    input.end();
    await running;
    expect(environment.dispose).toHaveBeenCalledOnce();
  });
});
