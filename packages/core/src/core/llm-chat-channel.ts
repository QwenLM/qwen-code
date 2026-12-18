import type { GenerateContentResponse } from '@google/genai';
import type { Config } from '../config/config.js';
import {
  type ChannelAttempt,
  type ChannelSample,
  type ModelChannelRoute,
  createModelChannelAttempt,
  modelChannelKeyForRequest,
  observeModelChannel,
} from '../telemetry/model-channel.js';
import { abortableProviderStream } from './abortable-provider-stream.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';

export interface ChatChannelSnapshot {
  routes: readonly ModelChannelRoute[];
  registryBaseUrl?: string | null;
  runtime?: { baseUrl?: string; apiKeyEnvKey?: string };
  request?: {
    authType?: string;
    baseUrl?: string;
    apiKeyEnvKey?: string;
    reasoningRouteBaseUrl?: string | null;
  };
}

export function snapshotChatChannel(
  config: Config,
  request?: ContentGeneratorConfig,
): ChatChannelSnapshot {
  const runtime = config.getActiveRuntimeModelSnapshot?.();
  return {
    routes: (config.getAllConfiguredModels?.() ?? []).map((route) => ({
      authType: route.authType,
      id: route.id,
      baseUrl: route.baseUrl,
      envKey: route.envKey,
      registryBaseUrl: route.registryBaseUrl,
      runtimeSnapshotId: route.runtimeSnapshotId,
      isRuntimeModel: route.isRuntimeModel,
    })),
    registryBaseUrl: config.getCurrentModelRegistryBaseUrl?.(),
    ...(runtime
      ? {
          runtime: {
            baseUrl: runtime.baseUrl,
            apiKeyEnvKey: runtime.apiKeyEnvKey,
          },
        }
      : {}),
    ...(request
      ? {
          request: {
            authType: request.authType,
            baseUrl: request.baseUrl,
            apiKeyEnvKey: request.apiKeyEnvKey,
            reasoningRouteBaseUrl: request.reasoningRouteBaseUrl,
          },
        }
      : {}),
  };
}

export function createChatChannelAttempt(
  config: Config,
  model: string,
  actualConfig: ContentGeneratorConfig | undefined,
  onChannelSample: ((sample: ChannelSample) => void) | undefined,
  snapshot?: ChatChannelSnapshot,
  abortSignal?: AbortSignal,
): ChannelAttempt | undefined {
  if (!onChannelSample) return undefined;
  const requestConfig = snapshot?.request ?? actualConfig;
  if (!requestConfig?.authType) return undefined;
  let channelKey: string | undefined;
  try {
    channelKey = modelChannelKeyForRequest(
      model,
      {
        authType: requestConfig.authType,
        baseUrl: requestConfig.baseUrl,
        apiKeyEnvKey: requestConfig.apiKeyEnvKey,
      },
      snapshot ? snapshot.routes : (config.getAllConfiguredModels?.() ?? []),
      {
        registryBaseUrl:
          requestConfig.reasoningRouteBaseUrl !== undefined
            ? requestConfig.reasoningRouteBaseUrl
            : snapshot
              ? snapshot.registryBaseUrl
              : config.getCurrentModelRegistryBaseUrl?.(),
        runtime: snapshot
          ? snapshot.runtime
          : config.getActiveRuntimeModelSnapshot?.(),
      },
    );
  } catch {
    return undefined;
  }
  if (!channelKey) return undefined;
  return createModelChannelAttempt(channelKey, onChannelSample, abortSignal);
}

export interface ChatChannelRouteState {
  model: string;
  config?: ContentGeneratorConfig;
  overrides?: { channelSnapshot?: ChatChannelSnapshot };
}

export interface ChatChannelTracker {
  readonly current: ChannelAttempt | undefined;
  sync(route: ChatChannelRouteState): void;
  awaitProviderStream(
    pending: Promise<AsyncGenerator<GenerateContentResponse>>,
    signal?: AbortSignal,
  ): Promise<AsyncGenerator<GenerateContentResponse>>;
}

export function createChannelSnapshotBuilder(
  config: Config,
  onChannelSample: ((sample: ChannelSample) => void) | undefined,
) {
  if (!onChannelSample) return undefined;
  return (routeConfig?: ContentGeneratorConfig) =>
    snapshotChatChannel(
      config,
      routeConfig ?? config.getContentGeneratorConfig(),
    );
}

export function createChatChannelTracker(options: {
  config: Config;
  route: ChatChannelRouteState;
  onChannelSample?: (sample: ChannelSample) => void;
  abortSignal?: AbortSignal;
}): ChatChannelTracker {
  const create = (route: ChatChannelRouteState) =>
    createChatChannelAttempt(
      options.config,
      route.model,
      route.config,
      options.onChannelSample,
      route.overrides?.channelSnapshot,
      options.abortSignal,
    );
  let model = options.route.model;
  let overrides = options.route.overrides;
  let attempt = create(options.route);
  return {
    get current() {
      return attempt;
    },
    sync(route) {
      if (route.model === model && route.overrides === overrides) return;
      attempt?.fail();
      model = route.model;
      overrides = route.overrides;
      attempt = create(route);
    },
    async awaitProviderStream(pending, signal) {
      try {
        return await abortableProviderStream(pending, signal);
      } catch (error) {
        attempt?.fail();
        throw error;
      }
    },
  };
}

export function observeChatChannelDispatch<T>(
  sessionId: string,
  attempt: ChannelAttempt | undefined,
  dispatch: () => T,
): T {
  return attempt
    ? observeModelChannel(sessionId, attempt, dispatch)
    : dispatch();
}

export async function awaitChannelProviderStream(
  attempt: ChannelAttempt | undefined,
  pending: Promise<AsyncGenerator<GenerateContentResponse>>,
  signal?: AbortSignal,
): Promise<AsyncGenerator<GenerateContentResponse>> {
  try {
    return await abortableProviderStream(pending, signal);
  } catch (error) {
    attempt?.fail();
    throw error;
  }
}

export function trackProcessedStreamChannel<T>(
  stream: AsyncGenerator<T, void, unknown>,
  attempt: ChannelAttempt | undefined,
): AsyncGenerator<T, void, unknown> {
  if (!attempt) return stream;
  return (async function* () {
    try {
      yield* stream;
      attempt.confirm();
    } catch (error) {
      if (attempt.aborted) {
        attempt.cancel();
      } else {
        attempt.fail();
      }
      throw error;
    } finally {
      attempt.cancel();
    }
  })();
}
