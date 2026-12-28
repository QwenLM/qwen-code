/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as dns from 'node:dns';
import * as fs from 'node:fs';
import { isSubpath } from '../utils/paths.js';
import { detectIde, type IdeInfo } from '../ide/detect-ide.js';
import { ideContextStore } from './ideContext.js';
import { Storage } from '../config/storage.js';
import {
  IdeContextNotificationSchema,
  IdeDiffAcceptedNotificationSchema,
  IdeDiffClosedNotificationSchema,
  IdeDiffRejectedNotificationSchema,
  IdeDiffResolvedNotificationSchema,
} from './types.js';
import { getIdeProcessInfo } from './process-utils.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import * as path from 'node:path';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { IDE_REQUEST_TIMEOUT_MS } from './constants.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { loadUndici } from '../utils/runtimeFetchOptions.js';

const debugLogger = createDebugLogger('IDE');

export type DiffUpdateResult =
  | {
      status: 'accepted';
      content?: string;
    }
  | {
      status: 'rejected';
      content: undefined;
    };

export type IDEConnectionState = {
  status: IDEConnectionStatus;
  details?: string; // User-facing
};

export enum IDEConnectionStatus {
  Connected = 'connected',
  Disconnected = 'disconnected',
  Connecting = 'connecting',
}

type ConnectionConfig = {
  port?: string;
  authToken?: string;
};

type IdeConnectionConfig = ConnectionConfig & {
  workspacePath?: string;
  ideInfo?: IdeInfo;
  ppid?: number;
};

type ParsedConnectionLockFile = {
  file: string;
  fullPath: string;
  mtimeMs: number;
  parsed: IdeConnectionConfig;
};

interface DiffIdentity {
  diffRequestId?: string;
  connection: symbol;
}

function getRealPath(path: string): string {
  try {
    return fs.realpathSync(path);
  } catch (_e) {
    return path;
  }
}

export interface IdeClientOptions {
  sandboxed?: boolean;
}

/**
 * Manages the connection to and interaction with the IDE server.
 */
export class IdeClient {
  private static instancePromise: Promise<IdeClient> | null = null;
  private client: Client | undefined = undefined;
  private sandboxed = false;
  private state: IDEConnectionState = {
    status: IDEConnectionStatus.Disconnected,
    details:
      'IDE integration is currently disabled. To enable it, run /ide enable.',
  };
  private currentIde: IdeInfo | undefined;
  private ideProcessInfo: { pid: number; command: string } | undefined;
  private connectionConfig: IdeConnectionConfig | undefined;
  private workspaceRejectedPorts = new Set<string>();
  private authToken: string | undefined;
  private diffConnection = Symbol();
  private diffResponses = new Map<
    string,
    DiffIdentity & {
      close: () => Promise<void>;
      resolve: (result: DiffUpdateResult) => void;
      reject: (error: Error) => void;
    }
  >();
  private readonly pendingDiffCloses = new Map<Promise<void>, Client>();
  private abandonedDiffPaths = new Map<string, DiffIdentity>();
  private statusListeners = new Set<(state: IDEConnectionState) => void>();
  private trustChangeListeners = new Set<(isTrusted: boolean) => void>();
  private availableTools: string[] = [];
  private diffRequestIdsSupported = false;
  /**
   * A mutex to ensure that only one diff view is open in the IDE at a time.
   * This prevents race conditions and UI issues in IDEs like VSCode that
   * can't handle multiple diff views being opened simultaneously.
   */
  private diffMutex = Promise.resolve();

  private constructor() {}

  static getInstance(options?: IdeClientOptions): Promise<IdeClient> {
    if (!IdeClient.instancePromise) {
      IdeClient.instancePromise = (async () => {
        const client = new IdeClient();
        client.sandboxed = options?.sandboxed === true;
        // The process walk spawns `ps` per ancestor. Only VS Code terminals
        // need it (detectIde), so skip it elsewhere and under executionSandbox.
        if (!client.sandboxed && process.env['TERM_PROGRAM'] === 'vscode') {
          client.ideProcessInfo = await getIdeProcessInfo();
        }
        client.connectionConfig = await client.getConnectionConfigFromFile();
        client.currentIde = detectIde(
          client.ideProcessInfo ?? { pid: 0, command: '' },
          client.connectionConfig?.ideInfo,
        );
        return client;
      })();
    }
    if (options?.sandboxed === true) {
      return IdeClient.instancePromise.then((client) => {
        client.enableSandboxMode();
        return client;
      });
    }
    return IdeClient.instancePromise;
  }

  private enableSandboxMode(): void {
    this.sandboxed = true;
    const currentContext = ideContextStore.get();
    if (currentContext?.workspaceState?.isTrusted !== undefined) {
      ideContextStore.set({
        ...currentContext,
        workspaceState: {
          ...currentContext.workspaceState,
          isTrusted: undefined,
        },
      });
    }
  }

  addStatusChangeListener(listener: (state: IDEConnectionState) => void) {
    this.statusListeners.add(listener);
  }

  removeStatusChangeListener(listener: (state: IDEConnectionState) => void) {
    this.statusListeners.delete(listener);
  }

  addTrustChangeListener(listener: (isTrusted: boolean) => void) {
    this.trustChangeListeners.add(listener);
  }

  removeTrustChangeListener(listener: (isTrusted: boolean) => void) {
    this.trustChangeListeners.delete(listener);
  }

  async connect(): Promise<void> {
    if (!this.currentIde) {
      this.setState(
        IDEConnectionStatus.Disconnected,
        `IDE integration is not supported in your current environment. To use this feature, run Qwen Code in one of these supported IDEs: VS Code or VS Code forks`,
        false,
      );
      return;
    }

    this.setState(IDEConnectionStatus.Connecting);

    this.connectionConfig = await this.getConnectionConfigFromFile();
    if (this.connectionConfig?.authToken) {
      this.authToken = this.connectionConfig.authToken;
    }
    const envWorkspacePath = process.env['QWEN_CODE_IDE_WORKSPACE_PATH'];
    const workspacePath =
      this.connectionConfig?.workspacePath ?? envWorkspacePath;

    const { isValid, error } = IdeClient.validateWorkspacePath(
      workspacePath,
      process.cwd(),
    );

    if (!isValid) {
      this.setState(IDEConnectionStatus.Disconnected, error, true);
      return;
    }

    if (this.connectionConfig?.port) {
      const connected = await this.establishHttpConnection(
        this.connectionConfig.port,
        workspacePath,
      );
      if (connected) {
        return;
      }
      const fallbackConnected = await this.tryFallbackPorts();
      if (fallbackConnected) {
        return;
      }
    }

    const envConnectionWorkspacePath = IdeClient.validateWorkspacePath(
      envWorkspacePath,
      process.cwd(),
    ).isValid
      ? envWorkspacePath
      : undefined;
    const portFromEnv = this.getPortFromEnv();
    if (
      portFromEnv &&
      portFromEnv !== this.connectionConfig?.port &&
      !this.workspaceRejectedPorts.has(portFromEnv) &&
      (!this.sandboxed || envConnectionWorkspacePath !== undefined)
    ) {
      const connected = await this.establishHttpConnection(
        portFromEnv,
        envConnectionWorkspacePath,
      );
      if (connected) {
        return;
      }
    }

    if (this.workspaceRejectedPorts.size > 0) {
      this.setState(
        IDEConnectionStatus.Disconnected,
        `Found IDE companion extension, but its workspace does not match the current directory. Run Qwen Code from the workspace open in your IDE, or switch the IDE to this project.`,
        true,
      );
      return;
    }

    this.setState(
      IDEConnectionStatus.Disconnected,
      `Failed to connect to IDE companion extension in ${this.currentIde.displayName}. Please ensure the extension is running. To install the extension, run /ide install.`,
      true,
    );
  }

  /**
   * Opens a diff view in the IDE, allowing the user to review and accept or
   * reject changes.
   *
   * This method sends a request to the IDE to display a diff between the
   * current content of a file and the new content provided. It then waits for
   * a notification from the IDE indicating that the user has either accepted
   * (potentially with manual edits) or rejected the diff.
   *
   * A mutex ensures that only one diff view can be open at a time to prevent
   * race conditions.
   *
   * @param filePath The absolute path to the file to be diffed.
   * @param newContent The proposed new content for the file.
   * @param options Checks queued requests and cancels active waits.
   * @returns A promise that resolves with a `DiffUpdateResult`, indicating
   *   whether the diff was 'accepted' or 'rejected' and including the final
   *   content if accepted.
   */
  async openDiff(
    filePath: string,
    newContent: string,
    {
      isCurrent,
      signal,
    }: { isCurrent?: () => boolean; signal?: AbortSignal } = {},
  ): Promise<DiffUpdateResult> {
    const client = this.client;
    if (!client) throw new Error('IDE client is not connected.');
    const checkAvailability = () => {
      if (
        this.client !== client ||
        this.state.status !== IDEConnectionStatus.Connected
      ) {
        throw new Error('IDE client is not connected.');
      }
      if (signal?.aborted || isCurrent?.() === false) {
        throw new Error('IDE diff request is no longer active.');
      }
      if (this.abandonedDiffPaths.has(path.normalize(filePath))) {
        throw new Error(
          'An earlier IDE diff for this file could not be confirmed closed.',
        );
      }
    };
    checkAvailability();
    const release = await this.acquireMutex();
    let cancel: (() => void) | undefined;
    try {
      checkAvailability();
      const diffRequestId = this.diffRequestIdsSupported
        ? randomUUID()
        : undefined;
      const connection = this.diffConnection;
      return await new Promise<DiffUpdateResult>((resolve, reject) => {
        const close = async () => {
          // A request-scoped close can only match once the IDE has opened it.
          if (diffRequestId) await opening.catch(() => undefined);
          if (this.client !== client) return;
          const content = await this.closeDiff(filePath, {
            diffRequestId,
            suppressNotification: diffRequestId ? true : undefined,
          });
          if (diffRequestId && content !== undefined) {
            this.confirmDiffClosure(filePath, diffRequestId, connection);
          }
        };
        const pending = { diffRequestId, connection, close, resolve, reject };
        this.diffResponses.set(filePath, pending);
        const opening = client.request(
          {
            method: 'tools/call',
            params: {
              name: 'openDiff',
              arguments: {
                filePath,
                newContent,
                ...(diffRequestId && { diffRequestId }),
              },
            },
          },
          CallToolResultSchema,
          { timeout: IDE_REQUEST_TIMEOUT_MS },
        );
        cancel = () => {
          if (this.diffResponses.get(filePath) !== pending) return;
          this.abandonDiff(
            filePath,
            new Error('IDE diff request was cancelled.'),
          );
          if (diffRequestId) {
            const closing = close();
            this.pendingDiffCloses.set(closing, client);
            const forgetClose = () => this.pendingDiffCloses.delete(closing);
            void closing.then(forgetClose, forgetClose);
          }
        };
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
        void opening
          .then((result) => {
            if (result.isError) {
              const textPart = result.content.find(
                (part) => part.type === 'text',
              );
              throw new Error(
                textPart?.text ?? "Tool 'openDiff' reported an error.",
              );
            }
          })
          .catch((error: unknown) => {
            debugLogger.debug(
              `Request for openDiff ${filePath} failed:`,
              error,
            );
            if (this.diffResponses.get(filePath) === pending) {
              this.abandonDiff(
                filePath,
                error instanceof Error ? error : new Error(String(error)),
              );
            }
          });
      });
    } finally {
      if (cancel) signal?.removeEventListener('abort', cancel);
      this.diffResponses.delete(filePath);
      release();
    }
  }

  private abandonDiff(filePath: string, error: Error): void {
    const pending = this.diffResponses.get(filePath);
    if (!pending) return;
    const { diffRequestId, connection } = pending;
    this.abandonedDiffPaths.set(path.normalize(filePath), {
      diffRequestId,
      connection,
    });
    this.diffResponses.delete(filePath);
    pending.reject(error);
  }

  private confirmDiffClosure(
    filePath: string,
    diffRequestId: string,
    connection: symbol,
  ): void {
    const normalizedPath = path.normalize(filePath);
    const abandoned = this.abandonedDiffPaths.get(normalizedPath);
    if (
      abandoned?.diffRequestId === diffRequestId &&
      abandoned.connection === connection
    ) {
      this.abandonedDiffPaths.delete(normalizedPath);
    }
  }

  /**
   * Acquires a lock to ensure sequential execution of critical sections.
   *
   * This method implements a promise-based mutex. It works by chaining promises.
   * Each call to `acquireMutex` gets the current `diffMutex` promise. It then
   * creates a *new* promise (`newMutex`) that will be resolved when the caller
   * invokes the returned `release` function. The `diffMutex` is immediately
   * updated to this `newMutex`.
   *
   * The method returns a promise that resolves with the `release` function only
   * *after* the *previous* `diffMutex` promise has resolved. This creates a
   * queue where each subsequent operation must wait for the previous one to release
   * the lock.
   *
   * @returns A promise that resolves to a function that must be called to
   *   release the lock.
   */
  private acquireMutex(): Promise<() => void> {
    let release: () => void;
    const newMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    const oldMutex = this.diffMutex;
    this.diffMutex = newMutex;
    return oldMutex.then(() => release);
  }

  async closeDiff(
    filePath: string,
    options?: { suppressNotification?: boolean; diffRequestId?: string },
  ): Promise<string | undefined> {
    try {
      if (!this.client) {
        return undefined;
      }
      const resultData = await this.client.request(
        {
          method: 'tools/call',
          params: {
            name: `closeDiff`,
            arguments: {
              filePath,
              suppressNotification: options?.suppressNotification,
              ...(options?.diffRequestId && {
                diffRequestId: options.diffRequestId,
              }),
            },
          },
        },
        CallToolResultSchema,
        { timeout: IDE_REQUEST_TIMEOUT_MS },
      );

      if (!resultData) {
        return undefined;
      }

      if (resultData.isError) {
        const textPart = resultData.content.find(
          (part) => part.type === 'text',
        );
        const errorMessage =
          textPart?.text ?? `Tool 'closeDiff' reported an error.`;
        debugLogger.debug(
          `Request for closeDiff ${filePath} failed with isError:`,
          errorMessage,
        );
        return undefined;
      }

      const textPart = resultData.content.find((part) => part.type === 'text');

      if (textPart?.text) {
        try {
          const parsedJson = JSON.parse(textPart.text);
          if (parsedJson && typeof parsedJson.content === 'string') {
            return parsedJson.content;
          }
          if (parsedJson && parsedJson.content === null) {
            return undefined;
          }
        } catch (_e) {
          debugLogger.debug(
            `Invalid JSON in closeDiff response for ${filePath}:`,
            textPart.text,
          );
        }
      }
    } catch (err) {
      debugLogger.debug(`Request for closeDiff ${filePath} failed:`, err);
    }
    return undefined;
  }

  // Closes the diff. Instead of waiting for a notification,
  // manually resolves the diff resolver as the desired outcome.
  async resolveDiffFromCli(filePath: string, outcome: 'accepted' | 'rejected') {
    const pending = this.diffResponses.get(filePath);
    // The scheduler retires request-scoped diffs when their own approval ends.
    if (!pending || pending.diffRequestId) return;
    const content = await this.closeDiff(filePath, {
      // Suppress notification to avoid race where closing the diff rejects the
      // request.
      suppressNotification: true,
    });

    if (this.diffResponses.get(filePath) === pending) {
      this.diffResponses.delete(filePath);
      pending.resolve(
        outcome === 'accepted'
          ? { status: outcome, content }
          : { status: outcome, content: undefined },
      );
    }
  }

  async disconnect() {
    if (this.state.status === IDEConnectionStatus.Disconnected) {
      return;
    }
    const client = this.client;
    const diffs = [...this.diffResponses.values()];
    const pendingCloses = [...this.pendingDiffCloses]
      .filter(([, owner]) => owner === client)
      .map(([closing]) => closing);
    this.setState(
      IDEConnectionStatus.Disconnected,
      'IDE integration disabled. To enable it again, run /ide enable.',
    );
    this.availableTools = [];
    for (const { close } of diffs) {
      if (this.client !== client) break;
      await close();
    }
    await Promise.allSettled(pendingCloses);
    if (this.client === client) this.client = undefined;
    client?.close();
  }

  getCurrentIde(): IdeInfo | undefined {
    return this.currentIde;
  }

  getConnectionStatus(): IDEConnectionState {
    return this.state;
  }

  getDetectedIdeDisplayName(): string | undefined {
    return this.currentIde?.displayName;
  }

  isDiffingEnabled(): boolean {
    return (
      !!this.client &&
      this.state.status === IDEConnectionStatus.Connected &&
      this.availableTools.includes('openDiff') &&
      this.availableTools.includes('closeDiff')
    );
  }

  supportsDiffRequestIds(): boolean {
    return this.diffRequestIdsSupported;
  }

  private async discoverTools(): Promise<void> {
    if (!this.client) {
      return;
    }
    try {
      debugLogger.debug('Discovering tools from IDE...');
      const response = await this.client.request(
        { method: 'tools/list', params: {} },
        ListToolsResultSchema,
      );

      this.availableTools = response.tools.map((tool) => tool.name);
      this.diffRequestIdsSupported = ['openDiff', 'closeDiff'].every((name) =>
        response.tools.some(
          (tool) =>
            tool.name === name &&
            Object.hasOwn(tool.inputSchema?.properties ?? {}, 'diffRequestId'),
        ),
      );

      if (this.availableTools.length > 0) {
        debugLogger.debug(
          `Discovered ${this.availableTools.length} tools from IDE: ${this.availableTools.join(', ')}`,
        );
      } else {
        debugLogger.debug(
          'IDE supports tool discovery, but no tools are available.',
        );
      }
    } catch (error) {
      // "Method not found" is expected for IDEs that don't support tool discovery.
      if (
        error instanceof Error &&
        !error.message?.includes('Method not found')
      ) {
        debugLogger.error(`Error discovering tools from IDE: ${error.message}`);
      } else {
        debugLogger.debug('IDE does not support tool discovery.');
      }
      this.availableTools = [];
      this.diffRequestIdsSupported = false;
    }
  }

  private setState(
    status: IDEConnectionStatus,
    details?: string,
    logToConsole = false,
  ) {
    if (status !== IDEConnectionStatus.Connected) {
      this.diffRequestIdsSupported = false;
      for (const filePath of this.diffResponses.keys()) {
        this.abandonDiff(
          filePath,
          new Error('IDE connection ended before diff confirmation.'),
        );
      }
    }

    const isAlreadyDisconnected =
      this.state.status === IDEConnectionStatus.Disconnected &&
      status === IDEConnectionStatus.Disconnected;

    // Only update details & log to console if the state wasn't already
    // disconnected, so that the first detail message is preserved.
    if (!isAlreadyDisconnected) {
      this.state = { status, details };
      for (const listener of this.statusListeners) {
        listener(this.state);
      }
      if (details) {
        if (logToConsole) {
          debugLogger.error(details);
        } else {
          // We only want to log disconnect messages to debug
          // if they are not already being logged to the console.
          debugLogger.debug(details);
        }
      }
    }

    if (status === IDEConnectionStatus.Disconnected) {
      ideContextStore.clear();
    }
  }

  static validateWorkspacePath(
    ideWorkspacePath: string | undefined,
    cwd: string,
  ): { isValid: boolean; error?: string } {
    if (ideWorkspacePath === undefined) {
      return {
        isValid: false,
        error: `Failed to connect to IDE companion extension. Please ensure the extension is running. To install the extension, run /ide install.`,
      };
    }

    if (ideWorkspacePath === '') {
      return {
        isValid: false,
        error: `To use this feature, please open a workspace folder in your IDE and try again.`,
      };
    }

    const ideWorkspacePaths = IdeClient.parseWorkspacePathEnv(ideWorkspacePath);
    const realCwd = getRealPath(cwd);
    const isWithinWorkspace = ideWorkspacePaths.some((workspacePath) => {
      const idePath = getRealPath(workspacePath);
      return isSubpath(idePath, realCwd);
    });

    if (!isWithinWorkspace) {
      return {
        isValid: false,
        error: `Directory mismatch. Qwen Code is running in a different location than the open workspace in the IDE. Please run the CLI from one of the following directories: ${ideWorkspacePaths.join(
          ', ',
        )}`,
      };
    }
    return { isValid: true };
  }

  private static parseWorkspacePathEnv(value: string): string[] {
    if (value.trimStart().startsWith('[')) {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (
          Array.isArray(parsed) &&
          parsed.every((item) => typeof item === 'string')
        ) {
          return parsed.filter(
            (item) => item.length > 0 && path.isAbsolute(item),
          );
        }
      } catch {
        // Fall through to the legacy delimiter parser below.
      }
    }
    return value
      .split(path.delimiter)
      .filter((item) => item.length > 0 && path.isAbsolute(item));
  }

  private static matchesCurrentWorkspace(
    config: IdeConnectionConfig,
    cwd: string,
  ): boolean {
    return (
      config.workspacePath === undefined ||
      IdeClient.validateWorkspacePath(config.workspacePath, cwd).isValid
    );
  }

  private getPortFromEnv(): string | undefined {
    const port = process.env['QWEN_CODE_IDE_SERVER_PORT'];
    if (!port || !/^\d+$/.test(port)) {
      return undefined;
    }

    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      return undefined;
    }

    return port;
  }

  private async getConnectionConfigFromFile(): Promise<
    IdeConnectionConfig | undefined
  > {
    this.workspaceRejectedPorts.clear();
    const portFromEnv = this.getPortFromEnv();
    const cwd = process.cwd();

    if (portFromEnv) {
      try {
        const ideDir = Storage.getGlobalIdeDir();
        const lockFile = path.join(ideDir, `${portFromEnv}.lock`);
        const lockFileContents = await fs.promises.readFile(lockFile, 'utf8');
        const config = JSON.parse(lockFileContents) as IdeConnectionConfig;
        if (IdeClient.matchesCurrentWorkspace(config, cwd)) {
          return config;
        }
        this.workspaceRejectedPorts.add(config.port ?? portFromEnv);
        debugLogger.debug(
          `Ignoring IDE env lock file: workspace "${config.workspacePath}" does not match cwd "${cwd}".`,
        );
      } catch (_) {
        // Fall through to scanning the global IDE lock directory.
      }
    }

    const ideDir = Storage.getGlobalIdeDir();
    const configs = await this.getAllConnectionConfigs(ideDir);
    for (const config of configs) {
      if (config.workspacePath === undefined) {
        continue;
      }
      if (IdeClient.validateWorkspacePath(config.workspacePath, cwd).isValid) {
        return config;
      }
      if (config.port) {
        this.workspaceRejectedPorts.add(config.port);
      }
    }
    return undefined;
  }

  protected async getAllConnectionConfigs(
    ideDir: string,
  ): Promise<IdeConnectionConfig[]> {
    const fileRegex = /^\d+\.lock$/;
    let lockFiles: string[];
    try {
      lockFiles = (await fs.promises.readdir(ideDir))
        .map((file) => file.toString())
        .filter((file) => fileRegex.test(file));
    } catch (e) {
      // Silently return empty when the directory simply doesn't exist
      // (common in CLI-only setups without an IDE companion extension).
      if (
        e instanceof Error &&
        (e as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return [];
      }
      debugLogger.debug('Failed to read IDE connection directory:', e);
      return [];
    }

    const fileContents = await Promise.all(
      lockFiles.map(async (file) => {
        const fullPath = path.join(ideDir, file);
        try {
          const stat = await fs.promises.stat(fullPath);
          const content = await fs.promises.readFile(fullPath, 'utf8');
          try {
            return {
              file,
              fullPath,
              mtimeMs: stat.mtimeMs,
              parsed: JSON.parse(content) as IdeConnectionConfig,
            };
          } catch (error) {
            debugLogger.debug('Failed to parse JSON from lock file: ', error);
            return undefined;
          }
        } catch (error) {
          debugLogger.debug('Failed to read/stat IDE lock file:', error);
          return undefined;
        }
      }),
    );

    const parsedLockFiles = fileContents.filter(
      (lockFile): lockFile is ParsedConnectionLockFile =>
        lockFile !== undefined,
    );
    const activeLockFiles = await Promise.all(
      parsedLockFiles.map(async (lockFile) => ({
        lockFile,
        isStale: await this.cleanupStaleLockFile(lockFile),
      })),
    );

    const staleCount = activeLockFiles.filter(({ isStale }) => isStale).length;
    if (staleCount > 0) {
      debugLogger.debug(
        `[cleanupStaleLockFiles] Cleaned up ${staleCount} stale lock file(s)`,
      );
    }

    return activeLockFiles
      .filter(({ isStale }) => !isStale)
      .map(({ lockFile }) => lockFile)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map(({ parsed }) => parsed);
  }

  private async cleanupStaleLockFile({
    file,
    fullPath,
    parsed,
  }: ParsedConnectionLockFile): Promise<boolean> {
    try {
      if (parsed.ppid) {
        try {
          process.kill(parsed.ppid, 0);
          return false;
        } catch {
          debugLogger.debug(
            `[cleanupStaleLockFiles] Removing lock file "${file}" - ppid ${parsed.ppid} no longer exists`,
          );
          await fs.promises.unlink(fullPath);
          return true;
        }
      }

      if (parsed.workspacePath) {
        if (fs.existsSync(parsed.workspacePath)) {
          return false;
        }

        debugLogger.debug(
          `[cleanupStaleLockFiles] Removing lock file "${file}" - workspace doesn't exist`,
        );
        await fs.promises.unlink(fullPath);
        return true;
      }

      return false;
    } catch (error) {
      debugLogger.debug(
        `[cleanupStaleLockFiles] Error checking lock file "${file}":`,
        error,
      );
      return false;
    }
  }

  private async tryFallbackPorts(): Promise<boolean> {
    const cwd = process.cwd();
    const currentPort = this.connectionConfig?.port;
    const configs = await this.getAllConnectionConfigs(
      Storage.getGlobalIdeDir(),
    );
    const workspaceMatches: IdeConnectionConfig[] = [];
    const otherConfigs: IdeConnectionConfig[] = [];

    for (const config of configs) {
      if (!config.port || config.port === currentPort) {
        continue;
      }

      if (config.workspacePath === undefined) {
        // Fallback keeps old extension locks usable after a stale primary port fails.
        otherConfigs.push(config);
      } else if (
        IdeClient.validateWorkspacePath(config.workspacePath, cwd).isValid
      ) {
        workspaceMatches.push(config);
      }
    }

    const candidates = this.sandboxed
      ? workspaceMatches
      : [...workspaceMatches, ...otherConfigs];
    for (const config of candidates) {
      const port = config.port;
      if (!port) {
        continue;
      }
      if (config.authToken) {
        this.authToken = config.authToken;
      }
      const connected = await this.establishHttpConnection(
        port,
        config.workspacePath,
      );
      if (connected) {
        this.connectionConfig = config;
        return true;
      }
    }

    return false;
  }

  private createProxyAwareFetch(ideHost: string) {
    // Ignore proxy for IDE server host to allow connecting to the ide mcp
    // server even when HTTP_PROXY is set
    const existingNoProxy = process.env['NO_PROXY'] || '';
    const noProxyHosts = [existingNoProxy, ideHost];
    // undici loads behind a dynamic import to keep it out of the eager
    // startup closure (issue #7264); the agent is built once on first use.
    const undiciReady = loadUndici().then(
      ({ EnvHttpProxyAgent, fetch: undiciFetch }) => ({
        agent: new EnvHttpProxyAgent({
          noProxy: noProxyHosts.filter(Boolean).join(','),
        }),
        undiciFetch,
      }),
    );
    // Swallow an early rejection so it cannot become an unhandledRejection
    // before the first fetch call awaits (and surfaces) it.
    undiciReady.catch(() => {});
    return async (url: string | URL, init?: RequestInit): Promise<Response> => {
      const { agent, undiciFetch } = await undiciReady;
      const fetchOptions: RequestInit & { dispatcher?: unknown } = {
        ...init,
        dispatcher: agent,
      };
      const options = fetchOptions as unknown as import('undici').RequestInit;
      const response = await undiciFetch(url, options);
      // Convert undici Headers to standard Headers for compatibility
      const standardHeaders = new Headers();
      for (const [key, value] of response.headers.entries()) {
        standardHeaders.set(key, value);
      }

      return new Response(response.body as ReadableStream<unknown> | null, {
        status: response.status,
        statusText: response.statusText,
        headers: [...response.headers.entries()],
      });
    };
  }

  private registerClientHandlers(workspacePath: string | undefined) {
    const client = this.client;
    if (!client) {
      return;
    }
    const connection = this.diffConnection;

    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    const workspaceRoots =
      workspacePath === undefined
        ? undefined
        : IdeClient.parseWorkspacePathEnv(workspacePath).flatMap((root) => {
            try {
              return [realpath(root)];
            } catch {
              return [];
            }
          });
    client.setNotificationHandler(
      IdeContextNotificationSchema,
      (notification) => {
        if (this.sandboxed) {
          const { workspaceState, ...rest } = notification.params;
          const sanitizedParams = workspaceState
            ? {
                ...rest,
                workspaceState: {
                  ...workspaceState,
                  isTrusted: undefined,
                },
              }
            : notification.params;
          ideContextStore.set(sanitizedParams, workspaceRoots);
          return;
        }
        ideContextStore.set(notification.params, workspaceRoots);
        const isTrusted = notification.params.workspaceState?.isTrusted;
        if (isTrusted !== undefined) {
          for (const listener of this.trustChangeListeners) {
            listener(isTrusted);
          }
        }
      },
    );
    client.onerror = (_error) => {
      if (this.client !== client) return;
      const errorMessage = _error instanceof Error ? _error.message : `_error`;
      this.setState(
        IDEConnectionStatus.Disconnected,
        `IDE connection error. The connection was lost unexpectedly. Please try reconnecting by running /ide enable\n${errorMessage}`,
        true,
      );
    };
    client.onclose = () => {
      if (this.client !== client) return;
      this.setState(
        IDEConnectionStatus.Disconnected,
        `IDE connection closed. To reconnect, run /ide enable.`,
        true,
      );
    };
    const settleDiff = (
      filePath: string,
      result: DiffUpdateResult,
      diffRequestId?: string,
    ) => {
      if (diffRequestId) {
        this.confirmDiffClosure(filePath, diffRequestId, connection);
      }
      if (this.client !== client) return;
      const pending = this.diffResponses.get(filePath);
      if (pending && pending.diffRequestId === diffRequestId) {
        this.diffResponses.delete(filePath);
        pending.resolve(result);
      } else {
        debugLogger.debug(`No resolver found for ${filePath}`);
      }
    };
    client.setNotificationHandler(
      IdeDiffAcceptedNotificationSchema,
      (notification) => {
        const { filePath, content } = notification.params;
        settleDiff(filePath, { status: 'accepted', content });
      },
    );

    client.setNotificationHandler(
      IdeDiffRejectedNotificationSchema,
      (notification) => {
        settleDiff(notification.params.filePath, {
          status: 'rejected',
          content: undefined,
        });
      },
    );

    // For backwards compatibility. Newer extension versions will only send
    // IdeDiffRejectedNotificationSchema.
    client.setNotificationHandler(
      IdeDiffClosedNotificationSchema,
      (notification) => {
        settleDiff(notification.params.filePath, {
          status: 'rejected',
          content: undefined,
        });
      },
    );
    client.setNotificationHandler(
      IdeDiffResolvedNotificationSchema,
      (notification) => {
        const { filePath, diffRequestId, outcome, content } =
          notification.params;
        settleDiff(
          filePath,
          outcome === 'accepted'
            ? { status: outcome, content }
            : { status: outcome, content: undefined },
          diffRequestId,
        );
      },
    );
  }

  private async establishHttpConnection(
    port: string,
    workspacePath: string | undefined,
  ): Promise<boolean> {
    // Always try localhost first. This covers the most common scenarios:
    // non-container environments, and code-server where the extension runs
    // inside the same container as the CLI.
    const connected = await this.tryHttpConnect(
      port,
      LOCAL_HOST,
      workspacePath,
    );
    if (connected) {
      return true;
    }

    if (this.sandboxed) {
      return false;
    }

    // If localhost failed and we are inside a container, the IDE server may
    // be running on the host machine (e.g. VS Code Dev Containers). Try
    // host.docker.internal as a fallback when it is DNS-resolvable.
    const ideHost = await getIdeServerHost();
    if (ideHost === CONTAINER_HOST) {
      debugLogger.debug(
        `Connection to ${LOCAL_HOST}:${port} failed, retrying with ${CONTAINER_HOST}`,
      );
      return this.tryHttpConnect(port, CONTAINER_HOST, workspacePath);
    }

    return false;
  }

  private async tryHttpConnect(
    port: string,
    host: string,
    workspacePath: string | undefined,
  ): Promise<boolean> {
    let transport: StreamableHTTPClientTransport | undefined;
    try {
      debugLogger.debug(
        `Attempting to connect to IDE via HTTP at ${host}:${port}`,
      );
      this.client = new Client({
        name: 'streamable-http-client',
        // TODO(#3487): use the CLI version here.
        version: '1.0.0',
      });
      this.diffConnection = Symbol();

      transport = new StreamableHTTPClientTransport(
        new URL(`http://${host}:${port}/mcp`),
        {
          fetch: this.createProxyAwareFetch(host),
          requestInit: {
            headers: this.authToken
              ? { Authorization: `Bearer ${this.authToken}` }
              : {},
          },
        },
      );

      this.registerClientHandlers(workspacePath);

      await this.client.connect(transport);
      this.registerClientHandlers(workspacePath);
      await this.discoverTools();
      this.setState(IDEConnectionStatus.Connected);
      return true;
    } catch (error) {
      debugLogger.debug(`HTTP connection to ${host}:${port} failed:`, error);
      this.client = undefined;
      this.availableTools = [];
      if (transport) {
        try {
          await transport.close();
        } catch (closeError) {
          debugLogger.debug('Failed to close transport:', closeError);
        }
      }
      return false;
    }
  }
}

const CONTAINER_HOST = 'host.docker.internal';
const LOCAL_HOST = '127.0.0.1';
const DNS_LOOKUP_TIMEOUT_MS = 3_000;

/**
 * Cached promise for IDE server host. Caching the promise itself handles both
 * result caching and concurrent-call deduplication in one mechanism: a resolved
 * promise returns instantly, and a pending promise is shared across callers.
 */
let hostPromise: Promise<string> | undefined;

/**
 * Reset the cached host promise. Exported for testing only.
 * @internal
 */
export function _resetCachedIdeServerHost(): void {
  hostPromise = undefined;
}

/**
 * Check if a hostname is DNS-resolvable, with a timeout guard.
 * Uses callback-based dns.lookup() for better compatibility across
 * different Node.js environments (e.g., VSCode, Cursor).
 */
async function isHostResolvable(hostname: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, DNS_LOOKUP_TIMEOUT_MS);
    timeout.unref?.();

    dns.lookup(hostname, (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(!err);
    });
  });
}

/**
 * Determine the IDE server host to connect to.
 *
 * In container environments (`/.dockerenv` or `/run/.containerenv`), verify
 * `host.docker.internal` is DNS-resolvable and use it if reachable.
 * Otherwise fall back to `127.0.0.1`.
 *
 * Results are cached; concurrent calls share a single lookup.
 */
async function resolveIdeServerHost(): Promise<string> {
  const isInContainer =
    fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');

  if (!isInContainer) {
    return LOCAL_HOST;
  }

  const reachable = await isHostResolvable(CONTAINER_HOST);
  if (reachable) {
    debugLogger.debug('Container detected, host.docker.internal is reachable');
    return CONTAINER_HOST;
  }

  debugLogger.debug(
    'Container detected, but host.docker.internal is NOT reachable, falling back to 127.0.0.1',
  );
  return LOCAL_HOST;
}

export async function getIdeServerHost(): Promise<string> {
  if (!hostPromise) {
    hostPromise = resolveIdeServerHost();
  }
  return hostPromise;
}
