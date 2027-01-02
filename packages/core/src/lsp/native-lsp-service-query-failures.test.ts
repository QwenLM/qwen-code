/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { IdeContextStore } from '../ide/ideContext.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { LspTool, type LspToolParams } from '../tools/lsp.js';
import { ToolErrorType } from '../tools/tool-error.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  LspJsonRpcError,
  LspRequestTimeoutError,
} from './LspConnectionFactory.js';
import { LspServerManager } from './lsp-server-manager.js';
import { NativeLspClient } from './NativeLspClient.js';
import { NativeLspService } from './native-lsp-service.js';
import type { LspConnectionInterface, LspServerHandle } from './types.js';

const logger = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }));
vi.mock('../utils/debugLogger.js', () => ({ createDebugLogger: () => logger }));

const range = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 2 },
};

describe('NativeLspService query failures', () => {
  let directory: string;
  let file: string;
  let uri: string;
  let service: NativeLspService;
  const handles = new Map<string, LspServerHandle>();

  beforeEach(() => {
    logger.warn.mockClear();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-query-'));
    file = path.join(directory, 'main.ts');
    uri = pathToFileURL(file).toString();
    fs.writeFileSync(file, 'fn()');
    service = new NativeLspService(
      { getProjectRoot: () => directory } as Config,
      {} as WorkspaceContext,
      new EventEmitter(),
      {} as FileDiscoveryService,
      {} as IdeContextStore,
    );
    vi.spyOn(LspServerManager.prototype, 'getHandles').mockReturnValue(handles);
    vi.spyOn(
      LspServerManager.prototype,
      'warmupTypescriptServer',
    ).mockResolvedValue(undefined);
  });

  afterEach(() => {
    handles.clear();
    vi.restoreAllMocks();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function server(name: string) {
    const request = vi.fn<LspConnectionInterface['request']>();
    handles.set(name, {
      config: {
        name,
        command: 'typescript-language-server',
        languages: ['typescript'],
        transport: 'stdio',
        rootUri: pathToFileURL(directory).toString(),
      },
      status: 'READY',
      textDocumentSync: 0,
      connection: {
        listen: vi.fn(),
        send: vi.fn(),
        onNotification: vi.fn(),
        onRequest: vi.fn(),
        initialize: vi.fn(),
        shutdown: vi.fn(),
        end: vi.fn(),
        request,
      },
    });
    return request;
  }

  function runTool(params: LspToolParams) {
    const tool = new LspTool({
      getProjectRoot: () => directory,
      isLspEnabled: () => true,
      getLspClient: () => new NativeLspClient(service),
    } as unknown as Config);
    return tool.build(params).execute(new AbortController().signal);
  }

  const queries = [
    { method: 'workspace/symbol', run: () => service.workspaceSymbols('fn') },
    {
      method: 'textDocument/documentSymbol',
      run: () => service.documentSymbols(uri),
    },
    {
      method: 'textDocument/definition',
      run: () => service.definitions({ uri, range }),
    },
    {
      method: 'textDocument/implementation',
      run: () => service.implementations({ uri, range }),
    },
  ];

  it.each(queries)(
    'reports every failed $method server',
    async ({ run, method }) => {
      server('first').mockRejectedValue(new Error('LSP connection closed'));
      const timeout = new LspRequestTimeoutError(method);
      timeout.message = 'Request took too long';
      server('second').mockRejectedValue(timeout);
      await expect(run()).rejects.toThrow(
        /\(first: connection closed; second: request timeout\)/,
      );
    },
  );

  it('requires a typed timeout for the queried method', async () => {
    server('plain').mockRejectedValue(
      new Error('LSP request timeout: workspace/symbol'),
    );
    server('other').mockRejectedValue(new LspRequestTimeoutError('initialize'));
    await expect(service.workspaceSymbols('fn')).rejects.toThrow(
      /\(plain: request failed; other: request failed\)/,
    );
  });

  it.each(queries)(
    'keeps an empty $method answer alongside failures',
    async ({ run }) => {
      server('first').mockRejectedValue(new Error('gone'));
      server('second').mockResolvedValue(null);
      server('third').mockRejectedValue(new Error('gone'));
      await expect(run()).resolves.toEqual([]);
    },
  );

  it.each(queries)(
    'distinguishes a disposed $method connection from a null reply',
    async ({ run }) => {
      server('silent').mockResolvedValue(undefined);
      await expect(run()).rejects.toThrow(/silent: no response/);
      server('offline').mockRejectedValue(new Error('LSP connection closed'));
      await expect(run()).rejects.toThrow(
        /silent: no response.*offline: .*closed/,
      );
      server('empty').mockResolvedValue(null);
      await expect(run()).resolves.toEqual([]);
    },
  );

  it.each(queries)(
    'ignores unsupported $method servers without hiding a failure',
    async ({ run, method }) => {
      server('unsupported').mockRejectedValue(
        new LspJsonRpcError('Method not found', -32601),
      );
      await expect(run()).resolves.toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(
        `LSP ${method}: unsupported does not implement this method`,
      );
      server('offline').mockRejectedValue(new Error('LSP connection closed'));
      await expect(run()).rejects.toThrow(/\(offline: connection closed\)/);
      server('empty').mockResolvedValue([]);
      await expect(run()).resolves.toEqual([]);
    },
  );

  it.each([
    new LspJsonRpcError('Invalid request', -32600),
    new LspJsonRpcError('Invalid params', -32602),
    Object.assign(new Error('Method not found'), { code: -32601 }),
  ])('requires a typed method-not-found refusal for %s', async (error) => {
    server('one').mockRejectedValue(error);
    await expect(service.documentSymbols(uri)).rejects.toThrow(
      /All textDocument\/documentSymbol requests failed/,
    );
    expect(logger.warn).not.toHaveBeenCalledWith(
      'LSP textDocument/documentSymbol: one does not implement this method',
    );
  });

  it('logs a missing response without request data or an assumed cause', async () => {
    server('silent').mockResolvedValue(undefined);
    await expect(service.documentSymbols(uri)).rejects.toThrow(
      /silent: no response/,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'LSP textDocument/documentSymbol: silent returned no response',
    );
  });

  it('retains workspace hits if a later server fails', async () => {
    server('first').mockResolvedValue([
      { name: 'fn', kind: 12, location: { uri, range } },
    ]);
    server('unsupported').mockRejectedValue(
      new LspJsonRpcError('Method not found', -32601),
    );
    server('second').mockRejectedValue(new Error('gone'));
    await expect(service.workspaceSymbols('fn')).resolves.toMatchObject([
      { name: 'fn', serverName: 'first' },
    ]);
  });

  it('counts only the final workspace response after a No Project retry', async () => {
    const request = server('ts')
      .mockResolvedValueOnce({ message: 'No Project' })
      .mockRejectedValueOnce(new Error('LSP connection closed'));
    await expect(service.workspaceSymbols('fn')).rejects.toThrow(
      /ts: .*closed/,
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    { first: [], retry: new Error('LSP connection closed') },
    { first: null, retry: new Error('LSP connection closed') },
    {
      first: undefined,
      retry: new LspJsonRpcError('Method not found', -32601),
    },
  ])(
    'keeps the first reply ($first) when a didOpen retry fails',
    async ({ first, retry }) => {
      vi.useFakeTimers();
      try {
        const request = server('other')
          .mockResolvedValueOnce(first)
          .mockRejectedValueOnce(retry);
        const handle = handles.get('other')!;
        handle.config.command = 'other';
        handle.textDocumentSync = 1;
        const result = expect(service.documentSymbols(uri));
        await Promise.all([
          first === undefined
            ? result.rejects.toThrow(/other: no response/)
            : result.resolves.toEqual([]),
          vi.runAllTimersAsync(),
        ]);
        expect(request).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  function disconnectDuringWarmup() {
    const request = server('lost');
    vi.mocked(
      LspServerManager.prototype.warmupTypescriptServer,
    ).mockImplementationOnce(async (handle) => {
      handle.connection = undefined;
      handle.status = 'NOT_STARTED';
    });
    return request;
  }

  it.each(queries)(
    'reports a ready server lost before $method dispatch',
    async ({ run }) => {
      const lost = disconnectDuringWarmup();
      await expect(run()).rejects.toThrow(/\(lost: connection closed\)/);
      expect(lost).not.toHaveBeenCalled();
    },
  );

  it('includes a lost server alongside a dispatched failure', async () => {
    const lost = disconnectDuringWarmup();
    server('asked').mockRejectedValue(
      new LspJsonRpcError('bad request', -32603),
    );
    await expect(service.documentSymbols(uri)).rejects.toThrow(
      /\(lost: connection closed.*asked: JSON-RPC -32603\)/,
    );
    expect(lost).not.toHaveBeenCalled();
  });

  it('keeps a peer answer when a ready server disconnects', async () => {
    const lost = disconnectDuringWarmup();
    const peer = server('peer').mockResolvedValue(null);
    await expect(service.workspaceSymbols('fn')).resolves.toEqual([]);
    expect(peer).toHaveBeenCalledOnce();
    expect(lost).not.toHaveBeenCalled();
  });

  it('does not count a failed sync as a request', async () => {
    const request = server('ts');
    handles.get('ts')!.textDocumentSync = 1;
    fs.unlinkSync(file);
    await expect(service.documentSymbols(uri)).resolves.toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('does not let a skipped server hide a sibling RPC failure', async () => {
    const skipped = server('skipped');
    handles.get('skipped')!.textDocumentSync = 1;
    fs.unlinkSync(file);
    server('asked').mockRejectedValue(new Error('LSP connection closed'));
    await expect(service.documentSymbols(uri)).rejects.toThrow(
      /\(asked: connection closed\)/,
    );
    expect(skipped).not.toHaveBeenCalled();
  });

  it('does not treat a second No Project reply as an empty answer', async () => {
    const request = server('ts').mockResolvedValue({ message: 'No Project' });
    await expect(service.workspaceSymbols('fn')).rejects.toThrow(
      /ts: No Project/,
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('preserves an empty retry response alongside a rejected peer', async () => {
    const request = server('ts')
      .mockResolvedValueOnce({ message: 'No Project' })
      .mockResolvedValueOnce([]);
    server('other').mockRejectedValue(new Error('LSP connection closed'));
    await expect(service.workspaceSymbols('fn')).resolves.toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'returns no calls and no tool error for unsupported %s',
    async (method) => {
      server('clangd')
        .mockResolvedValueOnce([
          { name: 'fn', kind: 12, uri, range, selectionRange: range },
        ])
        .mockRejectedValue(new LspJsonRpcError('Method not found', -32601));
      const [item] = await service.prepareCallHierarchy({ uri, range });
      await expect(service[method](item!)).resolves.toEqual([]);
      const result = await runTool({
        operation: method,
        callHierarchyItem: item!,
      });
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toMatch(/No (incoming|outgoing) calls found/);
    },
  );

  it.each(['incomingCalls', 'outgoingCalls'] as const)(
    'surfaces a failed %s RPC but preserves stale item errors',
    async (method) => {
      const request = server('ts').mockResolvedValueOnce([
        { name: 'fn', kind: 12, uri, range, selectionRange: range },
      ]);
      const [item] = await service.prepareCallHierarchy({ uri, range });
      const params = { operation: method, callHierarchyItem: item! };
      request.mockResolvedValueOnce(null);
      const empty = await runTool(params);
      expect(empty.error).toBeUndefined();
      expect(empty.llmContent).not.toContain('failed');
      request.mockResolvedValueOnce(undefined);
      expect((await runTool(params)).error?.type).toBe(
        ToolErrorType.EXECUTION_FAILED,
      );
      request.mockRejectedValue(new Error('LSP connection closed'));
      await expect(service[method](item!)).rejects.toThrow(/ts: .*closed/);
      expect((await runTool(params)).error?.type).toBe(
        ToolErrorType.EXECUTION_FAILED,
      );
      fs.writeFileSync(file, 'other()');
      const stale = await runTool(params);
      expect(stale.llmContent).toMatch(/prepare call hierarchy again/);
      expect(stale.error).toBeUndefined();
      expect(request).toHaveBeenCalledTimes(5);
    },
  );

  it.each([
    'goToDefinition',
    'goToImplementation',
    'workspaceSymbol',
    'documentSymbol',
  ] as const)(
    'marks only all-failed queries as execution errors for %s',
    async (operation) => {
      const params =
        operation === 'workspaceSymbol'
          ? { operation, query: 'fn' }
          : { operation, filePath: file, line: 1, character: 1 };
      const unavailable = await runTool(params);
      expect(unavailable.llmContent).toContain('No LSP servers');
      expect(unavailable.error).toBeUndefined();
      server('one').mockRejectedValue(new Error('gone'));
      const failed = await runTool(params);
      expect(failed.llmContent).toContain('(one: request failed)');
      expect(failed.error).toEqual({
        message: failed.llmContent,
        type: ToolErrorType.EXECUTION_FAILED,
      });
      server('two').mockResolvedValue([]);
      const empty = await runTool(params);
      expect(empty.error).toBeUndefined();
      expect(empty.llmContent).not.toContain('failed');
    },
  );

  it('shows a bounded failure to the model without echoing server payloads', async () => {
    server('ts').mockRejectedValue(
      new LspJsonRpcError('private source'.repeat(2000), -32603),
    );
    server('large'.repeat(400)).mockRejectedValue(new Error('private source'));
    const result = await runTool({
      operation: 'documentSymbol',
      filePath: file,
    });
    const failure = /^LSP document symbols failed: .*ts: .*-32603/;
    expect(result.llmContent).toMatch(failure);
    expect(result.llmContent).not.toContain('private source');
    expect(String(result.llmContent).length).toBeLessThan(1100);
    expect(result.returnDisplay).toBe(result.llmContent);
    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(result.error?.message).toMatch(failure);
    expect(result.error?.message).not.toContain('private source');
    expect(result.error?.message.length).toBeLessThan(1100);
  });
});
