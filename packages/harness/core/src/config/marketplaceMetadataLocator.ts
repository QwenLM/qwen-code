/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { marketplaceMetadataLocator } from '@qwen-code/resource';
import { CONFIG_DIR } from '../utils/paths.js';

marketplaceMetadataLocator.getFileMetadataPath = (extensionRoot) =>
  join(extensionRoot, CONFIG_DIR, 'marketplace.json');

export { marketplaceMetadataLocator };
export type { MarketplaceMetadataLocator } from '@qwen-code/resource';
