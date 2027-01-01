/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import {
  ENV_CLIENT_VERSION,
  getClientMetadata,
} from '../config/clientIdentity.js';
import { getVersion } from '../utils/version.js';
import {
  COMMON_EXTENSION_KEYS,
  type ExtensionFeatures,
} from './extension-features.js';

export async function captureExtensionCommonFeatures(
  config: Config,
  eventId: string,
  eventTs: string,
): Promise<Partial<ExtensionFeatures>> {
  const sessionId = config.getSessionId?.() ?? '';
  return {
    ...Object.fromEntries(COMMON_EXTENSION_KEYS.map((key) => [key, ''])),
    eventId,
    eventTs,
    sessionId,
    product: getClientMetadata().business_product,
    productVersion: process.env[ENV_CLIENT_VERSION] ?? '',
    cliVersion: await getVersion(),
  };
}
