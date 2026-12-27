/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express, {
  type Application,
  type Request,
  type Response,
} from 'express';
import { SubscriptionOAuthError } from '@qwen-code/qwen-code-core/qwen/subscription-oauth-client.js';
import { subscriptionErrorMessage } from '@qwen-code/qwen-code-core/qwen/subscription-errors.js';
import { QwenSubscriptionSession } from '@qwen-code/qwen-code-core/qwen/subscription-session.js';
import {
  SUBSCRIPTION_MODELS_CACHED,
  SUBSCRIPTION_MODELS_UNAVAILABLE,
  type SubscriptionSceneCatalog,
} from '@qwen-code/qwen-code-core/qwen/subscription-models.js';
import {
  loadSettings,
  readSettingsSnapshot,
  SettingScope,
  type LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import { getWorkspaceTrustStatus } from '@qwen-code/settings/config/trustedFolders.js';
import {
  buildWorkspaceVoiceSettingsWrites,
  buildWorkspaceVoiceStatus,
  createVoiceModelSource,
  EMPTY_WORKSPACE_VOICE_UPDATE_ERROR,
  transcribeWorkspaceVoiceAudio,
  validateWorkspaceVoiceState,
  voiceSettingsScopeToWire,
  WorkspaceVoiceError,
  type WorkspaceVoiceStateUpdate,
  type WorkspaceVoiceSettingsWrite,
  type WorkspaceVoiceTranscriptionInput,
  type WorkspaceVoiceTranscriptionResult,
} from '../support/services/voice-service.js';
import { sanitizeVoiceErrorMessage } from '../support/services/voice-transcriber.js';
import {
  isVoiceEnabled,
  isVoiceMode,
  readVoiceModel,
  validateVoiceLanguageValue,
} from '../support/services/voice-settings.js';
import {
  MAX_VOICE_LANGUAGE_LENGTH,
  MAX_VOICE_MODEL_LENGTH,
} from '../validation-limits.js';
import { writeStderrLine } from '../support/utils/stdioHelpers.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrites,
} from '../workspace-service/types.js';
import {
  isGenerationClosedError,
  requireTrustedWorkspaceRuntime,
  resolveManagedWorkspaceRuntimeFromParam,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import { WorkspaceVoiceStatusCache } from '../voice/voice-status-cache.js';
import type {
  VoiceAdmissionLease,
  VoiceAdmissionResult,
} from '../voice/workspace-voice-coordinator.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
interface VoiceModelCatalog {
  revision: number;
  identity?: string;
  scenes?: SubscriptionSceneCatalog;
}

interface RuntimeVoiceState {
  catalog: VoiceModelCatalog;
  statusCache: WorkspaceVoiceStatusCache;
}

type WorkspaceVoiceTranscriber = (
  input: WorkspaceVoiceTranscriptionInput,
) => Promise<WorkspaceVoiceTranscriptionResult>;

type PersistSetting = (
  workspace: string,
  scope: SettingScope,
  key: string,
  value: unknown,
  assertGenerationOpen?: () => void,
) => Promise<void | LoadedSettings>;

type PersistSettings = (
  workspace: string,
  writes: WorkspaceSettingsWrites,
  assertGenerationOpen?: () => void,
  snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
) => Promise<void>;

export interface WorkspaceVoiceRouteDeps {
  boundWorkspace: string;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  persistSetting?: PersistSetting;
  persistSettings?: PersistSettings;
  broadcastSettingsChanged: (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
  ) => void;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  env?: Readonly<Record<string, string | undefined>>;
  scopeOverride?: SettingScope;
  acquireVoiceLease?: () => VoiceAdmissionResult;
  transcribe?: WorkspaceVoiceTranscriber;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  modelCatalog?: VoiceModelCatalog;
  statusCache?: WorkspaceVoiceStatusCache;
  getCacheVersion?: () => number;
}

export interface WorkspaceQualifiedVoiceRouteDeps {
  workspaceRegistry: WorkspaceRegistry;
  mutate: WorkspaceVoiceRouteDeps['mutate'];
  safeBody: WorkspaceVoiceRouteDeps['safeBody'];
  persistSetting?: PersistSetting;
  persistSettings?: PersistSettings;
  transcribe?: WorkspaceVoiceTranscriber;
  acquireVoiceLease: (runtime: WorkspaceRuntime) => VoiceAdmissionResult;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
    runtime: WorkspaceRuntime,
  ) => string | undefined | null;
  invalidateServeFeaturesCache: () => void;
  getCacheVersion?: () => number;
}

export function sendVoiceError(res: Response, err: unknown): boolean {
  if (err instanceof SubscriptionOAuthError) {
    if (err.retryAfterMs !== undefined) {
      res.set('Retry-After', String(Math.ceil(err.retryAfterMs / 1000)));
    }
    res.status(err.status ?? 502).json({
      error: subscriptionErrorMessage(err),
      code: err.code,
    });
    return true;
  }
  if (err instanceof WorkspaceVoiceError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return true;
  }
  return false;
}

function broadcastVoiceWrite(
  deps: WorkspaceVoiceRouteDeps,
  write: WorkspaceVoiceSettingsWrite,
  clientId: string | undefined,
): void {
  try {
    deps.broadcastSettingsChanged(
      write.key,
      write.value,
      voiceSettingsScopeToWire(write.scope),
      clientId,
    );
  } catch (err) {
    writeStderrLine(
      `qwen serve: POST /workspace/voice broadcast error (key=${write.key}, scope=${voiceSettingsScopeToWire(write.scope)}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

export function parseWorkspaceVoiceUpdateParams(
  body: Record<string, unknown>,
): WorkspaceVoiceStateUpdate | { error: string; code: string } {
  const parsed: WorkspaceVoiceStateUpdate = {};
  if ('enabled' in body) {
    if (typeof body['enabled'] !== 'boolean') {
      return { error: '`enabled` must be a boolean', code: 'invalid_enabled' };
    }
    parsed.enabled = body['enabled'];
  }
  if ('mode' in body) {
    if (!isVoiceMode(body['mode'])) {
      return {
        error: '`mode` must be either "hold" or "tap"',
        code: 'invalid_voice_mode',
      };
    }
    parsed.mode = body['mode'];
  }
  if ('language' in body) {
    const validation = validateVoiceLanguageValue(body['language']);
    if (!validation.ok) {
      return {
        error:
          validation.reason === 'type'
            ? '`language` must be a string'
            : validation.reason === 'length'
              ? `\`language\` exceeds the ${MAX_VOICE_LANGUAGE_LENGTH}-character limit`
              : '`language` must not contain control characters',
        code: 'invalid_voice_language',
      };
    }
    parsed.language = validation.language;
  }
  if ('voiceModel' in body) {
    if (typeof body['voiceModel'] !== 'string') {
      return {
        error: '`voiceModel` must be a non-empty string',
        code: 'invalid_voice_model',
      };
    }
    const voiceModel = body['voiceModel'].trim();
    if (!voiceModel) {
      return {
        error: '`voiceModel` must be a non-empty string',
        code: 'invalid_voice_model',
      };
    }
    if (voiceModel.length > MAX_VOICE_MODEL_LENGTH) {
      return {
        error: `\`voiceModel\` exceeds the ${MAX_VOICE_MODEL_LENGTH}-character limit`,
        code: 'invalid_voice_model',
      };
    }
    parsed.voiceModel = voiceModel;
  }
  if (Object.keys(parsed).length === 0) {
    return {
      error: EMPTY_WORKSPACE_VOICE_UPDATE_ERROR,
      code: 'invalid_voice_update',
    };
  }
  return parsed;
}

interface PersistVoiceUpdateResult {
  writes: WorkspaceVoiceSettingsWrite[];
  freshSettings?: LoadedSettings;
}

async function persistVoiceUpdate(
  deps: WorkspaceVoiceRouteDeps,
  settings: LoadedSettings,
  update: WorkspaceVoiceStateUpdate,
  clientId: string | undefined,
  workspaceTrusted: boolean,
  assertGenerationOpen: (() => void) | undefined,
): Promise<PersistVoiceUpdateResult> {
  if (!deps.persistSettings && !deps.persistSetting) {
    throw new Error('workspace voice settings persistence is not available');
  }

  if (deps.persistSettings) {
    let plannedWrites: WorkspaceVoiceSettingsWrite[] = [];
    let freshSettings: LoadedSettings | undefined;
    const planWrites = (fresh: LoadedSettings) => {
      freshSettings = fresh;
      const modelSource = getVoiceModelSource(
        deps,
        fresh,
        update.voiceModel !== undefined,
      );
      validateWorkspaceVoiceState(fresh, update, {
        env: deps.env,
        modelSource,
      });
      plannedWrites = buildWorkspaceVoiceSettingsWrites(fresh, update, {
        workspaceTrusted,
        ...(deps.scopeOverride ? { scopeOverride: deps.scopeOverride } : {}),
        modelSource,
        skipUnchanged: true,
      });
      return plannedWrites;
    };
    try {
      if (assertGenerationOpen) {
        await deps.persistSettings(
          deps.boundWorkspace,
          planWrites,
          assertGenerationOpen,
          deps.env,
        );
      } else {
        await deps.persistSettings(
          deps.boundWorkspace,
          planWrites,
          undefined,
          deps.env,
        );
      }
    } catch (err) {
      if (err instanceof WorkspaceSettingsPartialPersistError) {
        assertGenerationOpen?.();
        if (err.committedWrites.length > 0) {
          deps.statusCache?.invalidate();
        }
        for (const write of err.committedWrites) {
          broadcastVoiceWrite(deps, write, clientId);
        }
      }
      throw err;
    }
    assertGenerationOpen?.();
    if (plannedWrites.length > 0) {
      deps.statusCache?.invalidate();
      for (const write of plannedWrites) {
        broadcastVoiceWrite(deps, write, clientId);
      }
    }
    return { writes: plannedWrites, freshSettings };
  }

  const writes = buildWorkspaceVoiceSettingsWrites(settings, update, {
    workspaceTrusted,
    ...(deps.scopeOverride ? { scopeOverride: deps.scopeOverride } : {}),
    modelSource: getVoiceModelSource(deps, settings),
  });
  if (writes.length === 0) {
    assertGenerationOpen?.();
    return { writes, freshSettings: settings };
  }
  const committed: WorkspaceVoiceSettingsWrite[] = [];
  for (const write of writes) {
    try {
      if (assertGenerationOpen) {
        await deps.persistSetting!(
          deps.boundWorkspace,
          write.scope,
          write.key,
          write.value,
          assertGenerationOpen,
        );
      } else {
        await deps.persistSetting!(
          deps.boundWorkspace,
          write.scope,
          write.key,
          write.value,
        );
      }
      assertGenerationOpen?.();
    } catch (err) {
      if (isGenerationClosedError(err)) throw err;
      writeStderrLine(
        `qwen serve: POST /workspace/voice partial persist error (workspace=${deps.boundWorkspace}, committed=${committed.length}/${writes.length}, failedKey=${write.key}, failedScope=${voiceSettingsScopeToWire(write.scope)}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      if (committed.length > 0) {
        deps.statusCache?.invalidate();
      }
      for (const committedWrite of committed) {
        broadcastVoiceWrite(deps, committedWrite, clientId);
      }
      throw new WorkspaceSettingsPartialPersistError(
        `Voice settings partial persist failed: committed=${committed.length}/${writes.length}`,
        committed,
        err,
      );
    }
    committed.push(write);
  }
  deps.statusCache?.invalidate();
  for (const write of committed) {
    broadcastVoiceWrite(deps, write, clientId);
  }
  return { writes: committed };
}

function normalizeContentType(req: Request): string | undefined {
  return req.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
}

function requestAbortSignal(req: Request, res: Response): AbortSignal {
  const controller = new AbortController();
  const abort = () => controller.abort();
  req.once('aborted', abort);
  res.once('close', () => {
    if (!res.writableEnded) abort();
  });
  return controller.signal;
}

function loadVoiceSettings(deps: WorkspaceVoiceRouteDeps): LoadedSettings {
  const workspaceTrusted = deps.isWorkspaceTrusted?.();
  if (deps.env && workspaceTrusted !== undefined) {
    return readSettingsSnapshot(deps.boundWorkspace, {
      environment: deps.env,
      workspaceTrusted,
      tolerateUnsupportedVersion: true,
    });
  }
  return loadSettings(
    deps.boundWorkspace,
    deps.env
      ? {
          skipLoadEnvironment: true,
          skipWorkspaceSettings: workspaceTrusted === false,
          workspaceTrusted,
          preserveInvalidWorkspaceSettings: true,
        }
      : {
          consumeCorruptionEnvVars: true,
          skipLoadEnvironment: workspaceTrusted === false,
          skipWorkspaceSettings: workspaceTrusted === false,
          workspaceTrusted,
          preserveInvalidWorkspaceSettings: true,
        },
  );
}

interface VoiceAdmissionState {
  lease: VoiceAdmissionLease;
  operationStarted: boolean;
  release: () => void;
}

function admissionState(req: Request): VoiceAdmissionState | undefined {
  return (req as { voiceAdmissionState?: VoiceAdmissionState })
    .voiceAdmissionState;
}

function admissionLease(req: Request): VoiceAdmissionLease | undefined {
  return admissionState(req)?.lease;
}

function installAdmissionLease(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
): boolean {
  const result = deps.acquireVoiceLease?.();
  if (!result) return true;
  if (result.kind === 'rejected') {
    if (result.reason === 'draining') {
      sendWorkspaceDraining(res);
    } else {
      res.set('Retry-After', '5').status(503).json({
        error: 'Too many voice sessions in progress; try again shortly.',
        code: 'voice_capacity_exceeded',
      });
    }
    return false;
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    result.lease.release();
  };
  const state: VoiceAdmissionState = {
    lease: result.lease,
    operationStarted: false,
    release,
  };
  (req as { voiceAdmissionState?: VoiceAdmissionState }).voiceAdmissionState =
    state;
  const releaseBeforeOperation = () => {
    if (!state.operationStarted) release();
  };
  res.once('finish', releaseBeforeOperation);
  res.once('close', releaseBeforeOperation);
  return true;
}

function beginVoiceOperation(req: Request): (() => void) | undefined {
  const state = admissionState(req);
  if (!state) return;
  state.operationStarted = true;
  return state.release;
}

function combinedAbortSignal(req: Request, res: Response): AbortSignal {
  const requestSignal = requestAbortSignal(req, res);
  const leaseSignal = admissionLease(req)?.signal;
  return leaseSignal
    ? AbortSignal.any([requestSignal, leaseSignal])
    : requestSignal;
}

function sendWorkspaceDraining(res: Response): void {
  res.set('Retry-After', '5').status(503).json({
    error: 'Workspace runtime is being removed',
    code: 'workspace_draining',
  });
}

function isSupportedAudioContentType(
  contentType: string | undefined,
): contentType is string {
  return (
    typeof contentType === 'string' &&
    (contentType.startsWith('audio/') ||
      contentType === 'application/octet-stream')
  );
}

function readBinaryBody(req: Request): Uint8Array | undefined {
  const body = req.body as unknown;
  if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
    return body as Uint8Array;
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return undefined;
}

function sendUnsupportedVoiceContentType(res: Response): void {
  res.status(415).json({
    error:
      'Content-Type must be audio/* or application/octet-stream for voice transcription',
    code: 'unsupported_voice_content_type',
  });
}

function syncVoiceModelCatalogIdentity(
  catalog: VoiceModelCatalog | undefined,
): string | undefined {
  const identity = new QwenSubscriptionSession().getIdentity();
  if (catalog && catalog.identity !== identity) {
    catalog.revision++;
    // Record the identity the stale scenes were dropped for. Leaving it
    // undefined makes every signed-in read bump the revision, which is part of
    // the status cache key, so unchanged full reads could never be reused.
    catalog.identity = identity;
    catalog.scenes = undefined;
  }
  return identity;
}

function getVoiceModelSource(
  deps: WorkspaceVoiceRouteDeps,
  settings: LoadedSettings,
  onlyDiscovered = false,
) {
  syncVoiceModelCatalogIdentity(deps.modelCatalog);
  return createVoiceModelSource(
    settings,
    deps.modelCatalog?.scenes,
    onlyDiscovered,
  );
}

async function handleVoiceStatus(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
  route: string,
): Promise<void> {
  try {
    const assertGenerationOpen = deps.captureGenerationAssertion?.();
    assertGenerationOpen?.();
    const refreshModels = req.query['refreshModels'];
    if (
      refreshModels !== undefined &&
      refreshModels !== 'true' &&
      refreshModels !== 'false'
    ) {
      res.status(400).json({
        error: '`refreshModels` must be true or false',
        code: 'invalid_refresh_models',
      });
      return;
    }
    const includeModelsParam = req.query['includeModels'];
    if (
      includeModelsParam !== undefined &&
      includeModelsParam !== 'true' &&
      includeModelsParam !== 'false'
    ) {
      res.status(400).json({
        error: '`includeModels` must be true or false',
        code: 'invalid_include_models',
      });
      return;
    }
    const includeModels = includeModelsParam !== 'false';
    if (refreshModels === 'true' && !includeModels) {
      res.status(400).json({
        error:
          '`refreshModels=true` cannot be combined with `includeModels=false`',
        code: 'invalid_include_models',
      });
      return;
    }
    let modelCatalogWarning: string | undefined;
    const catalog = deps.modelCatalog;
    if (refreshModels === 'true') {
      try {
        const session = new QwenSubscriptionSession();
        const identity = session.getIdentity();
        const revision = catalog ? ++catalog.revision : undefined;
        if (catalog) {
          if (catalog.identity !== identity) catalog.scenes = undefined;
          catalog.identity = identity;
        }
        if (identity) {
          const signal = requestAbortSignal(req, res);
          const assertRefreshOwner = () => {
            assertGenerationOpen?.();
            if (session.getIdentity() !== identity)
              throw new SubscriptionOAuthError('session_changed', 401);
          };
          try {
            const result = await session.getScenes(signal);
            assertRefreshOwner();
            if (catalog && catalog.revision === revision) {
              catalog.scenes = result.scenes;
              if (result.cached)
                modelCatalogWarning = SUBSCRIPTION_MODELS_CACHED;
            }
          } catch (error) {
            signal.throwIfAborted();
            assertRefreshOwner();
            if (!catalog || catalog.revision === revision) {
              if (catalog) catalog.scenes = {};
              if (
                error instanceof SubscriptionOAuthError &&
                (error.stage || !error.status || error.status < 500)
              )
                throw error;
              modelCatalogWarning = SUBSCRIPTION_MODELS_UNAVAILABLE;
            }
          }
          assertRefreshOwner();
        } else if (catalog) {
          catalog.identity = undefined;
          catalog.scenes = {};
        }
      } finally {
        deps.statusCache?.invalidate();
      }
    }
    assertGenerationOpen?.();
    const buildFreshStatus = () => {
      const settings = loadVoiceSettings(deps);
      return buildWorkspaceVoiceStatus(
        deps.boundWorkspace,
        settings,
        includeModels ? getVoiceModelSource(deps, settings, true) : undefined,
        { includeModels },
      );
    };
    const statusCache = deps.statusCache;
    let status;
    if (statusCache) {
      let catalogKey: string | undefined;
      if (includeModels) {
        const identity = syncVoiceModelCatalogIdentity(catalog);
        catalogKey = `${catalog?.revision ?? 0}\0${identity ?? ''}`;
      }
      status = statusCache.read({
        workspaceCwd: deps.boundWorkspace,
        workspaceTrusted: deps.isWorkspaceTrusted?.(),
        includeModels,
        externalVersion: deps.getCacheVersion?.(),
        catalogKey,
        compute: buildFreshStatus,
      });
    } else {
      status = buildFreshStatus();
    }
    res.status(200).json({
      ...status,
      ...(modelCatalogWarning ? { modelCatalogWarning } : {}),
    });
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    if (sendVoiceError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${route} error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error:
        req.query['refreshModels'] === 'true'
          ? SUBSCRIPTION_MODELS_UNAVAILABLE
          : 'Failed to load voice settings',
      code: 'internal_error',
    });
  }
}

async function handleVoiceUpdate(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
  route: string,
): Promise<void> {
  if (!deps.persistSettings && !deps.persistSetting) {
    res.status(501).json({
      error: 'Workspace voice settings persistence is not available',
      code: 'not_implemented',
    });
    return;
  }
  const assertGenerationOpen = deps.captureGenerationAssertion?.();
  assertGenerationOpen?.();
  const parsed = parseWorkspaceVoiceUpdateParams(deps.safeBody(req));
  if ('error' in parsed) {
    res.status(400).json(parsed);
    return;
  }
  const settings = loadVoiceSettings(deps);
  try {
    validateWorkspaceVoiceState(settings, parsed, {
      env: deps.env,
      modelSource: getVoiceModelSource(
        deps,
        settings,
        parsed.voiceModel !== undefined,
      ),
    });
  } catch (err) {
    if (sendVoiceError(res, err)) return;
    throw err;
  }
  const clientId = deps.parseAndValidateClientId(req, res);
  if (clientId === null) return;
  let persisted: PersistVoiceUpdateResult;
  try {
    const workspaceTrusted =
      deps.isWorkspaceTrusted?.() ??
      getWorkspaceTrustStatus(settings.merged, deps.boundWorkspace).effective
        .state === 'trusted';
    persisted = await persistVoiceUpdate(
      deps,
      settings,
      parsed,
      clientId,
      workspaceTrusted,
      assertGenerationOpen,
    );
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    if (sendVoiceError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${route} persist error (workspace=${deps.boundWorkspace}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Failed to persist voice settings',
      code: 'persist_error',
    });
    return;
  }
  try {
    assertGenerationOpen?.();
    const refreshedSettings =
      persisted.writes.length === 0 && persisted.freshSettings
        ? persisted.freshSettings
        : loadVoiceSettings(deps);
    res
      .status(200)
      .json(
        buildWorkspaceVoiceStatus(
          deps.boundWorkspace,
          refreshedSettings,
          getVoiceModelSource(deps, refreshedSettings, true),
        ),
      );
  } catch (err) {
    if (sendGenerationClosedError(res, err)) return;
    writeStderrLine(
      `qwen serve: ${route} reload error after persist (workspace=${deps.boundWorkspace}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    res.status(500).json({
      error: 'Voice settings persisted but failed to reload',
      code: 'internal_error',
    });
  }
}

async function handleVoiceTranscription(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
  route: string,
): Promise<void> {
  const contentType = normalizeContentType(req);
  if (!isSupportedAudioContentType(contentType)) {
    sendUnsupportedVoiceContentType(res);
    return;
  }
  if (admissionLease(req)?.signal.aborted) {
    sendWorkspaceDraining(res);
    return;
  }
  const clientId = deps.parseAndValidateClientId(req, res);
  if (clientId === null) return;
  const data = readBinaryBody(req);
  if (!data || data.byteLength === 0) {
    res.status(400).json({
      error: 'Voice audio body must be non-empty binary data',
      code: 'invalid_voice_audio',
    });
    return;
  }
  const settings = loadVoiceSettings(deps);
  if (!isVoiceEnabled(settings)) {
    res.status(403).json({
      error: 'Voice transcription is disabled for this workspace',
      code: 'voice_disabled',
    });
    return;
  }
  const queryVoiceModel = req.query['voiceModel'];
  if (queryVoiceModel !== undefined && typeof queryVoiceModel !== 'string') {
    res.status(400).json({
      error: '`voiceModel` query parameter must be a string',
      code: 'invalid_voice_model',
    });
    return;
  }
  const requestedVoiceModel =
    typeof queryVoiceModel === 'string' ? queryVoiceModel.trim() : '';
  if (
    requestedVoiceModel &&
    requestedVoiceModel.length > MAX_VOICE_MODEL_LENGTH
  ) {
    res.status(400).json({
      error: `\`voiceModel\` exceeds the ${MAX_VOICE_MODEL_LENGTH}-character limit`,
      code: 'invalid_voice_model',
    });
    return;
  }
  const voiceModel = requestedVoiceModel || readVoiceModel(settings);
  if (!voiceModel) {
    res.status(400).json({
      error: 'A valid voiceModel is required before transcription.',
      code: 'voice_model_required',
    });
    return;
  }
  try {
    const releaseOperation = beginVoiceOperation(req);
    let result: WorkspaceVoiceTranscriptionResult;
    try {
      result = await (deps.transcribe ?? transcribeWorkspaceVoiceAudio)({
        data,
        mimeType: contentType,
        voiceModel,
        settings,
        workspaceCwd: deps.boundWorkspace,
        env: deps.env,
        abortSignal: combinedAbortSignal(req, res),
        modelSource: getVoiceModelSource(deps, settings),
      });
    } finally {
      releaseOperation?.();
    }
    if (admissionLease(req)?.signal.aborted) {
      sendWorkspaceDraining(res);
      return;
    }
    res.status(200).json({ v: 1, ...result });
  } catch (err) {
    if (admissionLease(req)?.signal.aborted) {
      sendWorkspaceDraining(res);
      return;
    }
    if (sendVoiceError(res, err)) return;
    const message = sanitizeVoiceErrorMessage(
      err instanceof Error ? err.message : String(err),
    );
    writeStderrLine(
      `qwen serve: ${route} error (workspace=${deps.boundWorkspace}): ${message}`,
    );
    res.status(502).json({
      error: 'Voice transcription failed',
      code: 'voice_transcription_failed',
    });
  }
}

function admitVoiceTranscription(
  req: Request,
  res: Response,
  deps: WorkspaceVoiceRouteDeps,
): boolean {
  if (!isSupportedAudioContentType(normalizeContentType(req))) {
    sendUnsupportedVoiceContentType(res);
    return false;
  }
  return installAdmissionLease(req, res, deps);
}

function voiceAudioBodyParser(): import('express').RequestHandler {
  const parse = express.raw({
    type: (req) =>
      isSupportedAudioContentType(
        req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase(),
      ),
    limit: '10mb',
  });
  return (req, res, next) => {
    const signal = admissionLease(req)?.signal;
    let aborted = signal?.aborted === true;
    const onAbort = () => {
      aborted = true;
      if (!res.headersSent) sendWorkspaceDraining(res);
      const destroyRequest = () => {
        if (!req.destroyed) req.destroy();
      };
      if (res.writableFinished) destroyRequest();
      else {
        res.once('finish', destroyRequest);
        res.once('close', destroyRequest);
      }
    };
    if (aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    parse(req, res, (err) => {
      signal?.removeEventListener('abort', onAbort);
      if (aborted || signal?.aborted) {
        if (!res.headersSent) sendWorkspaceDraining(res);
        return;
      }
      next(err);
    });
  };
}

export function registerWorkspaceVoiceRoutes(
  app: Application,
  deps: WorkspaceVoiceRouteDeps,
): void {
  deps = {
    ...deps,
    modelCatalog: deps.modelCatalog ?? { revision: 0 },
    statusCache: deps.statusCache ?? new WorkspaceVoiceStatusCache(),
  };
  app.get('/workspace/voice', (req: Request, res: Response) =>
    handleVoiceStatus(req, res, deps, 'GET /workspace/voice'),
  );

  app.post(
    '/workspace/voice',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      await handleVoiceUpdate(req, res, deps, 'POST /workspace/voice');
    },
  );

  app.post(
    '/workspace/voice/transcribe',
    deps.mutate({ strict: true }),
    (req: Request, res: Response, next: import('express').NextFunction) => {
      if (admitVoiceTranscription(req, res, deps)) next();
    },
    voiceAudioBodyParser(),
    async (req: Request, res: Response) => {
      await handleVoiceTranscription(
        req,
        res,
        deps,
        'POST /workspace/voice/transcribe',
      );
    },
  );
}

function createRuntimeVoiceDeps(
  runtime: WorkspaceRuntime,
  deps: WorkspaceQualifiedVoiceRouteDeps,
  state: RuntimeVoiceState,
): WorkspaceVoiceRouteDeps {
  const env =
    runtime.env.mode === 'runtime-overlay'
      ? (runtime.env.effectiveEnv ?? {})
      : runtime.env.effectiveEnv;
  return {
    boundWorkspace: runtime.workspaceCwd,
    modelCatalog: state.catalog,
    statusCache: state.statusCache,
    getCacheVersion: deps.getCacheVersion,
    mutate: deps.mutate,
    safeBody: deps.safeBody,
    persistSetting: deps.persistSetting,
    persistSettings: deps.persistSettings,
    transcribe: deps.transcribe,
    ...(env ? { env } : {}),
    scopeOverride: SettingScope.Workspace,
    acquireVoiceLease: () => deps.acquireVoiceLease(runtime),
    isWorkspaceTrusted: () => runtime.trusted,
    captureGenerationAssertion: () => {
      const guard = runtime.generationGuard;
      return guard ? () => guard.assertOpen() : undefined;
    },
    broadcastSettingsChanged: (key, value, scope, clientId) => {
      if (runtime.primary) deps.invalidateServeFeaturesCache();
      runtime.bridge.publishWorkspaceEvent({
        type: 'settings_changed',
        data: { key, value, scope },
        originatorClientId: clientId,
      });
    },
    parseAndValidateClientId: (req, res) =>
      deps.parseAndValidateClientId(req, res, runtime),
  };
}

type QualifiedVoiceRequest = Request & {
  voiceRouteDeps?: WorkspaceVoiceRouteDeps;
};

function resolveQualifiedVoiceTarget(
  req: Request,
  res: Response,
  deps: WorkspaceQualifiedVoiceRouteDeps,
  states: WeakMap<WorkspaceRuntime, RuntimeVoiceState>,
  includeDraining = false,
): WorkspaceVoiceRouteDeps | undefined {
  const runtime = includeDraining
    ? resolveManagedWorkspaceRuntimeFromParam(deps.workspaceRegistry, req, res)
    : resolveWorkspaceRuntimeFromParam(deps.workspaceRegistry, req, res);
  if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
  let state = states.get(runtime);
  if (!state) {
    state = {
      catalog: { revision: 0 },
      statusCache: new WorkspaceVoiceStatusCache(),
    };
    states.set(runtime, state);
  }
  return createRuntimeVoiceDeps(runtime, deps, state);
}

export function registerWorkspaceQualifiedVoiceRoutes(
  app: Application,
  deps: WorkspaceQualifiedVoiceRouteDeps,
): void {
  const states = new WeakMap<WorkspaceRuntime, RuntimeVoiceState>();
  app.get(
    '/workspaces/:workspace/voice',
    async (req: Request, res: Response) => {
      const target = resolveQualifiedVoiceTarget(req, res, deps, states);
      if (!target) return;
      await handleVoiceStatus(
        req,
        res,
        target,
        'GET /workspaces/:workspace/voice',
      );
    },
  );

  app.post(
    '/workspaces/:workspace/voice',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const target = resolveQualifiedVoiceTarget(req, res, deps, states);
      if (!target) return;
      await handleVoiceUpdate(
        req,
        res,
        target,
        'POST /workspaces/:workspace/voice',
      );
    },
  );

  app.post(
    '/workspaces/:workspace/voice/transcribe',
    deps.mutate({ strict: true }),
    (
      req: QualifiedVoiceRequest,
      res: Response,
      next: import('express').NextFunction,
    ) => {
      const target = resolveQualifiedVoiceTarget(req, res, deps, states, true);
      if (!target) return;
      req.voiceRouteDeps = target;
      if (admitVoiceTranscription(req, res, target)) next();
    },
    voiceAudioBodyParser(),
    async (req: QualifiedVoiceRequest, res: Response) => {
      const target = req.voiceRouteDeps;
      if (!target) return;
      await handleVoiceTranscription(
        req,
        res,
        target,
        'POST /workspaces/:workspace/voice/transcribe',
      );
    },
  );
}
