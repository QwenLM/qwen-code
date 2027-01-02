/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LspJsonRpcError } from './LspConnectionFactory.js';
import { NativeLspService } from './native-lsp-service.js';
import type { LspServerManager } from './lsp-server-manager.js';
import type { Config } from '../config/config.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { IdeContextStore } from '../ide/ideContext.js';
import type { JsonRpcMessage, LspServerHandle } from './types.js';

export const testRange = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 3 },
};

export function createConnection() {
  let text = '';
  const events: string[] = [];
  const requests: Array<{ method: string; params: unknown }> = [];
  return {
    events,
    requests,
    listen: vi.fn(),
    onNotification: vi.fn(),
    onRequest: vi.fn(),
    initialize: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    end: vi.fn(),
    send: vi.fn((message: JsonRpcMessage) => {
      events.push(message.method!);
      const params = message.params as {
        textDocument: { text?: string };
        contentChanges?: Array<{ text: string }>;
      };
      if (message.method === 'textDocument/didOpen') {
        text = params.textDocument.text!;
      } else if (message.method === 'textDocument/didChange') {
        text = params.contentChanges![0]!.text;
      }
    }),
    request: vi.fn(
      async (method: string, params: unknown): Promise<unknown> => {
        events.push(method);
        requests.push({ method, params });
        if (method === 'textDocument/prepareCallHierarchy') {
          return [
            {
              name: 'fn',
              kind: 12,
              uri: (params as { textDocument: { uri: string } }).textDocument
                .uri,
              range: testRange,
              selectionRange: testRange,
            },
          ];
        }
        // Diagnostics pulls answer a well-formed empty report by default: a
        // bare `[]` is an unusable report shape the service must reject, not
        // the clean answer most tests in this file want as their baseline.
        if (method === 'textDocument/diagnostic') {
          return { kind: 'full', items: [] };
        }
        if (method === 'workspace/diagnostic') {
          return { items: [] };
        }
        return method === 'textDocument/hover' ? { contents: text } : [];
      },
    ),
  };
}

export type LspTestConnection = ReturnType<typeof createConnection>;

export function pushDiagnostics(
  target: LspTestConnection,
  uri: string,
  diagnostics: unknown[],
  version?: number,
) {
  const handler = target.onNotification.mock.calls.at(-1)?.[0] as
    | ((notification: JsonRpcMessage) => void)
    | undefined;
  handler?.({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: {
      uri,
      diagnostics,
      ...(version === undefined ? {} : { version }),
    },
  });
}

export function settlePromise<T>(
  promise: Promise<T>,
): Promise<{ value: T } | { error: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

export interface LspTestEnvironment {
  directory: string;
  file: string;
  uri: string;
  service: NativeLspService;
  connection: LspTestConnection;
  handle: LspServerHandle;
  manager: LspServerManager;
}

export function createLspTestEnvironment(
  prefix = 'lsp-document-sync-',
): LspTestEnvironment {
  vi.useFakeTimers();
  vi.clearAllMocks();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const file = path.join(directory, 'main.ts');
  const uri = pathToFileURL(file).toString();
  fs.writeFileSync(file, 'old');
  const service = new NativeLspService(
    {
      getProjectRoot: () => directory,
      isTrustedFolder: () => true,
      isExplicitlyTrustedFolder: () => true,
    } as unknown as Config,
    {
      getDirectories: () => [directory],
      isPathWithinWorkspace: (candidate: string) =>
        candidate === directory || candidate.startsWith(directory + path.sep),
    } as unknown as WorkspaceContext,
    new EventEmitter(),
    { shouldIgnoreFile: () => false } as unknown as FileDiscoveryService,
    {} as IdeContextStore,
  );
  const manager = (service as unknown as { serverManager: LspServerManager })
    .serverManager;
  const connection = createConnection();
  const handle: LspServerHandle = {
    config: {
      name: 'test',
      languages: ['typescript'],
      transport: 'stdio',
      rootUri: pathToFileURL(directory).toString(),
    },
    status: 'READY',
    connection,
    textDocumentSync: 1,
  };
  (service as unknown as { serverManager: unknown }).serverManager = {
    getHandles: () => new Map([['test', handle]]),
    warmupTypescriptServer: vi.fn(),
    isTypescriptServer: () => false,
  };
  return { directory, file, uri, service, connection, handle, manager };
}

export function destroyLspTestEnvironment(directory: string): void {
  vi.useRealTimers();
  fs.rmSync(directory, { recursive: true, force: true });
}

/** Swap in an explicit server map so a test can drive multiple servers. */
export function installServerMap(
  service: NativeLspService,
  servers: Array<[string, LspServerHandle]>,
): void {
  (service as unknown as { serverManager: unknown }).serverManager = {
    getHandles: () => new Map(servers),
    warmupTypescriptServer: vi.fn(),
    isTypescriptServer: () => false,
  };
}

/**
 * Answer every diagnostics pull on the connection with a report carrying the
 * given items (wrapped in a file entry for a workspace pull).
 */
export function mockDiagnosticsResponses(
  target: LspTestConnection,
  uri: string,
  items: unknown[] = [],
): void {
  target.request.mockImplementation(async (method: string) =>
    method === 'workspace/diagnostic'
      ? { items: items.length ? [{ uri, kind: 'full', items }] : [] }
      : { kind: 'full', items },
  );
}

/** A READY server named `name`, serving `languages`, on connection `target`. */
export function createServerOn(
  base: LspServerHandle,
  name: string,
  languages: string[],
  target: LspTestConnection,
  extra?: Partial<LspServerHandle['config']>,
): LspServerHandle {
  return {
    ...base,
    config: { ...base.config, name, languages, ...extra },
    connection: target,
  };
}

/** A connection that refuses every request with JSON-RPC error `code`. */
export function createRefusingConnection(
  code: number,
  method = 'textDocument/diagnostic',
): LspTestConnection {
  const target = createConnection();
  target.request.mockRejectedValue(
    new LspJsonRpcError(`Unhandled method ${method}`, code),
  );
  return target;
}
