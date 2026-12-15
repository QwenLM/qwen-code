/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Config } from '../config/config.js';
import {
  ENV_BUSINESS_PRODUCT,
  ENV_CLIENT_TYPE,
  ENV_CLIENT_VERSION,
} from '../config/brand.js';
import { captureExtensionCommonFeatures } from './extension-feature-common.js';
vi.mock(
  '../utils/version.js',
  () => ({
    getVersion: async () => 'test-cli',
    getVersionSync: () => 'test-cli',
  })
);

describe(
  'extension common features',
  () => {
    afterEach(() => vi.unstubAllEnvs());
    it.each(['ide', 'cli', 'jb', 'qoder_work', 'qoder_wake', 'app'])(
      'uses business product %s without product version fallback',
      async (product) => {
        vi.stubEnv(
          ENV_BUSINESS_PRODUCT,
          product
        );
        vi.stubEnv(
          ENV_CLIENT_TYPE,
          'different-client-type'
        );
        vi.stubEnv(
          ENV_CLIENT_VERSION,
          undefined
        );
        const config = { getSessionId: () => 's' } as unknown as Config;
        const result = await captureExtensionCommonFeatures(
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
        const config = { getSessionId: () => 's' } as unknown as Config;
        expect(
          await captureExtensionCommonFeatures(
            config,
            'e',
            't'
          ),
        ).toMatchObject({ productVersion: 'host-version' });
      }
    );
  }
);
