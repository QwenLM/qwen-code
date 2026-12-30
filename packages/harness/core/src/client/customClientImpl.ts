/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CustomProviderConfig } from '../provider/impl/customProviderConfig.js';
import type { CustomApi } from './api/custom.js';
import { CustomApiImpl } from './impl/custom.js';
import { buildCustomOutboundPipeline } from './pipeline/outboundPipelineFactory.js';
import type { CustomClient } from './customClient.js';

export interface CreateCustomClientImplOptions {
  readonly customProviderConfig: CustomProviderConfig;
}

/** One custom provider's client: a fixed endpoint/credential binding plus its API facade. */
export class CustomClientImpl implements CustomClient {
  readonly endpointOrigin?: string;
  readonly api: CustomApi;

  constructor(options: CreateCustomClientImplOptions) {
    const { baseUrl, firstPayloadTimeoutMs, streamIdleTimeoutMs } =
      options.customProviderConfig;
    if (URL.canParse(baseUrl)) this.endpointOrigin = new URL(baseUrl).origin;
    this.api = new CustomApiImpl(
      buildCustomOutboundPipeline({
        endpointResolver: options.customProviderConfig,
        bearerResolver: options.customProviderConfig,
        apiKeyResolver: options.customProviderConfig,
        proxyInstance: options.customProviderConfig.proxyInstance,
        streamTimeouts: {
          firstPayloadTimeoutMs,
          ...(streamIdleTimeoutMs !== undefined && streamIdleTimeoutMs > 0
            ? { bodyIdleTimeoutMs: streamIdleTimeoutMs }
            : {}),
          resetTimeoutOnStreamActivity: true,
        },
      }),
    );
  }
}
