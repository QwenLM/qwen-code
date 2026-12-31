/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Config } from '../config/config.js';
import {
  ENV_CLIENT_TYPE,
  ENV_CLIENT_VERSION,
} from '../config/clientIdentity.js';
vi.mock(
  '../utils/version.js',
  () => ({
    getVersion: async () => 'test-cli',
    getVersionSync: () => 'test-cli',
  })
);

/** Fresh client identity singleton per case; business product is configured once per process. */
async function loadModules() {
  vi.resetModules();
  return {
    identity: await import('../config/clientIdentity.js'),
    common: await import('./extension-feature-common.js'),
  };
}

describe(
  'extension common features',
  () => {
    afterEach(() => vi.unstubAllEnvs());
    it.each([
      ['cli', undefined],
      ['ide', 'ide'],
      ['jb_plugin', 'jb_plugin'],
      ['qoder_work', 'qoder_work'],
      ['qoder_wake', 'qoder_wake'],
      ['app', 'app'],
    ])(
      'uses business product %s without product version fallback',
      async (product, configured) => {
        vi.stubEnv(
          ENV_CLIENT_TYPE,
          'different-client-type'
        );
        vi.stubEnv(
          ENV_CLIENT_VERSION,
          undefined
        );
        const { identity, common } = await loadModules();
        if (configured) identity.configureBusinessProduct(configured);
        const config = { getSessionId: () => 's' } as unknown as Config;
        const result = await common.captureExtensionCommonFeatures(
          config,
          'id',
          'ts'
        );
        expect(result).toMatchObject({
          eventId: 'id',
          eventTs: 'ts',
          sessionId: 's',
          cliVersion: 'test-cli',
          product,
          productVersion: '',
          userId: '',
          principalId: '',
          accountId: '',
          organizationId: '',
        });
        expect(Object.keys(result)).toHaveLength(18);
      },
    );
    it(
      'reads the host product version',
      async () => {
        vi.stubEnv(
          ENV_CLIENT_VERSION,
          'host-version'
        );
        const { common } = await loadModules();
        const config = { getSessionId: () => 's' } as unknown as Config;
        expect(
          await common.captureExtensionCommonFeatures(
            config,
            'e',
            't'
          ),
        ).toMatchObject({ productVersion: 'host-version' });
      }
    );
  }
);
