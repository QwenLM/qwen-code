/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { ESLint } from 'eslint';
import { expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');

it('declares no dependency but the ACP SDK as a peer', () => {
  const manifest = JSON.parse(
    readFileSync(join(root, 'packages/acp-protocol/package.json'), 'utf8'),
  );
  expect(manifest.dependencies ?? {}).toEqual({});
  expect(manifest.optionalDependencies ?? {}).toEqual({});
  expect(
    Object.keys(manifest.peerDependencies ?? {}).filter(
      (name) => name !== '@agentclientprotocol/sdk',
    ),
  ).toEqual([]);
});

const eslint = new ESLint({
  cwd: root,
  ruleFilter: ({ ruleId }) =>
    ruleId === '@typescript-eslint/no-restricted-imports' ||
    ruleId === 'no-restricted-syntax',
});

it.each([
  ["import type { A } from '@qwen-code/qwen-code-core';", 1],
  ["import { a } from '@qwen-code/acp-bridge/status';", 1],
  ["export { a } from '@qwen-code/settings/a.js';", 1],
  ["import { join } from 'node:path';", 1],
  ["import { join } from 'path';", 1],
  ["import { z } from 'zod';", 1],
  ["import { RequestError } from '@agentclientprotocol/sdk';", 1],
  ["export type A = import('@qwen-code/qwen-code-core').Config;", 1],
  ["export const a = import('@qwen-code/qwen-code-core');", 1],
  ["import type { ContentBlock } from '@agentclientprotocol/sdk';", 0],
  ["import { a } from './methods.js';", 0],
  ["import type { A } from '../methods.js';", 0],
])('checks what the package sources import: %s', async (code, count) => {
  const [result] = await eslint.lintText(`${code}\n`, {
    filePath: join(root, 'packages/acp-protocol/src/child/boundary-probe.ts'),
  });
  expect(result.messages).toHaveLength(count);
});

// Without its tsconfig entry the bridge would bundle packages/acp-protocol/dist
// next to the source copy its other importers load.
it('is bundled from source behind the bridge', () => {
  const result = buildSync({
    absWorkingDir: root,
    entryPoints: ['packages/acp-bridge/src/status.ts'],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
  });
  const inputs = Object.keys(result.metafile.inputs)
    .map((input) => input.replace(/\\/g, '/'))
    .filter((input) => input.includes('packages/acp-protocol/'));
  expect(inputs).toContain('packages/acp-protocol/src/child/methods.ts');
  expect(inputs.filter((input) => input.includes('/dist/'))).toEqual([]);
});
