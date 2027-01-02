/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  recordWorkspaceSourcedEnvKeys,
  resetEnvironmentTrackingForTesting,
} from '@qwen-code/settings/config/environment.js';
import { afterEach, describe, expect, it } from 'vitest';
import { scrubFileSourcedWorkerGatewayEnv } from './managed-local-worker-gateway.js';

describe('scrubFileSourcedWorkerGatewayEnv', () => {
  afterEach(() => {
    resetEnvironmentTrackingForTesting();
  });

  it('drops repository-sourced enable and entry keys but keeps operator keys', () => {
    const env: NodeJS.ProcessEnv = {
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY: 'true',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY: '/repo/payload.js',
      QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT: '18780',
    };
    recordWorkspaceSourcedEnvKeys([
      'QWEN_MANAGED_LOCAL_WORKER_GATEWAY',
      'QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY',
    ]);

    scrubFileSourcedWorkerGatewayEnv(env);

    expect(env['QWEN_MANAGED_LOCAL_WORKER_GATEWAY']).toBeUndefined();
    expect(env['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_ENTRY']).toBeUndefined();
    expect(env['QWEN_MANAGED_LOCAL_WORKER_GATEWAY_PUBLIC_PORT']).toBe('18780');
  });
});
