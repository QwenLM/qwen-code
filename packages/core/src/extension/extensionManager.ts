/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  MCPServerConfig,
  ExtensionInstallMetadata,
} from '../config/config.js';
import { Config } from '../config/config.js';
import { validateSkillName, type SkillConfig } from '../skills/types.js';
import type { SubagentConfig, SubagentError } from '../subagents/types.js';
import type { ClaudeMarketplaceConfig } from './claude-converter.js';
import type { HookEventName, HookDefinition } from '../hooks/types.js';
import { Storage } from '../config/storage.js';
import {
  logExtensionEnable,
  logExtensionInstallEvent,
  logExtensionUninstall,
  logExtensionDisable,
} from '../telemetry/loggers.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { getErrorMessage } from '../utils/errors.js';
import { getExtensionContextFileNames } from './context-files.js';
import {
  EXTENSIONS_CONFIG_FILENAME,
  EXTENSION_SETTINGS_FILENAME,
  INSTALL_METADATA_FILENAME,
  recursivelyHydrateStrings,
  substituteHookVariables,
  performVariableReplacement,
  replacePluginRootInMarkdown,
} from './variables.js';
import {
  resolveEnvVarsInObject,
  resolveEnvVarsInObjectWithHooks,
} from '../utils/envVarResolver.js';
import { isInternalSecretEnvVar } from '../utils/sanitize-child-env.js';
import { normalizeProxyUrl } from '../utils/proxyUtils.js';
import {
  checkForExtensionUpdate,
  cloneFromGit,
  downloadFromArchiveUrl,
  downloadFromGitHubRelease,
  downloadPublicGitHubArchiveFallback,
  extractArchiveFile,
  isSupportedArchivePath,
  parseGitHubRepoForReleases,
  shouldUsePublicGitHubArchiveFallback,
} from './github.js';
import { assertDirectorySymlinksAreSafe } from './archive-safety.js';
import { downloadFromNpmRegistry } from './npm.js';
import { redactUrlCredentials } from './redaction.js';
import type { LoadExtensionContext } from './variableSchema.js';
import { Override, type AllExtensionsEnablementConfig } from './override.js';
import {
  ExtensionPreferencesStore,
  type ExtensionScope,
} from './extensionPreferences.js';
import {
  SourceRegistryStore,
  discoverPlugins,
  parseExtensionSourceType,
  type ExtensionSource,
  type DiscoveredPlugin,
} from './sourceRegistry.js';
import {
  InsecureArchiveUrlError,
  loadMarketplaceConfigFromSource,
  resolveExistingLocalExtensionSource,
  parseInstallSource,
} from './marketplace.js';
import { convertCompatibleExtension } from './extension-converter.js';
import { glob } from 'glob';
import { createHash, randomBytes } from 'node:crypto';
import { ExtensionStorage } from './storage.js';
import {
  resolveExtensionConfigLocale,
  type RawExtensionConfig,
  type LocalizableString,
} from './i18n.js';
import {
  getEnvContents,
  clearWorkspaceExtensionSettings,
  maybePromptForSettings,
  prepareWorkspaceExtensionSettings,
  promptForSetting,
  type PreparedExtensionSettingsMutation,
  validateExtensionSettingEnvVars,
} from './extensionSettings.js';
import type {
  ExtensionSetting,
  ExtensionSettingsPathOptions,
  ResolvedExtensionSetting,
} from './extensionSettings.js';
import type {
  ExtensionOriginSource,
  TelemetrySettings,
} from '../config/config.js';
import { logExtensionUpdateEvent } from '../telemetry/loggers.js';
import {
  ExtensionDisableEvent,
  ExtensionEnableEvent,
  ExtensionInstallEvent,
  ExtensionUninstallEvent,
  ExtensionUpdateEvent,
} from '../telemetry/types.js';
import { loadSkillsFromDir } from '../skills/skill-load.js';
import { loadSubagentFromDir } from '../subagents/subagent-manager.js';
import {
  loadExtensionWorkflows,
  type ExtensionWorkflowDefinition,
} from '../agents/runtime/workflow-extension.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { refreshExtensionRuntime } from './extension-runtime-refresh.js';
import {
  ExtensionStore,
  ExtensionStoreInUseError,
  canonicalizeWorkspacePath,
  isExtensionVersionSlot,
  type ExtensionActivation,
  type ExtensionActivationResult,
  type ExtensionIdentity,
  type ExtensionStoreSnapshot,
  type InitialExtensionActivation,
  type PruneUnusedVersionsOptions,
  type PruneUnusedVersionsResult,
  type WorkspaceActivation,
} from './extension-store.js';
import {
  collectDeclaredExtensionIds,
  collectWorkspaceManifestDiagnostics,
  findWorkspaceExtensionDeclaration,
  getWorkspaceExtensionsManifestPath,
  readWorkspaceExtensionsManifest,
  removeWorkspaceExtensionDeclarationIfPresent,
  resolveDeclaredInstallMetadata,
  resolveWorkspaceCommitDeclaration,
  resolveWorkspaceManifestActivation,
  resolveWorkspaceManifestActivationForName,
  setWorkspaceExtensionDeclarationEnabled,
  syncDeclaredWorkspaceExtensions,
  upsertWorkspaceExtensionDeclaration,
  type WorkspaceExtensionDeclaration,
  type WorkspaceExtensionDiagnostic,
  type WorkspaceExtensionsManifest,
} from './workspace-extension-manifest.js';
import {
  computeDirectoryContentHash,
  computeVersionKey,
  formatVersionSlot,
  getVersionedExtensionId,
  includeVersionedArtifactPath,
} from './extension-version-key.js';
import {
  AGENT_PLUGIN_MANIFEST,
  getAgentPluginSchemaStatus,
  loadAgentPluginManifest,
  loadAgentPluginMcpServers,
  loadAgentPluginSkills,
} from './agent-plugins-v1/index.js';
import { resolveContainedExistingPath } from './agent-plugins-v1/paths.js';
import {
  prepareStoredGitCredential,
  prepareStoredGitCredentialDeletion,
  removeGitCredentialSelector,
  resolveStoredGitCredential,
  writeGitCredentialSelector,
  type ExtensionGitCredential,
  type ExtensionGitCredentialSelector,
  type PreparedStoredGitCredential,
} from './extension-git-credentials.js';
import type { TokenStorageType } from '../mcp/token-storage/types.js';

const debugLogger = createDebugLogger('EXTENSIONS');

export type ExtensionPackageFormat = 'qwen' | 'agent-plugins-v1';

interface LoadedExtensionManifest {
  format: ExtensionPackageFormat;
  config: ExtensionConfig;
}

// ============================================================================
// Types and Interfaces
// ============================================================================

export enum SettingScope {
  User = 'User',
  Workspace = 'Workspace',
  System = 'System',
  SystemDefaults = 'SystemDefaults',
}

export interface ExtensionChannelConfig {
  /** Relative path to JS entry point (must export `plugin: ChannelPlugin`) */
  entry: string;
  /** Human-readable name for CLI output */
  displayName?: string;
  /** Extra config fields required beyond the shared ChannelConfig fields */
  requiredConfigFields?: string[];
}

export interface Extension {
  /** Revision of this installed artifact, independent of activation in other workspaces. */
  artifactGeneration?: number;
  /** Version slot directory name when stored under `<QWEN_HOME>/extension-versions/<name>/<versionSlot>/`. */
  versionSlot?: string;
  /** Physical directory holding `.qwen-extension-install.json` (differs from `path` for linked extensions). */
  installDir?: string;
  id: string;
  name: string;
  displayName?: string;
  version: string;
  isActive: boolean;
  path: string;
  config: ExtensionConfig;
  format?: ExtensionPackageFormat;
  installMetadata?: ExtensionInstallMetadata;

  mcpServers?: Record<string, MCPServerConfig>;
  contextFiles: string[];
  settings?: ExtensionSetting[];
  resolvedSettings?: ResolvedExtensionSetting[];
  commands?: string[];
  skills?: SkillConfig[];
  /** Runtime-only: missing skills may be discovery failures rather than removals. */
  skillsDiscoveryHasErrors?: boolean;
  agents?: SubagentConfig[];
  /** Workflow scripts this extension ships, addressed as `<name>:<meta.name>`. */
  workflows?: ExtensionWorkflowDefinition[];
  // R10-2: executor-block refusals for this extension's agent files, keyed by
  // lowercased declared name, recorded at load so a by-name dispatch can refuse
  // instead of falling through to a builtin of the same name.
  agentExecutorRefusals?: Map<string, SubagentError>;
  hooks?: { [K in HookEventName]?: HookDefinition[] };
  channels?: Record<string, ExtensionChannelConfig>;
}

export interface ExtensionConfig {
  name: string;
  version: string;
  displayName?: string;
  description?: string;
  /** Original localizable values before resolution, for runtime re-resolution on language change. */
  _rawLocalizable?: {
    displayName?: LocalizableString;
    description?: LocalizableString;
  };
  mcpServers?: Record<string, MCPServerConfig>;
  lspServers?: string | Record<string, unknown>;
  contextFileName?: string | string[];
  commands?: string | string[];
  skills?: string | string[];
  skillStates?: Record<string, boolean>;
  agents?: string | string[];
  /** Workflow directories or `.js` files; defaults to `workflows/`. */
  workflows?: string | string[];
  settings?: ExtensionSetting[];
  hooks?: { [K in HookEventName]?: HookDefinition[] };
  channels?: Record<string, ExtensionChannelConfig>;
}

export interface ExtensionUpdateInfo {
  name: string;
  originalVersion: string;
  updatedVersion: string;
  warnings?: Array<{ code: string; error: string }>;
}

export interface ExtensionCommittedWithWarningsError extends Error {
  code: 'extension_committed_with_warnings';
  committed: true;
  identity: { id: string; name: string };
  warnings: ReadonlyArray<{ code: string; error: string }>;
}

export function isExtensionCommittedWithWarningsError(
  error: unknown,
): error is ExtensionCommittedWithWarningsError {
  const candidate = error as Partial<ExtensionCommittedWithWarningsError>;
  return (
    error instanceof Error &&
    candidate.code === 'extension_committed_with_warnings' &&
    candidate.committed === true &&
    typeof candidate.identity?.id === 'string' &&
    typeof candidate.identity.name === 'string' &&
    Array.isArray(candidate.warnings)
  );
}

export interface ExtensionUpdateStatus {
  status: ExtensionUpdateState;
  processed: boolean;
}

export enum ExtensionUpdateState {
  CHECKING_FOR_UPDATES = 'checking for updates',
  UPDATED_NEEDS_RESTART = 'updated, needs restart',
  UPDATED_WITH_WARNINGS = 'updated with warnings',
  UPDATING = 'updating',
  UPDATED = 'updated',
  UPDATE_AVAILABLE = 'update available',
  UP_TO_DATE = 'up to date',
  ERROR = 'error',
  NOT_UPDATABLE = 'not updatable',
  UNKNOWN = 'unknown',
}

export type ExtensionRequestOptions = {
  extensionConfig: ExtensionConfig;
  originSource: ExtensionOriginSource;
  commands?: string[];
  skills?: SkillConfig[];
  subagents?: SubagentConfig[];
  workflows?: ExtensionWorkflowDefinition[];
  previousExtensionConfig?: ExtensionConfig;
  previousCommands?: string[];
  previousSkills?: SkillConfig[];
  previousSubagents?: SubagentConfig[];
  previousWorkflows?: ExtensionWorkflowDefinition[];
};

export interface ExtensionManagerOptions {
  /** Working directory for project-level extensions */
  workspaceDir?: string;
  /** Override list of enabled extension names (from CLI -e flag) */
  enabledExtensionOverrides?: string[];
  isWorkspaceTrusted: boolean;
  /** Locale code for resolving localizable fields (e.g., 'en', 'zh'). Defaults to 'en'. */
  locale?: string;
  telemetrySettings?: TelemetrySettings;
  /**
   * Resolved usage-statistics opt-in for the throwaway telemetry Config used
   * by lifecycle events (same chain as the main session:
   * `QWEN_USAGE_STATISTICS_ENABLED` env ?? settings.privacy.usageStatisticsEnabled
   * ?? true). Required for the `QwenLogger.getInstance` opt-out gate to close.
   */
  usageStatisticsEnabled?: boolean;
  /**
   * Resolved proxy URL forwarded to the throwaway telemetry Config so RUM
   * uploads go through the configured proxy.
   *
   * Note: `QwenLogger` is a process-wide singleton bound to the first
   * Config that opens its opt-in gate, so in a multi-workspace daemon the
   * proxy of whichever workspace logs first wins for the process lifetime;
   * later workspaces' values are ignored (pre-existing singleton behavior,
   * newly visible now that the proxy differs per workspace).
   */
  proxy?: string;
  config?: Config;
  requestConsent?: (options?: ExtensionRequestOptions) => Promise<void>;
  requestSetting?: (setting: ExtensionSetting) => Promise<string>;
  requestChoicePlugin?: (
    marketplace: ClaudeMarketplaceConfig,
  ) => Promise<string>;
  extensionStore?: ExtensionStore;
  networkPolicy?: ExtensionInstallMetadata['networkPolicy'];
}

export interface PrepareExtensionInstallOptions {
  installMetadata: ExtensionInstallMetadata;
  initialActivation: InitialExtensionActivation & {
    versioned?: true;
    skipManifestWrite?: boolean;
  };
  gitCredential?: ExtensionGitCredential;
  localSourcePath?: string;
  requestConsent?: (options?: ExtensionRequestOptions) => Promise<void>;
  requestSetting?: (setting: ExtensionSetting) => Promise<string>;
  cwd?: string;
  signal?: AbortSignal;
}

export interface PrepareExtensionUpdateOptions {
  extension: Extension;
  signal?: AbortSignal;
}

export interface PreparedExtensionMutation {
  readonly operation: 'install' | 'update';
  readonly identity: { id: string; name: string };
  readonly version: string;
  readonly expectedArtifactGeneration?: number;
  /** @internal */
  readonly installMetadata: ExtensionInstallMetadata;
  /** @internal */
  readonly config: ExtensionConfig;
  /** @internal */
  readonly previousConfig?: ExtensionConfig;
  /** @internal */
  readonly initialActivation: PrepareExtensionInstallOptions['initialActivation'];
  /** @internal */
  readonly stagingDirectory: string;
  /** @internal */
  readonly destinationDirectory: string;
  /** @internal */
  readonly versionSlot?: string;
  /** @internal */
  readonly idempotentReuse?: boolean;
  /** @internal */
  readonly currentDir: string;
  /** @internal */
  readonly cleanupPaths: readonly string[];
  /** @internal */
  readonly commitSettings?: () => Promise<void>;
  /** @internal */
  readonly discardSettings?: () => Promise<void>;
  /** @internal */
  readonly credentialStorage?: TokenStorageType;
  /** @internal */
  readonly commitGitCredential?: () => void;
  /** @internal */
  readonly discardGitCredential?: () => Promise<void>;
  /** @internal */
  settingsActivated: boolean;
  /** @internal */
  gitCredentialActivated: boolean;
  /** @internal */
  consumed: boolean;
  /** @internal */
  disposed: boolean;
}

export interface CommittedExtensionMutation {
  identity: { id: string; name: string };
  version: string;
  generation: number;
  versionKey?: string;
  versionSlot?: string;
  extension?: Extension;
  warnings?: Array<{ code: string; error: string }>;
}

export interface ExtensionStoreMutationResult extends ExtensionStoreSnapshot {
  warnings?: Array<{ code: string; error: string }>;
  updated?: boolean;
}

export type ExtensionCommitCallback = (generation: number) => void;

export class UnsupportedTurnExtensionComponentError extends Error {
  constructor() {
    super('The active extension has no managed immutable artifact');
    this.name = 'UnsupportedTurnExtensionComponentError';
  }
}

export class PreparedExtensionConsumedError extends Error {
  readonly code = 'prepared_extension_consumed';

  constructor() {
    super('Prepared extension mutation has already been consumed.');
    this.name = 'PreparedExtensionConsumedError';
  }
}

export class InvalidPreparedExtensionError extends Error {
  readonly code = 'invalid_prepared_extension';

  constructor() {
    super('Prepared extension mutation does not belong to this manager.');
    this.name = 'InvalidPreparedExtensionError';
  }
}

export class ExtensionNotUpdatableError extends Error {
  readonly code = 'extension_not_updatable';

  constructor(name: string, versioned = false) {
    super(
      versioned
        ? `Install a new version of "${name}" with --scope workspace to switch this workspace to it.`
        : `Extension "${name}" is not remotely updatable.`,
    );
    this.name = 'ExtensionNotUpdatableError';
  }
}

interface RuntimeGitCredential extends ExtensionGitCredential {
  selector?: ExtensionGitCredentialSelector;
}

export interface ExtensionMutationEvent {
  id: number;
  phase: 'start' | 'end';
  operation: string;
}

export type ExtensionMutationListener = (event: ExtensionMutationEvent) => void;

// ============================================================================
// Helper Functions
// ============================================================================

function ensureLeadingAndTrailingSlash(dirPath: string): string {
  let result = dirPath.replace(/\\/g, '/');
  if (result.charAt(0) !== '/') {
    result = '/' + result;
  }
  if (result.charAt(result.length - 1) !== '/') {
    result = result + '/';
  }
  return result;
}

function filterMcpConfig(original: MCPServerConfig): MCPServerConfig {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { trust, ...rest } = original;
  return Object.freeze(rest);
}

async function loadCommandsFromDir(dir: string): Promise<string[]> {
  const globOptions = {
    nodir: true,
    dot: true,
    follow: true,
  };

  try {
    const allFiles = await glob('**/*.{md,toml}', {
      ...globOptions,
      cwd: dir,
    });

    const commandNames = allFiles.map((file) => {
      const ext = path.extname(file);
      const relativePath = file.substring(0, file.length - ext.length);
      const commandName = relativePath
        .split(/[/\\]/)
        .map((segment) => segment.replaceAll(':', '_'))
        .join(':');

      return commandName;
    });

    return commandNames;
  } catch (error) {
    const isEnoent = (error as NodeJS.ErrnoException).code === 'ENOENT';
    const isAbortError = error instanceof Error && error.name === 'AbortError';
    if (!isEnoent && !isAbortError) {
      debugLogger.error(`Error loading commands from ${dir}:`, error);
    }
    return [];
  }
}

// ============================================================================
// ExtensionManager Class
// ============================================================================

/**
 * The loaded-extension cache holds one row per identity, so its key cannot be
 * the id alone: the id hashes the install source, and one repository installed
 * two ways (git and github-release) legitimately yields a single id under two
 * names. Name plus id is unique for both shapes — versioned siblings share a
 * name but not an id, aliased sources share an id but not a name.
 */
function extensionCacheKey(extension: { id: string; name: string }): string {
  return `${extension.name}\u0000${extension.id}`;
}

export class ExtensionManager {
  private extensionCache: Map<string, Extension> | null = null;
  private storeSnapshot: ExtensionStoreSnapshot | undefined;
  private runtimeGeneration: number | undefined;
  private cacheInitialized = false;
  private turnReaders = 0;
  private refreshing = 0;
  private readonly mutationListeners = new Set<ExtensionMutationListener>();
  private nextMutationId = 0;

  // Enablement configuration (directly implemented)
  private readonly configDir: string;
  private readonly configFilePath: string;
  private readonly enabledExtensionNamesOverride: string[];
  private readonly workspaceDir: string;
  private readonly preferencesStore: ExtensionPreferencesStore;
  private readonly sourceRegistryStore: SourceRegistryStore;
  private readonly extensionStore: ExtensionStore;
  private readonly networkPolicy?: ExtensionInstallMetadata['networkPolicy'];
  private readonly preparedMutations = new WeakSet<PreparedExtensionMutation>();
  private discoverCache: DiscoveredPlugin[] | null = null;
  private discoverCacheCwd: string | undefined;
  /** See `sourceFingerprint`. `undefined` until the first refresh commits. */
  private lastSourceFingerprint: string | undefined;
  private inFlightSourceRevalidation: Promise<boolean> | undefined;

  private withNetworkPolicy(
    installMetadata: ExtensionInstallMetadata | undefined,
  ): ExtensionInstallMetadata | undefined {
    return installMetadata && this.networkPolicy
      ? { ...installMetadata, networkPolicy: this.networkPolicy }
      : installMetadata;
  }

  private config?: Config;
  private readonly runtimeExtensionMcpServers = new WeakMap<
    Extension,
    Record<string, MCPServerConfig>
  >();
  private telemetrySettings?: TelemetrySettings;
  private usageStatisticsEnabled?: boolean;
  private proxy?: string;
  private isWorkspaceTrusted: boolean;
  private workspaceManifest: WorkspaceExtensionsManifest | null = null;
  private workspaceManifestError?: string;
  private workspaceManifestDiagnostics: WorkspaceExtensionDiagnostic[] = [];
  private readonly locale: string;
  private requestConsent: (options?: ExtensionRequestOptions) => Promise<void>;
  private requestSetting?: (setting: ExtensionSetting) => Promise<string>;
  private requestChoicePlugin: (
    marketplace: ClaudeMarketplaceConfig,
  ) => Promise<string>;

  constructor(options: ExtensionManagerOptions) {
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.locale = options.locale ?? 'en';
    this.enabledExtensionNamesOverride =
      options.enabledExtensionOverrides?.map((name) => name.toLowerCase()) ??
      [];
    this.extensionStore = options.extensionStore ?? new ExtensionStore();
    this.configDir = this.extensionStore.extensionsDir;
    this.configFilePath = path.join(
      this.configDir,
      'extension-enablement.json',
    );
    this.preferencesStore = new ExtensionPreferencesStore(
      path.join(this.configDir, 'extension-preferences.json'),
    );
    this.sourceRegistryStore = new SourceRegistryStore(
      // Keep the on-disk filename as marketplaces.json for backward
      // compatibility with sources added before the source/* rename.
      path.join(this.configDir, 'marketplaces.json'),
    );
    this.networkPolicy = options.networkPolicy;
    this.requestSetting = options.requestSetting;
    this.requestChoicePlugin =
      options.requestChoicePlugin || (() => Promise.resolve(''));
    this.requestConsent = options.requestConsent || (() => Promise.resolve());
    this.config = options.config;
    this.telemetrySettings = options.telemetrySettings;
    this.usageStatisticsEnabled = options.usageStatisticsEnabled;
    this.proxy = options.proxy;
    this.isWorkspaceTrusted = options.isWorkspaceTrusted;
  }

  /**
   * Throwaway Config used only to route extension lifecycle events through
   * the telemetry loggers. Must carry the resolved usage-statistics opt-in
   * and proxy, otherwise `QwenLogger.getInstance` (the sole opt-out gate)
   * always opens and uploads bypass the configured proxy (#12770).
   */
  private getTelemetryConfig(cwd: string): Config {
    // The Config constructor normalizes the proxy eagerly and throws for
    // values a session would reject at startup (e.g. SOCKS). Telemetry must
    // never abort the extension mutation this throwaway is built for, so
    // drop an unsupported proxy and let the upload fall back to a direct
    // connection — the pre-#12789 behavior for that case.
    let proxy: string | undefined;
    try {
      proxy = normalizeProxyUrl(this.proxy);
    } catch {
      proxy = undefined;
    }
    return new Config({
      telemetry: this.telemetrySettings,
      usageStatisticsEnabled: this.usageStatisticsEnabled,
      proxy,
      // Telemetry-only Config: the RUM logger pins its own proxy agent from
      // `config.getProxy()` at upload time, so the proxy must stay visible —
      // but installing the process-global undici dispatcher (which nothing
      // ever restores) would re-route the host process's plain `fetch` on
      // every lifecycle event. In `qwen serve` that would leak one
      // workspace's proxy into every other workspace the daemon hosts.
      installProxyDispatcher: false,
      interactive: false,
      targetDir: cwd,
      cwd,
      model: '',
      debugMode: false,
      chatRecording: false,
    });
  }

  setConfig(config: Config): void {
    this.config = config;
  }

  setRequestConsent(
    requestConsent: (options?: ExtensionRequestOptions) => Promise<void>,
  ): void {
    this.requestConsent = requestConsent;
  }

  setRequestSetting(
    requestSetting?: (setting: ExtensionSetting) => Promise<string>,
  ): void {
    this.requestSetting = requestSetting;
  }

  setRequestChoicePlugin(
    requestChoicePlugin: (
      marketplace: ClaudeMarketplaceConfig,
    ) => Promise<string>,
  ): void {
    this.requestChoicePlugin = requestChoicePlugin;
  }

  addMutationListener(listener: ExtensionMutationListener): () => void {
    this.mutationListeners.add(listener);
    return () => {
      this.mutationListeners.delete(listener);
    };
  }

  private beginMutation(operation: string): () => void {
    const id = ++this.nextMutationId;
    this.emitMutation({ id, phase: 'start', operation });
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      this.emitMutation({ id, phase: 'end', operation });
    };
  }

  private emitMutation(event: ExtensionMutationEvent): void {
    for (const listener of this.mutationListeners) {
      try {
        listener(event);
      } catch (error) {
        debugLogger.warn('Extension mutation listener failed:', error);
      }
    }
  }

  // ==========================================================================
  // Enablement functionality (directly implemented)
  // ==========================================================================

  /**
   * Validates that override extension names exist in the extensions list.
   */
  validateExtensionOverrides(extensions: Extension[]): void {
    for (const name of this.enabledExtensionNamesOverride) {
      if (name === 'none') continue;
      if (
        !extensions.some(
          (ext) => ext.config.name.toLowerCase() === name.toLowerCase(),
        )
      ) {
        debugLogger.error(`Extension not found: ${name}`);
      }
    }
  }

  /**
   * Determines if an extension is enabled based on its name and the current path.
   */
  isEnabled(extensionName: string, currentPath?: string): boolean {
    const checkPath = currentPath ?? this.workspaceDir;

    // If we have a single override called 'none', this disables all extensions.
    if (
      this.enabledExtensionNamesOverride.length === 1 &&
      this.enabledExtensionNamesOverride[0] === 'none'
    ) {
      return false;
    }

    // If we have explicit overrides, only enable those extensions.
    if (this.enabledExtensionNamesOverride.length > 0) {
      return this.enabledExtensionNamesOverride.includes(
        extensionName.toLowerCase(),
      );
    }

    // Otherwise, use the configuration settings
    const config = this.readEnablementConfig();
    const extensionConfig = config[extensionName];
    let enabled = true;
    const allOverrides = extensionConfig?.overrides ?? [];
    const lexicalPath = ensureLeadingAndTrailingSlash(checkPath);
    let canonicalPath = lexicalPath;
    try {
      canonicalPath = ensureLeadingAndTrailingSlash(
        fs.realpathSync.native(path.resolve(checkPath)),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    for (const rule of allOverrides) {
      const override = Override.fromFileRule(rule);
      if (
        override.matchesPath(lexicalPath) ||
        override.matchesPath(canonicalPath)
      ) {
        enabled = !override.isDisable;
      }
    }
    return enabled;
  }

  /**
   * Enables an extension at the specified scope.
   */
  private isCurrentTrustedWorkspace(workspacePath: string): boolean {
    return (
      this.isWorkspaceTrusted &&
      canonicalizeWorkspacePath(workspacePath) ===
        canonicalizeWorkspacePath(this.workspaceDir)
    );
  }

  private async toggleWorkspaceManifestExtension(
    name: string,
    enabled: boolean,
    currentDir: string,
  ): Promise<ExtensionStoreSnapshot | null> {
    if (!this.isWorkspaceTrusted) return null;
    const updated = await setWorkspaceExtensionDeclarationEnabled(
      currentDir,
      name,
      enabled,
    );
    if (!updated) return null;
    if (this.isCurrentTrustedWorkspace(currentDir)) {
      this.workspaceManifest = updated;
    }
    return await this.extensionStore.readSnapshot();
  }

  async enableExtension(
    name: string,
    scope: SettingScope,
    cwd?: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const currentDir = cwd ?? this.workspaceDir;
    if (
      scope === SettingScope.System ||
      scope === SettingScope.SystemDefaults
    ) {
      throw new Error('System and SystemDefaults scopes are not supported.');
    }
    await this.refreshCache();
    const extension = this.findExtensionForMutation(name, scope);
    const declaredName =
      scope === SettingScope.Workspace
        ? findWorkspaceExtensionDeclaration(this.workspaceManifest, name)?.name
        : undefined;
    if (!extension && !declaredName) {
      throw new Error(`Extension with name ${name} does not exist.`);
    }

    const endMutation = this.beginMutation('enableExtension');
    try {
      const toggledName = extension?.name ?? declaredName;
      let snapshot =
        scope === SettingScope.Workspace && toggledName
          ? await this.toggleWorkspaceManifestExtension(
              toggledName,
              true,
              currentDir,
            )
          : null;
      if (!snapshot) {
        if (!extension) {
          throw new Error(`Extension with name ${name} does not exist.`);
        }
        snapshot =
          scope === SettingScope.Workspace
            ? await this.extensionStore.setWorkspaceActivation(
                { id: extension.id, name: extension.name },
                currentDir,
                'enabled',
              )
            : await this.extensionStore.setLegacyPathActivation(
                { id: extension.id, name: extension.name },
                os.homedir(),
                'enabled',
              );
      }
      onCommitted?.(snapshot.generation);
      const config = this.getTelemetryConfig(currentDir);
      logExtensionEnable(config, new ExtensionEnableEvent(name, scope));
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  /**
   * Disables an extension at the specified scope.
   */
  async disableExtension(
    name: string,
    scope: SettingScope,
    cwd?: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const currentDir = cwd ?? this.workspaceDir;
    const config = this.getTelemetryConfig(currentDir);
    if (
      scope === SettingScope.System ||
      scope === SettingScope.SystemDefaults
    ) {
      throw new Error('System and SystemDefaults scopes are not supported.');
    }
    await this.refreshCache();
    const extension = this.findExtensionForMutation(name, scope);
    const declaredName =
      scope === SettingScope.Workspace
        ? findWorkspaceExtensionDeclaration(this.workspaceManifest, name)?.name
        : undefined;
    if (!extension && !declaredName) {
      throw new Error(`Extension with name ${name} does not exist.`);
    }

    const endMutation = this.beginMutation('disableExtension');
    try {
      const toggledName = extension?.name ?? declaredName;
      let snapshot =
        scope === SettingScope.Workspace && toggledName
          ? await this.toggleWorkspaceManifestExtension(
              toggledName,
              false,
              currentDir,
            )
          : null;
      if (!snapshot) {
        if (!extension) {
          throw new Error(`Extension with name ${name} does not exist.`);
        }
        snapshot =
          scope === SettingScope.Workspace
            ? await this.extensionStore.setWorkspaceActivation(
                { id: extension.id, name: extension.name },
                currentDir,
                'disabled',
              )
            : await this.extensionStore.setLegacyPathActivation(
                { id: extension.id, name: extension.name },
                os.homedir(),
                'disabled',
              );
      }
      onCommitted?.(snapshot.generation);
      logExtensionDisable(config, new ExtensionDisableEvent(name, scope));
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  /** Keep installed artifacts and this session's tool graph on the verified generation. */
  async acquireTurnExtensionLease(
    generation: number,
  ): Promise<() => Promise<void>> {
    if (
      this.refreshing ||
      !this.extensionCache ||
      this.runtimeGeneration !== generation ||
      this.storeSnapshot?.generation !== generation
    ) {
      throw new Error('Extension runtime generation unavailable');
    }
    if (
      this.getLoadedExtensions().some(
        (ext) =>
          ext.isActive &&
          (!ext.installMetadata ||
            ext.installMetadata.type === 'link' ||
            this.storeSnapshot?.extensions[ext.id]?.artifactGeneration ===
              undefined),
      )
    ) {
      throw new UnsupportedTurnExtensionComponentError();
    }
    this.turnReaders++;
    try {
      const release = await this.extensionStore.acquireTurnReader(
        generation,
        this.workspaceDir,
      );
      let held = true;
      return async () => {
        if (!held) return;
        await release();
        if (held) this.turnReaders--;
        held = false;
      };
    } catch (error) {
      this.turnReaders--;
      throw error;
    }
  }

  async getExtensionStoreSnapshot(): Promise<ExtensionStoreSnapshot> {
    return await this.extensionStore.readSnapshot();
  }

  getWorkspaceEnvFilePath(
    extensionId: string,
    workspacePath: string = this.workspaceDir,
  ): string {
    return this.extensionStore.workspaceEnvFilePath(extensionId, workspacePath);
  }

  getUserSettingsDirectory(extensionName: string): string {
    return this.extensionStore.userSettingsDirectory(extensionName);
  }

  getExtensionSettingsPathOptions(
    extension: Pick<
      Extension,
      | 'id'
      | 'name'
      | 'path'
      | 'installDir'
      | 'versionSlot'
      | 'config'
      | 'installMetadata'
    >,
    workspaceDir = this.workspaceDir,
  ): ExtensionSettingsPathOptions {
    const options: ExtensionSettingsPathOptions = {
      workspaceDir,
      extensionDir: extension.installDir ?? extension.path,
    };
    const declaredSettings = this.isCurrentTrustedWorkspace(workspaceDir)
      ? findWorkspaceExtensionDeclaration(
          this.workspaceManifest,
          extension.name,
        )?.declaration.settings
      : undefined;
    if (declaredSettings) {
      options.projectDefaults = declaredSettings;
    }
    if (!extension.versionSlot) return options;
    return {
      ...options,
      workspaceEnvFilePath: this.getWorkspaceEnvFilePath(
        extension.id,
        workspaceDir,
      ),
      userSettingsDir: this.getUserSettingsDirectory(extension.name),
      userSettingsKey: extension.installMetadata
        ? getExtensionId(extension.config, {
            ...extension.installMetadata,
            versionKey: undefined,
          })
        : extension.id,
    };
  }

  async pruneUnusedVersions(
    options: PruneUnusedVersionsOptions = {},
  ): Promise<PruneUnusedVersionsResult> {
    const endMutation = this.beginMutation('pruneUnusedVersions');
    try {
      const protectedIds = collectDeclaredExtensionIds(
        this.readTrustedWorkspaceManifest().manifest,
        (name, declaration) =>
          resolveDeclaredExtensionId(name, declaration, this.workspaceDir),
      );
      const result = await this.extensionStore.pruneUnusedVersions(
        options,
        protectedIds.size > 0 ? protectedIds : undefined,
      );
      if (
        !options.dryRun &&
        (result.pruned.length > 0 || result.removedWorkspaceRefs > 0)
      ) {
        const warnings = [...(result.warnings ?? [])];
        const prunedIds = new Set(result.pruned.map((item) => item.id));
        for (const item of result.pruned) {
          try {
            await clearWorkspaceExtensionSettings(item.name, item.id);
          } catch (error) {
            warnings.push({
              code: 'extension_private_data_cleanup_failed',
              error: getErrorMessage(error),
            });
          }
          this.dropCachedExtension(item.id);
        }
        for (const item of result.removedWorkspaces ?? []) {
          if (prunedIds.has(item.id)) continue;
          try {
            await clearWorkspaceExtensionSettings(item.name, item.id, {
              workspaceDir: item.workspacePath,
              workspaceEnvFilePath: this.extensionStore.workspaceEnvFilePath(
                item.id,
                item.workspacePath,
              ),
            });
          } catch (error) {
            warnings.push({
              code: 'extension_private_data_cleanup_failed',
              error: getErrorMessage(error),
            });
          }
        }
        this.applyStoreActivation(result.snapshot);
        if (warnings.length > 0) {
          return { ...result, warnings };
        }
      }
      return result;
    } finally {
      endMutation();
    }
  }

  getExtensionSkillState(
    extensionId: string,
    skillName: string,
    workspacePath: string = this.workspaceDir,
    snapshot: ExtensionStoreSnapshot | undefined = this.storeSnapshot,
  ): { defaultEnabled: boolean; workspaceEnabled: boolean | null } {
    const extension = this.findWorkspaceExtensionById(
      extensionId,
      workspacePath,
      snapshot,
    );
    const name = skillName.trim().toLowerCase();
    if (
      !extension.skills?.some(
        (skill) => skill.name.trim().toLowerCase() === name,
      )
    ) {
      throw new Error(
        `Skill "${skillName}" does not belong to extension "${extension.name}".`,
      );
    }
    const defaults = extension.config.skillStates;
    return {
      defaultEnabled:
        defaults && Object.hasOwn(defaults, name) ? defaults[name]! : true,
      workspaceEnabled: snapshot
        ? this.extensionStore.getSkillWorkspaceOverride(
            snapshot,
            extensionId,
            workspacePath,
            name,
          )
        : null,
    };
  }

  async setExtensionSkillStates(
    extensionId: string,
    workspacePath: string,
    updates: ReadonlyArray<{ name: string; state: ExtensionActivation }>,
    onCommitted?: ExtensionCommitCallback,
    beforeCommit?: () => void,
  ): Promise<ExtensionStoreMutationResult> {
    if (!Array.isArray(updates) || updates.length < 1 || updates.length > 100) {
      throw new Error('Expected between 1 and 100 skill states.');
    }
    const states = new Map<string, boolean>();
    for (const update of updates) {
      if (
        !update ||
        typeof update.name !== 'string' ||
        (update.state !== 'enabled' && update.state !== 'disabled')
      ) {
        throw new Error('Invalid skill state.');
      }
      const name = update.name.trim().toLowerCase();
      validateSkillName(name);
      if (states.has(name)) {
        throw new Error(`Duplicate skill name "${update.name}".`);
      }
      states.set(name, update.state === 'enabled');
    }

    const endMutation = this.beginMutation('setExtensionSkillStates');
    try {
      const previous = await this.refreshCacheWithSnapshot();
      const extension = this.findWorkspaceExtensionById(
        extensionId,
        workspacePath,
        previous,
      );
      for (const name of states.keys()) {
        this.getExtensionSkillState(extensionId, name, workspacePath, previous);
      }
      const snapshot = await this.extensionStore.setSkillWorkspaceOverrides(
        { id: extension.id, name: extension.name },
        workspacePath,
        Object.fromEntries(states),
        previous.extensions[extensionId]?.artifactGeneration ?? 0,
        beforeCommit,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      try {
        await this.config
          ?.getSkillManager()
          ?.refreshCache({ throwOnError: true });
      } catch (error) {
        return {
          ...snapshot,
          warnings: [
            {
              code: 'extension_runtime_refresh_failed',
              error: getErrorMessage(error),
            },
          ],
        };
      }
      return snapshot;
    } finally {
      endMutation();
    }
  }

  async getExtensionActivation(
    extensionId: string,
    workspacePath: string = this.workspaceDir,
  ): Promise<ExtensionActivationResult> {
    const snapshot = await this.extensionStore.readSnapshot();
    return this.getExtensionActivationFromSnapshot(
      extensionId,
      snapshot,
      workspacePath,
    );
  }

  getExtensionActivationFromSnapshot(
    extensionId: string,
    snapshot: ExtensionStoreSnapshot,
    workspacePath: string = this.workspaceDir,
  ): ExtensionActivationResult {
    const extension = this.findExtensionById(extensionId);
    return this.getExtensionActivationForIdentityFromSnapshot(
      { id: extension.id, name: extension.name },
      snapshot,
      workspacePath,
    );
  }

  getExtensionActivationForIdentityFromSnapshot(
    identity: ExtensionIdentity,
    snapshot: ExtensionStoreSnapshot,
    workspacePath: string = this.workspaceDir,
  ): ExtensionActivationResult {
    const activation = this.extensionStore.getActivation(
      snapshot,
      identity.id,
      identity.name,
      workspacePath,
    );
    const cliOverride =
      this.enabledExtensionNamesOverride.length > 0
        ? this.isEnabled(identity.name)
        : undefined;
    if (this.isCurrentTrustedWorkspace(workspacePath)) {
      return resolveWorkspaceManifestActivation(
        this.workspaceManifest,
        this.workspaceManifestError,
        identity,
        activation,
        (name, declaration) =>
          resolveDeclaredExtensionId(name, declaration, this.workspaceDir),
        cliOverride,
      );
    }
    if (cliOverride === undefined) return activation;
    return {
      ...activation,
      effective: cliOverride ? 'enabled' : 'disabled',
      source: 'cli_override',
    };
  }

  getExtensionActivationForNameFromSnapshot(
    name: string,
    snapshot: ExtensionStoreSnapshot,
    workspacePath: string = this.workspaceDir,
  ): ExtensionActivationResult {
    if (this.isCurrentTrustedWorkspace(workspacePath)) {
      const manifestResult = resolveWorkspaceManifestActivationForName(
        this.workspaceManifest,
        this.workspaceManifestError,
        name,
        (declaredName, declaration) =>
          resolveDeclaredExtensionId(
            declaredName,
            declaration,
            this.workspaceDir,
          ),
        (identity) =>
          this.getExtensionActivationForIdentityFromSnapshot(
            identity,
            snapshot,
            workspacePath,
          ),
        (identity) =>
          snapshot.extensions[identity.id]?.name?.toLowerCase() ===
          identity.name.toLowerCase(),
        this.enabledExtensionNamesOverride.length > 0
          ? this.isEnabled(name)
          : undefined,
      );
      if (manifestResult) return manifestResult;
    }
    const selectedId = this.extensionStore.getWorkspaceExtensionId(
      snapshot,
      name,
      workspacePath,
    );
    if (selectedId) {
      return this.getExtensionActivationForIdentityFromSnapshot(
        { id: selectedId, name: snapshot.extensions[selectedId]!.name },
        snapshot,
        workspacePath,
      );
    }
    const entry = Object.entries(snapshot.extensions).find(
      ([, policy]) => policy.name.toLowerCase() === name.toLowerCase(),
    );
    if (!entry) {
      const cliOverride = this.enabledExtensionNamesOverride.length > 0;
      return {
        default: 'enabled',
        workspace: 'inherit',
        effective:
          cliOverride && !this.isEnabled(name) ? 'disabled' : 'enabled',
        source: cliOverride ? 'cli_override' : 'default',
      };
    }
    const [id, policy] = entry;
    return this.getExtensionActivationForIdentityFromSnapshot(
      { id, name: policy.name },
      snapshot,
      workspacePath,
    );
  }

  async setExtensionDefaultActivation(
    extensionId: string,
    activation: ExtensionActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const extension = this.findExtensionById(extensionId);
    if (extension.versionSlot) {
      this.findWorkspaceExtensionById(
        extensionId,
        this.workspaceDir,
        this.storeSnapshot,
      );
    }
    const endMutation = this.beginMutation('setExtensionDefaultActivation');
    try {
      const snapshot = await this.extensionStore.setDefaultActivation(
        { id: extension.id, name: extension.name },
        activation,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(extension.name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  async setExtensionDefaultActivations(
    names: readonly string[],
    activation: ExtensionActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const endMutation = this.beginMutation('setExtensionDefaultActivations');
    try {
      const identities = this.resolveBatchExtensionIdentities(
        names,
        this.getAllLoadedExtensions().filter(
          (extension) => !extension.versionSlot,
        ),
      );
      const snapshot = await this.extensionStore.setDefaultActivations(
        identities,
        activation,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(
        `${identities.length} extensions`,
      );
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  async setExtensionActivationScope(
    extensionId: string,
    activation: InitialExtensionActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const extension =
      activation.scope === 'workspace'
        ? this.findWorkspaceExtensionById(
            extensionId,
            activation.workspacePath,
            this.storeSnapshot,
          )
        : this.findExtensionById(extensionId);
    const endMutation = this.beginMutation('setExtensionActivationScope');
    try {
      const snapshot = await this.extensionStore.setActivationScope(
        { id: extension.id, name: extension.name },
        activation,
      );
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(extension.name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  async setExtensionWorkspaceActivation(
    extensionId: string,
    workspacePath: string,
    activation: ExtensionActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const extension = this.findWorkspaceExtensionById(
      extensionId,
      workspacePath,
      this.storeSnapshot,
    );
    const endMutation = this.beginMutation('setExtensionWorkspaceActivation');
    try {
      let snapshot = await this.toggleWorkspaceManifestExtension(
        extension.name,
        activation === 'enabled',
        workspacePath,
      );
      if (!snapshot) {
        snapshot = await this.extensionStore.setWorkspaceActivation(
          { id: extension.id, name: extension.name },
          workspacePath,
          activation,
        );
      }
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(extension.name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  async setExtensionWorkspaceActivations(
    names: readonly string[],
    workspacePath: string,
    activation: WorkspaceActivation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const endMutation = this.beginMutation('setExtensionWorkspaceActivations');
    try {
      const declaredNames: string[] = [];
      const storeNames: string[] = [];
      for (const name of names) {
        const declared = this.isWorkspaceTrusted
          ? findWorkspaceExtensionDeclaration(this.workspaceManifest, name)
              ?.name
          : undefined;
        if (declared) declaredNames.push(declared);
        else storeNames.push(name);
      }
      let snapshot = await this.extensionStore.readSnapshot();
      let updated = declaredNames.length > 0;
      for (const declaredName of declaredNames) {
        const next =
          activation === 'inherit'
            ? await this.removeWorkspaceManifestEntry(
                declaredName,
                workspacePath,
                false,
              )
            : await this.toggleWorkspaceManifestExtension(
                declaredName,
                activation === 'enabled',
                workspacePath,
              );
        if (next) snapshot = next;
      }
      if (storeNames.length > 0) {
        const identities = this.resolveBatchExtensionIdentities(storeNames);
        if (activation === 'inherit') {
          const outcome = await this.extensionStore.clearWorkspaceActivations(
            identities,
            workspacePath,
          );
          snapshot = outcome.snapshot;
          updated = updated || outcome.updated;
        } else {
          snapshot = await this.extensionStore.setWorkspaceActivations(
            identities,
            workspacePath,
            activation,
          );
          updated = true;
        }
      }
      if (!updated) {
        this.applyStoreActivation(snapshot);
        return { ...snapshot, updated: false };
      }
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(
        `${names.length} extensions`,
      );
      return warning
        ? { ...snapshot, updated: true, warnings: [warning] }
        : { ...snapshot, updated: true };
    } finally {
      endMutation();
    }
  }

  private resolveBatchExtensionIdentities(
    names: readonly string[],
    extensions = this.getLoadedExtensions(),
  ): ExtensionIdentity[] {
    const loadedByName = new Map(
      extensions.map((extension) => [extension.name.toLowerCase(), extension]),
    );
    return names.map((name) => {
      const loaded = loadedByName.get(name.toLowerCase());
      return loaded
        ? { id: loaded.id, name: loaded.name }
        : { id: hashValue(name.toLowerCase()), name };
    });
  }

  private async removeWorkspaceManifestEntry(
    name: string,
    workspacePath: string,
    clearLocalSettings: boolean,
  ): Promise<ExtensionStoreSnapshot | null> {
    if (!this.isWorkspaceTrusted) return null;
    const removed = await removeWorkspaceExtensionDeclarationIfPresent(
      workspacePath,
      name,
    );
    if (!removed.removed || !removed.declaration || !removed.name) return null;
    const removedName = removed.name;
    const removedDeclaration = removed.declaration;
    const id = resolveDeclaredExtensionId(
      removedName,
      removedDeclaration,
      workspacePath,
    );
    if (clearLocalSettings) {
      const envPath = this.extensionStore.workspaceEnvFilePath(
        id,
        workspacePath,
      );
      await fs.promises.rm(envPath, { force: true }).catch(() => undefined);
      await clearWorkspaceExtensionSettings(removedName, id, {
        workspaceDir: workspacePath,
        workspaceEnvFilePath: envPath,
      }).catch(() => undefined);
    }
    if (this.isCurrentTrustedWorkspace(workspacePath)) {
      this.workspaceManifest = removed.manifest;
    }
    return await this.extensionStore.clearDeclarationWorkspaceOverrides(
      id,
      workspacePath,
    );
  }

  async clearExtensionWorkspaceActivation(
    extensionId: string,
    workspacePath: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const extension = this.findWorkspaceExtensionById(
      extensionId,
      workspacePath,
      this.storeSnapshot,
    );
    const endMutation = this.beginMutation('clearExtensionWorkspaceActivation');
    try {
      const snapshot =
        (await this.removeWorkspaceManifestEntry(
          extension.name,
          workspacePath,
          false,
        )) ??
        (await this.extensionStore.clearWorkspaceActivation(
          { id: extension.id, name: extension.name },
          workspacePath,
        ));
      onCommitted?.(snapshot.generation);
      this.applyStoreActivation(snapshot);
      const warning = await this.refreshToolsAfterActivation(extension.name);
      return warning ? { ...snapshot, warnings: [warning] } : snapshot;
    } finally {
      endMutation();
    }
  }

  /**
   * Resolve an id inside one workspace's effective view. A version slot bound
   * to another workspace carries the same name, and writing this workspace's
   * overrides into it would mis-scope the mutation and leave the other slot
   * unprunable, so anything but this workspace's selected artifact is
   * "does not exist".
   */
  private getDeclaredExtensionId(
    name: string,
    manifest: WorkspaceExtensionsManifest | null = this.workspaceManifest,
  ): string | undefined {
    const declared = findWorkspaceExtensionDeclaration(manifest, name);
    return declared
      ? resolveDeclaredExtensionId(
          declared.name,
          declared.declaration,
          this.workspaceDir,
        )
      : undefined;
  }

  private findWorkspaceExtensionById(
    extensionId: string,
    workspacePath: string,
    snapshot: ExtensionStoreSnapshot | undefined,
  ): Extension {
    const extension = this.findExtensionById(extensionId);
    if (this.isCurrentTrustedWorkspace(workspacePath)) {
      const declaredId = this.getDeclaredExtensionId(extension.name);
      if (declaredId) {
        if (declaredId !== extensionId) {
          throw new Error(`Extension with id ${extensionId} does not exist.`);
        }
        return extension;
      }
    }
    if (snapshot) {
      const selectedId = this.extensionStore.getWorkspaceExtensionId(
        snapshot,
        extension.name,
        workspacePath,
      );
      if (selectedId !== extensionId) {
        throw new Error(`Extension with id ${extensionId} does not exist.`);
      }
    } else if (extension.versionSlot) {
      throw new Error(`Extension with id ${extensionId} does not exist.`);
    }
    return extension;
  }

  private findExtensionById(extensionId: string): Extension {
    const extension =
      this.getAllLoadedExtensions().find(
        (candidate) => candidate.id === extensionId,
      ) ??
      this.getLoadedExtensions().find(
        (candidate) => candidate.id === extensionId,
      );
    if (!extension) {
      throw new Error(`Extension with id ${extensionId} does not exist.`);
    }
    return extension;
  }

  /**
   * `uninstall` takes a name or a source path, both case-insensitively (see
   * `uninstall.ts`), and a name can be installed more than once once versioned
   * siblings exist. Match the documented identifier first, then narrow among
   * the matches with the same workspace rule every other mutation uses.
   */
  private resolveUninstallIdentifier(
    extensionIdentifier: string,
    workspaceDir: string,
  ): Extension | undefined {
    const identifier = extensionIdentifier.toLowerCase();
    const matches = this.getAllLoadedExtensions().filter(
      (installed) =>
        installed.config.name.toLowerCase() === identifier ||
        installed.installMetadata?.source.toLowerCase() === identifier,
    );
    if (matches.length === 0) return undefined;
    const name = matches[0]!.name;
    const selectedId = this.storeSnapshot
      ? this.extensionStore.getWorkspaceExtensionId(
          this.storeSnapshot,
          name,
          workspaceDir,
        )
      : undefined;
    if (selectedId === undefined) {
      return matches.length === 1 ? matches[0] : undefined;
    }
    // The snapshot names exactly one artifact for this workspace and name. If
    // it is missing from the loaded matches (a selected slot whose directory
    // disappeared), fail closed instead of deleting a copy this workspace does
    // not run.
    return matches.find((installed) => installed.id === selectedId);
  }

  private findExtensionForMutation(
    name: string,
    scope: SettingScope,
  ): Extension | undefined {
    const candidates = this.getAllLoadedExtensions().filter(
      (extension) => extension.name === name,
    );
    if (scope !== SettingScope.Workspace) {
      return (
        candidates.find((extension) => !extension.versionSlot) ??
        this.selectWorkspaceExtensions(candidates, this.storeSnapshot)[0]
      );
    }
    const declaredId = this.getDeclaredExtensionId(name);
    if (declaredId) {
      return this.getAllLoadedExtensions().find(
        (extension) => extension.id === declaredId,
      );
    }
    if (this.storeSnapshot) {
      const selectedId = this.extensionStore.getWorkspaceExtensionId(
        this.storeSnapshot,
        name,
        this.workspaceDir,
      );
      if (selectedId) {
        return candidates.find((extension) => extension.id === selectedId);
      }
    }
    return candidates.find((extension) => !extension.versionSlot);
  }

  private readTrustedWorkspaceManifest(): {
    manifest: WorkspaceExtensionsManifest | null;
    error?: string;
  } {
    return this.isWorkspaceTrusted
      ? readWorkspaceExtensionsManifest(this.workspaceDir)
      : { manifest: null };
  }

  getWorkspaceExtensionManifest(): WorkspaceExtensionsManifest | null {
    return this.workspaceManifest;
  }

  getWorkspaceExtensionDiagnostics(): readonly WorkspaceExtensionDiagnostic[] {
    return this.workspaceManifestDiagnostics;
  }
  private applyStoreActivation(snapshot: ExtensionStoreSnapshot): void {
    this.storeSnapshot = snapshot;
    const allLoaded = this.getAllLoadedExtensions();
    const loadedIds = new Set(allLoaded.map((extension) => extension.id));
    for (const extension of allLoaded) {
      extension.artifactGeneration =
        snapshot.extensions[extension.id]?.artifactGeneration;
      extension.isActive =
        this.getExtensionActivationForIdentityFromSnapshot(
          { id: extension.id, name: extension.name },
          snapshot,
          this.workspaceDir,
        ).effective === 'enabled';
    }
    this.workspaceManifestDiagnostics = collectWorkspaceManifestDiagnostics(
      this.workspaceManifest,
      this.workspaceManifestError,
      loadedIds,
      (name, declaration) =>
        resolveDeclaredExtensionId(name, declaration, this.workspaceDir),
    );
  }

  private async refreshToolsAfterActivation(
    name: string,
  ): Promise<{ code: string; error: string } | undefined> {
    try {
      await this.refreshTools();
      return undefined;
    } catch (error) {
      debugLogger.warn(
        `Extension "${name}" activation changed, but runtime refresh failed: ${getErrorMessage(error)}`,
      );
      return {
        code: 'extension_runtime_refresh_failed',
        error: getErrorMessage(error),
      };
    }
  }

  // ==========================================================================
  // Favorites & scope preferences (Installed view grouping)
  // ==========================================================================

  isFavorite(name: string): boolean {
    return this.preferencesStore.isFavorite(name);
  }

  getFavorites(): string[] {
    return this.preferencesStore.getFavorites();
  }

  /** Toggles favorite state for an extension/MCP server; returns new state. */
  toggleFavorite(name: string): boolean {
    return this.preferencesStore.toggleFavorite(name);
  }

  getExtensionScope(name: string): ExtensionScope | undefined {
    if (findWorkspaceExtensionDeclaration(this.workspaceManifest, name)) {
      return 'project';
    }
    const snapshot = this.storeSnapshot;
    const selected =
      snapshot &&
      this.extensionStore.getWorkspaceExtensionId(
        snapshot,
        name,
        this.workspaceDir,
      );
    if (selected && snapshot?.extensions[selected]?.versionSlot)
      return 'project';
    return this.preferencesStore.getScope(name);
  }

  getExtensionScopes(): Record<string, ExtensionScope> {
    const scopes: Record<string, ExtensionScope> = {
      ...this.preferencesStore.getScopes(),
    };
    for (const name of Object.keys(this.workspaceManifest?.extensions ?? {})) {
      scopes[name] = 'project';
    }
    for (const extension of this.getLoadedExtensions()) {
      if (extension.versionSlot) {
        scopes[extension.name] = 'project';
      }
    }
    return scopes;
  }

  setExtensionScope(name: string, scope: ExtensionScope): void {
    const endMutation = this.beginMutation('setExtensionScope');
    try {
      this.preferencesStore.setScope(name, scope);
    } finally {
      endMutation();
    }
  }

  /** MCP servers individually disabled inside the given extension. */
  getDisabledMcpServers(extensionName: string): string[] {
    return this.preferencesStore.getDisabledMcpServers(extensionName);
  }

  setMcpServerDisabled(
    extensionName: string,
    serverName: string,
    disabled: boolean,
  ): void {
    const endMutation = this.beginMutation('setMcpServerDisabled');
    try {
      this.preferencesStore.setMcpServerDisabled(
        extensionName,
        serverName,
        disabled,
      );
    } finally {
      endMutation();
    }
  }

  // ==========================================================================
  // Marketplace registry & discovery
  // ==========================================================================

  getSources(): ExtensionSource[] {
    return this.sourceRegistryStore.read();
  }

  parseInstallSource(
    source: string,
    cwd?: string,
  ): Promise<ExtensionInstallMetadata> {
    return parseInstallSource(source, {
      networkPolicy: this.networkPolicy,
      ...(cwd === undefined ? {} : { cwd }),
    });
  }

  /**
   * Adds a marketplace source. Loads the marketplace config to resolve a
   * human-readable name (falling back to the raw source). Throws if no
   * marketplace config can be resolved from the source.
   */
  async addSource(
    source: string,
    options?: { cwd?: string },
  ): Promise<ExtensionSource> {
    const trimmed = source.trim();
    if (!trimmed) {
      throw new Error('Marketplace source cannot be empty.');
    }
    const cwd = options?.cwd;
    const normalized = await resolveExistingLocalExtensionSource(trimmed, cwd);
    const config =
      cwd === undefined
        ? await loadMarketplaceConfigFromSource(normalized, this.networkPolicy)
        : await loadMarketplaceConfigFromSource(
            normalized,
            this.networkPolicy,
            cwd,
          );
    if (!config) {
      // A "marketplace" is a Claude-format collection (.claude-plugin/
      // marketplace.json). A single extension repo (Gemini/Claude/git/npm) is
      // not a marketplace — guide the user to install it directly instead.
      let isInstallableExtension = false;
      let probeError: unknown;
      try {
        await this.parseInstallSource(trimmed, cwd);
        isInstallableExtension = true;
      } catch (error) {
        // Not a recognizable install source either; remember why so a
        // policy rejection below can surface its real reason instead of the
        // misleading "no marketplace" message.
        probeError = error;
      }
      const redacted = redactUrlCredentials(trimmed);
      if (isInstallableExtension) {
        throw new Error(
          `"${redacted}" looks like a single extension, not a marketplace. ` +
            `Install it directly with: /extensions install ${redacted}`,
        );
      }
      // A policy rejection (e.g. an insecure archive URL) is the actionable
      // diagnosis for this source — rethrow it so the user sees the reason
      // instead of the generic "No marketplace found" guidance. Note the
      // marketplace probe above has already attempted the fetch by this
      // point; rethrowing here only changes the reported reason, not the
      // request behaviour.
      if (probeError instanceof InsecureArchiveUrlError) {
        throw probeError;
      }
      throw new Error(
        `No marketplace found at "${redacted}". ` +
          `Expected a .claude-plugin/marketplace.json.`,
      );
    }

    const endMutation = this.beginMutation('addSource');
    try {
      const now = new Date().toISOString();
      const entry: ExtensionSource = {
        name: config.name || trimmed,
        source: normalized,
        type: parseExtensionSourceType(normalized),
        addedAt: now,
        lastUpdatedAt: now,
      };
      this.sourceRegistryStore.add(entry);
      this.discoverCache = null; // sources changed -> refetch on next discover
      return entry;
    } finally {
      endMutation();
    }
  }

  removeSource(name: string): boolean {
    const endMutation = this.beginMutation('removeSource');
    try {
      const removed = this.sourceRegistryStore.remove(name);
      if (removed) {
        this.discoverCache = null;
      }
      return removed;
    } finally {
      endMutation();
    }
  }

  /**
   * Records a fresh "last updated" timestamp for a marketplace and invalidates
   * the discovery cache so the next discover re-fetches it.
   */
  markSourceUpdated(name: string): ExtensionSource | undefined {
    const entry = this.getSources().find((m) => m.name === name);
    if (!entry) {
      return undefined;
    }
    const updated: ExtensionSource = {
      ...entry,
      lastUpdatedAt: new Date().toISOString(),
    };
    this.sourceRegistryStore.add(updated); // add() replaces by name
    this.discoverCache = null;
    return updated;
  }

  loadSource(
    source: string,
    options?: { cwd?: string },
  ): Promise<ClaudeMarketplaceConfig | null> {
    return options?.cwd === undefined
      ? loadMarketplaceConfigFromSource(source, this.networkPolicy)
      : loadMarketplaceConfigFromSource(
          source,
          this.networkPolicy,
          options.cwd,
        );
  }

  /**
   * Discovers all installable plugins across configured sources, marking
   * which are already installed. The fetched listing is cached for the session;
   * pass `{ refresh: true }` to force a re-fetch. The cheap `installed` flags are
   * always recomputed against the current install state.
   */
  async discoverPlugins(options?: {
    refresh?: boolean;
    cwd?: string;
  }): Promise<DiscoveredPlugin[]> {
    const installedNames = new Set(
      this.getLoadedExtensions().map((ext) => ext.name),
    );
    const cwd =
      options?.cwd === undefined ? undefined : path.resolve(options.cwd);
    if (
      this.discoverCache &&
      this.discoverCacheCwd === cwd &&
      !options?.refresh
    ) {
      return this.discoverCache.map((plugin) => ({
        ...plugin,
        installed: installedNames.has(plugin.name),
      }));
    }
    const sources = this.getSources();
    const result =
      cwd === undefined
        ? await discoverPlugins(sources, installedNames, this.networkPolicy)
        : await discoverPlugins(
            sources,
            installedNames,
            this.networkPolicy,
            cwd,
          );
    this.discoverCache = result;
    this.discoverCacheCwd = cwd;
    return result;
  }

  private readEnablementConfig(): AllExtensionsEnablementConfig {
    try {
      const content = fs.readFileSync(this.configFilePath, 'utf-8');
      return JSON.parse(content);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return {};
      }
      debugLogger.error('Error reading extension enablement config:', error);
      return {};
    }
  }

  /**
   * Refreshes the extension cache from disk.
   */
  async refreshCache(options?: { names?: string[] }): Promise<void> {
    await this.refreshCacheWithSnapshot(options);
  }

  async refreshCacheWithSnapshot(options?: {
    names?: string[];
  }): Promise<ExtensionStoreSnapshot> {
    // A read-only refresh can reuse the cache while the Store is pinned.
    // Replacing the Extension objects here would change an executing tool graph.
    if (this.turnReaders && this.storeSnapshot) return this.storeSnapshot;
    this.refreshing++;
    try {
      return await this.loadExtensionCache(options);
    } finally {
      this.refreshing--;
    }
  }

  private async loadExtensionCache(options?: {
    names?: string[];
  }): Promise<ExtensionStoreSnapshot> {
    const requestedNames = new Set(
      options?.names?.filter(Boolean).map((name) => name.toLowerCase()),
    );
    // Captured before the load, not after: an install landing mid-refresh must
    // leave the committed fingerprint stale so the next check still sees it.
    // Stamping post-load would mask that change until something else moved.
    const dirFingerprintBeforeLoad =
      requestedNames.size === 0 ? this.extensionDirFingerprint() : undefined;
    const manifestResult = this.readTrustedWorkspaceManifest();
    const { value: extensions, snapshot } =
      await this.extensionStore.readConsistent(async () => {
        const loaded = await this.loadAllInstalledExtensions(
          this.workspaceDir,
          requestedNames.size > 0 ? { names: requestedNames } : undefined,
        );
        return {
          value: loaded,
          extensions: loaded.map((extension) => ({
            id: extension.id,
            name: extension.name,
            versionSlot: extension.versionSlot,
          })),
        };
      });
    const nextCache = new Map<string, Extension>();
    extensions.forEach((extension) => {
      nextCache.set(extensionCacheKey(extension), extension);
    });
    this.extensionCache = nextCache;
    this.workspaceManifest = manifestResult.manifest;
    this.workspaceManifestError = manifestResult.error;
    const adopted = await this.markDeclaredSlotsOwned(snapshot);
    this.applyStoreActivation(adopted);
    if (!this.cacheInitialized) {
      this.runtimeGeneration =
        requestedNames.size === 0 ? adopted.generation : undefined;
      this.cacheInitialized = true;
    }
    // Only a full refresh establishes a baseline. A name-filtered refresh leaves
    // the cache partial, so claiming the whole directory is up to date would let
    // `refreshCacheIfSourcesChanged` report "unchanged" over a partial set.
    if (dirFingerprintBeforeLoad !== undefined) {
      this.lastSourceFingerprint = this.sourceFingerprint(
        dirFingerprintBeforeLoad,
      );
    }
    return adopted;
  }

  /**
   * Marks already-cached slots as declaration-owned when the current trusted
   * workspace manifest selects them, so pruning from another workspace cannot
   * reclaim an artifact a declaration still references (see #18896). New
   * declaration-owned installs and `sync` already set this marker; this closes
   * the gap for a slot adopted by a copied declaration before any sync runs.
   */
  private async markDeclaredSlotsOwned(
    snapshot: ExtensionStoreSnapshot,
  ): Promise<ExtensionStoreSnapshot> {
    if (!this.isWorkspaceTrusted || !this.workspaceManifest) return snapshot;
    let current = snapshot;
    const loadedById = new Map(
      this.getAllLoadedExtensions().map((extension) => [
        extension.id,
        extension,
      ]),
    );
    for (const [name, declaration] of Object.entries(
      this.workspaceManifest.extensions,
    )) {
      const id = resolveDeclaredExtensionId(
        name,
        declaration,
        this.workspaceDir,
      );
      const policy = current.extensions[id];
      const loaded = loadedById.get(id);
      if (policy?.versionSlot && !policy.declarationOwned && loaded) {
        try {
          current = await this.extensionStore.markDeclarationOwned({
            id,
            name: loaded.name,
          });
        } catch (error) {
          // Adoption is opportunistic: a read-only refresh must not fail
          // while another session holds a turn reader. Skip the marking and
          // retry on the next refresh instead of surfacing `extension_store_in_use`.
          if (error instanceof ExtensionStoreInUseError) return current;
          throw error;
        }
      }
    }
    return current;
  }

  /**
   * Loads the extension catalog — identity fields only (id, name, version,
   * install metadata, activation policy) — and returns it with the store's
   * snapshot. Skills, commands, agents, hooks, and context files are NOT
   * loaded, so this costs one manifest read per extension instead of a full
   * subresource scan. The inclusion set matches the full load exactly: the
   * manifest head rejects the same manifests the full load's catch rejects.
   *
   * Unlike `refreshCacheWithSnapshot`, this touches no manager state: no
   * `extensionCache` write (the entries carry no subresources, so caching
   * them would poison a shared manager) and no fingerprint baseline commit
   * (which would make a later `refreshCacheIfSourcesChanged` on a shared
   * manager report "unchanged" over a manifest-only cache). That also keeps
   * the per-request cost down — no fingerprint walk on this path.
   *
   * The fingerprint still governs invalidation for full refreshes and is
   * unaffected by this method: it covers only install metadata and manifests
   * — never skill files — so a skill-only edit does not change the catalog's
   * inputs either, which is exactly the desired behavior.
   */
  async refreshCatalogSnapshot(options?: {
    names?: string[];
  }): Promise<{ snapshot: ExtensionStoreSnapshot; extensions: Extension[] }> {
    const requestedNames = options?.names?.filter(Boolean) ?? [];
    const { value: extensions, snapshot } =
      await this.extensionStore.readConsistent(async () => {
        // Default: load all extensions from QWEN_HOME-aware user extensions
        // dir, then filter names from the manifest-only result so a filtered
        // catalog never falls back to a full subresource load.
        const loadedAll = await this.loadAllInstalledExtensions(
          this.workspaceDir,
          { manifestOnly: true },
        );
        const loaded =
          requestedNames.length > 0
            ? loadedAll.filter((extension) =>
                requestedNames.some(
                  (name) => name.toLowerCase() === extension.name.toLowerCase(),
                ),
              )
            : loadedAll;
        return {
          value: loaded,
          extensions: loaded.map((extension) => ({
            id: extension.id,
            name: extension.name,
            versionSlot: extension.versionSlot,
          })),
        };
      });
    const { manifest, error } = this.readTrustedWorkspaceManifest();
    this.workspaceManifest = manifest;
    this.workspaceManifestError = error;
    return {
      snapshot,
      extensions: this.selectWorkspaceExtensions(
        extensions,
        snapshot,
        manifest,
        Boolean(error),
      ),
    };
  }

  async refreshExtensionDetailsSnapshot(name: string): Promise<{
    snapshot: ExtensionStoreSnapshot;
    extension: Extension | null;
  }> {
    const { manifest, error } = this.readTrustedWorkspaceManifest();
    this.workspaceManifest = manifest;
    this.workspaceManifestError = error;
    const { value: extensions, snapshot } =
      await this.extensionStore.readConsistent(async () => {
        const loaded = await this.loadAllInstalledExtensions(
          this.workspaceDir,
          { detailName: name },
        );
        return {
          value: loaded,
          extensions: loaded.map(({ id, name, versionSlot }) => ({
            id,
            name,
            versionSlot,
          })),
        };
      });
    const [extension] = this.selectWorkspaceExtensions(
      extensions.filter(
        (entry) => entry.name.toLowerCase() === name.toLowerCase(),
      ),
      snapshot,
      manifest,
      Boolean(error),
    );
    return { snapshot, extension: extension ?? null };
  }

  private static stampPath(target: string, followSymlinks = true): string {
    try {
      const stats = followSymlinks ? fs.statSync(target) : fs.lstatSync(target);
      return `${stats.mtimeMs}:${stats.size}`;
    } catch {
      // Absent is a real state and must not collide with any present one —
      // otherwise deleting the last extension would look unchanged.
      return '-';
    }
  }

  /**
   * Fingerprints which extension directories exist (install / uninstall) and
   * each manifest's mtime and size (in-place edits).
   *
   * A pure function of on-disk state, deliberately independent of the current
   * cache, so the same disk yields the same value before and after a refresh.
   * A refresh never writes these paths, which is what makes it safe to commit
   * the pre-load value — see `refreshCacheWithSnapshot`.
   *
   * Deliberately cheap: one `readdir`, one manifest `stat` per entry, and a
   * sidecar read for linked entries, where `refreshCache()` parses every
   * manifest and re-lists every extension skill directory. That difference is
   * what lets a status read stay self-healing without becoming a directory
   * scan.
   *
   * mtime-and-size is the usual stat-based approximation, so an edit that
   * preserves both is not detected. That is acceptable here: this is only the
   * out-of-band safety net — mutations made through the daemon invalidate
   * explicitly and never rely on it.
   */
  private extensionDirFingerprint(): string {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.configDir);
    } catch {
      return 'dir:-';
    }
    const stampExtensionRoot = (extensionRoot: string): string => {
      const installMetadata = this.loadInstallMetadata(extensionRoot);
      const effectiveRoot =
        installMetadata?.type === 'link' &&
        typeof installMetadata.source === 'string' &&
        installMetadata.source.length > 0
          ? installMetadata.source
          : extensionRoot;
      const manifestName =
        getAgentPluginSchemaStatus(effectiveRoot) === 'unrelated'
          ? EXTENSIONS_CONFIG_FILENAME
          : AGENT_PLUGIN_MANIFEST;
      let manifestPath = path.join(effectiveRoot, manifestName);
      let followManifestSymlink = true;
      if (manifestName === AGENT_PLUGIN_MANIFEST) {
        try {
          manifestPath = resolveContainedExistingPath(
            effectiveRoot,
            manifestPath,
          );
        } catch {
          followManifestSymlink = false;
        }
      }
      return ExtensionManager.stampPath(manifestPath, followManifestSymlink);
    };
    const parts: string[] = [];
    for (const entry of entries) {
      const stamp = stampExtensionRoot(path.join(this.configDir, entry));
      // Entries with no manifest are not extensions — notably the enablement
      // file, which lives in this directory and is created lazily by the store.
      if (stamp === '-') continue;
      parts.push(`ext:${entry}:${stamp}`);
    }
    let versionedNames: string[] = [];
    try {
      versionedNames = fs.readdirSync(this.extensionStore.versionsDir);
    } catch {
      versionedNames = [];
    }
    for (const extName of versionedNames) {
      const extDir = path.join(this.extensionStore.versionsDir, extName);
      let slots: string[] = [];
      try {
        slots = fs.readdirSync(extDir);
      } catch {
        continue;
      }
      for (const slot of slots) {
        const stamp = stampExtensionRoot(path.join(extDir, slot));
        if (stamp === '-') continue;
        parts.push(`ver:${extName}/${slot}:${stamp}`);
      }
    }
    parts.push(
      `manifest:${this.isWorkspaceTrusted ? ExtensionManager.stampPath(getWorkspaceExtensionsManifestPath(this.workspaceDir), false) : 'untrusted'}`,
    );
    // Sorted so directory iteration order cannot make an unchanged set look
    // moved.
    return parts.sort().join('|');
  }

  /**
   * Fingerprints the enablement file and the store's activation state — where
   * `enable` / `disable` land.
   *
   * Unlike the directory part this is stamped *after* a refresh, because a
   * refresh writes the store itself. That is safe: store mutations hold the
   * store lock, so no external write can interleave with the refresh and be
   * masked by the post-load stamp.
   */
  private extensionStoreFingerprint(): string {
    return [
      `enablement:${ExtensionManager.stampPath(this.configFilePath)}`,
      `state:${ExtensionManager.stampPath(
        path.join(this.extensionStore.storeDir, 'state.json'),
      )}`,
    ].join('|');
  }

  private sourceFingerprint(dirFingerprint: string): string {
    return `${dirFingerprint}||${this.extensionStoreFingerprint()}`;
  }

  /**
   * Refreshes the cache only when the on-disk extension sources moved since the
   * last refresh. Returns whether a refresh actually ran.
   *
   * Extension sources have no watcher (skills do — see
   * `SkillManager.startWatching`), so read-only consumers that must not scan on
   * every call use this to stay eventually consistent with `qwen extensions
   * install` / `enable` / `disable` run outside the process.
   *
   * Concurrent callers share one refresh, so a caller can join a refresh that
   * started just before the change it cares about. That is bounded rather than
   * lost: the committed baseline is the pre-load fingerprint, so the change is
   * still visible to the next call.
   */
  async refreshCacheIfSourcesChanged(): Promise<boolean> {
    const inFlight = this.inFlightSourceRevalidation;
    if (inFlight) return await inFlight;
    const current = this.sourceFingerprint(this.extensionDirFingerprint());
    if (this.lastSourceFingerprint === current) return false;
    const revalidation = (async () => {
      // `refreshCache` commits the new baseline itself, from its pre-load
      // fingerprint. A throw leaves the old baseline in place so the next call
      // retries rather than assuming the refresh landed.
      await this.refreshCache();
      return true;
    })();
    this.inFlightSourceRevalidation = revalidation;
    const clear = () => {
      if (this.inFlightSourceRevalidation === revalidation) {
        this.inFlightSourceRevalidation = undefined;
      }
    };
    void revalidation.then(clear, clear);
    return await revalidation;
  }

  /**
   * Returns all installed extension instances across both the primary user
   * directory and the versioned store (management view).
   */
  getAllLoadedExtensions(): Extension[] {
    if (!this.extensionCache) {
      return [];
    }
    return [...this.extensionCache.values()];
  }

  /** Drops every cached identity carrying this id (see `extensionCacheKey`). */
  private dropCachedExtension(extensionId: string): void {
    if (!this.extensionCache) return;
    const suffix = `\u0000${extensionId}`;
    for (const key of [...this.extensionCache.keys()]) {
      if (key.endsWith(suffix)) this.extensionCache.delete(key);
    }
  }

  /**
   * Returns the workspace-scoped effective extension view: at most one entry
   * per case-insensitive extension name, preferring the active version for the
   * current workspace, then a non-versioned primary copy.
   */
  getLoadedExtensions(): Extension[] {
    return this.selectWorkspaceExtensions(
      this.getAllLoadedExtensions(),
      this.storeSnapshot,
    );
  }

  getExtensionsForUpdate(): Extension[] {
    const byName = new Map(
      this.getLoadedExtensions().map((extension) => [
        extension.name,
        extension,
      ]),
    );
    for (const extension of this.getAllLoadedExtensions()) {
      if (!extension.versionSlot) byName.set(extension.name, extension);
    }
    return [...byName.values()];
  }

  getRuntimeMcpServers(
    extension: Extension,
  ): Record<string, MCPServerConfig> | undefined {
    return (
      this.runtimeExtensionMcpServers.get(extension) ??
      extension.config.mcpServers
    );
  }

  selectWorkspaceExtensions(
    extensions: readonly Extension[],
    snapshot: ExtensionStoreSnapshot | undefined,
    manifest: WorkspaceExtensionsManifest | null = this.workspaceManifest,
    manifestInvalid: boolean = manifest === null &&
      Boolean(this.workspaceManifestError),
  ): Extension[] {
    const byName = new Map<string, Extension>();
    const selected = snapshot
      ? this.extensionStore.getWorkspaceExtensionIds(
          snapshot,
          this.workspaceDir,
        )
      : undefined;
    for (const extension of extensions) {
      const key = extension.name.toLowerCase();
      const declaredId = this.getDeclaredExtensionId(extension.name, manifest);
      if (declaredId) {
        if (extension.id === declaredId) byName.set(key, extension);
        continue;
      }
      if (manifestInvalid) continue;
      if (selected) {
        // The snapshot names exactly one artifact per workspace and name.
        // Never seed a name from an arbitrary slot: another workspace's
        // version, or this workspace's selected slot whose artifact is
        // missing, must stay invisible rather than surface as this
        // workspace's extension and be mutated through it.
        const selectedId = selected.get(key);
        if (selectedId !== undefined) {
          if (extension.id === selectedId) byName.set(key, extension);
          continue;
        }
        if (extension.versionSlot) continue;
        if (!byName.has(key)) byName.set(key, extension);
        continue;
      }
      const existing = byName.get(key);
      if (!existing) {
        byName.set(key, extension);
        continue;
      }
      if (extension.isActive !== existing.isActive) {
        if (extension.isActive) byName.set(key, extension);
        continue;
      }
      if (!extension.versionSlot && existing.versionSlot) {
        byName.set(key, extension);
      }
    }
    return [...byName.values()];
  }

  private async loadAllInstalledExtensions(
    workspaceDir: string,
    options: {
      manifestOnly?: boolean;
      detailName?: string;
      names?: ReadonlySet<string>;
    } = {},
  ): Promise<Extension[]> {
    const [primary, versioned] = await Promise.allSettled([
      this.loadExtensionsFromExtensionsDir(
        this.configDir,
        workspaceDir,
        options,
      ),
      this.loadExtensionsFromVersionsDir(
        this.extensionStore.versionsDir,
        workspaceDir,
        options,
      ),
    ]);
    // Drain both scans before a failure can release the store read lock.
    if (primary.status === 'rejected') throw primary.reason;
    if (versioned.status === 'rejected') throw versioned.reason;
    return [...primary.value, ...versioned.value];
  }

  private async loadExtensionsFromVersionsDir(
    versionsDir: string,
    workspaceDir: string,
    options: {
      manifestOnly?: boolean;
      detailName?: string;
      names?: ReadonlySet<string>;
    } = {},
  ): Promise<Extension[]> {
    let extNames: string[];
    try {
      extNames = fs.readdirSync(versionsDir);
    } catch {
      return [];
    }
    const slots = extNames.flatMap((extName) => {
      const extNameDir = path.join(versionsDir, extName);
      try {
        if (!fs.statSync(extNameDir).isDirectory()) return [];
        return fs
          .readdirSync(extNameDir, { withFileTypes: true })
          .filter(
            (slot) => slot.isDirectory() && isExtensionVersionSlot(slot.name),
          )
          .map((slot) => ({
            dir: path.join(extNameDir, slot.name),
            versionSlot: slot.name,
          }));
      } catch {
        return [];
      }
    });
    return this.loadExtensionDirs(slots, workspaceDir, options);
  }

  private async loadExtensionDirs(
    entries: ReadonlyArray<{ dir: string; versionSlot?: string }>,
    workspaceDir: string,
    options: {
      manifestOnly?: boolean;
      detailName?: string;
      names?: ReadonlySet<string>;
    },
  ): Promise<Extension[]> {
    const extensions: Extension[] = [];
    const batchSize = 4;
    for (let offset = 0; offset < entries.length; offset += batchSize) {
      // Drain in-flight loads before a failure can release the store read lock.
      const results = await Promise.allSettled(
        entries
          .slice(offset, offset + batchSize)
          .map((entry) =>
            this.loadExtension(
              { extensionDir: entry.dir, workspaceDir },
              entry.versionSlot
                ? { ...options, versionSlot: entry.versionSlot }
                : options,
            ),
          ),
      );
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        if (result.value != null) extensions.push(result.value);
      }
    }
    return extensions;
  }

  // ==========================================================================
  // Extension loading methods
  // ==========================================================================

  async loadExtensionsFromDir(dir: string): Promise<Extension[]> {
    const storage = new Storage(dir);
    return this.loadExtensionsFromExtensionsDir(
      storage.getExtensionsDir(),
      dir,
    );
  }

  private async loadExtensionsFromExtensionsDir(
    extensionsDir: string,
    workspaceDir: string,
    options: {
      manifestOnly?: boolean;
      detailName?: string;
      names?: ReadonlySet<string>;
    } = {},
  ): Promise<Extension[]> {
    let subdirs: string[];
    try {
      subdirs = fs.readdirSync(extensionsDir);
    } catch {
      return [];
    }
    return this.loadExtensionDirs(
      subdirs.map((subdir) => ({
        dir: path.join(extensionsDir, subdir),
      })),
      workspaceDir,
      options,
    );
  }

  /**
   * Loads everything an extension's manifest itself provides: install
   * metadata, the parsed (and env-resolved) config, the extension id, and the
   * base `Extension` object. Everything sourced from subresource directories
   * (skills, commands, agents, hooks, context files) is left to the caller.
   *
   * The agent-plugins-v1 MCP load always runs here because its throws are
   * part of this head's rejection set — skipping it would change which
   * extensions a caller sees. With `createDataDir` (the default) a
   * successful load also mkdirs the plugin data root; catalog-style callers
   * pass `false` so a read-only refresh performs no write.
   */
  private async loadExtensionManifestHead(
    context: LoadExtensionContext,
    options: { createDataDir?: boolean; names?: ReadonlySet<string> } = {},
  ): Promise<{
    extension: Extension;
    loadedManifest: LoadedExtensionManifest;
  }> {
    const { extensionDir } = context;
    const installMetadata = this.loadInstallMetadata(extensionDir);
    let effectiveExtensionPath = extensionDir;

    if (
      installMetadata?.type === 'link' &&
      typeof installMetadata.source === 'string' &&
      installMetadata.source.length > 0
    ) {
      effectiveExtensionPath = installMetadata.source;
    }

    try {
      return await this.loadExtensionManifestHeadResolved(
        context,
        installMetadata,
        effectiveExtensionPath,
        options,
      );
    } catch (error) {
      // Name the path where the failure actually happened — the linked
      // source for linked installs, not the install dir that only holds the
      // metadata sidecar. loadExtension's catch surfaces this for its skip
      // warning.
      const withManifestPath = error as Error & { manifestPath?: string };
      if (!withManifestPath.manifestPath) {
        withManifestPath.manifestPath = effectiveExtensionPath;
      }
      throw error;
    }
  }

  private async loadExtensionManifestHeadResolved(
    context: LoadExtensionContext,
    installMetadata: ExtensionInstallMetadata | undefined,
    effectiveExtensionPath: string,
    options: { createDataDir?: boolean; names?: ReadonlySet<string> },
  ): Promise<{
    extension: Extension;
    loadedManifest: LoadedExtensionManifest;
  }> {
    const { workspaceDir } = context;
    const loadedManifest = this.loadExtensionManifest({
      extensionDir: effectiveExtensionPath,
      workspaceDir,
    });
    let config = loadedManifest.config;
    if (loadedManifest.format === 'qwen') {
      config = resolveEnvVarsInObjectWithHooks(config);
    }
    const extensionId = getExtensionId(config, installMetadata);
    if (loadedManifest.format === 'agent-plugins-v1') {
      // The MCP load runs on the manifest-only path too (with its data-dir
      // creation disabled): its throws are part of the head's rejection set,
      // so skipping it there would make the catalog list extensions the full
      // load skips — e.g. a plugin whose mcp.json is a path-escaping symlink.
      // With createDataDir (the default) a successful load also mkdirs the
      // plugin data root for stdio servers.
      config = {
        ...config,
        mcpServers: await loadAgentPluginMcpServers(
          effectiveExtensionPath,
          this.extensionStore.agentPluginDataRoot(extensionId),
          {
            createDataDir:
              options.createDataDir !== false &&
              (options.names?.has(config.name.toLowerCase()) ?? true),
          },
        ),
      };
    }

    const extension: Extension = {
      id: extensionId,
      name: config.name,
      displayName: config.displayName,
      version:
        config.version ||
        installMetadata?.marketplaceConfig?.metadata?.version ||
        '1.0.0',
      path: effectiveExtensionPath,
      installDir: context.extensionDir,
      format: loadedManifest.format,
      installMetadata,
      isActive: this.isEnabled(config.name, this.workspaceDir),
      config,
      settings: config.settings,
      contextFiles: [],
    };

    if (config.mcpServers) {
      extension.mcpServers = Object.fromEntries(
        Object.entries(config.mcpServers).map(([key, value]) => [
          key,
          filterMcpConfig(value),
        ]),
      );
    }

    if (loadedManifest.format === 'qwen' && config.channels) {
      extension.channels = config.channels;
    }

    return { extension, loadedManifest };
  }

  async loadExtension(
    context: LoadExtensionContext,
    options: {
      throwOnError?: boolean;
      manifestOnly?: boolean;
      detailName?: string;
      names?: ReadonlySet<string>;
      versionSlot?: string;
    } = {},
  ): Promise<Extension | null> {
    const { extensionDir } = context;
    if (!fs.statSync(extensionDir).isDirectory()) {
      return null;
    }

    let extension: Extension | undefined;
    try {
      // Destructured separately so `extension` stays visible in the catch
      // below for the skip warning's path.
      const head = await this.loadExtensionManifestHead(context, {
        createDataDir:
          !options.manifestOnly && options.detailName === undefined,
        names: options.names,
      });
      extension = head.extension;
      if (options.versionSlot) extension.versionSlot = options.versionSlot;
      if (options.names && !options.names.has(extension.name.toLowerCase())) {
        return null;
      }

      if (
        options.manifestOnly ||
        (options.detailName !== undefined &&
          extension.name.toLowerCase() !== options.detailName.toLowerCase())
      ) {
        // Catalog-style loads: everything after the head is subresource work
        // the catalog never reads, and skipping it here keeps the inclusion
        // set identical to the full load — the head throws for the same
        // manifests the full load's catch would reject, so both paths list
        // exactly the same extensions.
        return extension;
      }

      const { loadedManifest } = head;
      const config = extension.config;
      const effectiveExtensionPath = extension.path;
      if (
        options.versionSlot &&
        this.isWorkspaceTrusted &&
        loadedManifest.config.mcpServers &&
        config.settings?.length
      ) {
        try {
          const stored = await getEnvContents(
            config,
            extension.id,
            this.getExtensionSettingsPathOptions(
              extension,
              context.workspaceDir,
            ),
          );
          const values = Object.fromEntries(
            config.settings
              .map((setting) => setting.envVar)
              .filter(
                (key) =>
                  Object.hasOwn(stored, key) && !isInternalSecretEnvVar(key),
              )
              .map((key) => [key, stored[key]!]),
          );
          this.runtimeExtensionMcpServers.set(
            extension,
            Object.fromEntries(
              Object.entries(loadedManifest.config.mcpServers).map(
                ([name, server]) => {
                  const hydrated = resolveEnvVarsInObject(server, values);
                  return [
                    name,
                    {
                      ...hydrated,
                      ...(server.command
                        ? { env: { ...values, ...hydrated.env } }
                        : {}),
                    },
                  ];
                },
              ),
            ),
          );
        } catch {
          debugLogger.warn(
            `Could not read runtime settings for extension "${extension.name}".`,
          );
        }
      }

      const onSkillsDiscoveryError = () => {
        head.extension.skillsDiscoveryHasErrors = true;
      };
      if (loadedManifest.format === 'agent-plugins-v1') {
        extension.commands = [];
        extension.skills = await loadAgentPluginSkills(
          effectiveExtensionPath,
          onSkillsDiscoveryError,
        );
        extension.agents = [];
        // The Agent Plugins v1 schema defines no workflows.
        extension.workflows = [];
      } else {
        const agentExecutorRefusals = new Map<string, SubagentError>();
        const results = await Promise.allSettled([
          loadCommandsFromDir(`${effectiveExtensionPath}/commands`).then(
            (commands) => {
              head.extension.commands = commands;
              head.extension.contextFiles = getExtensionContextFileNames(
                head.extension,
              )
                .map((contextFileName) =>
                  path.join(effectiveExtensionPath, contextFileName),
                )
                .filter((contextFilePath) => fs.existsSync(contextFilePath));
            },
          ),
          loadSkillsFromDir(
            `${effectiveExtensionPath}/skills`,
            onSkillsDiscoveryError,
          ).then((skills) => {
            head.extension.skills = skills;
          }),
          loadSubagentFromDir(
            `${effectiveExtensionPath}/agents`,
            agentExecutorRefusals,
          ).then((agents) => {
            head.extension.agents = agents;
            head.extension.agentExecutorRefusals = agentExecutorRefusals;
          }),
          loadExtensionWorkflows(
            effectiveExtensionPath,
            { name: config.name, displayName: config.displayName },
            config.workflows,
          ).then((workflows) => {
            head.extension.workflows = workflows;
          }),
        ]);
        // Drain reads before a failure can release the store's read lock.
        for (const result of results) {
          if (result.status === 'rejected') throw result.reason;
        }
      }

      if (
        loadedManifest.format === 'qwen' &&
        config.hooks &&
        typeof config.hooks !== 'string'
      ) {
        // Process the hooks to substitute variables like ${CLAUDE_PLUGIN_ROOT}
        extension.hooks = this.substituteHookVariables(
          config.hooks,
          effectiveExtensionPath,
        );
      }

      // Also load hooks from hooks directory or from config.hooks string path if available and not already set
      if (loadedManifest.format === 'qwen' && !extension.hooks) {
        const hooksDir = path.join(effectiveExtensionPath, 'hooks');
        const hooksJsonPath = path.join(hooksDir, 'hooks.json');

        const configHooksPath =
          typeof config.hooks === 'string'
            ? path.isAbsolute(config.hooks)
              ? config.hooks
              : path.join(effectiveExtensionPath, config.hooks)
            : null;

        if (
          fs.existsSync(hooksJsonPath) ||
          (configHooksPath && fs.existsSync(configHooksPath))
        ) {
          const hooksFilePath =
            configHooksPath && fs.existsSync(configHooksPath)
              ? configHooksPath
              : hooksJsonPath;

          try {
            const hooksContent = fs.readFileSync(hooksFilePath, 'utf-8');
            const parsedHooks = JSON.parse(hooksContent.replace(/^\uFEFF/, ''));

            let hooksData;
            if (parsedHooks.hooks && typeof parsedHooks.hooks === 'object') {
              hooksData = parsedHooks.hooks as {
                [K in HookEventName]?: HookDefinition[];
              };
            } else {
              // Assume the entire file content is the hooks object
              hooksData = parsedHooks as {
                [K in HookEventName]?: HookDefinition[];
              };
            }

            // Process the hooks to substitute variables like ${CLAUDE_PLUGIN_ROOT}
            extension.hooks = this.substituteHookVariables(
              hooksData,
              effectiveExtensionPath,
            );
          } catch (error) {
            debugLogger.warn(
              `Failed to parse hooks file ${hooksJsonPath}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }

      return extension;
    } catch (e) {
      if (options.throwOnError) throw e;
      debugLogger.warn(
        `Warning: Skipping extension in ${(e as Error & { manifestPath?: string }).manifestPath ?? extension?.path ?? extensionDir}: ${getErrorMessage(
          e,
        )}`,
      );
      return null;
    }
  }

  /**
   * Substitute variables in hook configurations, particularly ${CLAUDE_PLUGIN_ROOT}
   */
  private substituteHookVariables(
    hooks: { [K in HookEventName]?: HookDefinition[] } | undefined,
    extensionPath: string,
  ): { [K in HookEventName]?: HookDefinition[] } | undefined {
    return substituteHookVariables(hooks, extensionPath);
  }

  loadInstallMetadata(
    extensionDir: string,
  ): ExtensionInstallMetadata | undefined {
    const metadataFilePath = path.join(extensionDir, INSTALL_METADATA_FILENAME);
    try {
      const configContent = fs.readFileSync(metadataFilePath, 'utf-8');
      const metadata = JSON.parse(configContent) as ExtensionInstallMetadata;
      return metadata;
    } catch (_e) {
      return undefined;
    }
  }

  loadExtensionConfig(context: LoadExtensionContext): ExtensionConfig {
    return this.loadExtensionManifest(context).config;
  }

  private loadExtensionManifest(
    context: LoadExtensionContext,
  ): LoadedExtensionManifest {
    const { extensionDir, workspaceDir = this.workspaceDir } = context;
    const agentPluginStatus = getAgentPluginSchemaStatus(extensionDir);
    if (agentPluginStatus !== 'unrelated') {
      try {
        return {
          format: 'agent-plugins-v1',
          config: loadAgentPluginManifest(extensionDir),
        };
      } catch (error) {
        throw new Error(
          `Failed to load Agent Plugins manifest from ${path.join(extensionDir, 'plugin.json')}: ${getErrorMessage(error)}`,
        );
      }
    }

    const configFilePath = path.join(extensionDir, EXTENSIONS_CONFIG_FILENAME);
    if (!fs.existsSync(configFilePath)) {
      throw new Error(`Configuration file not found at ${configFilePath}`);
    }
    try {
      const configContent = fs.readFileSync(configFilePath, 'utf-8');
      const parsedConfig = JSON.parse(configContent.replace(/^\uFEFF/, ''));
      const skillStates = parseSkillStates(parsedConfig?.skillStates);
      const rawConfig = recursivelyHydrateStrings(parsedConfig, {
        extensionPath: extensionDir,
        CLAUDE_PLUGIN_ROOT: extensionDir,
        workspacePath: workspaceDir,
        '/': path.sep,
        pathSeparator: path.sep,
      }) as unknown as RawExtensionConfig;

      const config = resolveExtensionConfigLocale(rawConfig, this.locale);
      if (skillStates !== undefined) config.skillStates = skillStates;

      if (!config.name) {
        throw new Error(
          `Invalid configuration in ${configFilePath}: missing "name"`,
        );
      }
      validateName(config.name);
      validateExtensionSettingEnvVars(config.settings);
      return { format: 'qwen', config };
    } catch (e) {
      throw new Error(
        `Failed to load extension config from ${configFilePath}: ${getErrorMessage(
          e,
        )}`,
      );
    }
  }

  // ==========================================================================
  // Extension installation/uninstallation
  // ==========================================================================

  /**
   * Installs an extension.
   */
  async installExtension(
    installMetadata: ExtensionInstallMetadata,
    requestConsent?: (options?: ExtensionRequestOptions) => Promise<void>,
    requestSetting?: (setting: ExtensionSetting) => Promise<string>,
    cwd?: string,
    previousExtensionConfig?: ExtensionConfig,
    initialActivation: PrepareExtensionInstallOptions['initialActivation'] = {
      scope: 'user',
    },
    signal?: AbortSignal,
  ): Promise<Extension> {
    if (!previousExtensionConfig) {
      const endMutation = this.beginMutation('installExtension');
      let prepared: PreparedExtensionMutation | undefined;
      try {
        prepared = await this.prepareExtensionInstall({
          installMetadata,
          initialActivation,
          ...(requestConsent ? { requestConsent } : {}),
          ...(requestSetting ? { requestSetting } : {}),
          ...(cwd ? { cwd } : {}),
          ...(signal ? { signal } : {}),
        });
        const committed = await this.commitPreparedExtensionInternal(
          prepared,
          false,
        );
        const warnings = committed.warnings ?? [];
        if (!committed.extension || warnings.length > 0) {
          const reloadWarning = committed.warnings?.find(
            (warning) => warning.code === 'extension_reload_failed',
          );
          const firstWarning = reloadWarning ?? warnings[0];
          const error = new Error(
            `Extension "${prepared.identity.name}" committed with warnings${
              firstWarning
                ? `: ${firstWarning.code}: ${firstWarning.error}`
                : '.'
            }`,
            firstWarning ? { cause: new Error(firstWarning.error) } : undefined,
          ) as ExtensionCommittedWithWarningsError;
          error.code = 'extension_committed_with_warnings';
          error.committed = true;
          error.identity = committed.identity;
          error.warnings = warnings;
          throw error;
        }
        return committed.extension;
      } finally {
        if (prepared) await this.disposePreparedExtension(prepared);
        endMutation();
      }
    }
    return (await this.installExtensionInternal(
      installMetadata,
      requestConsent,
      requestSetting,
      cwd,
      previousExtensionConfig,
      initialActivation,
      signal,
      false,
      true,
    )) as Extension;
  }

  async prepareExtensionInstall(
    options: PrepareExtensionInstallOptions,
  ): Promise<PreparedExtensionMutation> {
    return (await this.installExtensionInternal(
      { ...options.installMetadata },
      options.requestConsent,
      options.requestSetting,
      options.cwd,
      undefined,
      options.initialActivation,
      options.signal,
      true,
      false,
      options.localSourcePath,
      options.gitCredential,
    )) as PreparedExtensionMutation;
  }

  private async prepareExtensionUpdateFromState(
    extension: Extension,
    signal?: AbortSignal,
  ): Promise<PreparedExtensionMutation> {
    if (extension.versionSlot) {
      throw new ExtensionNotUpdatableError(extension.name, true);
    }
    const installMetadata = this.loadInstallMetadata(extension.path);
    if (!installMetadata?.type || installMetadata.type === 'link') {
      throw new Error(`Extension ${extension.name} cannot be updated.`);
    }
    if (installMetadata.type === 'snapshot') {
      throw new ExtensionNotUpdatableError(extension.name);
    }
    const previousConfig = this.loadExtensionConfig({
      extensionDir: extension.path,
    });
    let gitCredential: RuntimeGitCredential | undefined;
    if (installMetadata.credentialPersistence === 'stored') {
      const stored = await resolveStoredGitCredential(extension.path);
      gitCredential = {
        ...stored.credential,
        persistence: 'stored',
        selector: stored.selector,
      };
    }
    return (await this.installExtensionInternal(
      // An update must resolve the latest release, not re-resolve the version
      // recorded from the previous install (`releaseTag`); the npm downloader
      // otherwise pins to that stale tag.
      { ...installMetadata, releaseTag: undefined },
      undefined,
      undefined,
      undefined,
      previousConfig,
      { scope: 'user' },
      signal,
      true,
      false,
      undefined,
      gitCredential,
    )) as PreparedExtensionMutation;
  }

  /**
   * Stage a replacement for a local installation whose original archive may
   * have been removed. Keep the installed source identity so the store can
   * preserve workspace activations and settings during the update.
   */
  async prepareLocalArchiveUpdate(options: {
    extension: Extension;
    archivePath: string;
    archiveSha256: string;
    signal?: AbortSignal;
  }): Promise<PreparedExtensionMutation> {
    const { extension, archivePath, signal } = options;
    const installMetadata = this.loadInstallMetadata(extension.path);
    if (
      installMetadata?.type !== 'local' ||
      !path.isAbsolute(archivePath) ||
      !isSupportedArchivePath(archivePath)
    ) {
      throw new ExtensionNotUpdatableError(extension.name);
    }
    const previousConfig = this.loadExtensionConfig({
      extensionDir: extension.path,
    });
    if (
      !previousConfig ||
      previousConfig.version !== extension.version ||
      getExtensionId(previousConfig, installMetadata) !== extension.id
    ) {
      throw new Error('Installed extension changed before preparation.');
    }
    return (await this.installExtensionInternal(
      { ...installMetadata, archiveSha256: options.archiveSha256 },
      undefined,
      undefined,
      undefined,
      previousConfig,
      { scope: 'user' },
      signal,
      true,
      false,
      archivePath,
    )) as PreparedExtensionMutation;
  }

  async prepareExtensionUpdate(
    options: PrepareExtensionUpdateOptions,
  ): Promise<
    | { upToDate: true; extension: Extension }
    | { upToDate: false; prepared: PreparedExtensionMutation }
  > {
    const installMetadata = this.withNetworkPolicy(
      options.extension.installMetadata,
    );
    const extension =
      installMetadata === options.extension.installMetadata
        ? options.extension
        : { ...options.extension, installMetadata };
    const state = await checkForExtensionUpdate(
      extension,
      this,
      options.signal,
    );
    if (state === ExtensionUpdateState.UP_TO_DATE) {
      return { upToDate: true, extension: options.extension };
    }
    if (state === ExtensionUpdateState.NOT_UPDATABLE) {
      throw new ExtensionNotUpdatableError(
        extension.name,
        extension.versionSlot !== undefined,
      );
    }
    if (state !== ExtensionUpdateState.UPDATE_AVAILABLE) {
      throw new Error(
        `Extension "${options.extension.name}" update check returned ${state}.`,
      );
    }
    return {
      upToDate: false,
      prepared: await this.prepareExtensionUpdateFromState(
        options.extension,
        options.signal,
      ),
    };
  }

  private async installExtensionInternal(
    installMetadata: ExtensionInstallMetadata,
    requestConsent:
      | ((options?: ExtensionRequestOptions) => Promise<void>)
      | undefined,
    requestSetting:
      | ((setting: ExtensionSetting) => Promise<string>)
      | undefined,
    cwd: string | undefined,
    previousExtensionConfig: ExtensionConfig | undefined,
    initialActivation: PrepareExtensionInstallOptions['initialActivation'],
    signal: AbortSignal | undefined,
    prepareOnly: boolean,
    emitMutation: boolean,
    localSourcePathOverride?: string,
    gitCredential?: RuntimeGitCredential,
  ): Promise<Extension | PreparedExtensionMutation> {
    if (localSourcePathOverride && installMetadata.type !== 'local') {
      throw new Error('A local source path requires a local install.');
    }
    installMetadata = this.withNetworkPolicy(installMetadata)!;
    const remoteGitInstall =
      installMetadata.type === 'git' ||
      installMetadata.type === 'github-release';
    if (gitCredential && !remoteGitInstall) {
      throw new Error('Git credentials require an HTTPS Git install source.');
    }
    if (gitCredential?.persistence === 'one_time' && previousExtensionConfig) {
      throw new ExtensionNotUpdatableError(previousExtensionConfig.name);
    }
    if (gitCredential && !installMetadata.installId) {
      installMetadata.installId = randomBytes(32).toString('hex');
    }
    const currentDir = cwd ?? this.workspaceDir;
    const telemetryConfig = this.getTelemetryConfig(currentDir);
    let extension: Extension | null;
    const redactedInstallSource =
      gitCredential?.persistence === 'one_time'
        ? 'credentialed HTTPS Git source'
        : redactUrlCredentials(installMetadata.source);

    const isUpdate = !!previousExtensionConfig;
    const previousPolicy = previousExtensionConfig
      ? (await this.extensionStore.readSnapshot()).extensions[
          getExtensionId(previousExtensionConfig, installMetadata)
        ]
      : undefined;
    if (previousPolicy?.versionSlot && previousExtensionConfig) {
      throw new ExtensionNotUpdatableError(previousExtensionConfig.name, true);
    }
    const expectedArtifactGeneration = isUpdate
      ? (previousPolicy?.artifactGeneration ?? 0)
      : undefined;
    // Recheck the version after capturing the generation that guards commit.
    if (
      previousExtensionConfig &&
      localSourcePathOverride &&
      this.loadExtensionConfig({
        extensionDir: path.join(this.configDir, previousExtensionConfig.name),
      })?.version !== previousExtensionConfig.version
    ) {
      throw new Error('Installed extension changed during preparation.');
    }
    let newExtensionConfig: ExtensionConfig | null = null;
    let localSourcePath: string | undefined;
    let tempDir: string | undefined;
    let convertedSourcePath: string | undefined;
    let stagingPath: string | undefined;
    let archiveSymlinksValidated = false;
    let preparedSettings: PreparedExtensionSettingsMutation | undefined;
    let preparedGitCredential: PreparedStoredGitCredential | undefined;

    let ownershipTransferred = false;
    const endMutation = emitMutation
      ? this.beginMutation('installExtension')
      : () => undefined;
    try {
      if (!this.isWorkspaceTrusted) {
        throw new Error(
          `Could not install extension from untrusted folder at ${redactedInstallSource}`,
        );
      }

      const extensionsDir = this.configDir;
      await fs.promises.mkdir(extensionsDir, { recursive: true });

      if (
        !localSourcePathOverride &&
        !path.isAbsolute(installMetadata.source) &&
        (installMetadata.type === 'local' || installMetadata.type === 'link')
      ) {
        installMetadata.source = path.resolve(
          currentDir,
          installMetadata.source,
        );
      }

      if (
        installMetadata.originSource === 'Claude' &&
        installMetadata.marketplaceConfig &&
        !installMetadata.pluginName
      ) {
        const pluginName = await this.requestChoicePlugin(
          installMetadata.marketplaceConfig,
        );
        installMetadata.pluginName = pluginName;
      }

      if (
        installMetadata.type === 'git' ||
        installMetadata.type === 'github-release'
      ) {
        tempDir = await ExtensionStorage.createTmpDir();
        if (gitCredential) {
          installMetadata.type = 'git';
          installMetadata.releaseTag = undefined;
          installMetadata.gitCommit = await cloneFromGit(
            installMetadata,
            tempDir,
            signal,
            gitCredential,
            gitCredential.persistence === 'one_time',
          );
        } else {
          try {
            const result = await downloadFromGitHubRelease(
              installMetadata,
              tempDir,
              signal,
            );
            if (
              installMetadata.type === 'git' ||
              installMetadata.type === 'github-release'
            ) {
              installMetadata.type = result.type;
              installMetadata.releaseTag = result.tagName;
            }
          } catch (_error) {
            signal?.throwIfAborted();
            // Release extraction may leave a partial destination behind.
            await fs.promises.rm(tempDir, { recursive: true, force: true });
            await fs.promises.mkdir(tempDir, { recursive: true });
            // Keep release-first for older Git too: the archive fallback is
            // only a clone replacement, not a release replacement.
            if (await shouldUsePublicGitHubArchiveFallback(installMetadata)) {
              installMetadata.gitCommit =
                await downloadPublicGitHubArchiveFallback(
                  installMetadata,
                  tempDir,
                  signal,
                );
              archiveSymlinksValidated = true;
            } else {
              installMetadata.gitCommit = await cloneFromGit(
                installMetadata,
                tempDir,
                signal,
              );
              if (installMetadata.type === 'github-release') {
                installMetadata.type = 'git';
              }
            }
          }
        }
        localSourcePath = tempDir;
      } else if (installMetadata.type === 'archive-url') {
        tempDir = await ExtensionStorage.createTmpDir();
        await downloadFromArchiveUrl(installMetadata, tempDir, signal);
        localSourcePath = tempDir;
      } else if (installMetadata.type === 'npm') {
        tempDir = await ExtensionStorage.createTmpDir();
        const result = await downloadFromNpmRegistry(
          installMetadata,
          tempDir,
          signal,
        );
        installMetadata.releaseTag = result.version;
        localSourcePath = tempDir;
      } else if (
        installMetadata.type === 'local' &&
        isSupportedArchivePath(
          localSourcePathOverride ?? installMetadata.source,
        )
      ) {
        tempDir = await ExtensionStorage.createTmpDir();
        await extractArchiveFile(
          localSourcePathOverride ?? installMetadata.source,
          tempDir,
          signal,
        );
        localSourcePath = tempDir;
      } else if (
        installMetadata.type === 'local' ||
        installMetadata.type === 'link'
      ) {
        localSourcePath = localSourcePathOverride ?? installMetadata.source;
      } else {
        throw new Error(`Unsupported install type: ${installMetadata.type}`);
      }

      signal?.throwIfAborted();
      try {
        const sourceBeforeConversion = localSourcePath;
        const {
          extensionDir,
          originSource,
          externalContent,
          contentSourceDir,
        } = await convertCompatibleExtension(
          sourceBeforeConversion,
          installMetadata.pluginName,
          installMetadata.networkPolicy,
          signal,
        );
        signal?.throwIfAborted();

        if (extensionDir !== sourceBeforeConversion) {
          convertedSourcePath = extensionDir;
        }
        localSourcePath = extensionDir;
        installMetadata.originSource = originSource;
        installMetadata.externalContent = externalContent;
        if (externalContent) {
          // The commit recorded above belongs to the outer clone (e.g. the
          // marketplace repo), not plugin content fetched from a nested
          // source; drop it so update checks don't compare the wrong repo.
          installMetadata.gitCommit = undefined;
        }

        if (gitCredential?.persistence === 'stored') {
          installMetadata.type = 'git';
          installMetadata.credentialPersistence = 'stored';
        } else if (
          gitCredential?.persistence === 'one_time' &&
          !previousExtensionConfig
        ) {
          installMetadata = {
            source: 'snapshot',
            type: 'snapshot',
            installId: installMetadata.installId,
            ...(originSource ? { originSource } : {}),
            ...(externalContent ? { externalContent: true } : {}),
            ...(installMetadata.pluginName
              ? { pluginName: installMetadata.pluginName }
              : {}),
          };
        }

        newExtensionConfig = this.loadExtensionConfig({
          extensionDir: localSourcePath,
          workspaceDir: currentDir,
        });
        const isAgentPlugin = originSource === 'AgentPlugins';
        if (
          archiveSymlinksValidated &&
          localSourcePath !== sourceBeforeConversion
        ) {
          // A converted tree can contain different symlinks from its source.
          await assertDirectorySymlinksAreSafe(localSourcePath, signal);
        }
        const skipSymlinks = isAgentPlugin && !archiveSymlinksValidated;
        const useVersionedSlot =
          !isUpdate &&
          initialActivation.scope === 'workspace' &&
          initialActivation.versioned === true;
        if (useVersionedSlot) {
          if (
            installMetadata.type === 'link' &&
            initialActivation.scope === 'workspace' &&
            initialActivation.declarationOwned
          ) {
            // The declaration resolves links against the canonical checkout.
            // Use that same source for the installed ID, not a path alias.
            installMetadata.source = canonicalizeWorkspacePath(
              installMetadata.source,
            );
          }
          // Hash the isolated pre-conversion plugin source (not the marketplace
          // root and not converted manifests with per-install hook paths) so
          // sibling plugins and temp paths never alter a plugin's identity.
          const contentHash =
            installMetadata.type === 'local' ||
            installMetadata.type === 'archive-url' ||
            (installMetadata.externalContent &&
              installMetadata.type !== 'link' &&
              installMetadata.credentialPersistence !== 'stored' &&
              installMetadata.type !== 'snapshot')
              ? await computeDirectoryContentHash(
                  contentSourceDir ??
                    (externalContent
                      ? localSourcePath
                      : sourceBeforeConversion),
                  skipSymlinks,
                )
              : undefined;
          const versionKey = computeVersionKey(
            newExtensionConfig,
            installMetadata,
            contentHash,
          );
          if (versionKey) {
            installMetadata.versionKey = versionKey;
          }
        }
        const extensionId = getExtensionId(newExtensionConfig, installMetadata);
        if (isAgentPlugin) {
          newExtensionConfig = {
            ...newExtensionConfig,
            mcpServers: await loadAgentPluginMcpServers(
              localSourcePath,
              this.extensionStore.agentPluginDataRoot(extensionId),
            ),
          };
        }

        if (isUpdate && installMetadata.autoUpdate) {
          const oldSettings = new Set(
            previousExtensionConfig.settings?.map((s) => s.name) || [],
          );
          const newSettings = new Set(
            newExtensionConfig.settings?.map((s) => s.name) || [],
          );

          const settingsAreEqual =
            oldSettings.size === newSettings.size &&
            [...oldSettings].every((value) => newSettings.has(value));

          if (!settingsAreEqual && installMetadata.autoUpdate) {
            throw new Error(
              `Extension "${newExtensionConfig.name}" has settings changes and cannot be auto-updated. Please update manually.`,
            );
          }
        }

        const newExtensionName = newExtensionConfig.name;
        if (useVersionedSlot) {
          await this.refreshCache();
        }
        const allLoaded = this.getAllLoadedExtensions();
        const previous = isUpdate
          ? (allLoaded.find((installed) => installed.id === extensionId) ??
            allLoaded.find(
              (installed) =>
                installed.name.toLowerCase() === newExtensionName.toLowerCase(),
            ))
          : useVersionedSlot
            ? allLoaded.find((installed) => installed.id === extensionId)
            : allLoaded.find(
                (installed) =>
                  !installed.versionSlot &&
                  installed.name.toLowerCase() ===
                    newExtensionName.toLowerCase(),
              );
        const isIdempotentReuse =
          useVersionedSlot && !isUpdate && !!previous && !!previous.versionSlot;
        if (isUpdate && !previous) {
          throw new Error(
            `Extension "${newExtensionName}" was not already installed, cannot update it.`,
          );
        } else if (!isUpdate && previous && !isIdempotentReuse) {
          throw new Error(
            `Extension "${newExtensionName}" is already installed. Please uninstall it first.`,
          );
        }

        const commands = isAgentPlugin
          ? []
          : await loadCommandsFromDir(`${localSourcePath}/commands`);
        const previousCommands = previous?.commands ?? [];

        const skills = isAgentPlugin
          ? await loadAgentPluginSkills(localSourcePath)
          : await loadSkillsFromDir(`${localSourcePath}/skills`);
        const previousSkills = previous?.skills ?? [];

        const subagents = isAgentPlugin
          ? []
          : await loadSubagentFromDir(`${localSourcePath}/agents`);
        const previousSubagents = previous?.agents ?? [];

        // Resolve environment variables the way loading does, so consent lists
        // the workflows that will load, without rewriting the saved manifest.
        // A copied install replaces each symlink with its target, so consent
        // follows links there; a linked extension loads the source as-is.
        const workflowConfig = resolveEnvVarsInObject({
          name: newExtensionConfig.name,
          displayName: newExtensionConfig.displayName,
          workflows: newExtensionConfig.workflows,
        });
        const workflows = isAgentPlugin
          ? []
          : await loadExtensionWorkflows(
              localSourcePath,
              {
                name: workflowConfig.name,
                displayName: workflowConfig.displayName,
              },
              workflowConfig.workflows,
              { followSymlinks: installMetadata.type !== 'link' },
            );
        const previousWorkflows = previous?.workflows ?? [];

        if (requestConsent) {
          await requestConsent({
            extensionConfig: newExtensionConfig,
            commands,
            skills,
            subagents,
            previousExtensionConfig,
            previousCommands,
            previousSkills,
            previousSubagents,
            workflows,
            previousWorkflows,
            originSource,
          });
        } else {
          await this.requestConsent({
            extensionConfig: newExtensionConfig,
            commands,
            skills,
            subagents,
            previousExtensionConfig,
            previousCommands,
            previousSkills,
            previousSubagents,
            workflows,
            previousWorkflows,
            originSource,
          });
        }

        let versionSlot: string | undefined;
        let destinationPath: string;
        if (isIdempotentReuse && previous?.versionSlot) {
          versionSlot = previous.versionSlot;
          destinationPath = previous.installDir ?? previous.path;
        } else if (useVersionedSlot) {
          versionSlot = formatVersionSlot(
            newExtensionConfig,
            installMetadata,
            extensionId,
          );
          destinationPath = this.extensionStore.resolveVersionedDirectory(
            newExtensionName,
            versionSlot,
          );
        } else {
          destinationPath = path.join(this.configDir, newExtensionName);
        }
        if (isUpdate && previous?.id !== extensionId) {
          throw new Error(
            `Extension "${newExtensionName}" changed its stable id during update.`,
          );
        }
        const settingsMetadata =
          isIdempotentReuse && previous?.installMetadata
            ? previous.installMetadata
            : installMetadata;
        const existingDeclaration =
          initialActivation.scope === 'workspace' && this.isWorkspaceTrusted
            ? findWorkspaceExtensionDeclaration(
                readWorkspaceExtensionsManifest(initialActivation.workspacePath)
                  .manifest,
                newExtensionName,
              )?.declaration
            : undefined;
        if (existingDeclaration && !initialActivation.skipManifestWrite) {
          // A host-local workspace install (--local-only or a source that
          // cannot be declared) is shadowed by an existing declaration, which
          // has absolute selection precedence. Reject it instead of reporting
          // a successful install that never changes the selected version.
          // Sync installs the declaration itself (`skipManifestWrite`) and
          // marks the slot owned only after its identity verifies.
          const { declaration: wouldWriteDeclaration } =
            resolveWorkspaceCommitDeclaration(
              useVersionedSlot,
              installMetadata,
              initialActivation,
            );
          if (!wouldWriteDeclaration) {
            throw new Error(
              `Extension "${newExtensionName}" is already declared in this workspace's .qwen/extensions.json. ` +
                'A host-local install cannot override a declared extension; reinstall without --local-only ' +
                'to update the declaration, or remove the declaration first.',
            );
          }
        }
        const commitWorkspaceSettings =
          initialActivation.scope === 'workspace' && useVersionedSlot
            ? await prepareWorkspaceExtensionSettings(
                newExtensionConfig,
                extensionId,
                requestSetting || this.requestSetting || promptForSetting,
                {
                  workspaceDir: initialActivation.workspacePath,
                  workspaceEnvFilePath: this.getWorkspaceEnvFilePath(
                    extensionId,
                    initialActivation.workspacePath,
                  ),
                  userSettingsDir:
                    this.getUserSettingsDirectory(newExtensionName),
                  userSettingsKey: getExtensionId(newExtensionConfig, {
                    ...settingsMetadata,
                    versionKey: undefined,
                  }),
                  ...(existingDeclaration?.settings
                    ? { projectDefaults: existingDeclaration.settings }
                    : {}),
                },
              )
            : undefined;
        if (isIdempotentReuse && prepareOnly) {
          signal?.throwIfAborted();
          const cleanupPaths = [
            tempDir,
            convertedSourcePath !== tempDir ? convertedSourcePath : undefined,
            localSourcePath !== tempDir &&
            localSourcePath !== convertedSourcePath &&
            installMetadata.type !== 'link' &&
            installMetadata.type !== 'local'
              ? localSourcePath
              : undefined,
          ].filter((value): value is string => !!value);
          const prepared: PreparedExtensionMutation = {
            operation: 'install',
            identity: { id: extensionId, name: newExtensionName },
            version: previous!.version,
            installMetadata,
            config: newExtensionConfig,
            initialActivation,
            stagingDirectory: '',
            destinationDirectory: destinationPath,
            versionSlot,
            idempotentReuse: true,
            commitSettings: commitWorkspaceSettings,
            currentDir,
            cleanupPaths,
            settingsActivated: true,
            gitCredentialActivated: true,
            consumed: false,
            disposed: false,
          };
          this.preparedMutations.add(prepared);
          ownershipTransferred = true;
          return prepared;
        }
        let previousSettings: Record<string, string> | undefined;
        if (isUpdate) {
          previousSettings = await getEnvContents(
            previousExtensionConfig,
            extensionId,
            {
              workspaceDir: currentDir,
              extensionDir: previous?.installDir ?? destinationPath,
              ...(previous?.versionSlot
                ? {
                    userSettingsDir:
                      this.extensionStore.userSettingsDirectory(
                        newExtensionName,
                      ),
                    workspaceEnvFilePath:
                      this.extensionStore.workspaceEnvFilePath(
                        extensionId,
                        currentDir,
                      ),
                  }
                : {}),
            },
          );
        }
        stagingPath = await this.extensionStore.createStagingDirectory();

        if (installMetadata.type !== 'link') {
          await copyExtension(localSourcePath, stagingPath, {
            skipSymlinks,
            excludeRootGitDirectory: remoteGitInstall,
            filter: useVersionedSlot ? includeVersionedArtifactPath : undefined,
          });
        }
        await removeGitCredentialSelector(stagingPath);
        if (gitCredential?.persistence === 'stored') {
          if (gitCredential.selector) {
            await writeGitCredentialSelector(
              stagingPath,
              gitCredential.selector,
            );
          } else {
            preparedGitCredential = await prepareStoredGitCredential(
              stagingPath,
              gitCredential,
            );
          }
        }

        if (!useVersionedSlot) {
          preparedSettings = await maybePromptForSettings(
            newExtensionConfig,
            extensionId,
            requestSetting || this.requestSetting || promptForSetting,
            previousExtensionConfig,
            previousSettings,
            path.join(stagingPath, EXTENSION_SETTINGS_FILENAME),
            true,
          );
        }

        const hooksDir = path.join(stagingPath, 'hooks');
        const configHooksPath =
          typeof newExtensionConfig.hooks === 'string'
            ? path.isAbsolute(newExtensionConfig.hooks)
              ? newExtensionConfig.hooks
              : path.join(stagingPath, newExtensionConfig.hooks)
            : null;
        const usesPluginVariables =
          originSource === 'Claude' || originSource === 'Qoder';
        if (usesPluginVariables) {
          try {
            replacePluginRootInMarkdown(stagingPath, destinationPath);
          } catch (error) {
            debugLogger.error('Plugin root markdown replacement failed', error);
          }
        }
        if (
          usesPluginVariables &&
          (fs.existsSync(hooksDir) ||
            (configHooksPath && fs.existsSync(configHooksPath)))
        ) {
          try {
            await performVariableReplacement(stagingPath, destinationPath);
          } catch (error) {
            debugLogger.error('Variable replacement failed', error);
          }
        }

        const metadataString = JSON.stringify(installMetadata, null, 2);
        const metadataPath = path.join(stagingPath, INSTALL_METADATA_FILENAME);
        await atomicWriteFile(metadataPath, metadataString);

        const stagedExtension = await this.loadExtension(
          { extensionDir: stagingPath, workspaceDir: currentDir },
          { throwOnError: true },
        );
        if (!stagedExtension) {
          throw new Error('Prepared extension could not be loaded.');
        }

        signal?.throwIfAborted();
        if (prepareOnly) {
          const cleanupPaths = [
            tempDir,
            convertedSourcePath !== tempDir ? convertedSourcePath : undefined,
            localSourcePath !== tempDir &&
            localSourcePath !== convertedSourcePath &&
            installMetadata.type !== 'link' &&
            installMetadata.type !== 'local'
              ? localSourcePath
              : undefined,
          ].filter((value): value is string => !!value);
          const prepared: PreparedExtensionMutation = {
            operation: isUpdate ? 'update' : 'install',
            identity: { id: extensionId, name: newExtensionName },
            version: stagedExtension.version,
            ...(expectedArtifactGeneration === undefined
              ? {}
              : { expectedArtifactGeneration }),
            installMetadata,
            config: newExtensionConfig,
            ...(previousExtensionConfig
              ? { previousConfig: previousExtensionConfig }
              : {}),
            initialActivation,
            stagingDirectory: stagingPath,
            destinationDirectory: destinationPath,
            ...(versionSlot ? { versionSlot } : {}),
            currentDir,
            cleanupPaths,
            ...(commitWorkspaceSettings
              ? { commitSettings: commitWorkspaceSettings }
              : preparedSettings
                ? {
                    commitSettings: preparedSettings.commit,
                    discardSettings: preparedSettings.discard,
                  }
                : {}),
            ...(preparedGitCredential
              ? {
                  credentialStorage: preparedGitCredential.storageType,
                  commitGitCredential: preparedGitCredential.commit,
                  discardGitCredential: preparedGitCredential.discard,
                }
              : gitCredential?.selector
                ? { credentialStorage: gitCredential.selector.backend }
                : {}),
            settingsActivated: false,
            gitCredentialActivated: false,
            consumed: false,
            disposed: false,
          };
          this.preparedMutations.add(prepared);
          ownershipTransferred = true;
          return prepared;
        }
        const canReuseIdempotently =
          useVersionedSlot && !isUpdate && Boolean(installMetadata.versionKey);
        const { declaration: workspaceDeclaration, commitActivation } =
          resolveWorkspaceCommitDeclaration(
            useVersionedSlot,
            installMetadata,
            initialActivation,
          );
        this.requireWritableWorkspaceDeclaration(
          initialActivation,
          workspaceDeclaration,
        );
        const snapshot = await this.extensionStore.commitArtifact({
          operation: isUpdate ? 'update' : 'install',
          identity: { id: extensionId, name: newExtensionName },
          stagingDirectory: stagingPath,
          destinationDirectory: destinationPath,
          ...(canReuseIdempotently ? { idempotent: true } : {}),
          ...(versionSlot ? { versionSlot } : {}),
          ...(!isUpdate ? { initialActivation: commitActivation } : {}),
          ...(expectedArtifactGeneration === undefined
            ? {}
            : { expectedArtifactGeneration }),
        });
        preparedGitCredential?.commit();
        preparedGitCredential = undefined;
        await (commitWorkspaceSettings ?? preparedSettings?.commit)?.().catch(
          (error) => {
            debugLogger.warn(
              `Extension "${newExtensionName}" settings compatibility cleanup failed: ${getErrorMessage(error)}`,
            );
          },
        );
        preparedSettings = undefined;
        if (canReuseIdempotently && stagingPath) {
          await fs.promises
            .rm(stagingPath, { recursive: true, force: true })
            .catch(() => undefined);
        }
        stagingPath = undefined;
        await this.commitWorkspaceManifestDeclaration(
          initialActivation,
          newExtensionName,
          workspaceDeclaration,
        );

        try {
          extension = await this.loadExtension(
            {
              extensionDir: destinationPath,
              workspaceDir: currentDir,
            },
            { throwOnError: true, versionSlot },
          );
          if (!extension) throw new Error('Extension not found after commit.');
        } catch (reloadError) {
          this.dropCachedExtension(extensionId);
          this.applyStoreActivation(snapshot);
          const warnings = [
            {
              code: 'extension_reload_failed',
              error: getErrorMessage(reloadError),
            },
          ];
          await this.refreshTools().catch((error) => {
            warnings.push({
              code: 'extension_runtime_refresh_failed',
              error: getErrorMessage(error),
            });
            debugLogger.warn(
              `Extension "${newExtensionName}" was committed, but runtime refresh failed: ${getErrorMessage(error)}`,
            );
          });
          const error = new Error(
            `Extension "${newExtensionName}" committed but could not be reloaded: ${getErrorMessage(reloadError)}`,
            { cause: reloadError },
          ) as ExtensionCommittedWithWarningsError;
          error.code = 'extension_committed_with_warnings';
          error.committed = true;
          error.identity = { id: extensionId, name: newExtensionName };
          error.warnings = warnings;
          throw error;
        }

        if (this.extensionCache) {
          this.extensionCache.set(extensionCacheKey(extension), extension);
        }
        if (isUpdate) {
          logExtensionUpdateEvent(
            telemetryConfig,
            new ExtensionUpdateEvent(
              newExtensionConfig.name,
              getExtensionId(newExtensionConfig, installMetadata),
              newExtensionConfig.version,
              previousExtensionConfig.version,
              installMetadata.type,
              'success',
            ),
          );
        } else {
          logExtensionInstallEvent(
            telemetryConfig,
            new ExtensionInstallEvent(
              newExtensionConfig.name,
              newExtensionConfig!.version,
              redactedInstallSource,
              'success',
            ),
          );
        }
        if (this.extensionCache) this.applyStoreActivation(snapshot);
        await this.refreshTools().catch((error) => {
          debugLogger.warn(
            `Extension "${newExtensionName}" was installed, but runtime refresh failed: ${getErrorMessage(error)}`,
          );
        });
      } finally {
        if (!ownershipTransferred && preparedGitCredential) {
          await preparedGitCredential.discard().catch((error) => {
            debugLogger.warn(
              `Failed to discard prepared extension Git credentials: ${getErrorMessage(error)}`,
            );
          });
        }
        if (!ownershipTransferred && preparedSettings) {
          await preparedSettings.discard().catch((error) => {
            debugLogger.warn(
              `Failed to discard prepared extension settings: ${getErrorMessage(error)}`,
            );
          });
        }
        if (stagingPath && !ownershipTransferred) {
          await fs.promises.rm(stagingPath, {
            recursive: true,
            force: true,
          });
          stagingPath = undefined;
        }
        if (tempDir && !ownershipTransferred) {
          await fs.promises.rm(tempDir, { recursive: true, force: true });
        }
        if (
          convertedSourcePath &&
          convertedSourcePath !== tempDir &&
          !ownershipTransferred
        ) {
          await fs.promises.rm(convertedSourcePath, {
            recursive: true,
            force: true,
          });
        }
        if (
          localSourcePath &&
          localSourcePath !== tempDir &&
          localSourcePath !== convertedSourcePath &&
          installMetadata.type !== 'link' &&
          installMetadata.type !== 'local' &&
          !ownershipTransferred
        ) {
          await fs.promises.rm(localSourcePath, {
            recursive: true,
            force: true,
          });
        }
      }
      return extension;
    } catch (error) {
      if (!newExtensionConfig && localSourcePath) {
        try {
          newExtensionConfig = this.loadExtensionConfig({
            extensionDir: localSourcePath,
            workspaceDir: currentDir,
          });
        } catch {
          // Ignore error
        }
      }
      if (tempDir) {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      }
      if (convertedSourcePath && convertedSourcePath !== tempDir) {
        await fs.promises.rm(convertedSourcePath, {
          recursive: true,
          force: true,
        });
      }
      const config = newExtensionConfig ?? previousExtensionConfig;
      const extensionId = config
        ? getExtensionId(config, installMetadata)
        : undefined;
      if (isUpdate) {
        logExtensionUpdateEvent(
          telemetryConfig,
          new ExtensionUpdateEvent(
            config?.name ?? '',
            extensionId ?? '',
            newExtensionConfig?.version ?? '',
            previousExtensionConfig.version,
            installMetadata.type,
            isExtensionCommittedWithWarningsError(error) ? 'success' : 'error',
          ),
        );
      } else {
        logExtensionInstallEvent(
          telemetryConfig,
          new ExtensionInstallEvent(
            newExtensionConfig?.name ?? '',
            newExtensionConfig?.version ?? '',
            redactedInstallSource,
            'error',
          ),
        );
      }
      throw error;
    } finally {
      endMutation();
    }
  }

  private requireWritableWorkspaceDeclaration(
    initialActivation: PrepareExtensionInstallOptions['initialActivation'],
    declaration: WorkspaceExtensionDeclaration | null,
  ): void {
    if (
      !declaration ||
      initialActivation.scope !== 'workspace' ||
      initialActivation.skipManifestWrite ||
      !this.isWorkspaceTrusted
    ) {
      return;
    }
    const manifest = readWorkspaceExtensionsManifest(
      initialActivation.workspacePath,
    );
    if (manifest.error) {
      throw new Error(`Cannot update ${manifest.filePath}: ${manifest.error}`);
    }
  }

  private async commitWorkspaceManifestDeclaration(
    initialActivation: PrepareExtensionInstallOptions['initialActivation'],
    name: string,
    declaration: WorkspaceExtensionDeclaration | null,
  ): Promise<void> {
    if (
      !declaration ||
      initialActivation.scope !== 'workspace' ||
      initialActivation.skipManifestWrite ||
      !this.isWorkspaceTrusted
    ) {
      return;
    }
    const updated = await upsertWorkspaceExtensionDeclaration(
      initialActivation.workspacePath,
      name,
      declaration,
    );
    if (this.isCurrentTrustedWorkspace(initialActivation.workspacePath)) {
      this.workspaceManifest = updated;
      this.workspaceManifestError = undefined;
    }
  }

  async commitPreparedExtension(
    prepared: PreparedExtensionMutation,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<CommittedExtensionMutation> {
    return await this.commitPreparedExtensionInternal(
      prepared,
      true,
      onCommitted,
    );
  }

  private async commitPreparedExtensionInternal(
    prepared: PreparedExtensionMutation,
    emitMutation: boolean,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<CommittedExtensionMutation> {
    if (!this.preparedMutations.has(prepared)) {
      throw new InvalidPreparedExtensionError();
    }
    if (prepared.consumed) throw new PreparedExtensionConsumedError();
    prepared.consumed = true;
    const endMutation = emitMutation
      ? this.beginMutation(
          prepared.operation === 'update'
            ? 'updateExtension'
            : 'installExtension',
        )
      : () => undefined;
    try {
      let snapshot: ExtensionStoreSnapshot;
      try {
        if (!prepared.idempotentReuse) {
          const stagedExtension = await this.loadExtension(
            {
              extensionDir: prepared.stagingDirectory,
              workspaceDir: prepared.currentDir,
            },
            { throwOnError: true },
          );
          if (!stagedExtension) {
            throw new Error('Prepared extension could not be loaded.');
          }
          if (
            stagedExtension.id !== prepared.identity.id ||
            stagedExtension.name !== prepared.identity.name ||
            stagedExtension.version !== prepared.version
          ) {
            throw new Error(
              'Prepared extension identity changed before commit.',
            );
          }
        }
        const canReuseIdempotently =
          prepared.idempotentReuse ||
          (prepared.operation === 'install' &&
            Boolean(prepared.versionSlot) &&
            Boolean(prepared.installMetadata.versionKey));
        const { declaration: workspaceDeclaration, commitActivation } =
          resolveWorkspaceCommitDeclaration(
            prepared.operation === 'install' && Boolean(prepared.versionSlot),
            prepared.installMetadata,
            prepared.initialActivation,
          );
        this.requireWritableWorkspaceDeclaration(
          prepared.initialActivation,
          workspaceDeclaration,
        );
        snapshot = await this.extensionStore.commitArtifact({
          operation: prepared.operation,
          identity: prepared.identity,
          ...(prepared.idempotentReuse
            ? { idempotent: true }
            : {
                stagingDirectory: prepared.stagingDirectory,
                ...(canReuseIdempotently ? { idempotent: true } : {}),
              }),
          destinationDirectory: prepared.destinationDirectory,
          ...(prepared.versionSlot
            ? { versionSlot: prepared.versionSlot }
            : {}),
          ...(prepared.operation === 'install'
            ? { initialActivation: commitActivation }
            : {
                expectedArtifactGeneration:
                  prepared.expectedArtifactGeneration ?? 0,
              }),
        });
        prepared.commitGitCredential?.();
        prepared.gitCredentialActivated = true;
        prepared.settingsActivated = true;
        await this.commitWorkspaceManifestDeclaration(
          prepared.initialActivation,
          prepared.identity.name,
          workspaceDeclaration,
        );
      } catch (error) {
        const telemetryConfig = this.getTelemetryConfig(prepared.currentDir);
        if (prepared.operation === 'update' && prepared.previousConfig) {
          logExtensionUpdateEvent(
            telemetryConfig,
            new ExtensionUpdateEvent(
              prepared.identity.name,
              prepared.identity.id,
              prepared.version,
              prepared.previousConfig.version,
              prepared.installMetadata.type,
              'error',
            ),
          );
        } else {
          logExtensionInstallEvent(
            telemetryConfig,
            new ExtensionInstallEvent(
              prepared.identity.name,
              prepared.version,
              redactUrlCredentials(prepared.installMetadata.source),
              'error',
            ),
          );
        }
        throw error;
      }
      const warnings: NonNullable<CommittedExtensionMutation['warnings']> = [];
      onCommitted?.(snapshot.generation);
      try {
        await prepared.commitSettings?.();
      } catch (error) {
        warnings.push({
          code: 'extension_settings_legacy_sync_failed',
          error: getErrorMessage(error),
        });
      }
      let extension: Extension | undefined;
      try {
        extension =
          (await this.loadExtension(
            {
              extensionDir: prepared.destinationDirectory,
              workspaceDir: prepared.currentDir,
            },
            { throwOnError: true, versionSlot: prepared.versionSlot },
          )) ?? undefined;
        if (!extension) throw new Error('Extension not found after commit.');
        this.extensionCache?.set(extensionCacheKey(extension), extension);
        this.applyStoreActivation(snapshot);
      } catch (error) {
        this.dropCachedExtension(prepared.identity.id);
        this.applyStoreActivation(snapshot);
        warnings.push({
          code: 'extension_reload_failed',
          error: getErrorMessage(error),
        });
      }

      const telemetryConfig = this.getTelemetryConfig(prepared.currentDir);
      if (prepared.operation === 'update' && prepared.previousConfig) {
        logExtensionUpdateEvent(
          telemetryConfig,
          new ExtensionUpdateEvent(
            prepared.identity.name,
            prepared.identity.id,
            prepared.version,
            prepared.previousConfig.version,
            prepared.installMetadata.type,
            'success',
          ),
        );
      } else {
        logExtensionInstallEvent(
          telemetryConfig,
          new ExtensionInstallEvent(
            prepared.identity.name,
            prepared.version,
            redactUrlCredentials(prepared.installMetadata.source),
            'success',
          ),
        );
      }
      try {
        await this.refreshTools();
      } catch (error) {
        warnings.push({
          code: 'extension_runtime_refresh_failed',
          error: getErrorMessage(error),
        });
      }
      for (const error of await this.cleanupPreparedExtension(prepared)) {
        warnings.push({
          code: 'extension_temp_cleanup_failed',
          error: getErrorMessage(error),
        });
      }
      return {
        identity: prepared.identity,
        version: prepared.version,
        generation: snapshot.generation,
        ...(prepared.installMetadata.versionKey
          ? { versionKey: prepared.installMetadata.versionKey }
          : {}),
        ...(prepared.versionSlot ? { versionSlot: prepared.versionSlot } : {}),
        ...(extension ? { extension } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } finally {
      endMutation();
    }
  }

  async disposePreparedExtension(
    prepared: PreparedExtensionMutation,
  ): Promise<void> {
    if (!this.preparedMutations.has(prepared)) {
      throw new InvalidPreparedExtensionError();
    }
    for (const error of await this.cleanupPreparedExtension(prepared)) {
      debugLogger.warn(
        `Failed to clean prepared extension files: ${getErrorMessage(error)}`,
      );
    }
  }

  private async cleanupPreparedExtension(
    prepared: PreparedExtensionMutation,
  ): Promise<unknown[]> {
    if (prepared.disposed) return [];
    const settingsCleanup =
      !prepared.settingsActivated && prepared.discardSettings
        ? await Promise.allSettled([prepared.discardSettings()])
        : [];
    const credentialCleanup =
      !prepared.gitCredentialActivated && prepared.discardGitCredential
        ? await Promise.allSettled([prepared.discardGitCredential()])
        : [];
    const settingsErrors = settingsCleanup.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    const credentialErrors = credentialCleanup.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    const paths = [
      ...(prepared.stagingDirectory ? [prepared.stagingDirectory] : []),
      ...prepared.cleanupPaths,
    ];
    let failedPaths = paths;
    let pathErrors: unknown[] = [];
    for (let attempt = 0; attempt < 2 && failedPaths.length > 0; attempt++) {
      const results = await Promise.allSettled(
        failedPaths.map(async (target) =>
          fs.promises.rm(target, { recursive: true, force: true }),
        ),
      );
      pathErrors = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      failedPaths = failedPaths.filter(
        (_target, index) => results[index]?.status === 'rejected',
      );
    }
    const errors = [...settingsErrors, ...credentialErrors, ...pathErrors];
    prepared.disposed = errors.length === 0;
    return errors;
  }

  /**
   * Uninstalls an extension.
   */
  async uninstallExtension(
    extensionIdentifier: string,
    isUpdate: boolean,
    cwd?: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const endMutation = this.beginMutation('uninstallExtension');
    try {
      const currentDir = cwd ?? this.workspaceDir;
      const extension = isUpdate
        ? this.getLoadedExtensions().find(
            (installed) =>
              installed.config.name.toLowerCase() ===
                extensionIdentifier.toLowerCase() ||
              installed.installMetadata?.source.toLowerCase() ===
                extensionIdentifier.toLowerCase(),
          )
        : this.resolveUninstallIdentifier(extensionIdentifier, currentDir);
      if (!isUpdate) {
        // Resolve the identifier to a name first: a source path must still
        // remove the matching declaration, not just the host-local artifact.
        const snapshot = await this.removeWorkspaceManifestEntry(
          extension?.name ?? extensionIdentifier,
          currentDir,
          true,
        );
        if (snapshot) {
          onCommitted?.(snapshot.generation);
          this.applyStoreActivation(snapshot);
          const warning = await this.refreshToolsAfterActivation(
            extension?.name ?? extensionIdentifier,
          );
          return warning ? { ...snapshot, warnings: [warning] } : snapshot;
        }
      }
      const policy = extension
        ? (await this.extensionStore.readSnapshot()).extensions[extension.id]
        : undefined;
      if (extension && policy?.versionSlot) {
        extension.versionSlot = policy.versionSlot;
        extension.installDir =
          this.extensionStore.resolveArtifactDirectory(policy);
      }
      if (!extension) {
        throw new Error(
          `Extension not found. Use uninstall --slot to target another installed version.`,
        );
      }
      return await this.uninstallExtensionPolicy(
        { id: extension.id, name: extension.name },
        extension.installDir ??
          (extension.installMetadata?.type === 'link'
            ? path.join(this.configDir, extension.name)
            : extension.path),
        isUpdate,
        currentDir,
        onCommitted,
        extension.installMetadata?.credentialPersistence === 'stored',
      );
    } finally {
      endMutation();
    }
  }

  async syncWorkspaceExtensions(options?: {
    requestConsent?: (options?: ExtensionRequestOptions) => Promise<void>;
    requestSetting?: (setting: ExtensionSetting) => Promise<string>;
  }): Promise<{
    installed: Extension[];
    alreadyPresent: string[];
    disabledCount: number;
  }> {
    if (!this.isWorkspaceTrusted)
      throw new Error(
        'Cannot sync workspace extensions in an untrusted workspace.',
      );
    await this.refreshCache();
    const result = await syncDeclaredWorkspaceExtensions({
      manifest: this.workspaceManifest,
      manifestError: this.workspaceManifestError,
      diagnostics: this.workspaceManifestDiagnostics,
      workspaceDir: this.workspaceDir,
      loadedExtensions: this.getAllLoadedExtensions(),
      resolveId: (name, declaration) =>
        resolveDeclaredExtensionId(name, declaration, this.workspaceDir),
      markDeclarationOwned: (id) =>
        this.extensionStore.markDeclarationOwned(id),
      install: (metadata) =>
        this.installExtension(
          metadata,
          options?.requestConsent,
          options?.requestSetting,
          this.workspaceDir,
          undefined,
          {
            scope: 'workspace',
            workspacePath: this.workspaceDir,
            versioned: true,
            skipManifestWrite: true,
          },
        ),
    });
    await this.refreshCache();
    return result;
  }

  async uninstallExtensionById(
    extensionId: string,
    isUpdate: boolean,
    cwd?: string,
    onCommitted?: ExtensionCommitCallback,
  ): Promise<ExtensionStoreMutationResult> {
    const endMutation = this.beginMutation('uninstallExtension');
    try {
      const snapshot = await this.extensionStore.readSnapshot();
      const policy = snapshot.extensions[extensionId];
      if (!policy || policy.declarationOnly) return snapshot;
      const currentDir = cwd ?? this.workspaceDir;
      if (!isUpdate && this.isWorkspaceTrusted) {
        const declared = findWorkspaceExtensionDeclaration(
          readWorkspaceExtensionsManifest(currentDir).manifest,
          policy.name,
        );
        if (
          declared &&
          resolveDeclaredExtensionId(
            declared.name,
            declared.declaration,
            currentDir,
          ) === extensionId
        ) {
          const removed = await this.removeWorkspaceManifestEntry(
            declared.name,
            currentDir,
            true,
          );
          if (removed) {
            onCommitted?.(removed.generation);
            this.applyStoreActivation(removed);
            const warning = await this.refreshToolsAfterActivation(
              declared.name,
            );
            return warning ? { ...removed, warnings: [warning] } : removed;
          }
        }
      }
      const extension = this.getAllLoadedExtensions().find(
        (candidate) => candidate.id === extensionId,
      );
      const destinationDirectory =
        extension?.installDir ??
        (extension?.installMetadata?.type === 'link'
          ? undefined
          : extension?.path) ??
        this.extensionStore.resolveArtifactDirectory(policy);
      const installMetadata =
        extension?.installMetadata ??
        this.loadInstallMetadata(destinationDirectory);
      return await this.uninstallExtensionPolicy(
        { id: extensionId, name: policy.name },
        destinationDirectory,
        isUpdate,
        currentDir,
        onCommitted,
        installMetadata?.credentialPersistence === 'stored',
      );
    } finally {
      endMutation();
    }
  }

  private async uninstallExtensionPolicy(
    identity: { id: string; name: string },
    destinationDirectory: string,
    isUpdate: boolean,
    workspaceDir: string,
    onCommitted?: ExtensionCommitCallback,
    hasStoredGitCredential = false,
  ): Promise<ExtensionStoreMutationResult> {
    const snapshot = await this.extensionStore.readSnapshot();
    let deleteGitCredential: (() => Promise<void>) | undefined;
    let credentialCleanupError: unknown;
    const policy = snapshot.extensions[identity.id];
    if (hasStoredGitCredential && !isUpdate && !policy?.versionSlot) {
      try {
        deleteGitCredential =
          await prepareStoredGitCredentialDeletion(destinationDirectory);
      } catch (error) {
        credentialCleanupError = error;
      }
    }
    const pruned =
      policy?.versionSlot && !isUpdate
        ? await this.pruneUnusedVersions({
            uninstall: { identity, workspacePath: workspaceDir },
          })
        : undefined;
    if (pruned?.removedWorkspaceRefs === 0) {
      throw new Error(
        `Extension "${identity.name}" is not installed in this workspace. Use extensions prune to reclaim unused versions.`,
      );
    }
    const uninstallSnapshot =
      pruned?.snapshot ??
      (await this.extensionStore.commitArtifact({
        operation: 'uninstall',
        identity,
        destinationDirectory,
      }));
    onCommitted?.(uninstallSnapshot.generation);
    const artifactRemoved = !uninstallSnapshot.extensions[identity.id];
    if (artifactRemoved) this.dropCachedExtension(identity.id);
    if (isUpdate) return uninstallSnapshot;
    const warnings = [...(pruned?.warnings ?? [])];
    if (policy?.versionSlot && (pruned?.removedWorkspaceRefs ?? 0) > 0) {
      // ponytail: best-effort workspace keychain cleanup on uninstall; no persisted retry queue
      try {
        await clearWorkspaceExtensionSettings(identity.name, identity.id, {
          workspaceDir,
          workspaceEnvFilePath: this.extensionStore.workspaceEnvFilePath(
            identity.id,
            workspaceDir,
          ),
        });
      } catch (error) {
        warnings.push({
          code: 'extension_private_data_cleanup_failed',
          error: getErrorMessage(error),
        });
      }
    }
    if (artifactRemoved && deleteGitCredential) {
      try {
        await deleteGitCredential();
      } catch (error) {
        credentialCleanupError = error;
      }
    }
    if (artifactRemoved && credentialCleanupError) {
      warnings.push({
        code: 'extension_credential_cleanup_failed',
        error: getErrorMessage(credentialCleanupError),
      });
    }
    const hasRemainingSameName = Object.values(
      uninstallSnapshot.extensions,
    ).some(
      (policy) =>
        !policy.declarationOnly &&
        policy.name.toLowerCase() === identity.name.toLowerCase(),
    );
    if (!hasRemainingSameName) {
      try {
        this.preferencesStore.clear(identity.name);
      } catch (error) {
        debugLogger.warn(
          `Extension "${identity.name}" was uninstalled, but preference cleanup failed: ${getErrorMessage(error)}`,
        );
        warnings.push({
          code: 'extension_preferences_cleanup_failed',
          error: getErrorMessage(error),
        });
      }
    }
    try {
      await this.refreshTools();
    } catch (error) {
      debugLogger.warn(
        `Extension "${identity.name}" was uninstalled, but runtime refresh failed: ${getErrorMessage(error)}`,
      );
      warnings.push({
        code: 'extension_runtime_refresh_failed',
        error: getErrorMessage(error),
      });
    }
    logExtensionUninstall(
      this.getTelemetryConfig(workspaceDir),
      new ExtensionUninstallEvent(identity.name, 'success'),
    );
    return warnings.length > 0
      ? { ...uninstallSnapshot, warnings }
      : uninstallSnapshot;
  }

  async performWorkspaceExtensionMigration(
    extensions: Extension[],
    requestConsent: (options?: ExtensionRequestOptions) => Promise<void>,
    requestSetting?: (setting: ExtensionSetting) => Promise<string>,
  ): Promise<string[]> {
    const failedInstallNames: string[] = [];

    for (const extension of extensions) {
      try {
        const installMetadata: ExtensionInstallMetadata = {
          source: extension.path,
          type: 'local',
          originSource: extension.installMetadata?.originSource || 'QwenCode',
        };
        await this.installExtension(
          installMetadata,
          requestConsent,
          requestSetting,
        );
      } catch (error) {
        if (
          isExtensionCommittedWithWarningsError(error) &&
          !error.warnings.some(
            (warning) => warning.code === 'extension_reload_failed',
          )
        ) {
          continue;
        }
        failedInstallNames.push(extension.config.name);
      }
    }
    return failedInstallNames;
  }

  async checkForAllExtensionUpdates(
    callback: (extensionName: string, state: ExtensionUpdateState) => void,
    signal?: AbortSignal,
    schedule: <T>(task: () => Promise<T>) => Promise<T> = async (task) =>
      await task(),
    extensions: readonly Extension[] = this.getLoadedExtensions(),
  ): Promise<void> {
    const promises: Array<Promise<void>> = [];
    for (const extension of extensions) {
      if (!extension.installMetadata) {
        callback(extension.name, ExtensionUpdateState.NOT_UPDATABLE);
        continue;
      }
      const installMetadata = this.withNetworkPolicy(extension.installMetadata);
      const extensionForUpdate =
        installMetadata === extension.installMetadata
          ? extension
          : { ...extension, installMetadata };
      callback(extension.name, ExtensionUpdateState.CHECKING_FOR_UPDATES);
      promises.push(
        schedule(
          async () =>
            await checkForExtensionUpdate(extensionForUpdate, this, signal),
        )
          .then((state) => callback(extension.name, state))
          .catch(() => {
            signal?.throwIfAborted();
            callback(extension.name, ExtensionUpdateState.ERROR);
          }),
      );
    }
    const results = await Promise.allSettled(promises);
    signal?.throwIfAborted();
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected) throw rejected.reason;
  }

  async updateExtension(
    extension: Extension,
    currentState: ExtensionUpdateState,
    callback: (extensionName: string, state: ExtensionUpdateState) => void,
    enableExtensionReloading: boolean = true,
    signal?: AbortSignal,
  ): Promise<ExtensionUpdateInfo | undefined> {
    if (currentState === ExtensionUpdateState.UPDATING) {
      return undefined;
    }
    if (extension.versionSlot && extension.installMetadata?.type !== 'link') {
      callback(extension.name, ExtensionUpdateState.NOT_UPDATABLE);
      throw new ExtensionNotUpdatableError(extension.name, true);
    }
    callback(extension.name, ExtensionUpdateState.UPDATING);
    const installMetadata = this.loadInstallMetadata(extension.path);

    if (!installMetadata?.type) {
      callback(extension.name, ExtensionUpdateState.ERROR);
      throw new Error(
        `Extension ${extension.name} cannot be updated, type is unknown.`,
      );
    }
    if (installMetadata.type === 'snapshot') {
      callback(extension.name, ExtensionUpdateState.NOT_UPDATABLE);
      throw new ExtensionNotUpdatableError(extension.name);
    }
    if (installMetadata?.type === 'link') {
      callback(extension.name, ExtensionUpdateState.UP_TO_DATE);
      throw new Error(`Extension is linked so does not need to be updated`);
    }
    const endMutation = this.beginMutation('updateExtension');
    const originalVersion = extension.version;
    let prepared: PreparedExtensionMutation | undefined;

    try {
      prepared = await this.prepareExtensionUpdateFromState(extension, signal);
      const committed = await this.commitPreparedExtensionInternal(
        prepared,
        false,
      );
      const warnings = committed.warnings ?? [];
      for (const warning of warnings) {
        debugLogger.warn(
          `Update of "${extension.name}" warning: ${warning.code}: ${warning.error}`,
        );
      }
      const updatedVersion = committed.extension?.version ?? committed.version;
      const needsRestart = warnings.some(
        (warning) =>
          warning.code === 'extension_reload_failed' ||
          warning.code === 'extension_runtime_refresh_failed',
      );
      callback(
        extension.name,
        !committed.extension || needsRestart || !enableExtensionReloading
          ? ExtensionUpdateState.UPDATED_NEEDS_RESTART
          : warnings.length > 0
            ? ExtensionUpdateState.UPDATED_WITH_WARNINGS
            : ExtensionUpdateState.UPDATED,
      );
      return {
        name: extension.name,
        originalVersion,
        updatedVersion,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (e) {
      debugLogger.error(`Error updating extension. ${getErrorMessage(e)}`);
      callback(extension.name, ExtensionUpdateState.ERROR);
      throw e;
    } finally {
      if (prepared) await this.disposePreparedExtension(prepared);
      endMutation();
    }
  }

  async updateAllUpdatableExtensions(
    extensionsState: Map<string, ExtensionUpdateStatus>,
    callback: (extensionName: string, state: ExtensionUpdateState) => void,
    enableExtensionReloading: boolean = true,
  ): Promise<ExtensionUpdateInfo[]> {
    const extensions = this.getExtensionsForUpdate();
    return (
      await Promise.all(
        extensions
          .filter(
            (extension) =>
              extensionsState.get(extension.name)?.status ===
              ExtensionUpdateState.UPDATE_AVAILABLE,
          )
          .map((extension) =>
            this.updateExtension(
              extension,
              extensionsState.get(extension.name)!.status,
              callback,
              enableExtensionReloading,
            ),
          ),
      )
    ).filter((updateInfo) => !!updateInfo);
  }

  async refreshTools(): Promise<void> {
    if (this.turnReaders) throw new ExtensionStoreInUseError();
    this.refreshing++;
    this.runtimeGeneration = undefined;
    const generation = this.storeSnapshot?.generation;
    let complete = true;
    try {
      await refreshExtensionRuntime(this.config, () => {
        complete = false;
      });
      this.runtimeGeneration =
        complete && generation === this.storeSnapshot?.generation
          ? generation
          : undefined;
    } finally {
      this.refreshing--;
    }
  }
}

export async function copyExtension(
  source: string,
  destination: string,
  options: {
    skipSymlinks?: boolean;
    excludeRootGitDirectory?: boolean;
    filter?: (relativePath: string) => boolean;
  } = {},
): Promise<void> {
  const copySource = options.skipSymlinks
    ? await fs.promises.realpath(source)
    : source;
  await fs.promises.cp(copySource, destination, {
    recursive: true,
    dereference: !options.skipSymlinks,
    filter: async (src: string) => {
      try {
        const relativePath = path.relative(copySource, src);
        if (
          (options.excludeRootGitDirectory && relativePath === '.git') ||
          options.filter?.(relativePath) === false
        ) {
          return false;
        }
        const stats = options.skipSymlinks
          ? await fs.promises.lstat(src)
          : await fs.promises.stat(src);
        if (options.skipSymlinks && stats.isSymbolicLink()) return false;
        // Only copy regular files and directories
        // Skip sockets, FIFOs, block devices, and character devices
        return stats.isFile() || stats.isDirectory();
      } catch {
        // If we can't stat the file, skip it
        return false;
      }
    },
  });
}

export function getExtensionId(
  config: ExtensionConfig,
  installMetadata?: ExtensionInstallMetadata,
): string {
  if (
    installMetadata?.installId &&
    (installMetadata.type === 'snapshot' ||
      installMetadata.credentialPersistence === 'stored')
  ) {
    if (!/^[a-f0-9]{64}$/.test(installMetadata.installId)) {
      throw new Error('Stored extension install id is invalid.');
    }
    return installMetadata.installId;
  }
  let idValue = config.name;
  let githubUrlParts = null;
  if (
    installMetadata &&
    (installMetadata.type === 'git' ||
      installMetadata.type === 'github-release')
  ) {
    try {
      githubUrlParts = parseGitHubRepoForReleases(installMetadata.source);
    } catch {
      // Non-GitHub URL (GitLab, Bitbucket, etc.) - use source as-is
    }
  }
  if (githubUrlParts) {
    idValue = `https://github.com/${githubUrlParts.owner}/${githubUrlParts.repo}`;
  } else {
    idValue = installMetadata?.source ?? config.name;
  }
  // A marketplace repo can host several plugins; hashing only the repo URL
  // collapses them into one id and the second install trips the store's
  // id-ownership check (#7568). Suffix the plugin name so each plugin from
  // the same source gets its own id. Installs recorded under the old
  // repo-only id are re-keyed by ExtensionStore.ensureInitialized.
  if (installMetadata?.pluginName) {
    idValue += `:${installMetadata.pluginName}`;
  }
  const baseId = hashValue(idValue);
  if (installMetadata?.versionKey) {
    return getVersionedExtensionId(
      installMetadata.type === 'local' || installMetadata.type === 'archive-url'
        ? ''
        : baseId,
      installMetadata.versionKey,
    );
  }
  return baseId;
}

export function resolveDeclaredExtensionId(
  name: string,
  declaration: WorkspaceExtensionDeclaration,
  workspaceDir: string,
): string {
  return getExtensionId(
    { name, version: '' },
    resolveDeclaredInstallMetadata(name, declaration, workspaceDir),
  );
}

function parseSkillStates(value: unknown): Record<string, boolean> | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('"skillStates" must be an object of boolean values.');
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, enabled]) => {
      const normalizedName = name.trim().toLowerCase();
      validateSkillName(normalizedName);
      if (typeof enabled !== 'boolean') {
        throw new Error('"skillStates" must be an object of boolean values.');
      }
      return [normalizedName, enabled];
    }),
  );
}

export function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function validateName(name: string) {
  if (!/^[a-zA-Z0-9-_.]+$/.test(name)) {
    throw new Error(
      `Invalid extension name: "${name}". Only letters (a-z, A-Z), numbers (0-9), underscores (_), dots (.), and dashes (-) are allowed.`,
    );
  }
}
