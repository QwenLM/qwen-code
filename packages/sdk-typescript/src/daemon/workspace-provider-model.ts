/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonModelConfigurationPurpose } from './model-configuration-types.js';

export interface DaemonWorkspaceProviderModel {
  channelKey?: string;
  configurationKey?: string;
  /** Registry-effective purpose of this route (first registration wins). */
  purpose?: DaemonModelConfigurationPurpose;
  /** Key of this route in the workspace model-preferences catalog. */
  preferenceKey?: string;
  /** Model route identity using the registered endpoint. */
  registryRouteKey?: string;
  /** Effective endpoint host, including any inherited endpoint setting. */
  endpointHost?: string;
  modelId: string;
  baseModelId: string;
  name: string;
  description?: string | null;
  contextLimit?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isCurrent: boolean;
  isRuntime: boolean;
  configOptions?: unknown[];
}
