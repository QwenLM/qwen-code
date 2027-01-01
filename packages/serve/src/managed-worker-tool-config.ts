/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES,
  DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD,
} from '@qwen-code/qwen-code-core/config/config-constants.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getMemoryBaseDir } from '@qwen-code/qwen-code-core/memory/paths.js';
import { BackgroundShellRegistry } from '@qwen-code/qwen-code-core/services/backgroundShellRegistry.js';
import { CommitAttributionService } from '@qwen-code/qwen-code-core/services/commitAttribution.js';
import { FileDiscoveryService } from '@qwen-code/qwen-code-core/services/fileDiscoveryService.js';
import { FileReadCache } from '@qwen-code/qwen-code-core/services/fileReadCache.js';
import {
  StandardFileSystemService,
  type FileSystemService,
} from '@qwen-code/qwen-code-core/services/fileSystemService.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import { DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES } from '@qwen-code/qwen-code-core/utils/qwenIgnoreParser.js';
import {
  registerSessionModel,
  registerSessionProjectDir,
  sessionIdContext,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { shouldDefaultToNodePty } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import {
  WorkspaceContext,
  isPathWithinRoot,
  resolveWorkspacePath,
} from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import type { RipGrepToolOptions } from '@qwen-code/qwen-code-core/tools/ripGrep.js';
import type { ManagedToolSet } from './managed-runtime-tool-executor.js';

const MANAGED_AUTOMATION_GATE_TOOL_NAME = 'managed_automation_gate';

export const MANAGED_WORKER_MODEL = 'managed-runtime-worker';

export const MANAGED_RIPGREP_BASE_OPTIONS: Omit<
  RipGrepToolOptions,
  'containmentRoot'
> = Object.freeze({
  executionTimeoutMs: 10_000,
  maxBufferBytes: 4 * 1024 * 1024,
  defaultMaxMatches: 200,
  maxMatchesLimit: 500,
  maxFileSizeBytes: 2 * 1024 * 1024,
  maxColumns: 500,
  maxOutputChars: 25_000,
  maxOutputBytes: 32_768,
  threads: 2,
});

export const ALL_MANAGED_TOOL_NAMES: readonly string[] = Object.freeze([
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
  ToolNames.WEB_FETCH,
  ToolNames.GLOB,
  ToolNames.GREP,
  ToolNames.SHELL,
  ToolNames.TODO_WRITE,
  ToolNames.RECORD_ARTIFACT,
  MANAGED_AUTOMATION_GATE_TOOL_NAME,
]);

export const SHELL_CAPABLE_MANAGED_TOOL_NAMES: ReadonlySet<string> = new Set([
  ToolNames.SHELL,
  MANAGED_AUTOMATION_GATE_TOOL_NAME,
]);

export const RESIDENT_MANAGED_TOOL_NAMES: readonly string[] = Object.freeze([
  ToolNames.READ_FILE,
  ToolNames.WRITE_FILE,
  ToolNames.EDIT,
]);

const DEFAULT_GIT_CO_AUTHOR = Object.freeze({
  commit: true,
  pr: true,
  name: 'Qwen-Coder',
  email: 'qwen-coder@alibabacloud.com',
});

const DEFAULT_FILE_FILTERING = Object.freeze({
  respectGitIgnore: true,
  respectQwenIgnore: true,
  customIgnoreFiles: [...DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES],
});

const DEFAULT_SHELL_EXECUTION_CONFIG = Object.freeze({
  terminalWidth: 80,
  terminalHeight: 24,
  showColor: false,
  pager: undefined,
  maxBufferedOutputBytes: undefined,
});

const EMPTY_INPUT_MODALITIES = Object.freeze({});
const EMPTY_MEMORY_MANAGER = Object.freeze({ usage: undefined });
const DISABLED_FILE_HISTORY = Object.freeze({
  isEnabled: () => false,
  getSnapshots: () => [],
  trackEdit: async (_filePath: string) => undefined,
  restoreFromSnapshots: () => undefined,
  clear: () => undefined,
});
const EMPTY_DISABLED_TOOLS: ReadonlySet<string> = new Set();
const SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

/**
 * Lazy proxy for the core `SessionService` PR-binding surface consumed by
 * `ShellTool` (`bindGhPrCreateOutcomes`). Keeps `SessionService` (and its
 * transitive `zod` runtime) out of the static worker and toolset closures,
 * while dynamically loading and delegating `getSessionLocation` to the real
 * core `SessionService` (including first-record `sessionId` and project `cwd`
 * validation) only when a PR binding lookup actually runs.
 */
class ManagedWorkerSessionService {
  private coreService: SessionService | undefined;
  private coreServicePromise: Promise<SessionService> | undefined;

  constructor(
    private readonly storage: Storage,
    private readonly runtimeBaseDir: string,
  ) {}

  private loadCoreSessionService(): Promise<SessionService> {
    if (this.coreService) return Promise.resolve(this.coreService);
    if (!this.coreServicePromise) {
      this.coreServicePromise = import(
        '@qwen-code/qwen-code-core/services/sessionService.js'
      )
        .then(({ SessionService }) => {
          const service = new SessionService(this.storage.getProjectRoot(), {
            runtimeBaseDir: this.runtimeBaseDir,
            worktreeRoot: undefined,
          });
          this.coreService = service;
          return service;
        })
        .catch((error) => {
          this.coreServicePromise = undefined;
          throw error;
        });
    }
    return this.coreServicePromise;
  }

  getChatsDirForArchiveState(state: 'active' | 'archived'): string {
    if (this.coreService) {
      return this.coreService.getChatsDirForArchiveState(state);
    }
    const chatsDir = path.join(this.storage.getProjectDir(), 'chats');
    return state === 'archived' ? path.join(chatsDir, 'archive') : chatsDir;
  }

  getPrSessionPathForArchiveState(
    sessionId: string,
    state: 'active' | 'archived',
  ): string {
    if (this.coreService) {
      return this.coreService.getPrSessionPathForArchiveState(sessionId, state);
    }
    return path.join(
      this.getChatsDirForArchiveState(state),
      `${sessionId}.pr.json`,
    );
  }

  async getSessionLocation(
    sessionId: string,
  ): Promise<Awaited<ReturnType<SessionService['getSessionLocation']>>> {
    if (!SESSION_FILE_PATTERN.test(`${sessionId}.jsonl`)) {
      return undefined;
    }
    const service = await this.loadCoreSessionService();
    return service.getSessionLocation(sessionId);
  }

  emitSessionPrBound(
    sessionId: string,
    pr: { number: number; url: string; action?: 'bind' | 'unbind' },
  ): void {
    this.coreService?.emitSessionPrBound(sessionId, pr);
  }
}

/**
 * Lightweight Config implementation for the Managed Runtime worker's admitted
 * tool set. Avoids importing the full core `Config` class (which pulls OAuth,
 * model providers, subagents, MCP client manager, compression, and telemetry
 * into the worker bundle) while preserving the exact defaults configured by
 * `createManagedToolSet`.
 */
export class ManagedWorkerToolConfig {
  readonly storage: Storage;
  private readonly targetDir: string;
  private readonly sessionId: string;
  private readonly runtimeBaseDir: string;
  private readonly workspaceContext: WorkspaceContext;
  private fileSystemService: FileSystemService;
  private readonly projectMemoryBaseDir: string;
  private readonly plansDir: string;
  private approvalMode: ApprovalMode = ApprovalMode.YOLO;
  private fileDiscoveryService: FileDiscoveryService | undefined;
  private fileReadCache: FileReadCache | undefined;
  private backgroundShellRegistry: BackgroundShellRegistry | undefined;
  private commitAttributionService: CommitAttributionService | undefined;
  private sessionService: ManagedWorkerSessionService | undefined;
  private toolResultBytesWritten = 0;

  constructor(
    directory: string,
    sessionId: string,
    workspaceRoot: string,
    workspaceContext?: WorkspaceContext,
  ) {
    this.targetDir = path.resolve(directory);
    this.sessionId = sessionId;
    this.runtimeBaseDir = Storage.getRuntimeBaseDir();
    this.storage = new Storage(this.targetDir, this.runtimeBaseDir);
    this.projectMemoryBaseDir = getMemoryBaseDir(this.runtimeBaseDir);
    this.plansDir = Storage.getPlansDir(this.targetDir, undefined);
    this.workspaceContext =
      workspaceContext ?? new WorkspaceContext(this.targetDir, [workspaceRoot]);
    this.fileSystemService = new StandardFileSystemService();
    registerSessionModel(
      this.sessionId,
      MANAGED_WORKER_MODEL,
      MANAGED_WORKER_MODEL,
    );
  }

  getTargetDir(): string {
    return this.targetDir;
  }

  getProjectRoot(): string {
    return this.targetDir;
  }

  getCwd(): string {
    return this.targetDir;
  }

  getWorkingDir(): string {
    return this.targetDir;
  }

  getWorktreeRoot(): string | undefined {
    return undefined;
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getModel(): string {
    return MANAGED_WORKER_MODEL;
  }

  getDebugMode(): boolean {
    return false;
  }

  isInteractive(): boolean {
    return false;
  }

  getUsageStatisticsEnabled(): boolean {
    return false;
  }

  getApprovalMode(): ApprovalMode {
    return this.approvalMode;
  }

  setApprovalMode(mode: ApprovalMode): void {
    this.approvalMode = mode;
  }

  getWorkspaceContext(): WorkspaceContext {
    return this.workspaceContext;
  }

  getFileSystemService(): FileSystemService {
    return this.fileSystemService;
  }

  setFileSystemService(service: FileSystemService): void {
    this.fileSystemService = service;
  }

  getFileService(): FileDiscoveryService {
    if (!this.fileDiscoveryService) {
      this.fileDiscoveryService = new FileDiscoveryService(
        this.targetDir,
        DEFAULT_FILE_FILTERING.customIgnoreFiles,
      );
    }
    return this.fileDiscoveryService;
  }

  getFileFilteringOptions() {
    return {
      ...DEFAULT_FILE_FILTERING,
      customIgnoreFiles: [...DEFAULT_FILE_FILTERING.customIgnoreFiles],
    };
  }

  getFileReadCacheDisabled(): boolean {
    return true;
  }

  getFileReadCache(): FileReadCache {
    if (!this.fileReadCache) {
      this.fileReadCache = new FileReadCache();
    }
    return this.fileReadCache;
  }

  getFileHistoryService() {
    return DISABLED_FILE_HISTORY;
  }

  getExecutionEnvironment(): undefined {
    return undefined;
  }

  getShellExecutionSandbox(): undefined {
    return undefined;
  }

  getPermissionManager(): undefined {
    return undefined;
  }

  getHookSystem(): undefined {
    return undefined;
  }

  getSessionService(): ManagedWorkerSessionService {
    if (!this.sessionService) {
      this.sessionService = new ManagedWorkerSessionService(
        this.storage,
        this.runtimeBaseDir,
      );
    }
    return this.sessionService;
  }

  getBackgroundShellRegistry(): BackgroundShellRegistry {
    if (!this.backgroundShellRegistry) {
      this.backgroundShellRegistry = new BackgroundShellRegistry();
    }
    return this.backgroundShellRegistry;
  }

  getCommitAttributionService(): CommitAttributionService {
    if (!this.commitAttributionService) {
      this.commitAttributionService = new CommitAttributionService();
    }
    return this.commitAttributionService;
  }

  getGitCoAuthor() {
    return DEFAULT_GIT_CO_AUTHOR;
  }

  getDefaultFileEncoding(): undefined {
    return undefined;
  }

  getShellExecutionConfig() {
    return DEFAULT_SHELL_EXECUTION_CONFIG;
  }

  getShellDefaultTimeoutMs(): undefined {
    return undefined;
  }

  getShellHeartbeatIntervalMs(): undefined {
    return undefined;
  }

  getShouldUseNodePtyShell(): boolean {
    return shouldDefaultToNodePty();
  }

  getTruncateToolOutputThreshold(): number {
    return DEFAULT_TRUNCATE_TOOL_OUTPUT_THRESHOLD;
  }

  isTruncateToolOutputThresholdExplicit(): boolean {
    return false;
  }

  getTruncateToolOutputLines(): number {
    return DEFAULT_TRUNCATE_TOOL_OUTPUT_LINES;
  }

  getToolResultBytesWritten(): number {
    return this.toolResultBytesWritten;
  }

  trackToolResultBytes(bytes: number): void {
    this.toolResultBytesWritten += bytes;
  }

  getUseRipgrep(): boolean {
    return true;
  }

  getUseBuiltinRipgrep(): boolean {
    return true;
  }

  isRecordArtifactEnabled(): boolean {
    return false;
  }

  isOmniEnabled(): boolean {
    return false;
  }

  getCodeModeOnly(): boolean {
    return false;
  }

  getContentGeneratorConfig(): undefined {
    return undefined;
  }

  getEffectiveInputModalities() {
    return EMPTY_INPUT_MODALITIES;
  }

  getDefaultVisionBridgeModel(): undefined {
    return undefined;
  }

  getMemoryRecallMode(): 'legacy' {
    return 'legacy';
  }

  getMemoryManager() {
    return EMPTY_MEMORY_MANAGER;
  }

  getProjectMemoryOwner() {
    return {
      cwd: this.targetDir,
      memoryBaseDir: this.projectMemoryBaseDir,
    };
  }

  getPlansDir(): string {
    return this.plansDir;
  }

  getCliVersion(): undefined {
    return undefined;
  }

  getToolRegistry(): undefined {
    return undefined;
  }

  getDisabledTools(): ReadonlySet<string> {
    return EMPTY_DISABLED_TOOLS;
  }

  getChatRecordingService(): undefined {
    return undefined;
  }

  getChatCompression(): undefined {
    return undefined;
  }

  getTelemetryLogPromptsEnabled(): boolean {
    return false;
  }

  getVisionBridgeTimeoutMs(): undefined {
    return undefined;
  }

  loadOmniMediaReader(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  isSessionWorkflowTodoContextActive(): boolean {
    return false;
  }

  getSessionWorkflowPlanRevision(): undefined {
    return undefined;
  }

  clearSessionWorkflowPlanRevision(): void {}

  recordActiveTodoPlanWriter(_promptId: string): void {}

  setActiveTodoReminder(
    _promptId: string,
    _reminder: string | undefined,
  ): void {}
}

type ToolFactory = (config: Config, directory: string) => AnyDeclarativeTool;

const loadedToolFactories = new Map<string, ToolFactory>();
const loadingToolFactories = new Map<
  string,
  Promise<ToolFactory | undefined>
>();

async function importToolFactory(
  toolName: string,
): Promise<ToolFactory | undefined> {
  switch (toolName) {
    case ToolNames.READ_FILE: {
      const { ReadFileTool } = await import(
        '@qwen-code/qwen-code-core/tools/read-file.js'
      );
      return (config) => new ReadFileTool(config);
    }
    case ToolNames.WRITE_FILE: {
      const { WriteFileTool } = await import(
        '@qwen-code/qwen-code-core/tools/write-file.js'
      );
      return (config) => new WriteFileTool(config);
    }
    case ToolNames.EDIT: {
      const { EditTool } = await import(
        '@qwen-code/qwen-code-core/tools/edit.js'
      );
      return (config) => new EditTool(config);
    }
    case ToolNames.WEB_FETCH: {
      const { WebFetchTool } = await import(
        '@qwen-code/qwen-code-core/tools/web-fetch.js'
      );
      return (config) => new WebFetchTool(config, 'managed');
    }
    case ToolNames.GLOB: {
      const { GlobTool } = await import(
        '@qwen-code/qwen-code-core/tools/glob.js'
      );
      return (config, directory) =>
        new GlobTool(config, {
          containmentRoot: directory,
          executionTimeoutMs: 5_000,
        });
    }
    case ToolNames.GREP: {
      const { RipGrepTool } = await import(
        '@qwen-code/qwen-code-core/tools/ripGrep.js'
      );
      return (config, directory) =>
        new RipGrepTool(config, {
          containmentRoot: directory,
          ...MANAGED_RIPGREP_BASE_OPTIONS,
        });
    }
    case ToolNames.SHELL: {
      const { ShellTool } = await import(
        '@qwen-code/qwen-code-core/tools/shell.js'
      );
      return (config) => new ShellTool(config);
    }
    case ToolNames.TODO_WRITE: {
      const { TodoWriteTool } = await import(
        '@qwen-code/qwen-code-core/tools/todoWrite.js'
      );
      return (config) => new TodoWriteTool(config);
    }
    case ToolNames.RECORD_ARTIFACT: {
      const { RecordArtifactTool } = await import(
        '@qwen-code/qwen-code-core/tools/record-artifact.js'
      );
      return (config) => new RecordArtifactTool(config);
    }
    case MANAGED_AUTOMATION_GATE_TOOL_NAME: {
      const { ManagedAutomationGateTool } = await import(
        './managed-automation-gate-tool.js'
      );
      return (config) => new ManagedAutomationGateTool(config);
    }
    default:
      return undefined;
  }
}

/**
 * Dynamically loads only the requested admitted tool module so invoking one
 * tool (e.g. `read_file`) never parses or retains unrelated tool modules
 * (`shell`, `glob`, `web_fetch`, etc.).
 */
export async function loadManagedToolFactory(
  toolName: string,
): Promise<ToolFactory | undefined> {
  const cached = loadedToolFactories.get(toolName);
  if (cached !== undefined) return cached;
  let pending = loadingToolFactories.get(toolName);
  if (!pending) {
    pending = importToolFactory(toolName).then(
      (factory) => {
        loadingToolFactories.delete(toolName);
        if (factory !== undefined) {
          loadedToolFactories.set(toolName, factory);
        }
        return factory;
      },
      (error) => {
        loadingToolFactories.delete(toolName);
        throw error;
      },
    );
    loadingToolFactories.set(toolName, pending);
  }
  return pending;
}

export class LazyManagedToolMap
  implements ReadonlyMap<string, AnyDeclarativeTool>
{
  private readonly allowedSet: ReadonlySet<string>;

  constructor(
    private readonly allowedNames: readonly string[],
    private readonly lookupMaterialized: (
      toolName: string,
    ) => AnyDeclarativeTool | undefined,
  ) {
    this.allowedSet = new Set(allowedNames);
  }

  get size(): number {
    return this.allowedNames.length;
  }

  has(key: string): boolean {
    return this.allowedSet.has(key);
  }

  get(key: string): AnyDeclarativeTool | undefined {
    if (!this.allowedSet.has(key)) return undefined;
    return this.lookupMaterialized(key);
  }

  keys(): MapIterator<string> {
    return this.allowedNames.values();
  }

  *values(): MapIterator<AnyDeclarativeTool> {
    for (const name of this.allowedNames) {
      const tool = this.lookupMaterialized(name);
      if (tool !== undefined) yield tool;
    }
  }

  *entries(): MapIterator<[string, AnyDeclarativeTool]> {
    for (const name of this.allowedNames) {
      const tool = this.lookupMaterialized(name);
      if (tool !== undefined) yield [name, tool];
    }
  }

  [Symbol.iterator](): MapIterator<[string, AnyDeclarativeTool]> {
    return this.entries();
  }

  forEach(
    callbackfn: (
      value: AnyDeclarativeTool,
      key: string,
      map: ReadonlyMap<string, AnyDeclarativeTool>,
    ) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.entries()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }
}

/**
 * Resolves directory admission live on every call. WorkspaceContext's
 * `isPathWithinWorkspace` memoizes resolved paths, so it would keep admitting
 * a subdirectory after it is replaced by an out-of-workspace symlink.
 */
export function createManagedAdmitsDirectory(
  config: Config,
): (candidate: string) => boolean {
  const admittedRoots = config.getWorkspaceContext().getDirectories();
  return (candidate) => {
    try {
      const resolved = resolveWorkspacePath(candidate);
      return admittedRoots.some((root) => isPathWithinRoot(resolved, root));
    } catch {
      return false;
    }
  };
}

/**
 * Builds a boot-v1 ManagedToolSet that dynamically imports each tool only when
 * first invoked, avoiding eager parsing of all nine tool modules on first call.
 */
export function createLazyManagedToolSet(
  directory: string,
  sessionId: string,
  workspaceRoot: string = directory,
  workspaceContext?: WorkspaceContext,
): ManagedToolSet {
  const config = new ManagedWorkerToolConfig(
    directory,
    sessionId,
    workspaceRoot,
    workspaceContext,
  ) as unknown as Config;
  const projectDir = config.storage.getProjectDir();
  registerSessionProjectDir(sessionId, projectDir);
  const instantiated = new Map<string, AnyDeclarativeTool>();
  const allowedSet = new Set(ALL_MANAGED_TOOL_NAMES);
  // `tools.has`/`keys`/`size` expose the admitted tool names synchronously,
  // while `tools.get()` returns only tools materialized via `resolveTool()`.
  const tools = new LazyManagedToolMap(ALL_MANAGED_TOOL_NAMES, (toolName) =>
    instantiated.get(toolName),
  );

  return {
    sessionId,
    sessionRegistrationKeys: [sessionId],
    directory,
    workspaceRoot,
    projectDir,
    sessionModel: {
      model: MANAGED_WORKER_MODEL,
      identity: MANAGED_WORKER_MODEL,
    },
    admitsDirectory: createManagedAdmitsDirectory(config),
    tools,
    resolveTool: async (toolName) => {
      if (!allowedSet.has(toolName)) return undefined;
      const existing = instantiated.get(toolName);
      if (existing !== undefined) return existing;
      const factory = await loadManagedToolFactory(toolName);
      if (factory === undefined) return undefined;
      const again = instantiated.get(toolName);
      if (again !== undefined) return again;
      const created = sessionIdContext.run(sessionId, () =>
        factory(config, directory),
      );
      instantiated.set(toolName, created);
      return created;
    },
  };
}
