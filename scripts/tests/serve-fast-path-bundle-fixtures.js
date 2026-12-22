/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const checkScriptPath = fileURLToPath(
  new URL('../check-serve-fast-path-bundle.js', import.meta.url),
);

export function output({ inputs = [], imports = [], bytes = 1 } = {}) {
  return {
    bytes,
    inputs: Object.fromEntries(
      inputs.map((input) => [input, { bytesInOutput: 1 }]),
    ),
    imports,
  };
}

export function makeMetafile(outputs) {
  return {
    outputs: {
      // A healthy bundle compiles the entry module into the entry output.
      'dist/cli.js': output({ inputs: ['packages/cli/src/cli.ts'] }),
      'dist/chunks/fast-path.js': output({
        inputs: ['packages/cli/src/serve/fast-path.ts'],
      }),
      'dist/chunks/fast-path-settings.js': output({
        inputs: ['packages/cli/src/serve/fast-path-settings.ts'],
      }),
      'dist/chunks/run-qwen-serve.js': output({
        inputs: ['packages/cli/src/serve/run-qwen-serve.ts'],
      }),
      'dist/chunks/acp-agent.js': output({
        inputs: ['packages/cli/src/acp-integration/acpAgent.ts'],
      }),
      'dist/chunks/sdk-impl.js': output({
        inputs: ['packages/core/src/telemetry/sdk-impl.ts'],
      }),
      'dist/chunks/managed-runtime-attestation-worker.js': output({
        inputs: [
          'packages/cli/src/serve/managed-runtime-attestation-worker.ts',
        ],
      }),
      'dist/chunks/managed-runtime-toolset.js': output({
        inputs: ['packages/cli/src/serve/managed-tool-set-cache.ts'],
      }),
      'dist/chunks/managed-csi-file-composer.js': output({
        inputs: ['packages/cli/src/serve/managed-csi-file-composer.ts'],
      }),
      ...outputs,
    },
  };
}

export function writeMetafile(tempDir, metafile) {
  mkdirSync(join(tempDir, 'dist'));
  const metafilePath = join(tempDir, 'dist', 'esbuild.json');
  writeFileSync(metafilePath, JSON.stringify(metafile));
  return metafilePath;
}

export function staticImport(path) {
  return { path, kind: 'import-statement' };
}

export function dynamicImport(path) {
  return { path, kind: 'dynamic-import' };
}
