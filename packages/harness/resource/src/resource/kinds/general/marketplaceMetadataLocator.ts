/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';

/** Locates marketplace metadata in an installed extension or an MCP response. */
export interface MarketplaceMetadataLocator {
  getFileMetadataPath(extensionRoot: string): string;
  getMcpMetadataKey(): string;
}

export const marketplaceMetadataLocator: MarketplaceMetadataLocator = {
  getFileMetadataPath: (extensionRoot) =>
    join(extensionRoot, '.qwen', 'marketplace.json'),
  getMcpMetadataKey: () => 'com.qwen/marketplace',
};
