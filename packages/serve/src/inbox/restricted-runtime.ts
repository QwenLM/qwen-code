/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, sep } from 'node:path';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { resolveModelSelectionAuthType } from '@qwen-code/qwen-code-core/models/modelRegistry.js';
import { parseModelReasoningCapabilities } from '@qwen-code/qwen-code-core/core/reasoning-effort.js';
import type { ProviderModelConfig } from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import { isCompiledBun } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { stripRuntimeSnapshotPrefix } from '@qwen-code/qwen-code-core/utils/runtimeModelPrefix.js';
import { findCliEntryPath } from '../support/commands/channel/cli-entry-path.js';
import { isReasoningSelectionSupported } from '../support/acp-integration/model-configuration.js';
import {
  collectProviderModelsForProtocol,
  getAuthTypeFromEnv,
} from '../support/utils/modelConfigUtils.js';
import type { TurnModelOverride } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import type { InboxAgentSettings } from '@qwen-code/settings/config/serve-inbox-agent-schema.js';
import {
  readSettingsSnapshot,
  type Settings,
} from '@qwen-code/settings/config/settings.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type { ModelRouteHealthListener } from '@qwen-code/qwen-code-core/telemetry/model-route-health.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  assertRestrictedThreadPaths,
  connectRestrictedThread,
  type RestrictedInheritedModel,
  type RestrictedThreadConnection,
} from './restricted-thread.js';
import { RestrictedNotDeliveredError } from './restricted-delivery.js';
import type { InboxModelRoute } from './conversation-model.js';
import {
  type createInboxRestrictedTurns,
  type RestrictedTurnCeiling,
  RestrictedTurnSideEffectFreeFailureError,
} from './restricted-turn.js';

const DEFAULT_MAX_CONCURRENT_THREADS = 4;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const MAX_RETRY_RETENTION_MS = 10 * 60_000;
const JS_ENTRY_PATTERN = /\.(?:[cm]?js)$/i;
const CONTROL_CHAR_PATTERN = /\p{Cc}/u;
const UNRESOLVED_ENV_PLACEHOLDER_PATTERN = /\$(?:\w+|\{[^}]+\})/;
const NON_CHAT_MODEL_ID_PATTERN =
  /(?:^|[-_/.:])(?:dall-e|gpt-image|imagen|flux|sdxl|stable-diffusion|midjourney|cogview|cogvideo|seedream|seedance|kolors|sora|veo|kling|hailuo|pika|runway|image|video|audio|voice|realtime|tts|asr|ocr|speech|transcribe|embedding|embeddings|rerank|reranker|moderation|whisper|sambert|gummy|t2v|i2v|t2i|i2i)(?:$|[-_/.:])|(?:^|[-_/.:])(?:sensevoice|cosyvoice|paraformer)|realtime$/i;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Restricted thread runtime unavailable');
}

function isPrimaryChatProvider(model: ProviderModelConfig): boolean {
  return (
    !model.imageOnly &&
    !model.voiceOnly &&
    !model.visionOnly &&
    !model.realtimeOnly &&
    !model.fastOnly
  );
}

function isUsableChatProvider(model: ProviderModelConfig): boolean {
  return (
    !model.imageOnly &&
    !model.voiceOnly &&
    !model.visionOnly &&
    !model.realtimeOnly
  );
}

function parseRestrictedBaseUrl(raw: unknown): string | undefined {
  if (
    typeof raw !== 'string' ||
    !raw ||
    /[\p{Cc}\s]/u.test(raw) ||
    !URL.canParse(raw)
  )
    return undefined;
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash) return undefined;
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && url.hostname === '127.0.0.1')
  ) {
    return undefined;
  }
  return url.toString();
}

function parseExplicitContextWindowSize(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

export function resolveInboxRestrictedModel(
  settings: Settings,
  env: Readonly<Record<string, string | undefined>>,
): RestrictedInheritedModel | undefined {
  const enforced = settings.security?.auth?.enforcedType;
  if (enforced && enforced !== AuthType.USE_OPENAI) return undefined;

  const selectedAuth =
    settings.security?.auth?.selectedType ?? getAuthTypeFromEnv(env);
  if (selectedAuth !== AuthType.USE_OPENAI) return undefined;

  const chatProviders = collectProviderModelsForProtocol(
    settings.modelProviders,
    settings.providerProtocol,
    AuthType.USE_OPENAI,
  );
  const responsesProviders = collectProviderModelsForProtocol(
    settings.modelProviders,
    settings.providerProtocol,
    AuthType.USE_OPENAI_RESPONSES,
  );

  const configuredModelName = settings.model?.name;
  if (
    configuredModelName !== undefined &&
    typeof configuredModelName !== 'string'
  ) {
    return undefined;
  }
  const rawSettingsModel = configuredModelName?.trim();
  const configuredBaseUrl = settings.model?.baseUrl;
  if (
    configuredBaseUrl !== undefined &&
    typeof configuredBaseUrl !== 'string'
  ) {
    return undefined;
  }
  const persistedBaseUrl = configuredBaseUrl || undefined;
  let modelName: string | undefined;
  let fromSettings = false;
  let matchedProvider: ProviderModelConfig | undefined;
  let primaryProvider: ProviderModelConfig | undefined;

  if (rawSettingsModel) {
    modelName = stripRuntimeSnapshotPrefix(rawSettingsModel).trim();
    fromSettings = true;
  } else {
    const envModel = env['OPENAI_MODEL']?.trim() || env['QWEN_MODEL']?.trim();
    if (envModel) {
      modelName = envModel;
    } else {
      const primary = chatProviders.find(isPrimaryChatProvider);
      if (!primary) return undefined;
      if (persistedBaseUrl && primary.baseUrl !== persistedBaseUrl) {
        return undefined;
      }
      modelName = primary.id.trim();
      primaryProvider = primary;
    }
  }

  if (
    !modelName ||
    CONTROL_CHAR_PATTERN.test(modelName) ||
    NON_CHAT_MODEL_ID_PATTERN.test(modelName)
  ) {
    return undefined;
  }

  try {
    const effectiveAuth = resolveModelSelectionAuthType(
      AuthType.USE_OPENAI,
      modelName,
      settings.modelProviders,
      settings.providerProtocol,
      fromSettings ? persistedBaseUrl : undefined,
    );
    if (effectiveAuth !== AuthType.USE_OPENAI) return undefined;
  } catch {
    return undefined;
  }

  if (!matchedProvider) {
    const chatMatches = chatProviders.filter((p) => p.id === modelName);
    const responsesMatches = responsesProviders.filter(
      (p) => p.id === modelName,
    );
    const totalMatches = chatMatches.length + responsesMatches.length;
    if (totalMatches > 0) {
      if (fromSettings && persistedBaseUrl !== undefined) {
        const exactChat = chatMatches.filter(
          (p) => p.baseUrl === persistedBaseUrl,
        );
        const exactResponses = responsesMatches.filter(
          (p) => p.baseUrl === persistedBaseUrl,
        );
        if (exactChat.length !== 1 || exactResponses.length > 0) {
          return undefined;
        }
        matchedProvider = exactChat[0];
      } else {
        if (totalMatches !== 1 || chatMatches.length !== 1) return undefined;
        matchedProvider = chatMatches[0];
      }
    }
  }

  if (primaryProvider && matchedProvider !== primaryProvider) {
    return undefined;
  }

  if (matchedProvider && !isUsableChatProvider(matchedProvider)) {
    return undefined;
  }

  const settingsAuth = settings.security?.auth?.selectedType;
  const settingsAuthMatches =
    !settingsAuth || settingsAuth === AuthType.USE_OPENAI;

  let rawApiKey: string | undefined;
  let rawBaseUrl: string | undefined;
  let contextWindowSize: number | undefined;

  if (matchedProvider) {
    if (matchedProvider.envKey !== undefined) {
      rawApiKey =
        matchedProvider.envKey && Object.hasOwn(env, matchedProvider.envKey)
          ? env[matchedProvider.envKey]
          : undefined;
    } else {
      rawApiKey =
        env['OPENAI_API_KEY'] ||
        (settingsAuthMatches ? settings.security?.auth?.apiKey : undefined);
    }
    rawBaseUrl =
      matchedProvider.baseUrl ??
      env['OPENAI_BASE_URL'] ??
      (settingsAuthMatches ? settings.security?.auth?.baseUrl : undefined);
    contextWindowSize = parseExplicitContextWindowSize(
      matchedProvider.generationConfig?.contextWindowSize,
    );
  } else {
    rawApiKey =
      env['OPENAI_API_KEY'] ||
      (settingsAuthMatches ? settings.security?.auth?.apiKey : undefined);
    rawBaseUrl =
      env['OPENAI_BASE_URL'] ||
      (settingsAuthMatches ? settings.security?.auth?.baseUrl : undefined);
    if (fromSettings && persistedBaseUrl && rawBaseUrl !== persistedBaseUrl) {
      return undefined;
    }
    contextWindowSize = parseExplicitContextWindowSize(
      settings.model?.generationConfig?.contextWindowSize,
    );
  }

  const baseUrl = parseRestrictedBaseUrl(rawBaseUrl);
  const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
  if (
    !baseUrl ||
    !apiKey ||
    CONTROL_CHAR_PATTERN.test(apiKey) ||
    UNRESOLVED_ENV_PLACEHOLDER_PATTERN.test(apiKey) ||
    contextWindowSize === undefined
  ) {
    return undefined;
  }

  return {
    model: modelName,
    baseUrl,
    apiKey,
    contextWindowSize,
  };
}

function resolveTurnModel(
  settings: Settings,
  env: Readonly<NodeJS.ProcessEnv>,
  route: InboxModelRoute | undefined,
  effort: TurnModelOverride['reasoningEffort'],
): RestrictedInheritedModel {
  // The public selector is opaque. Match the daemon's exact registry entry
  // against the isolated worker's provider settings, including its endpoint.
  if (route?.protocol === 'openai') {
    const provider = collectProviderModelsForProtocol(
      settings.modelProviders,
      settings.providerProtocol,
      AuthType.USE_OPENAI,
    ).find(
      (p) =>
        p.id === route.model &&
        getModelPreferenceKey(AuthType.USE_OPENAI, p.id, p.baseUrl) ===
          route.registryRouteKey,
    );
    if (provider?.baseUrl) {
      const target = resolveInboxRestrictedModel(
        {
          ...settings,
          model: { name: provider.id, baseUrl: provider.baseUrl },
        },
        env,
      );
      if (
        target &&
        target.model === route.model &&
        target.apiKey === route.apiKey.trim()
      ) {
        if (effort) {
          const configuredReasoning = parseModelReasoningCapabilities(
            provider.capabilities?.reasoning,
          );
          if (
            (provider.generationConfig?.reasoning === false &&
              !configuredReasoning) ||
            (configuredReasoning &&
              !isReasoningSelectionSupported(
                target.model,
                effort,
                false,
                configuredReasoning,
              ))
          ) {
            throw new RestrictedTurnSideEffectFreeFailureError(
              'context_incompatible',
            );
          }
        }
        return target;
      }
    }
  }
  throw new RestrictedTurnSideEffectFreeFailureError('config_invalid');
}

export function createRestrictedModelSettingsReader(
  workspaceCwd: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): () => Settings {
  return () =>
    readSettingsSnapshot(workspaceCwd, {
      environment,
      workspaceTrusted: false,
    }).merged;
}

export function resolveRestrictedCliBundle(
  findEntry: () => string = findCliEntryPath,
  isAot: () => boolean = isCompiledBun,
  workspaceCwd?: string,
): string | undefined {
  if (isAot()) return undefined;
  try {
    const candidate = findEntry();
    if (!candidate || !isAbsolute(candidate)) return undefined;
    if (
      workspaceCwd &&
      (candidate === workspaceCwd || candidate.startsWith(workspaceCwd + sep))
    ) {
      return undefined;
    }
    const real = realpathSync(candidate);
    if (!JS_ENTRY_PATTERN.test(real)) return undefined;
    const stat = lstatSync(real);
    if (!stat.isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

function modelDigest(model: RestrictedInheritedModel | undefined): string {
  if (!model) return 'none';
  return createHash('sha256')
    .update(
      JSON.stringify([
        model.model,
        model.baseUrl,
        model.contextWindowSize,
        createHash('sha256').update(model.apiKey).digest('hex'),
      ]),
    )
    .digest('hex');
}

export function restrictedModelFingerprint(
  settings: Settings,
  env: Readonly<Record<string, string | undefined>>,
): string {
  try {
    return modelDigest(resolveInboxRestrictedModel(settings, env));
  } catch {
    return 'none';
  }
}

export interface InboxRestrictedRuntimeDeps {
  registry: WorkspaceRegistry;
  stateDir: string;
  requestedSessionIdAdmission?: RequestedSessionIdAdmission;
  readAgentSettings: () => InboxAgentSettings;
  readUserSettings: () => Settings;
  listModelRoutes?: () => readonly InboxModelRoute[];
  onModelRouteHealth?: ModelRouteHealthListener;
  readEnv: () => Readonly<Record<string, string | undefined>>;
  isClosing: () => boolean;
  turns?: ReturnType<typeof createInboxRestrictedTurns>;
  maxConcurrentThreads?: number;
  idleTimeoutMs?: number;
  findCliEntryPath?: () => string;
  isAotMode?: () => boolean;
  connect?: typeof connectRestrictedThread;
}

interface CreatingEntry {
  workspaceId: string;
  runtime: WorkspaceRuntime;
  generationId?: string;
  modelKey: string;
  controller: AbortController;
  done: Promise<void>;
}

interface TrackedThread {
  sessionId: string;
  sourceId: string;
  workspaceId: string;
  runtime: WorkspaceRuntime;
  generationId?: string;
  modelKey: string;
  handle: RestrictedThreadConnection;
  idleTimer?: ReturnType<typeof setTimeout>;
  retainedUntil?: number;
  closing?: Promise<void>;
}

export function createInboxRestrictedRuntime(deps: InboxRestrictedRuntimeDeps) {
  const {
    registry,
    stateDir,
    requestedSessionIdAdmission: ids,
    readAgentSettings,
    readUserSettings,
    readEnv,
    isClosing,
    turns,
  } = deps;
  const maxConcurrentThreads =
    deps.maxConcurrentThreads !== undefined &&
    Number.isSafeInteger(deps.maxConcurrentThreads) &&
    deps.maxConcurrentThreads > 0
      ? deps.maxConcurrentThreads
      : DEFAULT_MAX_CONCURRENT_THREADS;
  const idleTimeoutMs =
    deps.idleTimeoutMs !== undefined &&
    Number.isFinite(deps.idleTimeoutMs) &&
    deps.idleTimeoutMs >= 0
      ? deps.idleTimeoutMs
      : DEFAULT_IDLE_TIMEOUT_MS;
  const connect = deps.connect ?? connectRestrictedThread;

  let sealed = false;
  const creating = new Map<string, CreatingEntry>();
  const live = new Map<string, TrackedThread>();

  function activeCount(): number {
    return live.size + creating.size;
  }

  function ensurePrivateStateDir(rt: WorkspaceRuntime): void {
    try {
      if (lstatSync(stateDir, { throwIfNoEntry: false })) return;
      if (
        !rt.sessionRuntimeBaseDir ||
        !stateDir.startsWith(rt.sessionRuntimeBaseDir + sep) ||
        stateDir === rt.workspaceCwd ||
        stateDir.startsWith(rt.workspaceCwd + sep)
      ) {
        return;
      }
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    } catch {
      // Leave validation to assertRestrictedThreadPaths (fail closed).
    }
  }

  function resolveAuthorizedContext(
    workspaceId: string,
    expectedRuntime?: WorkspaceRuntime,
  ):
    | {
        runtime: WorkspaceRuntime;
        bundle: string;
        model: RestrictedInheritedModel;
        modelKey: string;
      }
    | undefined {
    if (sealed || isClosing() || !ids) return undefined;
    let agentSettings: InboxAgentSettings;
    let userSettings: Settings;
    let env: Readonly<Record<string, string | undefined>>;
    try {
      agentSettings = readAgentSettings();
      userSettings = readUserSettings();
      env = readEnv();
    } catch {
      return undefined;
    }
    if (
      agentSettings.mode === 'off' ||
      !agentSettings.workspaceIds.includes(workspaceId) ||
      agentSettings.session.useWorktree !== false ||
      agentSettings.executionModelServiceId !== undefined
    ) {
      return undefined;
    }
    const rt = registry.getByWorkspaceId(workspaceId);
    if (
      !rt ||
      (expectedRuntime && rt !== expectedRuntime) ||
      rt.workspaceId !== workspaceId ||
      rt.trusted !== true ||
      isInternalWorkspaceRuntime(rt) ||
      rt.routeFileSystemFactory.sshWorkspace ||
      !rt.sessionRuntimeBaseDir ||
      rt.generationGuard?.closed ||
      typeof rt.bridge.reservePrivateSession !== 'function'
    ) {
      return undefined;
    }
    const managed = registry.getManagedEntryByWorkspaceId?.(workspaceId);
    if (
      managed &&
      (managed.state !== 'active' ||
        managed.current?.runtime !== rt ||
        managed.current.guard.closed)
    ) {
      return undefined;
    }
    let model: RestrictedInheritedModel | undefined;
    try {
      model = resolveInboxRestrictedModel(userSettings, env);
    } catch {
      return undefined;
    }
    if (!model) return undefined;
    const bundle = resolveRestrictedCliBundle(
      deps.findCliEntryPath,
      deps.isAotMode,
      rt.workspaceCwd,
    );
    if (!bundle) return undefined;
    ensurePrivateStateDir(rt);
    try {
      assertRestrictedThreadPaths(
        rt.workspaceCwd,
        rt.sessionRuntimeBaseDir,
        stateDir,
        bundle,
      );
    } catch {
      return undefined;
    }
    return { runtime: rt, bundle, model, modelKey: modelDigest(model) };
  }

  function clearIdleTimer(entry: TrackedThread): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  function armIdleTimer(entry: TrackedThread): void {
    clearIdleTimer(entry);
    if (idleTimeoutMs <= 0) return;
    const remaining = entry.retainedUntil
      ? entry.retainedUntil - Date.now()
      : 0;
    const delay = Math.max(idleTimeoutMs, remaining);
    if (delay <= 0) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (live.get(entry.sessionId) !== entry) return;
      if (entry.handle.isBusy() || (entry.retainedUntil ?? 0) > Date.now()) {
        armIdleTimer(entry);
        return;
      }
      void closeThread(entry.sessionId);
    }, delay);
    entry.idleTimer.unref();
  }

  function closeThread(sessionId: string): Promise<void> {
    const entry = live.get(sessionId);
    if (!entry) return Promise.resolve();
    clearIdleTimer(entry);
    if (!entry.closing) {
      entry.closing = entry.handle
        .close()
        .catch(() => undefined)
        .finally(() => {
          if (live.get(sessionId) === entry) {
            clearIdleTimer(entry);
            live.delete(sessionId);
          }
        });
    }
    return entry.closing;
  }

  async function openThread(input: {
    runtime: WorkspaceRuntime;
    sessionId: string;
    sourceId: string;
    restore: boolean;
    assertCurrent: () => void;
  }): Promise<RestrictedThreadConnection> {
    const { runtime, sessionId, sourceId, restore, assertCurrent } = input;
    const { workspaceId } = runtime;
    const ctx = resolveAuthorizedContext(workspaceId, runtime);
    if (
      !ctx ||
      !ids ||
      live.has(sessionId) ||
      creating.has(sessionId) ||
      activeCount() >= maxConcurrentThreads
    ) {
      throw new RestrictedNotDeliveredError(
        new Error('Restricted thread runtime unavailable'),
      );
    }
    const generationId = runtime.generationGuard?.id;
    const controller = new AbortController();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const pending: CreatingEntry = {
      workspaceId,
      runtime,
      generationId,
      modelKey: ctx.modelKey,
      controller,
      done,
    };
    creating.set(sessionId, pending);
    let handle: RestrictedThreadConnection | undefined;
    const guard = () => {
      check(!pending.controller.signal.aborted && !sealed && !isClosing());
      const current = resolveAuthorizedContext(workspaceId, runtime);
      check(
        current &&
          current.modelKey === pending.modelKey &&
          runtime.generationGuard?.id === generationId,
      );
      assertCurrent();
    };
    try {
      handle = await connect(
        {
          registry,
          ids,
          stateDir,
          bundle: ctx.bundle,
          inheritedModel: (rt) => {
            check(rt === runtime);
            const current = resolveAuthorizedContext(workspaceId, runtime);
            check(current && current.modelKey === pending.modelKey);
            return current.model;
          },
        },
        runtime,
        sessionId,
        sourceId,
        restore,
        guard,
        pending.controller.signal,
      );
      guard();
      check(!handle.isClosed());
      const entry: TrackedThread = {
        sessionId,
        sourceId,
        workspaceId,
        runtime,
        generationId,
        modelKey: pending.modelKey,
        handle,
      };
      live.set(sessionId, entry);
      armIdleTimer(entry);
      void handle.exited.then(() => {
        if (live.get(sessionId) === entry) {
          clearIdleTimer(entry);
          live.delete(sessionId);
        }
      });
      return handle;
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined);
      throw error;
    } finally {
      if (creating.get(sessionId) === pending) {
        creating.delete(sessionId);
      }
      resolveDone();
    }
  }

  function isEntryStillAuthorized(entry: {
    workspaceId: string;
    runtime: WorkspaceRuntime;
    generationId?: string;
    modelKey: string;
  }): boolean {
    try {
      const ctx = resolveAuthorizedContext(entry.workspaceId, entry.runtime);
      return (
        ctx !== undefined &&
        ctx.modelKey === entry.modelKey &&
        entry.runtime.generationGuard?.id === entry.generationId
      );
    } catch {
      return false;
    }
  }

  async function reconcileAuthorization(): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const entry of creating.values()) {
      if (!isEntryStillAuthorized(entry)) {
        entry.controller.abort();
        tasks.push(entry.done);
      }
    }
    for (const entry of [...live.values()]) {
      if (!isEntryStillAuthorized(entry)) {
        tasks.push(closeThread(entry.sessionId));
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  async function closeWorkspace(workspaceId: string): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const entry of creating.values()) {
      if (entry.workspaceId === workspaceId) {
        entry.controller.abort();
        tasks.push(entry.done);
      }
    }
    for (const entry of [...live.values()]) {
      if (entry.workspaceId === workspaceId) {
        tasks.push(closeThread(entry.sessionId));
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  function seal(): void {
    sealed = true;
    for (const entry of creating.values()) {
      entry.controller.abort();
    }
  }

  async function closeAll(): Promise<void> {
    seal();
    const tasks: Array<Promise<void>> = [
      ...[...creating.values()].map((entry) => entry.done),
      ...[...live.keys()].map((id) => closeThread(id)),
    ];
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  type RestrictedTurnInput = Parameters<
    ReturnType<typeof createInboxRestrictedTurns>['run']
  >[0];

  async function runTurnWithCeiling(
    input: RestrictedTurnInput,
    expectedCeiling: RestrictedTurnCeiling,
    text: string,
    assertCurrent: () => void,
    turnOptions?: {
      modelOverride?: TurnModelOverride;
      allowSideEffectFreeRetry?: boolean;
    },
  ) {
    check(turns && !sealed && !isClosing());
    check(input.ceiling === undefined || input.ceiling === expectedCeiling);
    const entry = live.get(input.sessionId);
    const owner = registry.resolveLiveSessionOwner(input.sessionId);
    check(
      entry &&
        entry.workspaceId === input.workspaceId &&
        owner.kind === 'found' &&
        owner.runtime === entry.runtime &&
        isEntryStillAuthorized(entry) &&
        !entry.handle.isClosed() &&
        !entry.handle.isBusy(),
    );
    delete entry.retainedUntil;
    clearIdleTimer(entry);
    try {
      const selector = turnOptions?.modelOverride?.modelServiceId;
      const route = selector
        ? deps
            .listModelRoutes?.()
            .find((candidate) => candidate.id === selector)
        : undefined;
      const modelRoute = selector
        ? resolveTurnModel(
            readUserSettings(),
            readEnv(),
            route,
            turnOptions?.modelOverride?.reasoningEffort,
          )
        : undefined;
      const workerRouteKey = modelRoute
        ? getModelPreferenceKey(
            AuthType.USE_OPENAI,
            modelRoute.model,
            modelRoute.baseUrl,
          )
        : undefined;
      return await entry.handle.run(
        (client) =>
          turns.run(
            { ...input, ceiling: expectedCeiling },
            text,
            entry.runtime,
            client,
            () => {
              const currentOwner = registry.resolveLiveSessionOwner(
                input.sessionId,
              );
              check(
                !sealed &&
                  !isClosing() &&
                  !entry.handle.isClosed() &&
                  currentOwner.kind === 'found' &&
                  currentOwner.runtime === entry.runtime &&
                  isEntryStillAuthorized(entry),
              );
              assertCurrent();
            },
            modelRoute ? { ...turnOptions, modelRoute } : turnOptions,
          ),
        route && workerRouteKey && deps.onModelRouteHealth
          ? (event) => {
              if (
                event.routeKey === workerRouteKey &&
                event.modelId === route.model &&
                event.authType === AuthType.USE_OPENAI
              ) {
                deps.onModelRouteHealth?.(
                  event.routeKey === route.registryRouteKey
                    ? event
                    : { ...event, routeKey: route.registryRouteKey },
                );
              }
            }
          : undefined,
      );
    } finally {
      if (live.get(entry.sessionId) === entry && !entry.handle.isClosed()) {
        armIdleTimer(entry);
      }
    }
  }

  return {
    canCreate(workspaceId: string, options?: { reserved?: boolean }): boolean {
      if (!options?.reserved && activeCount() >= maxConcurrentThreads)
        return false;
      return resolveAuthorizedContext(workspaceId) !== undefined;
    },
    retainLiveSession(sessionId: string): boolean {
      if (sealed || isClosing() || !turns || !sessionId || idleTimeoutMs <= 0) {
        return false;
      }
      const entry = live.get(sessionId);
      if (!entry || entry.handle.isClosed() || !isEntryStillAuthorized(entry)) {
        return false;
      }
      const owner = registry.resolveLiveSessionOwner(sessionId);
      if (owner.kind !== 'found' || owner.runtime !== entry.runtime) {
        return false;
      }
      const windowMs = Math.min(idleTimeoutMs * 2, MAX_RETRY_RETENTION_MS);
      entry.retainedUntil = Math.max(
        entry.retainedUntil ?? 0,
        Date.now() + windowMs,
      );
      if (!entry.handle.isBusy()) armIdleTimer(entry);
      return true;
    },
    canRunReadOnly(workspaceId: string, sessionId: string): boolean {
      if (sealed || isClosing() || !turns || !sessionId) return false;
      const entry = live.get(sessionId);
      if (
        !entry ||
        entry.workspaceId !== workspaceId ||
        entry.handle.isClosed() ||
        entry.handle.isBusy() ||
        !isEntryStillAuthorized(entry)
      ) {
        return false;
      }
      const owner = registry.resolveLiveSessionOwner(sessionId);
      return owner.kind === 'found' && owner.runtime === entry.runtime;
    },
    lookupReadOnlyTurn(workspaceId: string, key: string) {
      const row = turns?.completedTurn(workspaceId, key);
      if (
        !row ||
        row.action !== 'dispatch_playbook' ||
        row.ceiling !== 'read-only-workspace' ||
        row.terminal !== 'completed' ||
        !row.turnId ||
        !row.promptId ||
        row.promptId === row.turnId
      ) {
        return undefined;
      }
      return row;
    },
    lookupReadOnlyFailure(workspaceId: string, key: string) {
      const row = turns?.failedTurn(workspaceId, key);
      if (
        !row ||
        row.action !== 'dispatch_playbook' ||
        row.ceiling !== 'read-only-workspace' ||
        !row.promptId ||
        (row.turnId && row.promptId === row.turnId)
      ) {
        return undefined;
      }
      return row;
    },
    async createThread(request: {
      runtime: WorkspaceRuntime;
      sessionId: string;
      sourceType: 'inbox-agent';
      sourceId: string;
      assertCurrent: () => void;
    }): Promise<{ sessionId: string; attached: false }> {
      await openThread({
        runtime: request.runtime,
        sessionId: request.sessionId,
        sourceId: request.sourceId,
        restore: false,
        assertCurrent: request.assertCurrent,
      });
      return { sessionId: request.sessionId, attached: false };
    },
    async restoreThread(request: {
      runtime: WorkspaceRuntime;
      sessionId: string;
      sourceId: string;
      assertCurrent: () => void;
    }): Promise<RestrictedThreadConnection> {
      const existing = live.get(request.sessionId);
      if (existing) {
        check(
          existing.runtime === request.runtime &&
            existing.sourceId === request.sourceId &&
            isEntryStillAuthorized(existing) &&
            !existing.handle.isClosed(),
        );
        request.assertCurrent();
        armIdleTimer(existing);
        return existing.handle;
      }
      return openThread({
        runtime: request.runtime,
        sessionId: request.sessionId,
        sourceId: request.sourceId,
        restore: true,
        assertCurrent: request.assertCurrent,
      });
    },
    runToolFreeTurn(
      input: Omit<RestrictedTurnInput, 'ceiling'>,
      text: string,
      assertCurrent: () => void,
      turnOptions?: {
        modelOverride?: TurnModelOverride;
        allowSideEffectFreeRetry?: boolean;
      },
    ) {
      return runTurnWithCeiling(
        input,
        'deny-all-tools',
        text,
        assertCurrent,
        turnOptions,
      );
    },
    runReadOnlyTurn(
      input: Omit<RestrictedTurnInput, 'ceiling'>,
      text: string,
      assertCurrent: () => void,
      turnOptions?: {
        modelOverride?: TurnModelOverride;
        allowSideEffectFreeRetry?: boolean;
      },
    ) {
      return runTurnWithCeiling(
        input,
        'read-only-workspace',
        text,
        assertCurrent,
        turnOptions,
      );
    },
    reconcileAuthorization,
    closeWorkspace,
    closeThread,
    seal,
    closeAll,
    activeCount,
    hasThread: (sessionId: string) => live.has(sessionId),
    modelFingerprint(): string {
      try {
        return restrictedModelFingerprint(readUserSettings(), readEnv());
      } catch {
        return 'none';
      }
    },
  };
}

export type InboxRestrictedRuntime = ReturnType<
  typeof createInboxRestrictedRuntime
>;
