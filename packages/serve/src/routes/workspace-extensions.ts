/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { registerManagedPackagePreparation } from './managed-package-preparation.js';
import * as crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { isWithinRoot } from '@qwen-code/settings/config/path-comparison.js';
import { MANAGED_PACKAGE_MAX_ARCHIVE_BYTES } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  Extension,
  ExtensionInstallMetadata,
  ExtensionManager,
  ExtensionStoreSnapshot,
  ClaudeMarketplaceConfig,
  ExtensionSetting,
  ExtensionCredentialPersistence,
  ExtensionGitCredential,
} from '@qwen-code/qwen-code-core';
import { parseInstallSource } from '@qwen-code/qwen-code-core/extension/marketplace.js';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core/extension/redaction.js';
import { getErrorMessage } from '@qwen-code/qwen-code-core/utils/errors.js';
import {
  SettingScope,
  ExtensionNotUpdatableError,
  resolveDeclaredExtensionId,
} from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { canonicalizeWorkspacePath } from '@qwen-code/qwen-code-core/extension/extension-store.js';
import {
  collectDeclaredExtensionIds,
  getWorkspaceManifestRevision,
  readWorkspaceExtensionsManifest,
} from '@qwen-code/qwen-code-core/extension/workspace-extension-manifest.js';
import { isSupportedArchiveUrl } from '@qwen-code/qwen-code-core/extension/github.js';
import {
  qualifySkillName,
  validateSkillName,
} from '@qwen-code/qwen-code-core/skills/types.js';
import { isNpmPackage } from '@qwen-code/qwen-code-core/extension/npm.js';
import express, {
  type Application,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import {
  lookupSkillDisablement,
  resolveSkillSettings,
} from '../support/config/skill-settings.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { createFifoTaskQueue } from '../extension-operation-scheduler.js';
import { isBlockedAuthProviderHost } from '../server/auth-provider-helpers.js';
import type { SendBridgeError } from '../server/error-response.js';
import type { safeBody as safeBodyType } from '../server/request-helpers.js';
import {
  MAX_SKILL_NAME_LENGTH,
  parseRefreshSessionIds,
} from '../server/request-helpers.js';
import {
  isPortableAbsolutePath,
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
  sendUntrustedWorkspaceResponse,
} from '../workspace-route-runtime.js';
import {
  WorkspaceGenerationClosedError,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import type { DaemonWorkspaceService } from '../workspace-service/index.js';
import {
  createExtensionsController,
  redactExtensionDisplaySource,
  type ExtensionPendingInteraction,
  type ExtensionOperationContext,
  type ExtensionMutationEvent,
  type ExtensionsController,
  type RuntimeReconciliationReservation,
} from './workspace-extensions-controller.js';

type SafeBody = typeof safeBodyType;

const EXTENSION_PREPARE_DEADLINE_MS = 10 * 60_000;
const EXTENSION_INTERACTION_DEADLINE_MS = 10 * 60_000;
const EXTENSION_INTERACTIVE_PREPARE_DEADLINE_MS =
  EXTENSION_PREPARE_DEADLINE_MS + EXTENSION_INTERACTION_DEADLINE_MS;
const EXTENSION_UPDATE_CHECK_DEADLINE_MS = 2 * 60_000;
const EXTENSION_ARCHIVE_UPLOAD_LIMIT = '10mb';
const MAX_EXTENSION_BATCH_SIZE = 100;
const MAX_EXTENSION_SOURCE_DIGEST_BYTES = 256;

const hasControlCharacter = (value: string): boolean =>
  Array.from(value).some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });

const parseOptionalSourceDigest = (
  value: unknown,
  res: Response,
): string | undefined | null => {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    Buffer.byteLength(value, 'utf8') > MAX_EXTENSION_SOURCE_DIGEST_BYTES ||
    hasControlCharacter(value)
  ) {
    res.status(400).json({
      error:
        '`sourceDigest` must be a non-empty string without control characters',
    });
    return null;
  }
  return value;
};

const parseSuppressGlobalFallback = (
  req: Request,
  res: Response,
  safeBody: SafeBody,
  allowQuery: boolean,
): boolean | undefined | null => {
  const bodyValue = safeBody(req)['suppressGlobalFallback'];
  if (bodyValue !== undefined && typeof bodyValue !== 'boolean') {
    res
      .status(400)
      .json({ error: '`suppressGlobalFallback` must be a boolean' });
    return null;
  }
  if (!allowQuery) {
    return bodyValue;
  }
  const rawQuery = req.query['suppressGlobalFallback'];
  if (rawQuery === undefined) {
    return bodyValue;
  }
  if (rawQuery !== 'true' && rawQuery !== 'false') {
    res
      .status(400)
      .json({ error: '`suppressGlobalFallback` must be a boolean' });
    return null;
  }
  const queryValue = rawQuery === 'true';
  if (bodyValue !== undefined && bodyValue !== queryValue) {
    res.status(400).json({
      error: '`suppressGlobalFallback` query and body values must match',
    });
    return null;
  }
  return queryValue;
};

const extensionArchiveBodyParser = express.raw({
  type: 'application/octet-stream',
  limit: EXTENSION_ARCHIVE_UPLOAD_LIMIT,
});

// Snapshot the exact bytes we verify. The caller can move or replace the
// upload while preparation runs, and extraction opens its input by name.
async function snapshotLocalZip(
  source: string,
  digest: string,
  destination: string,
  signal: AbortSignal,
) {
  const file = await fs.open(
    source,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      !stat.size ||
      stat.size > MANAGED_PACKAGE_MAX_ARCHIVE_BYTES ||
      (await fs.realpath(source)) !== source
    ) {
      throw new Error('Invalid local extension archive.');
    }
    const current = await fs.stat(source);
    if (current.dev !== stat.dev || current.ino !== stat.ino) {
      throw new Error('Local extension archive changed during staging.');
    }
    const hash = crypto.createHash('sha256');
    const stream = file.createReadStream({
      autoClose: false,
      end: stat.size - 1,
    });
    const output = await fs.open(destination, 'wx', 0o600);
    try {
      for await (const chunk of stream) {
        hash.update(chunk);
        await output.writeFile(chunk, { signal });
      }
    } finally {
      await output.close();
    }
    if (stream.bytesRead !== stat.size || hash.digest('hex') !== digest) {
      throw new Error('Local extension archive digest did not match.');
    }
  } finally {
    await file.close();
  }
}

const assertDaemonExtensionInstallSource = (
  installMetadata: ExtensionInstallMetadata,
  source: string,
  ref: string | undefined,
  autoUpdate: boolean | undefined,
): void => {
  if (installMetadata.type === 'local') {
    if (!path.isAbsolute(source)) {
      throw new Error(
        'Local extension sources must be absolute daemon-host paths; relative paths are not supported over the daemon endpoint.',
      );
    }
    if (ref || autoUpdate) {
      throw new Error(
        '`ref` and `autoUpdate` are not applicable for local extensions.',
      );
    }
    return;
  }
  if (
    installMetadata.type === 'git' ||
    installMetadata.type === 'github-release' ||
    installMetadata.type === 'npm'
  ) {
    return;
  }
  throw new Error(
    'Only GitHub, Git, npm, and absolute local path extension installs are supported over the daemon endpoint.',
  );
};

const parseExtensionArchiveFilename = (
  value: unknown,
): { filename: string; suffix: '.zip' | '.tar.gz' } | null => {
  const invalidCharacter =
    typeof value === 'string' &&
    Array.from(value).some((character) => {
      const code = character.charCodeAt(0);
      return (
        character === '/' || character === '\\' || code < 32 || code === 127
      );
    });
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > 255 ||
    invalidCharacter
  ) {
    return null;
  }
  const lower = value.toLowerCase();
  if (lower.endsWith('.tar.gz')) return { filename: value, suffix: '.tar.gz' };
  if (lower.endsWith('.zip')) return { filename: value, suffix: '.zip' };
  return null;
};

// Runs before the body parser so invalid uploads are rejected without
// buffering up to the full archive limit.
const extensionArchiveUploadMetadata: RequestHandler = (req, res, next) => {
  if (req.query['consent'] !== 'true') {
    res.status(400).json({
      error: 'Extension installation requires explicit consent',
    });
    return;
  }
  if (!parseExtensionArchiveFilename(req.query['filename'])) {
    res.status(400).json({
      error: '`filename` must name a .zip or .tar.gz archive',
    });
    return;
  }
  next();
};

const parseExtensionScope = (
  body: Record<string, unknown>,
  res: Response,
): SettingScope | null => {
  const scope = body['scope'];
  if (scope !== 'user' && scope !== 'workspace') {
    res
      .status(400)
      .json({ error: '`scope` must be either "user" or "workspace"' });
    return null;
  }
  return scope === 'user' ? SettingScope.User : SettingScope.Workspace;
};

const parseExtensionBatchNames = (
  req: Request,
  res: Response,
  safeBody: SafeBody,
): string[] | undefined => {
  const rawNames = safeBody(req)['extensionNames'];
  if (
    !Array.isArray(rawNames) ||
    rawNames.length === 0 ||
    rawNames.length > MAX_EXTENSION_BATCH_SIZE ||
    !rawNames.every((name) => typeof name === 'string')
  ) {
    res.status(400).json({
      error: `\`extensionNames\` must be a non-empty string array (max ${MAX_EXTENSION_BATCH_SIZE})`,
      code: 'invalid_extension_names',
    });
    return undefined;
  }
  const names: string[] = [];
  const seen = new Set<string>();
  for (const name of rawNames as string[]) {
    if (!/^[a-zA-Z0-9-_.]+$/.test(name)) {
      res.status(400).json({
        error: `Invalid extension name "${name}"`,
        code: 'invalid_extension_name',
      });
      return undefined;
    }
    const normalizedName = name.toLowerCase();
    if (seen.has(normalizedName)) continue;
    seen.add(normalizedName);
    names.push(name);
  }
  return names;
};

const parseExtensionRegistryUrl = (
  value: string,
  res: Response,
): string | null => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    res.status(400).json({ error: '`registry` must be a valid URL' });
    return null;
  }
  if (parsed.protocol !== 'https:') {
    res.status(400).json({ error: '`registry` must use https' });
    return null;
  }
  if (parsed.username || parsed.password) {
    res.status(400).json({ error: '`registry` must not include credentials' });
    return null;
  }
  if (isBlockedAuthProviderHost(parsed.hostname)) {
    res.status(400).json({ error: '`registry` host is not allowed' });
    return null;
  }
  return parsed.toString().replace(/\/$/, '');
};

const parsePotentialSourceUrl = (source: string): URL | null => {
  if (/^[a-zA-Z]:[\\/]/.test(source)) return null;
  try {
    return new URL(source);
  } catch {
    const colonIndex = source.indexOf(':');
    if (colonIndex >= 0 && source.slice(0, colonIndex).includes('/')) {
      return null;
    }
    const sshMatch = /^(?:[^@]+@)?(\[[^\]]+\]|[^:]+):/.exec(source);
    if (!sshMatch?.[1]) return null;
    try {
      return new URL(`ssh://${sshMatch[1]}`);
    } catch {
      return null;
    }
  }
};

interface ParsedExtensionInstallSource {
  source: string;
  gitCredential?: ExtensionGitCredential;
}

const parseExtensionInstallSource = (
  source: string,
  persistence: unknown,
  res: Response,
): ParsedExtensionInstallSource | null => {
  if (
    persistence !== undefined &&
    persistence !== 'stored' &&
    persistence !== 'one_time'
  ) {
    res.status(400).json({
      error: '`credentialPersistence` must be "stored" or "one_time"',
    });
    return null;
  }
  const parsed = parsePotentialSourceUrl(source);
  if (!parsed) {
    if (persistence !== undefined) {
      res.status(400).json({
        error: '`credentialPersistence` requires source URL credentials',
      });
      return null;
    }
    return { source };
  }
  if (isBlockedAuthProviderHost(parsed.hostname)) {
    res.status(400).json({ error: '`source` host is not allowed' });
    return null;
  }
  if (parsed.protocol !== 'https:') {
    res.status(400).json({ error: '`source` must use https' });
    return null;
  }
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i.exec(source)?.[1];
  const hasUserInfo =
    !!parsed.username || !!parsed.password || authority?.includes('@') === true;
  if (!hasUserInfo) {
    if (persistence !== undefined) {
      res.status(400).json({
        error: '`credentialPersistence` requires source URL credentials',
      });
      return null;
    }
    return { source };
  }
  if (hasControlCharacter(source)) {
    res.status(400).json({ error: '`source` credentials are invalid' });
    return null;
  }
  let username: string;
  let password: string;
  try {
    username = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
  } catch {
    res.status(400).json({ error: '`source` credentials are invalid' });
    return null;
  }
  const invalidText = (value: string, maxBytes: number): boolean =>
    Buffer.byteLength(value, 'utf8') > maxBytes || hasControlCharacter(value);
  if (
    (!username && !password) ||
    invalidText(username, 256) ||
    invalidText(password, 4096)
  ) {
    res.status(400).json({ error: '`source` credentials are invalid' });
    return null;
  }
  parsed.username = '';
  parsed.password = '';
  const credentialPersistence = (persistence ??
    'one_time') as ExtensionCredentialPersistence;
  return {
    source: parsed.toString(),
    gitCredential: {
      username,
      password,
      persistence: credentialPersistence,
    },
  };
};

const validateExtensionSourceMetadata = (
  installMetadata: ExtensionInstallMetadata,
): boolean => {
  if (installMetadata.type !== 'git') return true;
  const parsed = parsePotentialSourceUrl(installMetadata.source);
  return (
    !!parsed &&
    parsed.protocol === 'https:' &&
    !isBlockedAuthProviderHost(parsed.hostname)
  );
};

const findLoadedExtension = (
  extensionManager: ExtensionManager,
  extensionName: string,
): Extension | undefined => {
  const requested = extensionName.toLowerCase();
  const extensions = extensionManager.getLoadedExtensions();
  const byName = extensions.find(
    (extension) => extension.name.toLowerCase() === requested,
  );
  if (byName) return byName;
  if (!extensionName.includes('://') && !extensionName.includes('@')) {
    return undefined;
  }
  return extensions.find(
    (extension) =>
      extension.installMetadata?.source?.toLowerCase() === requested,
  );
};

const parseExtensionSkillStates = (
  req: Request,
  res: Response,
): Array<{ name: string; state: 'enabled' | 'disabled' }> | undefined => {
  const rawBody: unknown = req.body;
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    res.status(400).json({
      error: 'Extension state update must be an object',
      code: 'invalid_extension_skill_states',
    });
    return undefined;
  }
  const body = rawBody as Record<string, unknown>;
  if (Object.keys(body).some((key) => key !== 'skills')) {
    res.status(400).json({
      error: 'Only the skills resource group is supported',
      code: 'unsupported_extension_state_group',
    });
    return undefined;
  }
  const skills = body['skills'];
  if (
    !Array.isArray(skills) ||
    skills.length < 1 ||
    skills.length > MAX_EXTENSION_BATCH_SIZE
  ) {
    res.status(400).json({
      error: `\`skills\` must contain between 1 and ${MAX_EXTENSION_BATCH_SIZE} states`,
      code: 'invalid_extension_skill_states',
    });
    return undefined;
  }
  const updates: Array<{ name: string; state: 'enabled' | 'disabled' }> = [];
  const names = new Set<string>();
  for (const raw of skills as unknown[]) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      res.status(400).json({ error: 'Invalid skill state' });
      return undefined;
    }
    const item = raw as Record<string, unknown>;
    const name = typeof item['name'] === 'string' ? item['name'].trim() : '';
    const state = item['state'];
    try {
      validateSkillName(name);
      if (name.length > MAX_SKILL_NAME_LENGTH) {
        throw new Error(
          `Skill name exceeds ${MAX_SKILL_NAME_LENGTH} characters`,
        );
      }
      if (state !== 'enabled' && state !== 'disabled') {
        throw new Error('Skill state must be enabled or disabled');
      }
      const normalized = name.toLowerCase();
      if (names.has(normalized))
        throw new Error(`Duplicate skill name "${name}"`);
      names.add(normalized);
      updates.push({ name, state });
    } catch (error) {
      res.status(400).json({
        error: getErrorMessage(error),
        code: 'invalid_extension_skill_states',
      });
      return undefined;
    }
  }
  return updates;
};

const buildExtensionSkillStates = (
  manager: ExtensionManager,
  extension: Extension,
  snapshot: ExtensionStoreSnapshot,
  runtime: WorkspaceRuntime,
): NonNullable<ExtensionMutationEvent['resourceStates']>['skills'] => {
  const settings = resolveSkillSettings(
    loadSettings(runtime.workspaceCwd, {
      consumeCorruptionEnvVars: false,
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !runtime.trusted,
      workspaceTrusted: runtime.trusted,
      preserveInvalidWorkspaceSettings: true,
    }),
  );
  const parentEnabled =
    extension.isActive &&
    manager.getExtensionActivationFromSnapshot(
      extension.id,
      snapshot,
      runtime.workspaceCwd,
    ).effective === 'enabled';
  return (extension.skills ?? []).map((skill) => {
    // The registry identity this skill will have once registered. The store
    // and the manifest defaults below keep using the authored name.
    const registryName = qualifySkillName(extension.name, skill.name);
    const internal = manager.getExtensionSkillState(
      extension.id,
      skill.name,
      runtime.workspaceCwd,
      snapshot,
    );
    const disablement = lookupSkillDisablement(settings.disablements, {
      name: registryName,
      authoredName: skill.name,
    });
    const disabledReason = !parentEnabled
      ? 'inactive_extension'
      : (disablement?.reason ??
        // A grant matches the registry identity only, so a legacy bare
        // `skills.enabled` entry no longer opts an extension skill in.
        (!settings.enabledNames.has(registryName.trim().toLowerCase()) &&
        !(internal.workspaceEnabled ?? internal.defaultEnabled)
          ? 'default'
          : undefined));
    return {
      name: skill.name,
      ...internal,
      effectiveEnabled: !disabledReason,
      ...(disabledReason ? { disabledReason } : {}),
      ...(parentEnabled && disablement?.lockedScope
        ? { lockedScope: disablement.lockedScope }
        : {}),
    };
  });
};

interface RegisterWorkspaceExtensionRoutesDeps {
  boundWorkspace: string;
  bridge: AcpSessionBridge;
  workspace: DaemonWorkspaceService;
  mutate: (opts?: { strict?: boolean }) => RequestHandler;
  safeBody: SafeBody;
  sendBridgeError: SendBridgeError;
  maxExtensionOperationHistory?: number;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  /**
   * The primary runtime's resolved environment, forwarded to the primary
   * workspace's controller so its telemetry consent and proxy reads resolve
   * against that runtime instead of the daemon's shared `process.env`.
   */
  env?: Readonly<NodeJS.ProcessEnv>;
  // Enables V2 workspace projection and targeted reconciliation routes.
  workspaceRegistry?: WorkspaceRegistry;
  conversationRuntimeActivity?: ConversationRuntimeActivityGate;
  /** Run one reconciliation pass immediately (used when the 30s lazy timer triggers first load). */
  runInitialReconcile?: boolean;
  /** Register the reconciler stop hook (and optional manual trigger) with the caller instead of overwriting `app.locals`. */
  onReconcilerStop?: (stop: () => void, reconcileNow: () => void) => void;
}

/**
 * Resolves the extensions controller for a request. Returns `null` (after
 * emitting the appropriate error) when the workspace selector is unknown, or
 * when a mutation targets an untrusted workspace.
 */
type ResolveController = (
  req: Request,
  res: Response,
  requireTrust: boolean,
) => ExtensionsController | null;

export function registerWorkspaceExtensionRoutes(
  app: Application,
  deps: RegisterWorkspaceExtensionRoutesDeps,
): () => Promise<void> {
  const {
    boundWorkspace,
    bridge,
    workspace,
    mutate,
    safeBody,
    sendBridgeError,
    workspaceRegistry,
  } = deps;
  const maxExtensionOperationHistory = deps.maxExtensionOperationHistory;
  const controllerDeps = (
    ws: string,
    wsBridge: AcpSessionBridge,
    wsService: DaemonWorkspaceService,
  ) => {
    const isWorkspaceTrusted =
      ws === boundWorkspace
        ? deps.isWorkspaceTrusted
        : workspaceRegistry
          ? () => workspaceRegistry.getByWorkspaceCwd(ws)?.trusted ?? false
          : undefined;
    return {
      boundWorkspace: ws,
      bridge: wsBridge,
      workspace: wsService,
      ...(isWorkspaceTrusted ? { isWorkspaceTrusted } : {}),
      ...(ws === boundWorkspace && deps.captureGenerationAssertion
        ? { captureGenerationAssertion: deps.captureGenerationAssertion }
        : {}),
      // `deps.env` is the PRIMARY runtime's environment. Restricting it to the
      // primary controller is a construction-time guard, not the whole
      // scoping: that one controller also builds managers for OTHER hosted
      // workspaces (`createExtensionManager(runtime.workspaceCwd, …)`), and it
      // re-checks per manager, applying the env only when `workspaceDir ===
      // boundWorkspace`. A secondary workspace therefore never resolves
      // anything from the primary's env: its proxy comes from its own settings
      // alone, and its consent from its own settings plus a daemon-wide
      // ambient opt-out — an ambient opt-IN is not its choice and is refused
      // (see `consentEnv` in `workspace-extensions-controller.ts`). It does
      // not get its own runtime env either, which is not visible from here.
      ...(ws === boundWorkspace && deps.env ? { env: deps.env } : {}),
      ...(maxExtensionOperationHistory === undefined
        ? {}
        : { maxExtensionOperationHistory }),
    };
  };

  const primaryController = createExtensionsController(
    controllerDeps(boundWorkspace, bridge, workspace),
  );
  type ExtensionInteractionRequest =
    | Omit<
        Extract<ExtensionPendingInteraction, { kind: 'marketplace_plugin' }>,
        'id'
      >
    | Omit<Extract<ExtensionPendingInteraction, { kind: 'setting' }>, 'id'>;
  const pendingExtensionInteractions = new Map<
    string,
    {
      interaction: ExtensionPendingInteraction;
      resolve: (value: string) => void;
      reject: (reason: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  const supersededInstallOperations = new Set<string>();
  const cancelPendingExtensionInteraction = (
    operationId: string,
    reason: string,
  ): void => {
    const pending = pendingExtensionInteractions.get(operationId);
    if (!pending) return;
    clearTimeout(pending.timeout);
    pendingExtensionInteractions.delete(operationId);
    pending.reject(new Error(reason));
  };
  const supersedeActiveInstallOperations = (
    controller: ExtensionsController,
    currentOperationId: string,
  ): void => {
    for (const operation of controller.getActiveOperations()) {
      if (
        operation.operation !== 'install' ||
        operation.operationId === currentOperationId
      ) {
        continue;
      }
      supersededInstallOperations.add(operation.operationId);
      cancelPendingExtensionInteraction(
        operation.operationId,
        'Extension installation cancelled by a new install request',
      );
    }
  };
  const waitForExtensionInteraction = (
    controller: ExtensionsController,
    operationId: string,
    interaction: ExtensionInteractionRequest,
  ): Promise<string> => {
    if (supersededInstallOperations.delete(operationId)) {
      return Promise.reject(
        new Error('Extension installation superseded by a new install request'),
      );
    }
    const operation = controller.getOperation(operationId);
    if (
      operation &&
      operation.status !== 'queued' &&
      operation.status !== 'running' &&
      operation.status !== 'waiting_for_input'
    ) {
      return Promise.reject(new Error('Extension operation already completed'));
    }
    const pendingInteraction = {
      ...interaction,
      id: crypto.randomUUID(),
    } as ExtensionPendingInteraction;
    return new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        pendingExtensionInteractions.delete(operationId);
        controller.updateOperation(operationId, {
          status: 'failed',
          phase: undefined,
          interaction: undefined,
          error: 'Extension interaction timed out',
        });
        reject(new Error('Extension interaction timed out'));
      }, EXTENSION_INTERACTION_DEADLINE_MS);
      timeout.unref?.();
      pendingExtensionInteractions.set(operationId, {
        interaction: pendingInteraction,
        resolve,
        reject,
        timeout,
      });
      controller.updateOperation(operationId, {
        status: 'waiting_for_input',
        phase: undefined,
        interaction: pendingInteraction,
      });
    });
  };
  const extensionInteractionHandlers = (
    controller: ExtensionsController,
    operationId: string,
  ) => ({
    requestSetting: (setting: ExtensionSetting) =>
      waitForExtensionInteraction(controller, operationId, {
        kind: 'setting',
        setting: {
          name: setting.name,
          description: setting.description,
          sensitive: setting.sensitive === true,
        },
      }),
    requestChoicePlugin: (marketplace: ClaudeMarketplaceConfig) => {
      if (marketplace.plugins.length === 0) {
        return Promise.reject(
          new Error(`Marketplace "${marketplace.name}" has no plugins`),
        );
      }
      return waitForExtensionInteraction(controller, operationId, {
        kind: 'marketplace_plugin',
        marketplace: { name: marketplace.name },
        plugins: marketplace.plugins.map((plugin) => ({
          name: plugin.name,
          ...(plugin.description ? { description: plugin.description } : {}),
          source: redactExtensionDisplaySource(
            typeof plugin.source === 'string'
              ? plugin.source
              : plugin.source.source === 'github'
                ? plugin.source.repo
                : plugin.source.url,
          ),
          ...(plugin.category ? { category: plugin.category } : {}),
          ...(plugin.tags ? { tags: plugin.tags } : {}),
        })),
      });
    },
  });
  const runtimeReconciliationQueue = createFifoTaskQueue(1);
  const reserveRuntimeReconciliation = (): RuntimeReconciliationReservation => {
    let provideTask!: (task?: () => Promise<unknown>) => void;
    const task = new Promise<(() => Promise<unknown>) | undefined>(
      (resolve) => {
        provideTask = resolve;
      },
    );
    const queued = runtimeReconciliationQueue.run(async () => {
      const run = await task;
      return run ? await run() : undefined;
    });
    let used = false;
    return {
      run: async <T>(run: () => Promise<T>): Promise<T> => {
        if (used) throw new Error('Runtime reconciliation already released');
        used = true;
        provideTask(
          deps.conversationRuntimeActivity
            ? () => deps.conversationRuntimeActivity!.run(run)
            : run,
        );
        return (await queued) as T;
      },
      release: () => {
        if (used) return;
        used = true;
        provideTask(undefined);
      },
    };
  };
  const appliedGenerationByWorkspaceId = new Map<string, number>();
  const appliedManifestRevisionByWorkspaceId = new Map<string, string | null>();
  const manifestStateByWorkspaceId = new Map<
    string,
    { revision: string | null; bump: number }
  >();
  const desiredWorkspaceState = (
    runtime: WorkspaceRuntime,
    storeGeneration: number,
  ): {
    desiredGeneration: number;
    desiredManifestRevision: string | null;
    storeGeneration: number;
  } => {
    const revision = getWorkspaceManifestRevision(
      runtime.workspaceCwd,
      runtime.trusted,
    );
    const prev = manifestStateByWorkspaceId.get(runtime.workspaceId);
    let bump = prev?.bump ?? 0;
    if (!prev) {
      const initialApplied = appliedGenerationByWorkspaceId.has(
        runtime.workspaceId,
      )
        ? (appliedManifestRevisionByWorkspaceId.get(runtime.workspaceId) ??
          null)
        : revision;
      if (initialApplied !== revision) bump += 1;
      manifestStateByWorkspaceId.set(runtime.workspaceId, { revision, bump });
    } else if (prev.revision !== revision) {
      bump += 1;
      manifestStateByWorkspaceId.set(runtime.workspaceId, { revision, bump });
    }
    return {
      desiredGeneration: storeGeneration + bump,
      desiredManifestRevision: revision,
      storeGeneration,
    };
  };
  const onRuntimeReconciled = (
    runtime: WorkspaceRuntime,
    desiredGeneration: number,
    desiredManifestRevision: string | null,
  ): void => {
    appliedGenerationByWorkspaceId.set(runtime.workspaceId, desiredGeneration);
    appliedManifestRevisionByWorkspaceId.set(
      runtime.workspaceId,
      desiredManifestRevision,
    );
  };
  const globalReconciliationOptions = () =>
    workspaceRegistry
      ? {
          refreshRuntimes: () => workspaceRegistry.listAll(),
          reserveRuntimeReconciliation,
          onRuntimeReconciled,
          captureDesiredState: desiredWorkspaceState,
        }
      : {};
  const mutationClientBridges = (
    runtimes?:
      | readonly WorkspaceRuntime[]
      | (() => readonly WorkspaceRuntime[]),
  ): readonly AcpSessionBridge[] =>
    (typeof runtimes === 'function'
      ? runtimes()
      : (runtimes ?? workspaceRegistry?.listAll())
    )?.map((runtime) => runtime.bridge) ?? [bridge];

  if (workspaceRegistry) {
    let observedGeneration: number | undefined;
    let reconciling = false;
    let stopped = false;
    const reconcileExternalGeneration = async (): Promise<void> => {
      if (stopped || reconciling) return;
      reconciling = true;
      try {
        const manager = primaryController.createExtensionManager(
          boundWorkspace,
          true,
        );
        const generation = (await manager.getExtensionStoreSnapshot())
          .generation;
        const pendingRuntimes = workspaceRegistry
          .listAll()
          .map((runtime) => ({
            runtime,
            desired: desiredWorkspaceState(runtime, generation),
          }))
          .filter(
            ({ runtime, desired }) =>
              (appliedGenerationByWorkspaceId.get(runtime.workspaceId) ?? 0) !==
                desired.desiredGeneration ||
              (appliedManifestRevisionByWorkspaceId.get(runtime.workspaceId) ??
                null) !== desired.desiredManifestRevision,
          );
        if (generation === observedGeneration && pendingRuntimes.length === 0)
          return;
        const runtimes = pendingRuntimes;
        if (runtimes.length === 0) return;
        const reconcile = () =>
          runtimeReconciliationQueue.run(
            async () =>
              await Promise.allSettled(
                runtimes.map(async ({ runtime }) => {
                  runtime.workspaceService.invalidateWorkspaceSkillsStatus();
                  try {
                    const result =
                      await runtime.bridge.refreshExtensionsForAllSessions();
                    if (result.failed > 0) {
                      throw new Error(
                        `${result.failed} extension session refresh(es) failed`,
                      );
                    }
                  } finally {
                    runtime.workspaceService.invalidateWorkspaceSkillsStatus();
                  }
                }),
              ),
          );
        const results = deps.conversationRuntimeActivity
          ? await deps.conversationRuntimeActivity.run(reconcile)
          : await reconcile();
        results.forEach((result, index) => {
          const entry = runtimes[index]!;
          if (result.status === 'fulfilled') {
            onRuntimeReconciled(
              entry.runtime,
              entry.desired.desiredGeneration,
              entry.desired.desiredManifestRevision,
            );
          } else {
            writeStderrLine(
              `qwen serve: extension generation reconciliation failed for workspace ${entry.runtime.workspaceId}: ${redactUrlCredentials(
                result.reason instanceof Error
                  ? result.reason.message
                  : String(result.reason),
              )}`,
            );
          }
        });
        if (
          runtimes.length === pendingRuntimes.length &&
          results.every((result) => result.status === 'fulfilled')
        ) {
          observedGeneration = generation;
        }
      } catch (error) {
        writeStderrLine(
          `qwen serve: extension generation reconciliation failed: ${redactUrlCredentials(
            error instanceof Error ? error.message : String(error),
          )}`,
        );
      } finally {
        reconciling = false;
      }
    };
    const generationPoller = setInterval(
      () => void reconcileExternalGeneration(),
      30_000,
    );
    generationPoller.unref();
    const stopReconciler = () => {
      stopped = true;
      clearInterval(generationPoller);
    };
    if (deps.onReconcilerStop) {
      deps.onReconcilerStop(stopReconciler, () => {
        void reconcileExternalGeneration();
      });
    } else {
      (
        app.locals as { stopExtensionGenerationReconciler?: () => void }
      ).stopExtensionGenerationReconciler = stopReconciler;
    }
    if (deps.runInitialReconcile) {
      void reconcileExternalGeneration();
    }
  }

  const registerFor = (base: string, resolve: ResolveController) => {
    const stopPreparation = registerManagedPackagePreparation(
      app,
      base,
      resolve,
      mutate,
    );
    // GET {base} — read-only installed extension status.
    app.get(base, async (req, res) => {
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        assertGenerationOpen?.();
        const status = await ctrl.buildLocalExtensionsStatus();
        assertGenerationOpen?.();
        res.status(200).json(status);
      } catch (err) {
        sendBridgeError(res, err, { route: `GET ${base}` });
      }
    });

    app.get(`${base}/summary`, async (req, res) => {
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        assertGenerationOpen?.();
        const status = await ctrl.buildLocalExtensionSummaries();
        assertGenerationOpen?.();
        res.status(200).json(status);
      } catch (err) {
        sendBridgeError(res, err, { route: `GET ${base}/summary` });
      }
    });

    app.get(`${base}/:name/details`, async (req, res) => {
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        assertGenerationOpen?.();
        const extension = await ctrl.buildLocalExtensionDetails(
          req.params['name']!,
        );
        assertGenerationOpen?.();
        if (!extension) {
          res.status(404).json({
            error: 'Extension not found',
            code: 'extension_not_found',
          });
          return;
        }
        res.status(200).json(extension);
      } catch (err) {
        sendBridgeError(res, err, { route: `GET ${base}/:name/details` });
      }
    });

    app.get(`${base}/:name/web-ui/panels/:panelId`, async (req, res) => {
      const assertGenerationOpen = deps.captureGenerationAssertion?.();
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        assertGenerationOpen?.();
        const result = await ctrl.readLocalExtensionWebUiPanel(
          req.params['name']!,
          req.params['panelId']!,
        );
        assertGenerationOpen?.();
        if (!result.ok) {
          res.status(result.status).json({
            error: result.error,
            code: result.code,
          });
          return;
        }
        res.set({
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.status(200).json({
          extensionName: result.extensionName,
          panel: result.panel,
          html: result.html,
        });
      } catch (err) {
        sendBridgeError(res, err, {
          route: `GET ${base}/:name/web-ui/panels/:panelId`,
        });
      }
    });

    app.get(`${base}/operations`, async (req, res) => {
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      res.status(200).json({ v: 1, operations: ctrl.getActiveOperations() });
    });

    app.get(`${base}/operations/:operationId`, async (req, res) => {
      const ctrl = resolve(req, res, false);
      if (!ctrl) return;
      try {
        const operationId = req.params['operationId'];
        if (!operationId) {
          res.status(400).json({ error: 'Missing extension operation id' });
          return;
        }
        const operation = ctrl.getOperation(operationId);
        if (!operation) {
          res.status(404).json({
            error: `Extension operation "${operationId}" not found`,
            code: 'extension_operation_not_found',
          });
          return;
        }
        if (
          base === '/workspace/extensions' &&
          operation.status === 'succeeded_with_warnings'
        ) {
          const warningError =
            operation.warnings?.find((warning) => warning.code === undefined)
              ?.error ??
            operation.warnings?.[0]?.error ??
            operation.result?.error;
          const legacyOperation = {
            ...operation,
            status: 'succeeded_with_refresh_error' as const,
          };
          if (operation.result && warningError) {
            legacyOperation.result = {
              ...operation.result,
              error: warningError,
            };
          } else if (warningError) {
            legacyOperation.error = warningError;
          }
          res.status(200).json(legacyOperation);
          return;
        }
        res.status(200).json(operation);
      } catch (err) {
        sendBridgeError(res, err, {
          route: `GET ${base}/operations/:operationId`,
        });
      }
    });

    app.post(
      `${base}/operations/:operationId/interactions/:interactionId`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, false);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const operationId = req.params['operationId'];
          const interactionId = req.params['interactionId'];
          const pending = operationId
            ? pendingExtensionInteractions.get(operationId)
            : undefined;
          if (!operationId || !interactionId || !pending) {
            res.status(404).json({ error: 'Extension interaction not found' });
            return;
          }
          if (pending.interaction.id !== interactionId) {
            res.status(404).json({ error: 'Extension interaction not found' });
            return;
          }
          const body = safeBody(req);
          let value: string;
          if (body['cancelled'] === true) {
            clearTimeout(pending.timeout);
            pendingExtensionInteractions.delete(operationId);
            ctrl.updateOperation(operationId, {
              status: 'failed',
              phase: undefined,
              interaction: undefined,
              error: 'Extension operation cancelled',
            });
            pending.reject(new Error('Extension operation cancelled'));
            res.status(200).json({ accepted: true });
            return;
          }
          if (pending.interaction.kind === 'marketplace_plugin') {
            const pluginName = body['pluginName'];
            if (
              typeof pluginName !== 'string' ||
              !pending.interaction.plugins.some(
                (plugin) => plugin.name === pluginName,
              )
            ) {
              res
                .status(400)
                .json({ error: 'Invalid marketplace plugin name' });
              return;
            }
            value = pluginName;
          } else {
            const settingValue = body['value'];
            if (typeof settingValue !== 'string') {
              res
                .status(400)
                .json({ error: 'Extension setting value must be a string' });
              return;
            }
            value = settingValue;
          }
          clearTimeout(pending.timeout);
          pendingExtensionInteractions.delete(operationId);
          ctrl.updateOperation(operationId, {
            status: 'running',
            phase: 'preparing',
            interaction: undefined,
            error: undefined,
          });
          pending.resolve(value);
          res.status(200).json({ accepted: true });
        } catch (err) {
          sendBridgeError(res, err, {
            route: `POST ${base}/operations/:operationId/interactions/:interactionId`,
          });
        }
      },
    );

    app.post(
      `${base}/install-archive`,
      mutate({ strict: true }),
      extensionArchiveUploadMetadata,
      extensionArchiveBodyParser,
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const archiveName = parseExtensionArchiveFilename(
            req.query['filename'],
          )!;
          if (!req.is('application/octet-stream')) {
            res.status(415).json({
              error:
                'Extension archive uploads require application/octet-stream',
            });
            return;
          }
          if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            res.status(400).json({ error: 'Extension archive is empty' });
            return;
          }
          let archive: Buffer | undefined = req.body;
          const source = `upload:v1:${crypto.randomUUID()}:${archiveName.filename}`;

          ctrl.runQueuedExtensionMutation(
            'install',
            { source },
            res,
            async (extensionManager, _signal, context, operationId) => {
              let uploadDir: string | undefined;
              const sanitizeUploadError = (error: unknown): Error => {
                const sanitized = new Error(
                  uploadDir
                    ? getErrorMessage(error).replaceAll(
                        uploadDir,
                        '<extension-upload-dir>',
                      )
                    : 'Could not create the temporary extension upload directory',
                );
                const code =
                  typeof error === 'object' &&
                  error !== null &&
                  'code' in error &&
                  typeof error.code === 'string'
                    ? error.code
                    : undefined;
                if (code) Object.assign(sanitized, { code });
                return sanitized;
              };
              let result:
                | {
                    status: 'installed';
                    source: string;
                    name: string;
                    version: string;
                  }
                | undefined;
              let failure: Error | undefined;
              try {
                uploadDir = await fs.mkdtemp(
                  path.join(os.tmpdir(), 'qwen-extension-upload-'),
                );
                const archivePath = path.join(
                  uploadDir,
                  `extension${archiveName.suffix}`,
                );
                await fs.writeFile(archivePath, archive!);
                archive = undefined;
                const prepared = await context!.prepare(async (signal) => {
                  supersedeActiveInstallOperations(ctrl, operationId!);
                  return await extensionManager.prepareExtensionInstall({
                    installMetadata: { type: 'local', source },
                    localSourcePath: archivePath,
                    initialActivation: { scope: 'user' },
                    requestConsent: () => Promise.resolve(),
                    signal,
                  });
                });
                try {
                  const committed = await context!.commit(
                    async (onCommitted) =>
                      await extensionManager.commitPreparedExtension(
                        prepared,
                        onCommitted,
                      ),
                  );
                  result = {
                    status: 'installed',
                    source,
                    name: committed.identity.name,
                    version: committed.version,
                  };
                } finally {
                  await extensionManager.disposePreparedExtension(prepared);
                }
              } catch (error) {
                failure = sanitizeUploadError(error);
              }
              if (uploadDir) {
                try {
                  await fs.rm(uploadDir, { recursive: true, force: true });
                } catch (error) {
                  failure ??= sanitizeUploadError(error);
                }
              }
              if (failure) throw failure;
              return result!;
            },
            {
              createManager: (operationId) =>
                ctrl.createExtensionManager(
                  undefined,
                  undefined,
                  extensionInteractionHandlers(ctrl, operationId),
                ),
              onSettled: (operationId) => {
                supersededInstallOperations.delete(operationId);
                cancelPendingExtensionInteraction(
                  operationId,
                  'Extension operation ended',
                );
              },
              deadlineMs: EXTENSION_INTERACTIVE_PREPARE_DEADLINE_MS,
              ...globalReconciliationOptions(),
            },
          );
        } catch (err) {
          sendBridgeError(res, err, {
            route: `POST ${base}/install-archive`,
          });
        }
      },
    );

    // POST {base}/install — install an extension and refresh all active
    // sessions asynchronously.
    app.post(`${base}/install`, mutate({ strict: true }), async (req, res) => {
      const ctrl = resolve(req, res, true);
      if (!ctrl) return;
      try {
        if (
          !ctrl.validateExtensionMutationClient(req, res, {
            requireClientId: false,
          })
        ) {
          return;
        }
        const body = safeBody(req);
        const source = body['source'];
        const ref = body['ref'];
        const autoUpdate = body['autoUpdate'];
        const allowPreRelease = body['allowPreRelease'];
        const registry = body['registry'];
        const consent = body['consent'];
        const credentialPersistence = body['credentialPersistence'];

        if (!source || typeof source !== 'string') {
          res.status(400).json({ error: 'Missing or invalid source' });
          return;
        }
        if (ref !== undefined && (typeof ref !== 'string' || ref === '')) {
          res.status(400).json({ error: '`ref` must be a string' });
          return;
        }
        if (typeof ref === 'string' && ref.startsWith('-')) {
          res.status(400).json({ error: '`ref` must not start with "-"' });
          return;
        }
        if (autoUpdate !== undefined && typeof autoUpdate !== 'boolean') {
          res.status(400).json({ error: '`autoUpdate` must be a boolean' });
          return;
        }
        if (
          allowPreRelease !== undefined &&
          typeof allowPreRelease !== 'boolean'
        ) {
          res
            .status(400)
            .json({ error: '`allowPreRelease` must be a boolean' });
          return;
        }
        if (registry !== undefined && typeof registry !== 'string') {
          res.status(400).json({ error: '`registry` must be a string' });
          return;
        }
        const refValue = typeof ref === 'string' ? ref : undefined;
        const autoUpdateValue =
          typeof autoUpdate === 'boolean' ? autoUpdate : undefined;
        const allowPreReleaseValue =
          typeof allowPreRelease === 'boolean' ? allowPreRelease : undefined;
        const registryValue =
          typeof registry === 'string' ? registry : undefined;
        const registryUrl =
          registryValue !== undefined
            ? parseExtensionRegistryUrl(registryValue, res)
            : undefined;
        if (registryUrl === null) return;
        if (consent !== true) {
          res.status(400).json({
            error: 'Extension installation requires explicit consent',
          });
          return;
        }
        const parsedSource = parseExtensionInstallSource(
          source,
          credentialPersistence,
          res,
        );
        if (!parsedSource) return;
        const sourceValue = parsedSource.source;
        body['source'] = sourceValue;
        const gitCredential = parsedSource.gitCredential;
        if (gitCredential?.persistence === 'one_time' && autoUpdateValue) {
          res.status(400).json({
            error: '`autoUpdate` is not supported with one-time credentials',
          });
          return;
        }
        if (gitCredential && isSupportedArchiveUrl(sourceValue)) {
          res.status(400).json({
            error: 'Git credentials require an HTTPS Git install source.',
          });
          return;
        }
        const localSource =
          isPortableAbsolutePath(sourceValue) || sourceValue.startsWith('.');
        if (localSource) {
          try {
            const metadata = await parseInstallSource(sourceValue);
            assertDaemonExtensionInstallSource(
              metadata,
              sourceValue,
              refValue,
              autoUpdateValue,
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : 'Invalid install source';
            res.status(400).json({
              error: redactUrlCredentials(
                message.replaceAll(
                  sourceValue,
                  redactExtensionDisplaySource(sourceValue),
                ),
              ),
            });
            return;
          }
        }
        const npmSource =
          sourceValue.startsWith('@') || isNpmPackage(sourceValue);
        const remoteSource =
          npmSource ||
          sourceValue.startsWith('https://') ||
          /^[^/\s]+\/[^/\s]+/.test(sourceValue);
        if (!localSource && !remoteSource) {
          res.status(400).json({
            error: `Install source not found: ${redactExtensionDisplaySource(
              sourceValue,
            )}`,
          });
          return;
        }
        if (npmSource && refValue) {
          res
            .status(400)
            .json({ error: '--ref is not applicable for npm extensions.' });
          return;
        }
        if (!npmSource && registryValue) {
          res.status(400).json({
            error: '--registry is only applicable for npm extensions.',
          });
          return;
        }

        ctrl.runQueuedExtensionMutation(
          'install',
          gitCredential?.persistence === 'one_time'
            ? {}
            : { source: sourceValue },
          res,
          async (extensionManager, _signal, context, operationId) => {
            const prepared = await context!.prepare(async (signal) => {
              const installMetadata = await parseInstallSource(sourceValue);

              assertDaemonExtensionInstallSource(
                installMetadata,
                sourceValue,
                refValue,
                autoUpdateValue,
              );
              if (
                gitCredential &&
                installMetadata.type !== 'git' &&
                installMetadata.type !== 'github-release'
              ) {
                throw new Error(
                  'Git credentials require an HTTPS Git install source.',
                );
              }
              if (installMetadata.type === 'npm' && refValue) {
                throw new Error('--ref is not applicable for npm extensions.');
              }
              if (installMetadata.type !== 'npm' && registryValue) {
                throw new Error(
                  '--registry is only applicable for npm extensions.',
                );
              }
              if (!validateExtensionSourceMetadata(installMetadata)) {
                throw new Error('`source` host is not allowed');
              }
              if (installMetadata.type === 'npm' && registryUrl) {
                installMetadata.registryUrl = registryUrl;
              }
              supersedeActiveInstallOperations(ctrl, operationId!);
              return await extensionManager.prepareExtensionInstall({
                installMetadata: {
                  ...installMetadata,
                  ref: refValue,
                  autoUpdate: autoUpdateValue,
                  allowPreRelease: allowPreReleaseValue,
                },
                initialActivation: { scope: 'user' },
                requestConsent: () => Promise.resolve(),
                signal,
                ...(gitCredential ? { gitCredential } : {}),
              });
            });
            try {
              const committed = await context!.commit(
                async (onCommitted) =>
                  await extensionManager.commitPreparedExtension(
                    prepared,
                    onCommitted,
                  ),
              );
              return {
                status: 'installed',
                ...(gitCredential?.persistence === 'one_time'
                  ? {}
                  : { source: sourceValue }),
                name: committed.identity.name,
                version: committed.version,
                ...(gitCredential
                  ? {
                      credentialPersistence: gitCredential.persistence,
                      ...(prepared.credentialStorage
                        ? { credentialStorage: prepared.credentialStorage }
                        : {}),
                    }
                  : {}),
              };
            } finally {
              await extensionManager.disposePreparedExtension(prepared);
            }
          },
          {
            createManager: (operationId) =>
              ctrl.createExtensionManager(
                undefined,
                undefined,
                extensionInteractionHandlers(ctrl, operationId),
              ),
            onSettled: (operationId) => {
              supersededInstallOperations.delete(operationId);
              cancelPendingExtensionInteraction(
                operationId,
                'Extension operation ended',
              );
            },
            deadlineMs: EXTENSION_INTERACTIVE_PREPARE_DEADLINE_MS,
            ...globalReconciliationOptions(),
          },
        );
      } catch (err) {
        sendBridgeError(res, err, { route: `POST ${base}/install` });
      }
    });

    app.post(
      `${base}/check-updates`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let releaseOperationSlot: (() => void) | undefined;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          releaseOperationSlot = ctrl.acquireOperationSlot(res);
          if (!releaseOperationSlot) return;
          const extensionManager = ctrl.createExtensionManager();
          const updateStates: Record<string, string> = Object.create(null);
          const deadline = new AbortController();
          timer = setTimeout(() => {
            const error = new Error(
              'Extension update check exceeded its preparation deadline.',
            ) as Error & { code: string };
            error.code = 'extension_prepare_timeout';
            deadline.abort(error);
          }, EXTENSION_UPDATE_CHECK_DEADLINE_MS);
          timer.unref();
          let rejectRefreshOnAbort: (() => void) | undefined;
          try {
            await Promise.race([
              extensionManager.refreshCache(),
              new Promise<never>((_resolve, reject) => {
                rejectRefreshOnAbort = () => reject(deadline.signal.reason);
                deadline.signal.addEventListener(
                  'abort',
                  rejectRefreshOnAbort,
                  { once: true },
                );
              }),
            ]);
          } finally {
            if (rejectRefreshOnAbort) {
              deadline.signal.removeEventListener(
                'abort',
                rejectRefreshOnAbort,
              );
            }
          }
          await extensionManager.checkForAllExtensionUpdates(
            (name, state) => {
              updateStates[name] = state;
            },
            deadline.signal,
            async (task) =>
              await ctrl.preparationQueue.run(task, {
                signal: deadline.signal,
              }),
            // These routes update the workspace-selected copy, so they must
            // not report the state of a shadowed global primary that the
            // update routes cannot reach.
            extensionManager.getLoadedExtensions(),
          );
          const states = updateStates;
          res.status(200).json({ states });
        } catch (err) {
          sendBridgeError(res, err, { route: `POST ${base}/check-updates` });
        } finally {
          if (timer) clearTimeout(timer);
          releaseOperationSlot?.();
        }
      },
    );

    app.post(`${base}/refresh`, mutate({ strict: true }), async (req, res) => {
      const ctrl = resolve(req, res, true);
      if (!ctrl) return;
      try {
        const input = parseRefreshSessionIds(req.body, res, bridge);
        if (!input) return;
        if (
          !ctrl.validateExtensionMutationClient(req, res, {
            requireClientId: false,
          })
        ) {
          return;
        }
        const releaseOperationSlot = ctrl.acquireOperationSlot(res);
        if (!releaseOperationSlot) return;
        try {
          const result = await ctrl.refreshExtensionsForAllSessions(
            input.sessionIds,
          );
          res.status(200).json(result);
        } finally {
          releaseOperationSlot();
        }
      } catch (err) {
        sendBridgeError(res, err, { route: `POST ${base}/refresh` });
      }
    });

    app.post(
      `${base}/:name/enable`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const name = req.params['name'];
          if (!name) {
            res.status(400).json({ error: 'Missing extension name' });
            return;
          }
          const scope = parseExtensionScope(safeBody(req), res);
          if (scope === null) return;
          ctrl.runQueuedExtensionMutation(
            'enable',
            { name },
            res,
            async (extensionManager, _signal, context) => {
              const extension = findLoadedExtension(extensionManager, name);
              if (!extension) {
                throw new Error(`Extension "${name}" not found`);
              }
              await context!.commit(
                async (onCommitted) =>
                  await extensionManager.enableExtension(
                    extension.name,
                    scope,
                    ctrl.boundWorkspace,
                    onCommitted,
                  ),
              );
              return { status: 'enabled', name: extension.name };
            },
            {
              skipRefresh: true,
            },
          );
        } catch (err) {
          sendBridgeError(res, err, { route: `POST ${base}/:name/enable` });
        }
      },
    );

    app.post(
      `${base}/:name/disable`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const name = req.params['name'];
          if (!name) {
            res.status(400).json({ error: 'Missing extension name' });
            return;
          }
          const scope = parseExtensionScope(safeBody(req), res);
          if (scope === null) return;
          ctrl.runQueuedExtensionMutation(
            'disable',
            { name },
            res,
            async (extensionManager, _signal, context) => {
              const extension = findLoadedExtension(extensionManager, name);
              if (!extension) {
                throw new Error(`Extension "${name}" not found`);
              }
              await context!.commit(
                async (onCommitted) =>
                  await extensionManager.disableExtension(
                    extension.name,
                    scope,
                    ctrl.boundWorkspace,
                    onCommitted,
                  ),
              );
              return { status: 'disabled', name: extension.name };
            },
            {
              skipRefresh: true,
            },
          );
        } catch (err) {
          sendBridgeError(res, err, { route: `POST ${base}/:name/disable` });
        }
      },
    );

    app.post(
      `${base}/:name/update`,
      mutate({ strict: true }),
      async (req, res) => {
        const ctrl = resolve(req, res, true);
        if (!ctrl) return;
        try {
          if (
            !ctrl.validateExtensionMutationClient(req, res, {
              requireClientId: false,
            })
          ) {
            return;
          }
          const name = req.params['name'];
          if (!name) {
            res.status(400).json({ error: 'Missing extension name' });
            return;
          }
          ctrl.runQueuedExtensionMutation(
            'update',
            { name },
            res,
            async (extensionManager, _signal, context) => {
              const extension = findLoadedExtension(extensionManager, name);
              if (!extension) {
                throw new Error(`Extension "${name}" not found`);
              }
              let preparedResult: Awaited<
                ReturnType<ExtensionManager['prepareExtensionUpdate']>
              >;
              try {
                preparedResult = await context!.prepare(
                  async (signal) =>
                    await extensionManager.prepareExtensionUpdate({
                      extension,
                      signal,
                    }),
                );
              } catch (error) {
                const wrapped = new Error(
                  `Update check failed for extension "${extension.name}": ${
                    error instanceof Error ? error.message : String(error)
                  }`,
                  { cause: error },
                ) as Error & { code?: string };
                if (
                  error &&
                  typeof error === 'object' &&
                  typeof (error as { code?: unknown }).code === 'string'
                ) {
                  wrapped.code = (error as { code: string }).code;
                }
                throw wrapped;
              }
              if (preparedResult.upToDate) {
                throw new Error(`Extension "${extension.name}" has no update`);
              }
              try {
                const committed = await context!.commit(
                  async (onCommitted) =>
                    await extensionManager.commitPreparedExtension(
                      preparedResult.prepared,
                      onCommitted,
                    ),
                );
                return {
                  status: 'updated',
                  name: extension.name,
                  version: committed.version,
                };
              } finally {
                await extensionManager.disposePreparedExtension(
                  preparedResult.prepared,
                );
              }
            },
            {
              createManager: (operationId) =>
                ctrl.createExtensionManager(
                  undefined,
                  undefined,
                  extensionInteractionHandlers(ctrl, operationId),
                ),
              onSettled: (operationId) => {
                cancelPendingExtensionInteraction(
                  operationId,
                  'Extension operation ended',
                );
              },
              deadlineMs: EXTENSION_INTERACTIVE_PREPARE_DEADLINE_MS,
              ...globalReconciliationOptions(),
            },
          );
        } catch (err) {
          sendBridgeError(res, err, { route: `POST ${base}/:name/update` });
        }
      },
    );

    app.delete(`${base}/:name`, mutate({ strict: true }), async (req, res) => {
      const ctrl = resolve(req, res, true);
      if (!ctrl) return;
      try {
        if (
          !ctrl.validateExtensionMutationClient(req, res, {
            requireClientId: false,
          })
        ) {
          return;
        }
        const name = req.params['name'];
        if (!name) {
          res.status(400).json({ error: 'Missing extension name' });
          return;
        }
        ctrl.runQueuedExtensionMutation(
          'uninstall',
          { name },
          res,
          async (extensionManager, _signal, context) => {
            const extension = findLoadedExtension(extensionManager, name);
            if (!extension) {
              throw new Error(`Extension "${name}" not found`);
            }
            await context!.commit(
              async (onCommitted) =>
                await extensionManager.uninstallExtension(
                  extension.name,
                  false,
                  ctrl.boundWorkspace,
                  onCommitted,
                ),
            );
            return { status: 'uninstalled', name: extension.name };
          },
          {
            ...globalReconciliationOptions(),
          },
        );
      } catch (err) {
        sendBridgeError(res, err, { route: `DELETE ${base}/:name` });
      }
    });
    return stopPreparation;
  };

  // Legacy singular routes bound to the primary workspace (behavior unchanged).
  const resolvePrimary: ResolveController = (_req, res, requireTrust) => {
    try {
      deps.captureGenerationAssertion?.()?.();
    } catch (error) {
      if (sendGenerationClosedError(res, error)) return null;
      throw error;
    }
    if (requireTrust && deps.isWorkspaceTrusted?.() === false) {
      sendUntrustedWorkspaceResponse(res);
      return null;
    }
    return primaryController;
  };
  const stopPreparation = registerFor('/workspace/extensions', resolvePrimary);

  const extensionById = (
    manager: ExtensionManager,
    extensionId: string,
  ): Extension | undefined =>
    manager
      .getLoadedExtensions()
      .find((extension) => extension.id === extensionId);

  const parseExtensionId = (req: Request, res: Response): string | null => {
    const extensionId = req.params['extensionId'];
    if (!extensionId || !/^[a-f0-9]{64}$/.test(extensionId)) {
      res.status(400).json({
        error: 'Invalid extension id',
        code: 'invalid_extension_id',
      });
      return null;
    }
    return extensionId;
  };

  const parseActivationState = (
    req: Request,
    res: Response,
  ): 'enabled' | 'disabled' | null => {
    const state = safeBody(req)['state'];
    if (state !== 'enabled' && state !== 'disabled') {
      res.status(400).json({
        error: '`state` must be either "enabled" or "disabled"',
        code: 'invalid_extension_activation',
      });
      return null;
    }
    return state;
  };

  const parseWorkspaceBatchActivationState = (
    req: Request,
    res: Response,
  ): 'enabled' | 'disabled' | 'inherit' | null => {
    const state = safeBody(req)['state'];
    if (state !== 'enabled' && state !== 'disabled' && state !== 'inherit') {
      res.status(400).json({
        error: '`state` must be "enabled", "disabled", or "inherit"',
        code: 'invalid_extension_activation',
      });
      return null;
    }
    return state;
  };

  const sendOperation = (
    req: Request,
    res: Response,
    route: string,
    manager: ExtensionManager,
    operation: string,
    failureContext: { source?: string; name?: string },
    run: (
      extensionManager: ExtensionManager,
      signal?: AbortSignal,
      context?: ExtensionOperationContext,
    ) => Promise<ExtensionMutationEvent>,
    options: {
      // Also selects the bridges the mutation client id is validated against,
      // so it stays load-bearing on routes that pass `skipRefresh: true`.
      refreshRuntimes?:
        | readonly WorkspaceRuntime[]
        | (() => readonly WorkspaceRuntime[]);
      skipRefresh?: boolean;
      skillsOnly?: boolean;
      sessionIds?: readonly string[];
      deadlineMs?: number;
      assertGenerationOpen?: () => void;
      targetRuntime?: WorkspaceRuntime;
    } = {},
  ): void => {
    if (
      !primaryController.validateExtensionMutationClient(req, res, {
        requireClientId: false,
        bridges: mutationClientBridges(options.refreshRuntimes),
      })
    ) {
      return;
    }
    const rawWait = req.query['waitForTurnDrainMs'];
    if (
      rawWait !== undefined &&
      (typeof rawWait !== 'string' ||
        !/^\d{1,6}$/.test(rawWait) ||
        Number(rawWait) > 300_000)
    ) {
      res.status(400).json({
        code: 'invalid_turn_drain_wait',
        error: 'waitForTurnDrainMs must be an integer between 0 and 300000',
      });
      return;
    }
    primaryController.runQueuedExtensionMutation(
      operation,
      failureContext,
      res,
      run,
      {
        manager,
        waitForTurnDrainMs: Number(rawWait ?? 0),
        operationBasePath: '/extensions/operations',
        onRuntimeReconciled: (
          runtime,
          desiredGeneration,
          desiredManifestRevision,
          storeGeneration,
        ) => {
          const applied = appliedGenerationByWorkspaceId.get(
            runtime.workspaceId,
          );
          // A skill refresh cannot certify an earlier failed full refresh; it
          // may only certify its own single store-generation advance over a
          // fully applied runtime, or a runtime already at the desired
          // generation.
          if (
            options.skillsOnly &&
            applied !== desiredGeneration - 1 &&
            applied !== desiredGeneration
          )
            return;
          const appliedRevision =
            appliedManifestRevisionByWorkspaceId.get(runtime.workspaceId) ??
            null;
          // A skills-only refresh applies the store generation but not the
          // manifest revision. Do not fold a pending manifest bump into the
          // applied generation, or desired/applied generations become equal
          // while the declaration is still unapplied.
          const certifiedGeneration =
            options.skillsOnly && appliedRevision !== desiredManifestRevision
              ? storeGeneration
              : desiredGeneration;
          onRuntimeReconciled(
            runtime,
            certifiedGeneration,
            options.skillsOnly ? appliedRevision : desiredManifestRevision,
          );
        },
        captureDesiredState: desiredWorkspaceState,
        reserveRuntimeReconciliation,
        ...options,
      },
    );
  };

  app.get('/extensions', async (_req, res) => {
    try {
      // Catalog-scoped and single-use: the manifest-only catalog never
      // touches the manager's cache or fingerprint baseline, so nothing here
      // may read skills/commands/agents/hooks off the returned entries.
      const manager = primaryController.createExtensionManager(
        boundWorkspace,
        true,
      );
      const { snapshot, extensions } = await manager.refreshCatalogSnapshot();
      res.status(200).json({
        v: 1,
        generation: snapshot.generation,
        extensions: extensions.map((extension) => {
          const policy = snapshot.extensions[extension.id];
          return {
            id: extension.id,
            name: extension.name,
            version: extension.version,
            ...(extension.installMetadata?.type
              ? { installType: extension.installMetadata.type }
              : {}),
            ...(extension.installMetadata?.type === 'snapshot'
              ? { credentialPersistence: 'one_time' as const }
              : extension.installMetadata?.credentialPersistence === 'stored'
                ? { credentialPersistence: 'stored' as const }
                : {}),
            defaultActivation: policy?.defaultActivation ?? 'enabled',
            workspaceOverrideCount: Object.values(
              policy?.workspaceOverrides ?? {},
            ).filter((activation) => activation !== 'inherit').length,
          };
        }),
      });
    } catch (error) {
      sendBridgeError(res, error, { route: 'GET /extensions' });
    }
  });

  app.get('/extensions/operations/:operationId', (req, res) => {
    const operationId = req.params['operationId'];
    if (!operationId) {
      res.status(400).json({ error: 'Missing extension operation id' });
      return;
    }
    const operation = primaryController.getOperation(operationId);
    if (!operation) {
      res.status(404).json({
        error: `Extension operation "${operationId}" not found`,
        code: 'extension_operation_not_found',
      });
      return;
    }
    res.status(200).json(operation);
  });

  app.put('/extensions/activation', mutate({ strict: true }), (req, res) => {
    const names = parseExtensionBatchNames(req, res, safeBody);
    if (!names) return;
    const state = parseActivationState(req, res);
    if (!state) return;
    const manager = primaryController.createExtensionManager(
      boundWorkspace,
      true,
    );
    sendOperation(
      req,
      res,
      'PUT /extensions/activation',
      manager,
      'set_default_activation_batch',
      {},
      async (extensionManager, _signal, context) => {
        await context!.commit(
          async (onCommitted) =>
            await extensionManager.setExtensionDefaultActivations(
              names,
              state,
              onCommitted,
            ),
        );
        return {
          status: 'updated',
          results: names.map((name) => ({
            name,
            defaultActivation: state,
          })),
        };
      },
      {
        skipRefresh: true,
        ...(workspaceRegistry
          ? { refreshRuntimes: () => workspaceRegistry.listAll() }
          : {}),
      },
    );
  });

  app.put(
    '/extensions/:extensionId/activation',
    mutate({ strict: true }),
    async (req, res) => {
      const extensionId = parseExtensionId(req, res);
      if (!extensionId) return;
      const state = parseActivationState(req, res);
      if (!state) return;
      const manager = primaryController.createExtensionManager(
        boundWorkspace,
        true,
      );
      sendOperation(
        req,
        res,
        'PUT /extensions/:extensionId/activation',
        manager,
        'activation',
        { name: extensionId },
        async (extensionManager, _signal, context) => {
          const extension = extensionById(extensionManager, extensionId);
          if (!extension)
            throw new Error(`Extension "${extensionId}" not found`);
          await context!.commit(
            async (onCommitted) =>
              await extensionManager.setExtensionDefaultActivation(
                extensionId,
                state,
                onCommitted,
              ),
          );
          return {
            status: state === 'enabled' ? 'enabled' : 'disabled',
            name: extension.name,
          };
        },
        {
          skipRefresh: true,
          ...(workspaceRegistry
            ? { refreshRuntimes: () => workspaceRegistry.listAll() }
            : {}),
        },
      );
    },
  );

  app.post('/extensions/install', mutate({ strict: true }), (req, res) => {
    const body = safeBody(req);
    const source = body['source'];
    const activation = body['activation'];
    const ref = body['ref'];
    const autoUpdate = body['autoUpdate'];
    const allowPreRelease = body['allowPreRelease'];
    const registry = body['registry'];
    const credentialPersistence = body['credentialPersistence'];
    const sourceDigest = parseOptionalSourceDigest(body['sourceDigest'], res);
    if (sourceDigest === null) return;
    if (typeof source !== 'string' || !source) {
      res.status(400).json({ error: 'Missing or invalid source' });
      return;
    }
    if (ref !== undefined && (typeof ref !== 'string' || !ref)) {
      res.status(400).json({ error: '`ref` must be a non-empty string' });
      return;
    }
    if (typeof ref === 'string' && ref.startsWith('-')) {
      res.status(400).json({ error: '`ref` must not start with "-"' });
      return;
    }
    if (autoUpdate !== undefined && typeof autoUpdate !== 'boolean') {
      res.status(400).json({ error: '`autoUpdate` must be a boolean' });
      return;
    }
    if (allowPreRelease !== undefined && typeof allowPreRelease !== 'boolean') {
      res.status(400).json({ error: '`allowPreRelease` must be a boolean' });
      return;
    }
    if (registry !== undefined && typeof registry !== 'string') {
      res.status(400).json({ error: '`registry` must be a string' });
      return;
    }
    const registryUrl =
      typeof registry === 'string'
        ? parseExtensionRegistryUrl(registry, res)
        : undefined;
    if (registryUrl === null) return;
    if (body['consent'] !== true) {
      res.status(400).json({
        error: 'Extension installation requires explicit consent',
      });
      return;
    }
    const parsedSource = parseExtensionInstallSource(
      source,
      credentialPersistence,
      res,
    );
    if (!parsedSource) return;
    const sourceValue = parsedSource.source;
    body['source'] = sourceValue;
    const gitCredential = parsedSource.gitCredential;
    if (gitCredential?.persistence === 'one_time' && autoUpdate === true) {
      res.status(400).json({
        error: '`autoUpdate` is not supported with one-time credentials',
      });
      return;
    }
    if (gitCredential && isSupportedArchiveUrl(sourceValue)) {
      res.status(400).json({
        error: 'Git credentials require an HTTPS Git install source.',
      });
      return;
    }
    if (!activation || typeof activation !== 'object') {
      res.status(400).json({ error: 'Missing initial activation' });
      return;
    }
    const activationRecord = activation as Record<string, unknown>;
    const versioned = activationRecord['versioned'];
    const declarationOwnedParam = activationRecord['declarationOwned'];
    if (versioned !== undefined && typeof versioned !== 'boolean') {
      res
        .status(400)
        .json({ error: '`activation.versioned` must be a boolean' });
      return;
    }
    if (
      declarationOwnedParam !== undefined &&
      typeof declarationOwnedParam !== 'boolean'
    ) {
      res
        .status(400)
        .json({ error: '`activation.declarationOwned` must be a boolean' });
      return;
    }
    if (
      versioned === true &&
      declarationOwnedParam !== false &&
      gitCredential !== undefined
    ) {
      res.status(400).json({
        error:
          '`activation.declarationOwned` is not supported for credentialed Git install sources',
      });
      return;
    }
    let initialActivation:
      | { scope: 'user' }
      | {
          scope: 'workspace';
          workspacePath: string;
          versioned?: true;
          declarationOwned?: boolean;
        };
    let targetRuntime: WorkspaceRuntime | undefined;
    if (activationRecord['scope'] === 'user') {
      if (versioned !== undefined || declarationOwnedParam !== undefined) {
        res.status(400).json({
          error:
            '`activation.versioned` and `declarationOwned` require workspace scope',
        });
        return;
      }
      initialActivation = { scope: 'user' };
    } else if (
      activationRecord['scope'] === 'workspace' &&
      typeof activationRecord['workspaceId'] === 'string' &&
      workspaceRegistry
    ) {
      if (versioned !== true && declarationOwnedParam !== undefined) {
        res.status(400).json({
          error:
            '`activation.declarationOwned` requires `activation.versioned: true`',
        });
        return;
      }
      const runtime = workspaceRegistry.getByWorkspaceId(
        activationRecord['workspaceId'],
      );
      if (!runtime) {
        res.status(400).json({
          error: 'Unknown activation workspace',
          code: 'workspace_mismatch',
        });
        return;
      }
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      if (versioned === true && runtime.routeFileSystemFactory.sshWorkspace) {
        res.status(501).json({
          code: 'ssh_workspace_operation_unsupported',
          error: 'Versioned extension installs do not support SSH workspaces.',
        });
        return;
      }
      targetRuntime = runtime;
      initialActivation =
        versioned === true
          ? {
              scope: 'workspace',
              workspacePath: runtime.workspaceCwd,
              versioned: true,
              declarationOwned: declarationOwnedParam !== false,
            }
          : {
              scope: 'workspace',
              workspacePath: runtime.workspaceCwd,
            };
    } else {
      res.status(400).json({ error: 'Invalid initial activation' });
      return;
    }
    const versionedRuntime = versioned === true ? targetRuntime : undefined;
    const installWorkspaceCwd =
      versionedRuntime?.workspaceCwd ?? boundWorkspace;
    const manager = primaryController.createExtensionManager(
      installWorkspaceCwd,
      true,
    );
    sendOperation(
      req,
      res,
      'POST /extensions/install',
      manager,
      'install',
      gitCredential?.persistence === 'one_time' ? {} : { source: sourceValue },
      async (extensionManager, _signal, context) => {
        const prepared = await context!.prepare(async (signal) => {
          const metadata = await parseInstallSource(sourceValue);
          assertDaemonExtensionInstallSource(
            metadata,
            sourceValue,
            typeof ref === 'string' ? ref : undefined,
            typeof autoUpdate === 'boolean' ? autoUpdate : undefined,
          );
          if (
            gitCredential &&
            metadata.type !== 'git' &&
            metadata.type !== 'github-release'
          ) {
            throw new Error(
              'Git credentials require an HTTPS Git install source.',
            );
          }
          if (!validateExtensionSourceMetadata(metadata)) {
            throw new Error('`source` host is not allowed');
          }
          if (metadata.type === 'npm' && ref !== undefined) {
            throw new Error('--ref is not applicable for npm extensions.');
          }
          if (metadata.type !== 'npm' && registryUrl !== undefined) {
            throw new Error(
              '--registry is only applicable for npm extensions.',
            );
          }
          if (metadata.type === 'npm' && registryUrl) {
            metadata.registryUrl = registryUrl;
          }
          return await extensionManager.prepareExtensionInstall({
            installMetadata: {
              ...metadata,
              ...(typeof ref === 'string' ? { ref } : {}),
              ...(typeof autoUpdate === 'boolean' ? { autoUpdate } : {}),
              ...(typeof allowPreRelease === 'boolean'
                ? { allowPreRelease }
                : {}),
              ...(sourceDigest !== undefined ? { sourceDigest } : {}),
            },
            requestConsent: () => Promise.resolve(),
            cwd: installWorkspaceCwd,
            initialActivation,
            signal,
            ...(gitCredential ? { gitCredential } : {}),
          });
        });
        try {
          const committed = await context!.commit(
            async (onCommitted) =>
              await extensionManager.commitPreparedExtension(
                prepared,
                onCommitted,
              ),
          );
          return {
            status: 'installed',
            ...(gitCredential?.persistence === 'one_time'
              ? {}
              : { source: sourceValue }),
            extensionId: committed.identity.id,
            name: committed.identity.name,
            version: committed.version,
            ...(committed.versionKey
              ? { versionKey: committed.versionKey }
              : {}),
            ...(committed.versionSlot
              ? { versionSlot: committed.versionSlot }
              : {}),
            ...(committed.sourceDigest
              ? { sourceDigest: committed.sourceDigest }
              : {}),
            ...(gitCredential
              ? {
                  credentialPersistence: gitCredential.persistence,
                  ...(prepared.credentialStorage
                    ? { credentialStorage: prepared.credentialStorage }
                    : {}),
                }
              : {}),
          };
        } finally {
          await extensionManager.disposePreparedExtension(prepared);
        }
      },
      {
        deadlineMs: EXTENSION_PREPARE_DEADLINE_MS,
        ...(versionedRuntime
          ? {
              targetRuntime: versionedRuntime,
              assertGenerationOpen: () => {
                if (
                  workspaceRegistry?.getByWorkspaceId(
                    versionedRuntime.workspaceId,
                  ) !== versionedRuntime
                ) {
                  throw new WorkspaceGenerationClosedError();
                }
                versionedRuntime.generationGuard?.assertOpen();
              },
            }
          : {}),
        ...(workspaceRegistry
          ? {
              refreshRuntimes: versionedRuntime
                ? [versionedRuntime]
                : () => workspaceRegistry.listAll(),
            }
          : {}),
      },
    );
  });

  app.post('/extensions/prune', mutate({ strict: true }), (req, res) => {
    const body = safeBody(req);
    const dryRun = body['dryRun'];
    const missingWorkspaces = body['missingWorkspaces'];
    const pruneDisabled = body['pruneDisabled'];
    if (dryRun !== undefined && typeof dryRun !== 'boolean') {
      res.status(400).json({ error: '`dryRun` must be a boolean' });
      return;
    }
    if (
      missingWorkspaces !== undefined &&
      typeof missingWorkspaces !== 'boolean'
    ) {
      res.status(400).json({ error: '`missingWorkspaces` must be a boolean' });
      return;
    }
    if (pruneDisabled !== undefined && typeof pruneDisabled !== 'boolean') {
      res.status(400).json({ error: '`pruneDisabled` must be a boolean' });
      return;
    }
    const manager = primaryController.createExtensionManager(
      boundWorkspace,
      true,
    );
    sendOperation(
      req,
      res,
      'POST /extensions/prune',
      manager,
      'prune',
      {},
      async (extensionManager, _signal, context) => {
        const additionalProtectedIds = new Set<string>();
        for (const runtime of workspaceRegistry?.listAll() ?? []) {
          if (!runtime.trusted || runtime.routeFileSystemFactory.sshWorkspace) {
            continue;
          }
          const { manifest } = readWorkspaceExtensionsManifest(
            runtime.workspaceCwd,
          );
          for (const id of collectDeclaredExtensionIds(
            manifest,
            (name, declaration) =>
              resolveDeclaredExtensionId(
                name,
                declaration,
                runtime.workspaceCwd,
              ),
          ) ?? []) {
            additionalProtectedIds.add(id);
          }
        }
        const committed = await context!.commit(async (onCommitted) => {
          const result = await extensionManager.pruneUnusedVersions(
            {
              dryRun: dryRun === true,
              ...(missingWorkspaces === true
                ? { pruneMissingWorkspaces: true }
                : {}),
              ...(pruneDisabled === true ? { pruneDisabled: true } : {}),
            },
            additionalProtectedIds,
          );
          onCommitted(result.snapshot.generation);
          return {
            generation: result.snapshot.generation,
            result,
            ...(result.warnings ? { warnings: result.warnings } : {}),
          };
        });
        return {
          status: 'pruned',
          dryRun: dryRun === true,
          removedWorkspaceRefs: committed.result.removedWorkspaceRefs,
          pruned: committed.result.pruned.map((item) => ({
            extensionId: item.id,
            name: item.name,
            versionSlot: item.versionSlot,
          })),
        };
      },
      {
        skipRefresh: true,
        ...(workspaceRegistry
          ? { refreshRuntimes: () => workspaceRegistry.listAll() }
          : {}),
      },
    );
  });

  app.post(
    '/extensions/check-updates',
    mutate({ strict: true }),
    (req, res) => {
      const manager = primaryController.createExtensionManager(
        boundWorkspace,
        true,
      );
      sendOperation(
        req,
        res,
        'POST /extensions/check-updates',
        manager,
        'check-updates',
        {},
        async (extensionManager, signal, context) => {
          const states: Record<string, string> = Object.create(null);
          await extensionManager.checkForAllExtensionUpdates(
            (name, state) => {
              states[name] = state;
            },
            signal,
            async (task) => await context!.prepare(async () => await task()),
            // Same contract as the workspace route: `/extensions/:id/update`
            // resolves through `getLoadedExtensions()`, so the reported state
            // has to describe that same copy.
            extensionManager.getLoadedExtensions(),
          );
          return { status: 'checked', states };
        },
        {
          skipRefresh: true,
          deadlineMs: EXTENSION_UPDATE_CHECK_DEADLINE_MS,
        },
      );
    },
  );

  app.post(
    '/extensions/:extensionId/update-local',
    mutate({ strict: true }),
    (req, res) => {
      const extensionId = parseExtensionId(req, res);
      if (!extensionId) return;
      const { workspaceId, source, consent, expectedVersion, version } =
        safeBody(req);
      const runtime =
        typeof workspaceId === 'string'
          ? workspaceRegistry?.getByWorkspaceId(workspaceId)
          : undefined;
      if (
        !runtime ||
        typeof expectedVersion !== 'string' ||
        !expectedVersion ||
        typeof version !== 'string' ||
        !version ||
        expectedVersion === version ||
        consent !== true
      ) {
        res.status(400).json({ code: 'invalid_local_extension_update' });
        return;
      }
      if (!requireTrustedWorkspaceRuntime(runtime, res)) return;
      const digest =
        typeof source === 'string' &&
        path.isAbsolute(source) &&
        isWithinRoot(source, runtime.workspaceCwd) &&
        /^([a-f0-9]{64})[.]zip$/.exec(path.basename(source))?.[1];
      if (!digest || typeof source !== 'string') {
        res.status(400).json({ code: 'invalid_local_extension_archive' });
        return;
      }
      sendOperation(
        req,
        res,
        'POST /extensions/:extensionId/update-local',
        primaryController.createExtensionManager(runtime.workspaceCwd, true),
        'update',
        { name: extensionId },
        async (manager, _signal, context) => {
          const extension = extensionById(manager, extensionId);
          if (
            !extension ||
            extension.installMetadata?.type !== 'local' ||
            extension.version !== expectedVersion
          ) {
            throw new Error(
              'Installed local extension does not match the expected version.',
            );
          }
          let staged:
            | Awaited<ReturnType<ExtensionManager['prepareLocalArchiveUpdate']>>
            | undefined;
          try {
            const prepared = await context!.prepare(async (signal) => {
              const directory = await fs.mkdtemp(
                path.join(os.tmpdir(), 'qwen-extension-update-'),
              );
              try {
                const archivePath = path.join(directory, 'archive.zip');
                await snapshotLocalZip(source, digest, archivePath, signal);
                staged = await manager.prepareLocalArchiveUpdate({
                  extension,
                  archivePath,
                  archiveSha256: digest,
                  signal,
                });
                return staged;
              } finally {
                await fs.rm(directory, { recursive: true, force: true });
              }
            });
            if (
              prepared.identity.name !== extension.name ||
              prepared.identity.id !== extensionId ||
              prepared.version !== version
            ) {
              throw new Error(
                'Candidate extension does not match the requested identity.',
              );
            }
            const committed = await context!.commit(
              async (onCommitted) =>
                await manager.commitPreparedExtension(prepared, onCommitted),
            );
            return {
              status: 'updated',
              name: extension.name,
              updated: true,
              version: committed.version,
            };
          } finally {
            if (staged) await manager.disposePreparedExtension(staged);
          }
        },
        {
          deadlineMs: EXTENSION_PREPARE_DEADLINE_MS,
          assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          refreshRuntimes: () => workspaceRegistry?.listAll() ?? [],
        },
      );
    },
  );

  app.post(
    '/extensions/:extensionId/update',
    mutate({ strict: true }),
    (req, res) => {
      const extensionId = parseExtensionId(req, res);
      if (!extensionId) return;
      const manager = primaryController.createExtensionManager(
        boundWorkspace,
        true,
      );
      sendOperation(
        req,
        res,
        'POST /extensions/:extensionId/update',
        manager,
        'update',
        { name: extensionId },
        async (extensionManager, _signal, context) => {
          const extension = extensionById(extensionManager, extensionId);
          if (!extension)
            throw new Error(`Extension "${extensionId}" not found`);
          if (
            extension.installMetadata?.type !== 'git' &&
            extension.installMetadata?.type !== 'archive-url' &&
            extension.installMetadata?.type !== 'github-release' &&
            extension.installMetadata?.type !== 'npm'
          ) {
            throw new ExtensionNotUpdatableError(extension.name);
          }
          const preparedResult = await context!.prepare(
            async (signal) =>
              await extensionManager.prepareExtensionUpdate({
                extension,
                signal,
              }),
          );
          if (preparedResult.upToDate) {
            return {
              status: 'checked',
              name: extension.name,
              updated: false,
              reason: 'up_to_date',
            };
          }
          try {
            const committed = await context!.commit(
              async (onCommitted) =>
                await extensionManager.commitPreparedExtension(
                  preparedResult.prepared,
                  onCommitted,
                ),
            );
            return {
              status: 'updated',
              name: extension.name,
              updated: true,
              version: committed.version,
            };
          } finally {
            await extensionManager.disposePreparedExtension(
              preparedResult.prepared,
            );
          }
        },
        {
          deadlineMs: EXTENSION_PREPARE_DEADLINE_MS,
          ...(workspaceRegistry
            ? { refreshRuntimes: () => workspaceRegistry.listAll() }
            : {}),
        },
      );
    },
  );

  app.delete(
    '/extensions/:extensionId',
    mutate({ strict: true }),
    async (req, res) => {
      const extensionId = parseExtensionId(req, res);
      if (!extensionId) return;
      const route = 'DELETE /extensions/:extensionId';
      if (
        !primaryController.validateExtensionMutationClient(req, res, {
          requireClientId: false,
          bridges: mutationClientBridges(),
        })
      ) {
        return;
      }
      try {
        const manager = primaryController.createExtensionManager(
          boundWorkspace,
          true,
        );
        const snapshot = await manager.getExtensionStoreSnapshot();
        const policy = snapshot.extensions[extensionId];
        if (!policy || policy.declarationOnly) {
          res.status(204).end();
          return;
        }
        sendOperation(
          req,
          res,
          route,
          manager,
          'uninstall',
          { name: policy.name },
          async (extensionManager, _signal, context) => {
            await context!.commit(
              async (onCommitted) =>
                await extensionManager.uninstallExtensionById(
                  extensionId,
                  false,
                  undefined,
                  onCommitted,
                ),
            );
            return { status: 'uninstalled', name: policy.name };
          },
          {
            ...(workspaceRegistry
              ? { refreshRuntimes: () => workspaceRegistry.listAll() }
              : {}),
          },
        );
      } catch (error) {
        sendBridgeError(res, error, { route });
      }
    },
  );

  if (workspaceRegistry) {
    const registry = workspaceRegistry;
    app.get('/workspaces/:workspace/extensions', async (req, res) => {
      const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
      if (!runtime) return;
      try {
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          runtime.trusted,
        );
        const { snapshot, extensions: catalog } =
          await manager.refreshCatalogSnapshot();
        runtime.generationGuard?.assertOpen();
        const canonicalWorkspace = canonicalizeWorkspacePath(
          runtime.workspaceCwd,
        );
        const extensions = catalog.map((extension) => {
          const activation =
            manager.getExtensionActivationForIdentityFromSnapshot(
              { id: extension.id, name: extension.name },
              snapshot,
              runtime.workspaceCwd,
            );
          const policy = snapshot.extensions[extension.id];
          const versionSlot = extension.versionSlot ?? policy?.versionSlot;
          const versionKey = extension.installMetadata?.versionKey;
          const sourceDigest =
            policy?.workspaceSourceDigests?.[canonicalWorkspace] ??
            (!versionSlot
              ? extension.installMetadata?.sourceDigest
              : undefined);
          return {
            extensionId: extension.id,
            name: extension.name,
            version: extension.version,
            ...(versionKey ? { versionKey } : {}),
            ...(versionSlot ? { versionSlot } : {}),
            ...(sourceDigest ? { sourceDigest } : {}),
            defaultActivation: activation.default,
            workspaceActivation:
              activation.workspace === 'inherit' ? null : activation.workspace,
            effectiveActivation: activation.effective,
            activationSource: activation.source,
          };
        });
        const { desiredGeneration, desiredManifestRevision } =
          desiredWorkspaceState(runtime, snapshot.generation);
        res.status(200).json({
          v: 1,
          workspaceId: runtime.workspaceId,
          workspaceCwd: runtime.workspaceCwd,
          trusted: runtime.trusted,
          desiredGeneration,
          appliedGeneration:
            appliedGenerationByWorkspaceId.get(runtime.workspaceId) ?? 0,
          desiredManifestRevision,
          appliedManifestRevision:
            appliedManifestRevisionByWorkspaceId.get(runtime.workspaceId) ??
            null,
          extensions,
        });
      } catch (error) {
        sendBridgeError(res, error, {
          route: 'GET /workspaces/:workspace/extensions',
        });
      }
    });

    app.put(
      '/workspaces/:workspace/extensions/:extensionId/state',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const extensionId = parseExtensionId(req, res);
        if (!extensionId) return;
        const updates = parseExtensionSkillStates(req, res);
        if (!updates) return;
        try {
          const assertGenerationOpen = () =>
            runtime.generationGuard?.assertOpen();
          assertGenerationOpen();
          const manager = primaryController.createExtensionManager(
            runtime.workspaceCwd,
            true,
          );
          sendOperation(
            req,
            res,
            'PUT /workspaces/:workspace/extensions/:extensionId/state',
            manager,
            'set_extension_state',
            { name: extensionId },
            async (extensionManager, _signal, context) => {
              const snapshot = await context!.commit(
                async (onCommitted) =>
                  await extensionManager.setExtensionSkillStates(
                    extensionId,
                    runtime.workspaceCwd,
                    updates,
                    onCommitted,
                    assertGenerationOpen,
                  ),
              );
              const extension = extensionById(extensionManager, extensionId)!;
              const states = new Map(
                buildExtensionSkillStates(
                  extensionManager,
                  extension,
                  snapshot,
                  runtime,
                ).map((skill) => [skill.name.trim().toLowerCase(), skill]),
              );
              return {
                status: 'updated',
                name: extension.name,
                resourceStates: {
                  skills: updates.map(
                    ({ name }) => states.get(name.toLowerCase())!,
                  ),
                },
              };
            },
            {
              refreshRuntimes: [runtime],
              skillsOnly: true,
              assertGenerationOpen,
            },
          );
        } catch (error) {
          sendBridgeError(res, error, {
            route: 'PUT /workspaces/:workspace/extensions/:extensionId/state',
          });
        }
      },
    );

    app.get(
      '/workspaces/:workspace/extensions/:extensionId/state',
      async (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime) return;
        const extensionId = parseExtensionId(req, res);
        if (!extensionId) return;
        try {
          runtime.generationGuard?.assertOpen();
          const manager = primaryController.createExtensionManager(
            runtime.workspaceCwd,
            runtime.trusted,
          );
          const snapshot = await manager.refreshCacheWithSnapshot();
          runtime.generationGuard?.assertOpen();
          const extension = extensionById(manager, extensionId);
          if (!extension) {
            res.status(404).json({
              error: `Extension "${extensionId}" not found`,
              code: 'extension_not_found',
            });
            return;
          }
          res.status(200).json({
            v: 1,
            workspaceId: runtime.workspaceId,
            workspaceCwd: runtime.workspaceCwd,
            extensionId,
            name: extension.name,
            skills: buildExtensionSkillStates(
              manager,
              extension,
              snapshot,
              runtime,
            ),
          });
        } catch (error) {
          sendBridgeError(res, error, {
            route: 'GET /workspaces/:workspace/extensions/:extensionId/state',
          });
        }
      },
    );

    app.put(
      '/workspaces/:workspace/extensions/activation',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const names = parseExtensionBatchNames(req, res, safeBody);
        if (!names) return;
        const state = parseWorkspaceBatchActivationState(req, res);
        if (!state) return;
        const suppressGlobalFallback = parseSuppressGlobalFallback(
          req,
          res,
          safeBody,
          false,
        );
        if (suppressGlobalFallback === null) return;
        if (suppressGlobalFallback === true && state !== 'inherit') {
          res.status(400).json({
            error: '`suppressGlobalFallback` requires `state: "inherit"`',
          });
          return;
        }
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          true,
        );
        sendOperation(
          req,
          res,
          'PUT /workspaces/:workspace/extensions/activation',
          manager,
          'set_workspace_activation_batch',
          {},
          async (extensionManager, _signal, context) => {
            const snapshot = await context!.commit(
              async (onCommitted) =>
                await extensionManager.setExtensionWorkspaceActivations(
                  names,
                  runtime.workspaceCwd,
                  state,
                  onCommitted,
                  ...(suppressGlobalFallback
                    ? [{ suppressGlobalFallback: true }]
                    : []),
                ),
            );
            return {
              status: 'updated',
              updated: snapshot.updated,
              results: names.map((name) => {
                const activation =
                  extensionManager.getExtensionActivationForNameFromSnapshot(
                    name,
                    snapshot,
                    runtime.workspaceCwd,
                  );
                return {
                  name,
                  workspaceActivation:
                    suppressGlobalFallback === true &&
                    activation.workspace !== 'inherit'
                      ? activation.workspace
                      : state === 'inherit'
                        ? null
                        : state,
                  effectiveActivation: activation.effective,
                };
              }),
            };
          },
          {
            skipRefresh: true,
            refreshRuntimes: [runtime],
            targetRuntime: runtime,
            assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          },
        );
      },
    );

    app.put(
      '/workspaces/:workspace/extensions/:extensionId/activation',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const extensionId = parseExtensionId(req, res);
        if (!extensionId) return;
        const state = parseActivationState(req, res);
        if (!state) return;
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          true,
        );
        sendOperation(
          req,
          res,
          'PUT /workspaces/:workspace/extensions/:extensionId/activation',
          manager,
          'activation',
          { name: extensionId },
          async (extensionManager, _signal, context) => {
            const extension = extensionById(extensionManager, extensionId);
            if (!extension) {
              throw new Error(`Extension "${extensionId}" not found`);
            }
            await context!.commit(
              async (onCommitted) =>
                await extensionManager.setExtensionWorkspaceActivation(
                  extensionId,
                  runtime.workspaceCwd,
                  state,
                  onCommitted,
                ),
            );
            return {
              status: state === 'enabled' ? 'enabled' : 'disabled',
              name: extension.name,
            };
          },
          {
            skipRefresh: true,
            refreshRuntimes: [runtime],
            targetRuntime: runtime,
            assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          },
        );
      },
    );

    app.delete(
      '/workspaces/:workspace/extensions/:extensionId/activation',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        const extensionId = parseExtensionId(req, res);
        if (!extensionId) return;
        const suppressGlobalFallback = parseSuppressGlobalFallback(
          req,
          res,
          safeBody,
          true,
        );
        if (suppressGlobalFallback === null) return;
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          true,
        );
        sendOperation(
          req,
          res,
          'DELETE /workspaces/:workspace/extensions/:extensionId/activation',
          manager,
          'activation',
          { name: extensionId },
          async (extensionManager, _signal, context) => {
            const extension = extensionById(extensionManager, extensionId);
            if (!extension) {
              throw new Error(`Extension "${extensionId}" not found`);
            }
            const snapshot = await context!.commit(
              async (onCommitted) =>
                await extensionManager.clearExtensionWorkspaceActivation(
                  extensionId,
                  runtime.workspaceCwd,
                  onCommitted,
                  ...(suppressGlobalFallback
                    ? [{ suppressGlobalFallback: true }]
                    : []),
                ),
            );
            const activation =
              extensionManager.getExtensionActivationFromSnapshot(
                extensionId,
                snapshot,
                runtime.workspaceCwd,
              );
            return { status: activation.effective, name: extension.name };
          },
          {
            skipRefresh: true,
            refreshRuntimes: [runtime],
            targetRuntime: runtime,
            assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          },
        );
      },
    );

    app.post(
      '/workspaces/:workspace/extensions/refresh',
      mutate({ strict: true }),
      (req, res) => {
        const runtime = resolveWorkspaceRuntimeFromParam(registry, req, res);
        if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
        let input: { sessionIds?: string[] } | undefined;
        try {
          input = parseRefreshSessionIds(req.body, res, runtime.bridge);
        } catch (error) {
          sendBridgeError(res, error, {
            route: 'POST /workspaces/:workspace/extensions/refresh',
          });
          return;
        }
        if (!input) return;
        const manager = primaryController.createExtensionManager(
          runtime.workspaceCwd,
          true,
        );
        sendOperation(
          req,
          res,
          'POST /workspaces/:workspace/extensions/refresh',
          manager,
          'refresh',
          {},
          async () => ({ status: 'refreshed' }),
          {
            refreshRuntimes: [runtime],
            ...(input.sessionIds !== undefined
              ? { sessionIds: input.sessionIds }
              : {}),
            assertGenerationOpen: () => runtime.generationGuard?.assertOpen(),
          },
        );
      },
    );
  }
  return stopPreparation;
}
