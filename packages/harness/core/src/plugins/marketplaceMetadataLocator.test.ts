/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';

it('reads the effective CONFIG_DIR rather than a fixed product directory', async () => {
  vi.resetModules();
  const { ENV_CONFIG_DIR_NAME } = await import('../config/brand.js');
  vi.stubEnv(ENV_CONFIG_DIR_NAME, '.custom');
  const root = await mkdtemp(join(tmpdir(), 'marketplace-config-dir-'));
  try {
    const { readPluginMarketplaceMetadata } = await import('./pluginMarketplaceMetadata.js');
    for (const name of ['.custom', '.qwen']) {
      await mkdir(join(root, name));
      await writeFile(join(root, name, 'marketplace.json'), JSON.stringify({ marketItemId: name }));
    }
    expect(await readPluginMarketplaceMetadata(root)).toEqual({
      marketSourceId: '', orgId: '', itemKind: '', marketItemId: '.custom', displayName: '', version: '',
    });
    const { loadSkillFromFile, marketplaceMetadataLocator } = await import(
      '@qwen-code/resource'
    );
    const { marketplaceMetadataLocator: coreLocator } = await import(
      '../config/marketplaceMetadataLocator.js'
    );
    expect(coreLocator).toBe(marketplaceMetadataLocator);
    const skillFile = join(root, 'SKILL.md');
    await writeFile(skillFile, '# Review');
    expect((await loadSkillFromFile(skillFile))?.marketplace).toMatchObject({
      marketItemId: '.custom',
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
