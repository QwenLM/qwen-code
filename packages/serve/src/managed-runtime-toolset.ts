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
import { StandardFileSystemService } from '@qwen-code/qwen-code-core/services/fileSystemService.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import { GlobTool } from '@qwen-code/qwen-code-core/tools/glob.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import { RecordArtifactTool } from '@qwen-code/qwen-code-core/tools/record-artifact.js';
import { ShellTool } from '@qwen-code/qwen-code-core/tools/shell.js';
import { TodoWriteTool } from '@qwen-code/qwen-code-core/tools/todoWrite.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import { WebFetchTool } from '@qwen-code/qwen-code-core/tools/web-fetch.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import { DEFAULT_QWEN_CUSTOM_IGNORE_FILE_NAMES } from '@qwen-code/qwen-code-core/utils/qwenIgnoreParser.js';
import {
  registerSessionModel,
  registerSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { shouldDefaultToNodePty } from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import { WorkspaceContext } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import { ManagedAutomationGateTool } from './managed-automation-gate-tool.js';
import type { ManagedToolSet } from './managed-runtime-tool-executor.js';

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
  private readonly fileSystemService: StandardFileSystemService;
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
      'managed-runtime-worker',
      'managed-runtime-worker',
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
    return 'managed-runtime-worker';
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

  getFileSystemService(): StandardFileSystemService {
    return this.fileSystemService;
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

  getFileHistoryService(): undefined {
    return undefined;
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

/**
 * The admitted tools over a configuration whose working directory and
 * workspace are `directory`, as they are when it is built. They run as
 * `sessionId`, whose project directory is registered for their shells.
 */
export function createManagedToolSet(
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
  return {
    sessionId,
    sessionRegistrationKeys: [sessionId],
    directory,
    workspaceRoot,
    projectDir,
    admitsDirectory: (candidate) =>
      config.getWorkspaceContext().isPathWithinWorkspace(candidate),
    tools: new Map(
      [
        new ReadFileTool(config),
        new WriteFileTool(config),
        new EditTool(config),
        new WebFetchTool(config, 'managed'),
        // The walk never leaves the Session, whatever the pattern spells.
        new GlobTool(config, {
          containmentRoot: directory,
          executionTimeoutMs: 5_000,
        }),
        new ShellTool(config),
        new TodoWriteTool(config),
        new RecordArtifactTool(config),
        new ManagedAutomationGateTool(config),
      ].map((tool): [string, AnyDeclarativeTool] => [tool.name, tool]),
    ),
  };
}
