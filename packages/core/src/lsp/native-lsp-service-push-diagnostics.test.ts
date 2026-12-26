/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES } from './constants.js';
import { LspJsonRpcError } from './LspConnectionFactory.js';
import type { NativeLspService } from './native-lsp-service.js';
import { NativeLspClient } from './NativeLspClient.js';
import { LspTool, type LspToolParams } from '../tools/lsp.js';
import type { Config } from '../config/config.js';
import type { JsonRpcMessage, LspServerHandle } from './types.js';
import {
  createConnection,
  createLspTestEnvironment,
  createServerOn,
  destroyLspTestEnvironment,
  installServerMap,
  mockDiagnosticsResponses as mockDiagnosticsResponsesFor,
  pushDiagnostics,
  settlePromise,
  testRange as range,
} from './native-lsp-service.test-helper.js';

const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../utils/debugLogger.js', () => ({ createDebugLogger: () => logger }));

describe('NativeLspService pushed diagnostics fallback', () => {
  let directory: string;
  let uri: string;
  let service: NativeLspService;
  let handle: LspServerHandle;

  beforeEach(() => {
    ({ directory, uri, service, handle } = createLspTestEnvironment(
      'lsp-push-diagnostics-',
    ));
  });

  afterEach(() => {
    destroyLspTestEnvironment(directory);
  });

  async function run<T>(promise: Promise<T>): Promise<T> {
    const settled = promise.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await vi.runAllTimersAsync();
    const result = await settled;
    if ('error' in result) throw result.error;
    return result.value;
  }

  const docUri = (message: JsonRpcMessage) =>
    (message.params as { textDocument: { uri: string } }).textDocument.uri;

  function addFile(name: string, text: string) {
    const target = path.join(directory, name);
    fs.writeFileSync(target, text);
    return [target, pathToFileURL(target).toString()] as const;
  }

  function withServers(servers: Array<[string, LspServerHandle]>) {
    installServerMap(service, servers);
  }

  function mockDiagnosticsResponses(
    target: ReturnType<typeof createConnection>,
    items: unknown[] = [],
  ) {
    mockDiagnosticsResponsesFor(target, uri, items);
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

  describe('push diagnostics fallback', () => {
    it('falls back to a pushed report when the pull is unsupported', async () => {
      const [targetPath, targetUri] = addFile(
        'pushed.ts',
        'const value: number = "";\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          setTimeout(
            () =>
              pushDiagnostics(target, targetUri, [
                { range, severity: 1, message: 'Pushed type error' },
              ]),
            500,
          );
        }
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: targetPath,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Pushed type error');
    });

    it('treats a pushed empty report as a clean answer', async () => {
      const [targetPath, targetUri] = addFile(
        'clean.ts',
        'export const x = 1;\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          pushDiagnostics(target, targetUri, []);
        }
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: targetPath,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
    });

    it('drops a pushed report when the document changes before the next query', async () => {
      const [targetPath, targetUri] = addFile(
        'pushed.ts',
        'const value: number = "";\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          pushDiagnostics(target, targetUri, [
            { range, severity: 1, message: 'Stale type error' },
          ]);
        }
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await expect(run(service.diagnostics(targetUri))).resolves.toHaveLength(
        1,
      );
      fs.writeFileSync(targetPath, 'export const value: number = 1;\n');
      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'does not support pull diagnostics',
      );
    });

    it('keeps cached push diagnostics out of a real pull failure', async () => {
      const [, targetUri] = addFile('pushed.ts', 'const value: number = "";\n');
      const target = createConnection();
      target.request.mockRejectedValue(new Error('server exploded'));
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          pushDiagnostics(target, targetUri, [
            { range, severity: 1, message: 'Pushed type error' },
          ]);
        }
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'server exploded',
      );
    });

    it('accepts a pushed report with the delivered document version', async () => {
      const [targetPath, targetUri] = addFile(
        'versioned.ts',
        'const value: number = "";\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          setTimeout(
            () =>
              pushDiagnostics(
                target,
                targetUri,
                [{ range, severity: 1, message: 'Versioned error' }],
                1,
              ),
            0,
          );
        }
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: targetPath,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Versioned error');
    });

    it('ignores a pushed report with a stale document version', async () => {
      const [, targetUri] = addFile(
        'versioned.ts',
        'const value: number = "";\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          setTimeout(
            () =>
              pushDiagnostics(
                target,
                targetUri,
                [{ range, severity: 1, message: 'Stale version' }],
                0,
              ),
            0,
          );
        }
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'does not support pull diagnostics',
      );
    });

    it('accepts a fresh pushed version after didChange', async () => {
      const [targetPath, targetUri] = addFile(
        'changed.ts',
        'const value: number = "";\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (docUri(message) !== targetUri) {
          return;
        }
        if (message.method === 'textDocument/didOpen') {
          pushDiagnostics(
            target,
            targetUri,
            [{ range, severity: 1, message: 'Before change' }],
            1,
          );
        } else if (message.method === 'textDocument/didChange') {
          setTimeout(
            () =>
              pushDiagnostics(
                target,
                targetUri,
                [{ range, severity: 1, message: 'After change' }],
                2,
              ),
            0,
          );
        }
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await expect(run(service.diagnostics(targetUri))).resolves.toHaveLength(
        1,
      );
      fs.writeFileSync(targetPath, 'export const value: number = 1;\n');
      const diagnostics = await run(service.diagnostics(targetUri));

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.message).toBe('After change');
    });

    it('rejects a pushed document report whose diagnostics are all unusable', async () => {
      const [, targetUri] = addFile(
        'unusable.ts',
        'const value: number = "";\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          pushDiagnostics(target, targetUri, [
            { severity: 1, message: 'Missing range' },
          ]);
        }
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'server returned only unusable diagnostics',
      );
    });

    it('drops a pushed report when the document closes after a read failure', async () => {
      const [targetPath, targetUri] = addFile(
        'closing.ts',
        'const value: number = "";\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          pushDiagnostics(target, targetUri, [
            { range, severity: 1, message: 'Closing error' },
          ]);
        }
      });
      const targetHandle = serverOn('tsls', ['typescript'], target);
      withServers([['tsls', targetHandle]]);

      await expect(run(service.diagnostics(targetUri))).resolves.toHaveLength(
        1,
      );
      fs.rmSync(targetPath);
      await expect(run(service.diagnostics(targetUri))).rejects.toThrow();
      expect(targetHandle.pushedDiagnostics?.has(targetUri)).toBe(false);
    });

    it('does not serve a pushed report for a server without open/close support', async () => {
      const [targetPath, targetUri] = addFile(
        'unmanaged.ts',
        'const value: number = "";\n',
      );
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const targetHandle = serverOn('tsls', ['typescript'], target);
      targetHandle.textDocumentSync = { change: 1 };
      withServers([['tsls', targetHandle]]);

      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'does not support pull diagnostics',
      );
      pushDiagnostics(target, targetUri, [
        { range, severity: 1, message: 'Unmanaged error' },
      ]);
      fs.writeFileSync(targetPath, 'export const value: number = 1;\n');
      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'does not support pull diagnostics',
      );
      expect(targetHandle.pushedDiagnostics?.has(targetUri)).toBe(false);
    });

    it('drops a pushed report before the no-open/close return', async () => {
      const [targetPath, targetUri] = addFile('unmanaged.py', 'x = 1\n');
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const targetHandle = serverOn('tsls', ['typescript'], target);
      targetHandle.textDocumentSync = { change: 1 };
      withServers([['tsls', targetHandle]]);

      await expect(run(service.diagnostics(targetUri))).rejects.toThrow();
      pushDiagnostics(target, targetUri, [
        { range, severity: 1, message: 'Stale unmanaged error' },
      ]);
      fs.writeFileSync(targetPath, 'x = 2\n');
      (
        service as unknown as {
          synchronizeDocument(
            name: string,
            handle: LspServerHandle,
            uri: string,
          ): unknown;
        }
      ).synchronizeDocument('tsls', targetHandle, targetUri);

      expect(targetHandle.pushedDiagnostics?.has(targetUri)).toBe(false);
      await expect(run(service.diagnostics(targetUri))).rejects.toThrow();
    });

    it('does not trust a push that lands after the no-open/close return', async () => {
      const [, targetUri] = addFile('untrusted.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockImplementation(async (method: string) => {
        if (method !== 'textDocument/diagnostic') {
          return [];
        }
        pushDiagnostics(target, targetUri, [
          { range, severity: 1, message: 'Late unmanaged error' },
        ]);
        throw new LspJsonRpcError(
          'Unhandled method textDocument/diagnostic',
          -32601,
        );
      });
      const targetHandle = serverOn('tsls', ['typescript'], target);
      targetHandle.textDocumentSync = { change: 1 };
      withServers([['tsls', targetHandle]]);

      await expect(run(service.diagnostics(targetUri))).rejects.toThrow();
      expect(targetHandle.pushedDiagnostics?.has(targetUri)).toBe(false);
    });

    it('ignores a malformed publishDiagnostics notification', async () => {
      const [, targetUri] = addFile('malformed.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const targetHandle = serverOn('tsls', ['typescript'], target);
      withServers([['tsls', targetHandle]]);

      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'does not support pull diagnostics',
      );
      expect(() =>
        pushDiagnostics(target, targetUri, null as unknown as unknown[]),
      ).not.toThrow();
      expect(targetHandle.pushedDiagnostics?.has(targetUri)).toBe(false);
    });

    it('bounds the pushed diagnostics cache', async () => {
      const [, trackedUri] = addFile('bounded.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockResolvedValue({ kind: 'full', items: [] });
      const targetHandle = serverOn('tsls', ['typescript'], target);
      withServers([['tsls', targetHandle]]);

      await run(service.diagnostics(trackedUri));
      for (
        let index = 0;
        index <= DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES;
        index++
      ) {
        pushDiagnostics(
          target,
          pathToFileURL(path.join(directory, `pushed-${index}.ts`)).toString(),
          [],
        );
      }

      expect(targetHandle.pushedDiagnostics?.size).toBe(
        DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES,
      );
      expect(
        targetHandle.pushedDiagnostics?.has(
          pathToFileURL(path.join(directory, 'pushed-0.ts')).toString(),
        ),
      ).toBe(false);
    });

    it('keeps an opened document report when untracked pushes fill the cache', async () => {
      const [, trackedUri] = addFile('tracked.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = target.send.getMockImplementation()!;
      target.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === trackedUri
        ) {
          pushDiagnostics(target, trackedUri, [
            { range, severity: 1, message: 'Tracked error' },
          ]);
        }
      });
      const targetHandle = serverOn('tsls', ['typescript'], target);
      withServers([['tsls', targetHandle]]);

      await expect(run(service.diagnostics(trackedUri))).resolves.toHaveLength(
        1,
      );
      for (
        let index = 0;
        index <= DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES;
        index++
      ) {
        pushDiagnostics(
          target,
          pathToFileURL(
            path.join(directory, `untracked-${index}.ts`),
          ).toString(),
          [],
        );
      }

      expect(targetHandle.pushedDiagnostics?.size).toBe(
        DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES,
      );
      await expect(run(service.diagnostics(trackedUri))).resolves.toHaveLength(
        1,
      );
    });

    it('reads a cached report from an irrelevant server only for an opened document', async () => {
      const [, pyUri] = addFile('cached.py', 'x = 1\n');
      const target = createConnection();
      target.request.mockImplementation(async (method: string) => {
        if (method === 'textDocument/hover') {
          return [];
        }
        throw new LspJsonRpcError(
          'Unhandled method textDocument/diagnostic',
          -32601,
        );
      });
      withServers([['tsls', serverOn('tsls', ['typescript'], target)]]);

      await run(service.hover({ uri: pyUri, range }));
      pushDiagnostics(target, pyUri, [
        { range, severity: 1, message: 'Cached from irrelevant server' },
      ]);

      const diagnostics = await run(service.diagnostics(pyUri));
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.message).toBe('Cached from irrelevant server');
    });

    it('does not wait for a pushed report from a server that cannot own the file', async () => {
      const [pyPath] = addFile('main.py', 'x = 1\n');
      const tsls = createConnection();
      tsls.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const pyright = createConnection();
      mockDiagnosticsResponses(pyright);
      withServers([
        ['tsls', serverOn('tsls', ['typescript'], tsls)],
        ['pyright', serverOn('pyright', ['python'], pyright)],
      ]);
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

      const result = await execute(lspTool(), {
        operation: 'diagnostics',
        filePath: pyPath,
      });

      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/^No diagnostics found/);
      expect(wait).not.toHaveBeenCalled();
    });

    it.each([
      { changed: 'connection', description: 'connection changes' },
      { changed: 'status', description: 'status changes' },
      { changed: 'removed', description: 'is removed' },
    ] as const)(
      'rejects when the server $description during the push wait',
      async ({ changed }) => {
        const [, targetUri] = addFile('changing.ts', 'const x = 1;\n');
        const target = createConnection();
        target.request.mockRejectedValue(
          new LspJsonRpcError(
            'Unhandled method textDocument/diagnostic',
            -32601,
          ),
        );
        const targetHandle = serverOn('tsls', ['typescript'], target);
        withServers([['tsls', targetHandle]]);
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
          if (changed === 'connection') {
            targetHandle.connection = replacement;
          } else if (changed === 'status') {
            targetHandle.status = 'FAILED';
          } else {
            withServers([]);
          }
          return { diagnostics: [] };
        });

        await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
          'server connection is no longer active while waiting for pushed diagnostics',
        );
      },
    );

    it('reports an inactive connection before an unsupported pull', async () => {
      const [, targetUri] = addFile('swapped.ts', 'const x = 1;\n');
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const targetHandle = serverOn('tsls', ['typescript'], target);
      withServers([['tsls', targetHandle]]);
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

      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'server connection is no longer active while waiting for pushed diagnostics',
      );
    });

    it('evicts the oldest opened document when tracked pushes fill the cache', async () => {
      const target = createConnection();
      target.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const targetHandle = serverOn('tsls', ['typescript'], target);
      withServers([['tsls', targetHandle]]);
      await run(service.hover({ uri, range }));
      const opened = (
        service as unknown as {
          openedDocuments: Map<string, Map<string, unknown>>;
        }
      ).openedDocuments;
      let openedForServer = opened.get('tsls');
      if (!openedForServer) {
        openedForServer = new Map<string, unknown>();
        opened.set('tsls', openedForServer);
      }
      const pushedUris = Array.from(
        { length: DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES + 1 },
        (_, index) =>
          pathToFileURL(path.join(directory, `opened-${index}.ts`)).toString(),
      );
      for (const pushedUri of pushedUris) {
        openedForServer.set(pushedUri, { text: 'x', version: 1 });
        pushDiagnostics(target, pushedUri, []);
      }

      expect(targetHandle.pushedDiagnostics?.size).toBe(
        DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES,
      );
      expect(targetHandle.pushedDiagnostics?.has(pushedUris[0]!)).toBe(false);
      expect(
        targetHandle.pushedDiagnostics?.has(
          pushedUris[DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES - 1]!,
        ),
      ).toBe(true);
      expect(
        targetHandle.pushedDiagnostics?.has(
          pushedUris[DEFAULT_LSP_PUSH_DIAGNOSTICS_MAX_ENTRIES]!,
        ),
      ).toBe(true);
    });

    it('ignores a late old-connection push when the handle switched connections', async () => {
      const [, targetUri] = addFile('switched.ts', 'const x = 1;\n');
      const oldConnection = createConnection();
      oldConnection.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const targetHandle = serverOn('tsls', ['typescript'], oldConnection);
      withServers([['tsls', targetHandle]]);
      await run(service.hover({ uri: targetUri, range }));

      const replacement = createConnection();
      replacement.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      targetHandle.connection = replacement;
      pushDiagnostics(oldConnection, targetUri, [
        { range, severity: 1, message: 'Late old connection error' },
      ]);
      expect(targetHandle.pushedDiagnostics?.has(targetUri)).toBe(false);

      await run(service.hover({ uri: targetUri, range }));
      pushDiagnostics(replacement, targetUri, [
        { range, severity: 1, message: 'New connection error' },
      ]);
      pushDiagnostics(oldConnection, targetUri, [
        { range, severity: 1, message: 'Stale after switch' },
      ]);
      const cached = targetHandle.pushedDiagnostics?.get(targetUri);
      expect(cached?.diagnostics).toMatchObject([
        { range, severity: 1, message: 'New connection error' },
      ]);
    });

    it('ignores an old connection handler frame after the tracking map moved on', async () => {
      const [, targetUri] = addFile('reverted.ts', 'const x = 1;\n');
      const oldConnection = createConnection();
      oldConnection.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const targetHandle = serverOn('tsls', ['typescript'], oldConnection);
      withServers([['tsls', targetHandle]]);
      await run(service.hover({ uri: targetUri, range }));

      const replacement = createConnection();
      replacement.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      targetHandle.connection = replacement;
      await run(service.hover({ uri: targetUri, range }));
      pushDiagnostics(replacement, targetUri, [
        { range, severity: 1, message: 'New connection error' },
      ]);
      targetHandle.connection = oldConnection;
      pushDiagnostics(oldConnection, targetUri, [
        { range, severity: 1, message: 'Stale old frame' },
      ]);
      const cached = targetHandle.pushedDiagnostics?.get(targetUri);
      expect(cached?.diagnostics).toMatchObject([
        { range, severity: 1, message: 'New connection error' },
      ]);
    });

    it('discards a cached pushed report when the connection is swapped', async () => {
      const [, targetUri] = addFile('swap-cache.ts', 'const x = 1;\n');
      const oldConnection = createConnection();
      oldConnection.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      const send = oldConnection.send.getMockImplementation()!;
      oldConnection.send.mockImplementation((message) => {
        send(message);
        if (
          message.method === 'textDocument/didOpen' &&
          docUri(message) === targetUri
        ) {
          pushDiagnostics(oldConnection, targetUri, [
            { range, severity: 1, message: 'Old connection report' },
          ]);
        }
      });
      const targetHandle = serverOn('tsls', ['typescript'], oldConnection);
      withServers([['tsls', targetHandle]]);
      await expect(run(service.diagnostics(targetUri))).resolves.toHaveLength(
        1,
      );

      const replacement = createConnection();
      replacement.request.mockRejectedValue(
        new LspJsonRpcError('Unhandled method textDocument/diagnostic', -32601),
      );
      targetHandle.connection = replacement;
      await expect(run(service.diagnostics(targetUri))).rejects.toThrow(
        'does not support pull diagnostics',
      );
      expect(targetHandle.pushedDiagnostics?.has(targetUri)).toBe(false);
    });

    it('shares one 2 second wait budget across silent servers', async () => {
      const [, targetUri] = addFile('shared-budget.ts', 'const x = 1;\n');
      const first = createConnection();
      const second = createConnection();
      for (const target of [first, second]) {
        target.request.mockImplementation(async (method: string) => {
          if (method === 'textDocument/diagnostic') {
            throw new LspJsonRpcError(
              'Unhandled method textDocument/diagnostic',
              -32601,
            );
          }
          return method === 'textDocument/hover' ? { contents: '' } : [];
        });
      }
      withServers([
        ['first', serverOn('first', ['typescript'], first)],
        ['second', serverOn('second', ['typescript'], second)],
      ]);
      await run(service.hover({ uri: targetUri, range }));

      const outcome = settlePromise(service.diagnostics(targetUri));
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

    it('keeps a late push for one server when another stays silent', async () => {
      const [, targetUri] = addFile('late-shared.ts', 'const x = 1;\n');
      const silent = createConnection();
      const late = createConnection();
      for (const target of [silent, late]) {
        target.request.mockImplementation(async (method: string) => {
          if (method === 'textDocument/diagnostic') {
            throw new LspJsonRpcError(
              'Unhandled method textDocument/diagnostic',
              -32601,
            );
          }
          return method === 'textDocument/hover' ? { contents: '' } : [];
        });
      }
      withServers([
        ['silent', serverOn('silent', ['typescript'], silent)],
        ['late', serverOn('late', ['typescript'], late)],
      ]);
      await run(service.hover({ uri: targetUri, range }));

      const outcome = settlePromise(service.diagnostics(targetUri));
      await vi.advanceTimersByTimeAsync(1_500);
      pushDiagnostics(late, targetUri, [
        { range, severity: 1, message: 'Late second server error' },
      ]);
      await vi.advanceTimersByTimeAsync(500);
      const result = await outcome;
      expect('value' in result).toBe(true);
      if ('value' in result) {
        expect(result.value).toHaveLength(1);
        expect(result.value[0]?.message).toBe('Late second server error');
      }
    });
  });
});
