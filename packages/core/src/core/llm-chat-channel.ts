import type { Config } from '../config/config.js';
import {
  type ChannelAttempt,
  type ChannelSample,
  createModelChannelAttempt,
  modelChannelKey,
  modelChannelKeyForRequest,
  observeModelChannel,
} from '../telemetry/model-channel.js';
import { isAbortError } from '../utils/errors.js';
import type { ContentGeneratorConfig } from './contentGenerator.js';

export function createChatChannelAttempt(
  config: Config,
  model: string,
  actualConfig: ContentGeneratorConfig | undefined,
  onChannelSample: ((sample: ChannelSample) => void) | undefined,
): ChannelAttempt | undefined {
  if (!onChannelSample || !actualConfig?.authType) return undefined;
  const fallbackChannelKey = modelChannelKey(
    actualConfig.authType,
    model,
    actualConfig.baseUrl,
    actualConfig.apiKeyEnvKey,
  );
  let channelKey = fallbackChannelKey;
  try {
    channelKey = modelChannelKeyForRequest(
      model,
      {
        authType: actualConfig.authType,
        baseUrl: actualConfig.baseUrl,
        apiKeyEnvKey: actualConfig.apiKeyEnvKey,
      },
      config.getAllConfiguredModels?.() ?? [],
      {
        registryBaseUrl: config.getCurrentModelRegistryBaseUrl?.(),
        runtime: config.getActiveRuntimeModelSnapshot?.(),
      },
    );
  } catch {
    channelKey = fallbackChannelKey;
  }
  return createModelChannelAttempt(channelKey, onChannelSample);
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

export function trackProcessedStreamChannel<T>(
  stream: AsyncGenerator<T, void, unknown>,
  attempt: ChannelAttempt | undefined,
  abortSignal?: AbortSignal,
): AsyncGenerator<T, void, unknown> {
  if (!attempt) return stream;
  return (async function* () {
    try {
      yield* stream;
      attempt.confirm();
    } catch (error) {
      if (isAbortError(error) || abortSignal?.aborted) {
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
