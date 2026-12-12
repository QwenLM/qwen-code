/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Types
export type {
  BaseUrlOption,
  ModelSpec,
  ProviderId,
  ProviderConfig,
  ProviderInstallPlan,
  ProviderInstallState,
  ProviderModelConfig,
  ProviderModelProvidersPatch,
  ProviderSettingsAdapter,
  ProviderSetupInputs,
} from './types.js';

// Provider config utilities
export {
  buildInstallPlan,
  buildProviderTemplate,
  computeModelListVersion,
  findExistingProviderModels,
  getModelsForProviderProtocol,
  getDefaultBaseUrlForProtocol,
  getDefaultModelIds,
  providerMatchesCredentials,
  PROVIDER_METADATA_NS,
  resolveBaseUrl,
  resolveMetadataKey,
  resolveOwnsModel,
  shouldShowStep,
} from './provider-config.js';

export { discoverProviderModels } from './model-discovery.js';

// Provider registry
export {
  ALL_PROVIDERS,
  ALIBABA_PROVIDERS,
  alibabaStandardProvider,
  amdTokenLabProvider,
  codingPlanProvider,
  CUSTOM_API_KEY_ENV_PREFIX,
  customProvider,
  deepseekProvider,
  findProviderByCredentials,
  findProviderById,
  generateCustomEnvKey,
  getAllProviderBaseUrls,
  grokProvider,
  idealabProvider,
  minimaxProvider,
  modelscopeProvider,
  moonshotProvider,
  openRouterProvider,
  QWENCLOUD_PROVIDERS,
  qwencloudStandardProvider,
  qwencloudTokenPlanProvider,
  requestyProvider,
  THIRD_PARTY_PROVIDERS,
  tokenPlanProvider,
  zaiProvider,
} from './all-providers.js';

// Preset constants
export {
  CODING_PLAN_CHINA_BASE_URL,
  CODING_PLAN_ENV_KEY,
  CODING_PLAN_GLOBAL_BASE_URL,
} from './presets/alibaba-coding-plan.js';
export {
  TOKEN_PLAN_BASE_URL,
  TOKEN_PLAN_CHINA_BASE_URL,
  TOKEN_PLAN_ENV_KEY,
  TOKEN_PLAN_GLOBAL_BASE_URL,
} from './presets/alibaba-token-plan.js';
export {
  QWENCLOUD_CHINA_API_KEY_URL,
  QWENCLOUD_CHINA_BASE_URL,
  QWENCLOUD_ENV_KEY,
  QWENCLOUD_GLOBAL_API_KEY_URL,
  QWENCLOUD_GLOBAL_BASE_URL,
  QWENCLOUD_MODELS,
} from './presets/qwencloud-standard.js';
export {
  QWENCLOUD_TOKEN_PLAN_CHINA_BASE_URL,
  QWENCLOUD_TOKEN_PLAN_CHINA_DOC_URL,
  QWENCLOUD_TOKEN_PLAN_ENV_KEY,
  QWENCLOUD_TOKEN_PLAN_GLOBAL_BASE_URL,
  QWENCLOUD_TOKEN_PLAN_GLOBAL_DOC_URL,
} from './presets/qwencloud-token-plan.js';
export {
  AMD_TOKENLAB_BASE_URL,
  AMD_TOKENLAB_ENV_KEY,
} from './presets/amd-tokenlab.js';
export { GROK_BASE_URL, GROK_ENV_KEY } from './presets/grok.js';
export {
  OPENROUTER_BASE_URL,
  OPENROUTER_ENV_KEY,
} from './presets/openrouter.js';
export { REQUESTY_BASE_URL, REQUESTY_ENV_KEY } from './presets/requesty.js';

// Install logic
export {
  applyProviderInstallPlan,
  ProviderInstallError,
  type ApplyProviderInstallPlanOptions,
  type ApplyProviderInstallPlanResult,
} from './install.js';

export { preserveModelProviderPlaceholders } from './model-config-serialization.js';
