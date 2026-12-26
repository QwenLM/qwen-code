/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { TelemetryTarget } from '@qwen-code/qwen-code-core/telemetry/index.js';
import {
  createDaemonTelemetryRuntimeConfig,
  resolveDaemonLocalSessionTraceDir,
} from './run-qwen-serve.js';
import { MANAGED_LOCAL_TELEMETRY_DIR_ENV } from './managed-local-telemetry.js';

describe('daemon local telemetry trace directory', () => {
  it('uses QWEN_MANAGED_LOCAL_TELEMETRY_DIR only for hosted-harness', () => {
    const env = {
      [MANAGED_LOCAL_TELEMETRY_DIR_ENV]: '  /tmp/qwen-telemetry  ',
    };
    expect(resolveDaemonLocalSessionTraceDir('hosted-harness', env)).toBe(
      '/tmp/qwen-telemetry',
    );
    expect(resolveDaemonLocalSessionTraceDir('default', env)).toBeUndefined();
    expect(resolveDaemonLocalSessionTraceDir(undefined, env)).toBeUndefined();
    expect(
      resolveDaemonLocalSessionTraceDir('hosted-harness', {
        [MANAGED_LOCAL_TELEMETRY_DIR_ENV]: '   ',
      }),
    ).toBeUndefined();
  });

  it('exposes localSessionTraceDir through the telemetry runtime config', () => {
    const config = createDaemonTelemetryRuntimeConfig(
      { enabled: false },
      '1.2.3',
      'daemon:123',
      {
        otlpEndpoint: 'http://localhost:4317',
        telemetryTarget: TelemetryTarget.LOCAL,
        localSessionTraceDir: '/tmp/qwen-telemetry',
      },
    );
    expect(config.getLocalSessionTraceDir?.()).toBe('/tmp/qwen-telemetry');
  });
});
