/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkManagedCsiFileComposerBoundary,
  checkManagedCsiWorkerBoundary,
  checkManagedRuntimeWorkerBoundary,
  checkManagedWorkerToolsetBoundary,
  findManagedCsiFileComposerOffenders,
  findManagedCsiWorkerOffenders,
  findManagedRuntimeWorkerOffenders,
  findManagedWorkerToolsetOffenders,
} from '../check-serve-fast-path-bundle.js';
import {
  checkScriptPath,
  dynamicImport,
  makeMetafile,
  output,
  staticImport,
  writeMetafile,
} from './serve-fast-path-bundle-fixtures.js';

describe('Managed Runtime worker bundle closure check', () => {
  it('allows lightweight worker modules and dynamic imports of optional subsystems and toolset', () => {
    const metafile = makeMetafile({
      'dist/chunks/managed-runtime-attestation-worker.js': output({
        inputs: ['packages/serve/src/managed-runtime-attestation-worker.ts'],
        imports: [
          staticImport('dist/chunks/worker-core.js'),
          dynamicImport('dist/chunks/managed-runtime-toolset.js'),
          dynamicImport('dist/chunks/lazy-subsystems.js'),
        ],
      }),
      'dist/chunks/worker-core.js': output({
        inputs: [
          'packages/serve/src/managed-context-worker.ts',
          'packages/serve/src/managed-runtime-tool-executor.ts',
          'packages/serve/src/managed-runtime-route-definitions.ts',
          'packages/serve/src/managed-mcp-control.ts',
          'packages/serve/src/managed-hook-control.ts',
          'packages/serve/src/managed-mcp-lazy.ts',
          'packages/serve/src/managed-hook-lazy.ts',
          'packages/serve/src/managed-runtime-provider-lazy.ts',
        ],
      }),
      'dist/chunks/managed-runtime-toolset.js': output({
        inputs: [
          'packages/serve/src/managed-tool-set-cache.ts',
          'packages/serve/src/managed-worker-tool-config.ts',
        ],
        imports: [
          dynamicImport('dist/chunks/tool-read-file.js'),
          dynamicImport('dist/chunks/tool-shell.js'),
        ],
      }),
      'dist/chunks/tool-read-file.js': output({
        inputs: ['packages/core/src/tools/read-file.ts'],
      }),
      'dist/chunks/tool-shell.js': output({
        inputs: ['packages/core/src/tools/shell.ts'],
      }),
      'dist/chunks/lazy-subsystems.js': output({
        inputs: [
          'packages/serve/src/managed-csi-worker.ts',
          'packages/serve/src/managed-external-storage.ts',
          'packages/serve/src/managed-runtime-terminal.ts',
          'packages/serve/src/managed-extension-runtime.ts',
          'packages/serve/src/managed-mcp-runtime.ts',
          'packages/serve/src/managed-hook-runtime.ts',
          'packages/serve/src/managed-runtime-provider-worker.ts',
          'packages/core/src/config/config.ts',
          'node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js',
          'node_modules/zod/v4/core/index.js',
        ],
      }),
    });

    expect(findManagedRuntimeWorkerOffenders(metafile)).toEqual([]);
    expect(findManagedWorkerToolsetOffenders(metafile)).toEqual([]);
    expect(findManagedCsiWorkerOffenders(metafile)).toEqual([]);
  });

  it('checks the lazy CSI worker chunk for Express while ignoring dynamic tool chunks', () => {
    const metafile = makeMetafile({
      'dist/chunks/managed-runtime-attestation-worker.js': output({
        inputs: ['packages/serve/src/managed-runtime-attestation-worker.ts'],
        imports: [dynamicImport('dist/chunks/csi-worker.js')],
      }),
      'dist/chunks/csi-worker.js': output({
        inputs: ['packages/serve/src/managed-csi-worker.ts'],
        imports: [staticImport('dist/chunks/express.js')],
      }),
      'dist/chunks/express.js': output({
        inputs: ['node_modules/express/index.js'],
      }),
      'dist/chunks/tool-shell.js': output({
        inputs: ['packages/core/src/tools/shell.ts'],
        imports: [staticImport('dist/chunks/yaml.js')],
      }),
      'dist/chunks/yaml.js': output({
        inputs: ['node_modules/yaml/dist/index.js'],
      }),
    });
    expect(findManagedRuntimeWorkerOffenders(metafile)).toEqual([]);
    expect(findManagedCsiWorkerOffenders(metafile)).toEqual([
      expect.objectContaining({
        label: 'Express HTTP framework',
        matchedInput: 'node_modules/express/index.js',
      }),
    ]);
    const tempDir = mkdtempSync(join(tmpdir(), 'csi-worker-boundary-'));
    try {
      expect(
        checkManagedCsiWorkerBoundary({
          metafilePath: writeMetafile(tempDir, metafile),
        }).ok,
      ).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('catches indirect static imports of Config and optional subsystems in the worker closure', () => {
    const metafile = makeMetafile({
      'dist/chunks/managed-runtime-attestation-worker.js': output({
        inputs: ['packages/serve/src/managed-runtime-attestation-worker.ts'],
        imports: [staticImport('dist/chunks/worker-routes.js')],
      }),
      'dist/chunks/worker-routes.js': output({
        inputs: ['packages/serve/src/managed-runtime-worker-routes.ts'],
        imports: [staticImport('dist/chunks/mcp-runtime.js')],
      }),
      'dist/chunks/mcp-runtime.js': output({
        bytes: 420_000,
        inputs: [
          'packages/serve/src/managed-mcp-runtime.ts',
          'node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js',
        ],
      }),
    });

    expect(findManagedRuntimeWorkerOffenders(metafile)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Managed MCP runtime',
          matchedInput: 'packages/serve/src/managed-mcp-runtime.ts',
          importPath: [
            'dist/chunks/managed-runtime-attestation-worker.js',
            'dist/chunks/worker-routes.js',
            'dist/chunks/mcp-runtime.js',
          ],
        }),
        expect.objectContaining({
          label: 'MCP SDK',
          matchedInput:
            'node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js',
        }),
      ]),
    );
  });

  it.each([
    ['Core package barrel', 'packages/core/src/index.ts'],
    ['Core config runtime', 'packages/core/src/config/config.ts'],
    [
      'Managed Runtime lazy toolset',
      'packages/serve/src/managed-runtime-toolset.ts',
    ],
    ['Core shell tool runtime', 'packages/core/src/tools/shell.ts'],
    ['Core read-file tool runtime', 'packages/core/src/tools/read-file.ts'],
    ['Core write-file tool runtime', 'packages/core/src/tools/write-file.ts'],
    ['Core edit tool runtime', 'packages/core/src/tools/edit.ts'],
    ['Core glob tool runtime', 'packages/core/src/tools/glob.ts'],
    ['Core web-fetch tool runtime', 'packages/core/src/tools/web-fetch.ts'],
    ['Core todoWrite tool runtime', 'packages/core/src/tools/todoWrite.ts'],
    [
      'Core record-artifact tool runtime',
      'packages/core/src/tools/record-artifact.ts',
    ],
    [
      'Managed automation-gate tool runtime',
      'packages/serve/src/managed-automation-gate-tool.ts',
    ],
    [
      'Managed CSI worker runtime',
      'packages/serve/src/managed-csi-file-worker.ts',
    ],
    ['Managed CSI worker runtime', 'packages/serve/src/managed-csi-mount.ts'],
    ['Managed CSI worker runtime', 'packages/serve/src/managed-csi-worker.ts'],
    [
      'Managed external storage/publication runtime',
      'packages/serve/src/managed-external-storage.ts',
    ],
    [
      'Managed external storage/publication runtime',
      'packages/serve/src/managed-external-publication.ts',
    ],
    [
      'Managed interactive terminal runtime',
      'packages/serve/src/managed-runtime-terminal.ts',
    ],
    [
      'Managed interactive terminal runtime',
      'packages/serve/src/managed-terminal-routes.ts',
    ],
    [
      'Managed interactive terminal runtime',
      'packages/serve/src/managed-user-shell-routes.ts',
    ],
    [
      'Managed extension runtime',
      'packages/serve/src/managed-extension-runtime.ts',
    ],
    [
      'Managed extension runtime',
      'packages/serve/src/managed-extension-command-runtime.ts',
    ],
    [
      'Managed extension runtime',
      'packages/serve/src/managed-extension-context-setup.ts',
    ],
    [
      'Managed extension runtime',
      'packages/core/src/extension/managed-package.ts',
    ],
    ['Managed MCP runtime', 'packages/serve/src/managed-mcp-runtime.ts'],
    ['Managed Hook runtime', 'packages/serve/src/managed-hook-runtime.ts'],
    [
      'Managed provider worker runtime',
      'packages/serve/src/managed-runtime-provider-worker.ts',
    ],
    ['Ink TUI runtime', 'node_modules/ink/build/index.js'],
    ['React runtime', 'node_modules/react/index.js'],
    ['Express HTTP framework', 'node_modules/express/index.js'],
    ['iconv-lite encoding tables', 'node_modules/iconv-lite/lib/index.js'],
    ['mime-db media-type tables', 'node_modules/mime-db/db.json'],
    ['qs query-string parser', 'node_modules/qs/lib/index.js'],
    ['OpenAI SDK', 'node_modules/openai/index.mjs'],
    ['Google GenAI SDK', 'node_modules/@google/genai/dist/index.mjs'],
    [
      'Google auth library',
      'node_modules/google-auth-library/build/src/index.js',
    ],
    ['zod schema runtime', 'node_modules/zod/v4/core/index.js'],
    ['ajv schema validator', 'node_modules/ajv/dist/core.js'],
  ])(
    'keeps %s input %s out of the worker initial static closure',
    (label, input) => {
      const metafile = makeMetafile({
        'dist/chunks/managed-runtime-attestation-worker.js': output({
          inputs: ['packages/serve/src/managed-runtime-attestation-worker.ts'],
          imports: [staticImport('dist/chunks/offender.js')],
        }),
        'dist/chunks/offender.js': output({ inputs: [input] }),
      });

      expect(findManagedRuntimeWorkerOffenders(metafile)).toEqual([
        expect.objectContaining({ label, matchedInput: input }),
      ]);
    },
  );

  it.each([
    ['managed-tool-set-cache', 'managed-worker-tool-config'],
    ['managed-worker-tool-config', 'managed-tool-set-cache'],
  ])('checks the split toolset chunk after %s', (first, second) => {
    const metafile = makeMetafile({
      'dist/chunks/managed-runtime-toolset.js': output({
        inputs: [`packages/serve/src/${first}.ts`],
      }),
      'dist/chunks/other.js': output({
        inputs: [`packages/serve/dist/${second}.js`],
        imports: [staticImport('dist/chunks/shell.js')],
      }),
      'dist/chunks/shell.js': output({
        inputs: ['packages/core/src/tools/shell.ts'],
      }),
    });
    expect(findManagedWorkerToolsetOffenders(metafile)).toEqual([
      expect.objectContaining({
        label: 'Core shell tool runtime',
        importPath: ['dist/chunks/other.js', 'dist/chunks/shell.js'],
      }),
    ]);
  });

  it('catches Core Config, eager tool classes, or heavy SDKs leaking into the lazy toolset or CSI composer closure', () => {
    const metafile = makeMetafile({
      'dist/chunks/managed-runtime-toolset.js': output({
        inputs: ['packages/serve/src/managed-tool-set-cache.ts'],
        imports: [staticImport('dist/chunks/leaked-config.js')],
      }),
      'dist/chunks/leaked-config.js': output({
        inputs: [
          'packages/core/src/config/config.ts',
          'packages/core/src/tools/shell.ts',
          'packages/core/src/tools/todoWrite.ts',
          'packages/core/src/tools/record-artifact.ts',
          'packages/serve/src/managed-automation-gate-tool.ts',
          'node_modules/openai/index.mjs',
        ],
      }),
      'dist/chunks/managed-csi-file-composer.js': output({
        inputs: [
          'packages/serve/src/managed-csi-file-composer.ts',
          'packages/core/src/config/config.ts',
        ],
      }),
    });

    expect(findManagedWorkerToolsetOffenders(metafile)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Core config runtime',
          matchedInput: 'packages/core/src/config/config.ts',
        }),
        expect.objectContaining({
          label: 'Core shell tool runtime',
          matchedInput: 'packages/core/src/tools/shell.ts',
        }),
        expect.objectContaining({
          label: 'Core todoWrite tool runtime',
          matchedInput: 'packages/core/src/tools/todoWrite.ts',
        }),
        expect.objectContaining({
          label: 'Core record-artifact tool runtime',
          matchedInput: 'packages/core/src/tools/record-artifact.ts',
        }),
        expect.objectContaining({
          label: 'Managed automation-gate tool runtime',
          matchedInput: 'packages/serve/src/managed-automation-gate-tool.ts',
        }),
        expect.objectContaining({
          label: 'OpenAI SDK',
          matchedInput: 'node_modules/openai/index.mjs',
        }),
      ]),
    );
    expect(findManagedCsiFileComposerOffenders(metafile)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Core config runtime',
          matchedInput: 'packages/core/src/config/config.ts',
        }),
      ]),
    );
  });

  it('exits non-zero with diagnostics when the CLI script detects a worker closure regression', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'managed-worker-boundary-'));
    try {
      const metafilePath = writeMetafile(
        tempDir,
        makeMetafile({
          'dist/chunks/managed-runtime-attestation-worker.js': output({
            inputs: [
              'packages/serve/src/managed-runtime-attestation-worker.ts',
            ],
            imports: [staticImport('dist/chunks/config-chunk.js')],
          }),
          'dist/chunks/config-chunk.js': output({
            inputs: ['packages/core/src/config/config.ts'],
          }),
        }),
      );

      expect(checkManagedRuntimeWorkerBoundary({ metafilePath })).toEqual({
        ok: false,
        offenders: [
          expect.objectContaining({
            label: 'Core config runtime',
            matchedInput: 'packages/core/src/config/config.ts',
          }),
        ],
      });
      expect(checkManagedWorkerToolsetBoundary({ metafilePath })).toEqual({
        ok: true,
        offenders: [],
      });
      expect(checkManagedCsiFileComposerBoundary({ metafilePath })).toEqual({
        ok: true,
        offenders: [],
      });

      const result = spawnSync(process.execPath, [checkScriptPath], {
        cwd: tempDir,
        encoding: 'utf8',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /Managed Runtime worker static closure includes forbidden or lazy-only modules/,
      );
      expect(result.stderr).toContain('- Core config runtime');
      expect(result.stderr).toContain(
        'input: packages/core/src/config/config.ts',
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
