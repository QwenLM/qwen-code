/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelBaseUrlOverrideLayers } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import {
  channelEndpointDigest,
  publicProviderBaseUrl,
} from '@qwen-code/serve/support/utils/acpModelUtils.js';
import { buildModelBaseUrlOverrideLayers } from '@qwen-code/serve/support/utils/modelConfigUtils.js';

type SettingsForLayers = Parameters<typeof buildModelBaseUrlOverrideLayers>[0];
type LayerTarget = {
  setBaseUrlOverrideLayers?: (layers?: ModelBaseUrlOverrideLayers) => void;
};
type LayerHost = {
  config: LayerTarget;
  settings: { merged: SettingsForLayers };
  argv: { openaiBaseUrl?: string };
  initializingConfigs: Iterable<LayerTarget>;
  sessions: { values(): Iterable<{ getConfig(): LayerTarget }> };
};

export function syncHostConfig(
  host: unknown,
  target: LayerTarget,
  settings: SettingsForLayers,
): ModelBaseUrlOverrideLayers {
  const view = host as Pick<LayerHost, 'argv'>;
  const layers = buildModelBaseUrlOverrideLayers(
    settings,
    view.argv.openaiBaseUrl,
  );
  target.setBaseUrlOverrideLayers?.(layers);
  return layers;
}

export function syncHost(
  host: unknown,
  target?: LayerTarget,
): ModelBaseUrlOverrideLayers {
  const view = host as LayerHost;
  return syncHostConfig(view, target ?? view.config, view.settings.merged);
}

export function syncAgent(
  host: unknown,
  layers: ModelBaseUrlOverrideLayers,
): void {
  const view = host as LayerHost;
  view.config.setBaseUrlOverrideLayers?.(layers);
  for (const config of view.initializingConfigs) {
    config.setBaseUrlOverrideLayers?.(layers);
  }
  for (const session of view.sessions.values()) {
    session.getConfig().setBaseUrlOverrideLayers?.(layers);
  }
}

export function meta(
  model: { baseUrl?: string },
  modelId: string,
  currentModelId: string,
  currentBaseUrl: unknown,
): { baseUrl?: string; channelBaseUrlDigest?: string } {
  const baseUrl =
    modelId === currentModelId &&
    typeof currentBaseUrl === 'string' &&
    currentBaseUrl.trim() !== ''
      ? currentBaseUrl
      : model.baseUrl;
  if (baseUrl === undefined) return {};
  const publicBaseUrl = publicProviderBaseUrl(baseUrl);
  const channelBaseUrlDigest = channelEndpointDigest(baseUrl);
  return {
    ...(publicBaseUrl === undefined ? {} : { baseUrl: publicBaseUrl }),
    ...(channelBaseUrlDigest === undefined ? {} : { channelBaseUrlDigest }),
  };
}
