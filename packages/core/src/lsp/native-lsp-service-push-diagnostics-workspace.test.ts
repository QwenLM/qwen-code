/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LspJsonRpcError } from './LspConnectionFactory.js';
import type { NativeLspService } from './native-lsp-service.js';
import { NativeLspClient } from './NativeLspClient.js';
import { LspTool, type LspToolParams } from '../tools/lsp.js';
import type { Config } from '../config/config.js';
import type {
  LspDiagnostic,
  LspFileDiagnostics,
  LspServerHandle,
} from './types.js';
import {
  createConnection,
  createLspTestEnvironment,
  createServerOn,
  destroyLspTestEnvironment,
  installServerMap,
  pushDiagnostics,
  settlePromise,
  testRange as range,
} from './native-lsp-service.test-helper.js';

const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../utils/debugLogger.js', () => ({ createDebugLogger: () => logger }));

describe('NativeLspService pushed workspace diagnostics fallback', () => {
  let directory: string;
  let service: NativeLspService;
  let handle: LspServerHandle;

  beforeEach(() => {
    ({ directory, service, handle } = createLspTestEnvironment(
      'lsp-push-workspace-',
    ));
  });

  afterEach(() => {
    destroyLspTestEnvironment(directory);
  });

  async function run<T>(promise: Promise<T>): Promise<T> {
    const settled = settlePromise(promise);
    await vi.runAllTimersAsync();
    const result = await settled;
    if ('error' in result) throw result.error;
    return result.value;
  }

  function addFile(name: string, text: string) {
    const target = path.join(directory, name);
    fs.writeFileSync(target, text);
    return [target, pathToFileURL(target).toString()] as const;
  }

  function withServers(servers: Array<[string, LspServerHandle]>) {
    installServerMap(service, servers);
  }

  function serverOn(
    name: string,
    languages: string[],
    target: ReturnType<typeof createConnection>,
    extra?: Partial<LspServerHandle['config']>,
  ): LspServerHandle {
    return createServerOn(handle, name, languages, target, extra);
  }

  function lspTool() {
    return new LspTool({
      getProjectRoot: () => directory,
      isLspEnabled: () => true,
      getLspClient: () => new NativeLspClient(service),
    } as unknown as Config);
  }

  const execute = (tool: LspTool, params: LspToolParams) =>
    run(tool.build(params).execute(new AbortController().signal));

  describe('workspace push diagnostics fallback', () => {
    it('replays only in-workspace pushed reports for workspace diagnostics', async () => {
      const [, insideUri] = addFile('inside.ts', 'const x = 1;\n');
      const outsideUri = pathToFileURL(
        path.join(directory + '-other', 'outside.ts'),
      ).toString();
      const target = createConnection();
      target.request.mockImplementation(async (method: string) => {
        if (method !== 'workspace/diagnostic') {
          return method === 'textDocument/hover'
            ? []
            : { kind: 'full', items: [] };
        }
        pushDiagnostics(target, insideUri, [
          { range, severity: 1, message: 'Inside error' },
        ]);
        pushDiagnostics(target, outsideUri, [
          { range, severity: 1, message: 'Outside error' },
        ]);
        throw new LspJsonRpcError(
          'Unhandled method workspace/diagnostic',
          -32601,
        );
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await run(service.hover({ uri: insideUri, range }));
      const result = await run(service.workspaceDiagnostics());

      expect(result).toHaveLength(1);
      expect(result[0]?.uri).toBe(insideUri);
      expect(result[0]?.diagnostics[0]?.message).toBe('Inside error');
    });

    it('waits for a late pushed report before replaying workspace diagnostics', async () => {
      const [, trackedUri] = addFile('late.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockImplementation(async (method: string) => {
        if (method !== 'workspace/diagnostic') {
          return method === 'textDocument/hover' ? [] : { items: [] };
        }
        setTimeout(() => {
          pushDiagnostics(target, trackedUri, [
            { range, severity: 1, message: 'Late workspace error' },
          ]);
        }, 500);
        throw new LspJsonRpcError(
          'Unhandled method workspace/diagnostic',
          -32601,
        );
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await run(service.hover({ uri: trackedUri, range }));
      const result = await run(service.workspaceDiagnostics());

      expect(result).toHaveLength(1);
      expect(result[0]?.uri).toBe(trackedUri);
      expect(result[0]?.diagnostics[0]?.message).toBe('Late workspace error');
    });

    it('rejects workspace diagnostics when every pushed report is unusable', async () => {
      const [, trackedUri] = addFile('unusable.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockImplementation(async (method: string) => {
        if (method !== 'workspace/diagnostic') {
          return method === 'textDocument/hover' ? [] : { items: [] };
        }
        pushDiagnostics(target, trackedUri, [
          { severity: 1, message: 'Missing range' },
        ]);
        throw new LspJsonRpcError(
          'Unhandled method workspace/diagnostic',
          -32601,
        );
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await run(service.hover({ uri: trackedUri, range }));
      await expect(run(service.workspaceDiagnostics())).rejects.toThrow(
        'server returned only unusable diagnostics',
      );
    });

    it('does not call a clean pushed workspace report a pull refusal', async () => {
      const [, trackedUri] = addFile('clean.ts', 'const x = 1;\n');
      const emptyTarget = createConnection();
      emptyTarget.request.mockImplementation(async (method: string) => {
        if (method !== 'workspace/diagnostic') {
          return method === 'textDocument/hover' ? [] : { items: [] };
        }
        throw new LspJsonRpcError(
          'Unhandled method workspace/diagnostic',
          -32601,
        );
      });
      const deadTarget = createConnection();
      deadTarget.request.mockRejectedValue(new Error('crash on startup'));
      withServers([
        ['empty', serverOn('empty', ['typescript'], emptyTarget)],
        ['dead', serverOn('dead', ['typescript'], deadTarget)],
      ]);

      await run(service.hover({ uri: trackedUri, range }));
      pushDiagnostics(emptyTarget, trackedUri, []);
      const result = await execute(lspTool(), {
        operation: 'workspaceDiagnostics',
      });

      expect(result.error?.message).toContain('dead: crash on startup');
      expect(result.error?.message).not.toContain(
        'does not support pull diagnostics',
      );
    });

    it('does not replay pushed reports for in-workspace documents the client never opened', async () => {
      const [, unopenedUri] = addFile('unopened.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockImplementation(async (method: string) => {
        if (method !== 'workspace/diagnostic') {
          return { items: [] };
        }
        pushDiagnostics(target, unopenedUri, [
          { range, severity: 1, message: 'Unopened error' },
        ]);
        throw new LspJsonRpcError(
          'Unhandled method workspace/diagnostic',
          -32601,
        );
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await expect(run(service.workspaceDiagnostics())).resolves.toEqual([]);
    });

    it('does not wait for a pushed report from an irrelevant server in workspace diagnostics', async () => {
      const [, pyUri] = addFile('tracked.py', 'x = 1\n');
      const target = createConnection();
      target.request.mockImplementation(async (method: string) => {
        if (method !== 'workspace/diagnostic') {
          return method === 'textDocument/hover' ? [] : { items: [] };
        }
        throw new LspJsonRpcError(
          'Unhandled method workspace/diagnostic',
          -32601,
        );
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);
      await run(service.hover({ uri: pyUri, range }));
      const wait = vi.spyOn(
        service as unknown as {
          waitForPushedDiagnostics: (
            name: string,
            handle: LspServerHandle,
            uri: string,
          ) => Promise<unknown>;
        },
        'waitForPushedDiagnostics',
      );

      await expect(run(service.workspaceDiagnostics())).resolves.toEqual([]);
      expect(wait).not.toHaveBeenCalled();
    });

    it('does not wait for or replay a pushed report outside the workspace', async () => {
      const outsideDirectory = `${directory}-outside-wait`;
      fs.mkdirSync(outsideDirectory, { recursive: true });
      const outsidePath = path.join(outsideDirectory, 'outside.ts');
      fs.writeFileSync(outsidePath, 'const x = 1;\n');
      const outsideUri = pathToFileURL(outsidePath).toString();
      try {
        const target = createConnection();
        target.request.mockImplementation(async (method: string) => {
          if (method !== 'workspace/diagnostic') {
            return method === 'textDocument/hover' ? [] : { items: [] };
          }
          throw new LspJsonRpcError(
            'Unhandled method workspace/diagnostic',
            -32601,
          );
        });
        withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);
        await run(service.hover({ uri: outsideUri, range }));
        const wait = vi.spyOn(
          service as unknown as {
            waitForPushedDiagnostics: (
              name: string,
              handle: LspServerHandle,
              uri: string,
            ) => Promise<unknown>;
          },
          'waitForPushedDiagnostics',
        );

        await expect(run(service.workspaceDiagnostics())).resolves.toEqual([]);
        pushDiagnostics(target, outsideUri, [
          { range, severity: 1, message: 'Outside replay' },
        ]);
        await expect(run(service.workspaceDiagnostics())).resolves.toEqual([]);
        expect(wait).not.toHaveBeenCalled();
      } finally {
        fs.rmSync(outsideDirectory, { recursive: true, force: true });
      }
    });

    it('rejects workspace diagnostics when the connection changes during the push wait', async () => {
      const [, trackedUri] = addFile('tracked-workspace.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockImplementation(async (method: string) => {
        if (method === 'workspace/diagnostic') {
          throw new LspJsonRpcError(
            'Unhandled method workspace/diagnostic',
            -32601,
          );
        }
        return method === 'textDocument/hover' ? { contents: '' } : [];
      });
      const targetHandle = serverOn('tsls', ['typescript'], target);
      withServers([['tsls', targetHandle]]);
      await run(service.hover({ uri: trackedUri, range }));
      const replacement = createConnection();
      vi.spyOn(
        service as unknown as {
          waitForPushedDiagnostics: (
            name: string,
            handle: LspServerHandle,
            uri: string,
          ) => Promise<unknown>;
        },
        'waitForPushedDiagnostics',
      ).mockImplementation(async () => {
        targetHandle.connection = replacement;
        return undefined;
      });

      await expect(run(service.workspaceDiagnostics())).rejects.toThrow(
        'server connection is no longer active while waiting for pushed diagnostics',
      );
    });

    it('shares one 2 second wait budget across silent workspace servers', async () => {
      const [, trackedUri] = addFile('shared-workspace.ts', 'const x = 1;\n');
      const first = createConnection();
      const second = createConnection();
      for (const target of [first, second]) {
        target.request.mockImplementation(async (method: string) => {
          if (method === 'workspace/diagnostic') {
            throw new LspJsonRpcError(
              'Unhandled method workspace/diagnostic',
              -32601,
            );
          }
          return method === 'textDocument/hover' ? { contents: '' } : [];
        });
      }
      const broken = createConnection();
      broken.request.mockResolvedValue([]);
      withServers([
        ['first', serverOn('first', ['typescript'], first)],
        ['second', serverOn('second', ['typescript'], second)],
        ['broken', serverOn('broken', ['json'], broken)],
      ]);
      await run(service.hover({ uri: trackedUri, range }));

      const outcome = settlePromise(service.workspaceDiagnostics());
      const budgetMs = 2_000;
      let settled = false;
      void outcome.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(budgetMs - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(settled).toBe(true);
      const result = await outcome;
      expect('error' in result).toBe(true);
      if ('error' in result) {
        expect((result.error as Error).message).toContain(
          'first: does not support pull diagnostics',
        );
        expect((result.error as Error).message).toContain(
          'second: does not support pull diagnostics',
        );
      }
    });

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'serves a cached pushed %s report without starting a wait timer',
      async (operation) => {
        const [, targetUri] = addFile('cached-nowait.ts', 'const x = 1;\n');
        const target = createConnection();
        target.request.mockImplementation(async (method: string) => {
          if (
            method === 'textDocument/diagnostic' ||
            method === 'workspace/diagnostic'
          ) {
            throw new LspJsonRpcError(`Unhandled method ${method}`, -32601);
          }
          return method === 'textDocument/hover' ? { contents: '' } : [];
        });
        const targetHandle = serverOn('tsls', ['typescript'], target);
        withServers([['tsls', targetHandle]]);
        await run(service.hover({ uri: targetUri, range }));
        pushDiagnostics(target, targetUri, [
          { range, severity: 1, message: 'Cached pushed report' },
        ]);
        vi.clearAllTimers();

        const outcome = settlePromise<LspDiagnostic[] | LspFileDiagnostics[]>(
          operation === 'diagnostics'
            ? service.diagnostics(targetUri)
            : service.workspaceDiagnostics(),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(0);
        const result = await outcome;
        expect('value' in result).toBe(true);
        if ('value' in result) {
          if (operation === 'diagnostics') {
            const diagnostics = result.value as LspDiagnostic[];
            expect(diagnostics).toHaveLength(1);
            expect(diagnostics[0]?.message).toBe('Cached pushed report');
          } else {
            const workspace = result.value as LspFileDiagnostics[];
            expect(workspace).toHaveLength(1);
            expect(workspace[0]?.diagnostics[0]?.message).toBe(
              'Cached pushed report',
            );
          }
        }
      },
    );

    it.each(['diagnostics', 'workspaceDiagnostics'] as const)(
      'refuses %s without waiting once the shared budget expired',
      async (operation) => {
        const [, targetUri] = addFile('expired-budget.ts', 'const x = 1;\n');
        const first = createConnection();
        const second = createConnection();
        const pullMethod =
          operation === 'diagnostics'
            ? 'textDocument/diagnostic'
            : 'workspace/diagnostic';
        first.request.mockImplementation(async (method: string) => {
          if (method === pullMethod) {
            throw new LspJsonRpcError(`Unhandled method ${method}`, -32601);
          }
          return method === 'textDocument/hover' ? { contents: '' } : [];
        });
        second.request.mockImplementation((method: string) => {
          if (method !== pullMethod) {
            return Promise.resolve(
              method === 'textDocument/hover' ? { contents: '' } : [],
            );
          }
          return new Promise((_, reject) => {
            setTimeout(
              () =>
                reject(
                  new LspJsonRpcError(`Unhandled method ${method}`, -32601),
                ),
              2_100,
            );
          });
        });
        const broken = createConnection();
        broken.request.mockResolvedValue([]);
        withServers([
          ['first', serverOn('first', ['typescript'], first)],
          ['second', serverOn('second', ['typescript'], second)],
          ['broken', serverOn('broken', ['json'], broken)],
        ]);
        await run(service.hover({ uri: targetUri, range }));

        const outcome = settlePromise<LspDiagnostic[] | LspFileDiagnostics[]>(
          operation === 'diagnostics'
            ? service.diagnostics(targetUri)
            : service.workspaceDiagnostics(),
        );
        let settled = false;
        void outcome.then(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(2_100);
        await Promise.resolve();
        expect(settled).toBe(true);
        const result = await outcome;
        expect('error' in result).toBe(true);
        if ('error' in result) {
          expect((result.error as Error).message).toContain(
            'second: does not support pull diagnostics',
          );
        }
      },
    );
  });
});
