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
  checkEntryBootstrapBoundary,
  findEntryBootstrapOffenders,
} from '../check-serve-fast-path-bundle.js';
import {
  checkScriptPath,
  dynamicImport,
  makeMetafile,
  output,
  staticImport,
  writeMetafile,
} from './serve-fast-path-bundle-fixtures.js';

describe('CLI bootstrap entry closure check', () => {
  it('allows leaf core modules and dynamic imports out of the entry', () => {
    const metafile = makeMetafile({
      'dist/cli.js': output({
        inputs: ['packages/cli/src/cli.ts'],
        imports: [
          staticImport('dist/chunks/top-level-options.js'),
          dynamicImport('dist/chunks/llm.js'),
          dynamicImport('dist/chunks/core-barrel.js'),
        ],
      }),
      'dist/chunks/top-level-options.js': output({
        inputs: [
          'packages/cli/src/config/top-level-options.ts',
          'packages/core/src/config/approval-mode.ts',
          'packages/core/src/utils/auth-type.ts',
          'packages/core/src/utils/errors.ts',
        ],
      }),
      'dist/chunks/llm.js': output({
        inputs: [
          'packages/cli/src/llm.tsx',
          'node_modules/yargs/build/index.cjs',
          'node_modules/ink/build/index.js',
        ],
      }),
      'dist/chunks/core-barrel.js': output({
        inputs: [
          'packages/core/src/index.ts',
          'packages/core/src/config/config.ts',
        ],
      }),
    });

    expect(findEntryBootstrapOffenders(metafile)).toEqual([]);
  });

  it('catches indirect core barrel imports reached through a shared chunk', () => {
    const metafile = makeMetafile({
      'dist/cli.js': output({
        inputs: ['packages/cli/src/cli.ts'],
        imports: [staticImport('dist/chunks/top-level-options.js')],
      }),
      'dist/chunks/top-level-options.js': output({
        inputs: ['packages/cli/src/config/top-level-options.ts'],
        imports: [staticImport('dist/chunks/core-barrel.js')],
      }),
      'dist/chunks/core-barrel.js': output({
        bytes: 518_869,
        inputs: ['packages/core/src/index.ts'],
      }),
    });

    expect(findEntryBootstrapOffenders(metafile)).toEqual([
      expect.objectContaining({
        label: 'Core package barrel',
        matchedInput: 'packages/core/src/index.ts',
        outputPath: 'dist/chunks/core-barrel.js',
        bytes: 518_869,
        importPath: [
          'dist/cli.js',
          'dist/chunks/top-level-options.js',
          'dist/chunks/core-barrel.js',
        ],
      }),
    ]);
  });

  it('catches built core barrel, core config, and forbidden packages in the entry closure', () => {
    const metafile = makeMetafile({
      'dist/cli.js': output({
        inputs: [
          'packages/cli/src/cli.ts',
          'packages/core/dist/index.js',
          'packages/core/src/config/config.ts',
          'node_modules/yargs/build/index.cjs',
        ],
      }),
    });

    expect(findEntryBootstrapOffenders(metafile)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Core package barrel',
          matchedInput: 'packages/core/dist/index.js',
        }),
        expect.objectContaining({
          label: 'Core config runtime',
          matchedInput: 'packages/core/src/config/config.ts',
        }),
        expect.objectContaining({
          label: 'yargs CLI parser',
          matchedInput: 'node_modules/yargs/build/index.cjs',
        }),
      ]),
    );
  });

  // Every suffix of the entry list needs a case here or in the two closure
  // cases above: dropping or renaming one must turn a case red, else a stale
  // suffix matches nothing and the guard passes a closure it no longer checks.
  it.each([
    ['Core package barrel', 'packages/core/index.ts'],
    ['Core package barrel', 'packages/core/dist/src/index.js'],
    ['Core config runtime', 'packages/core/dist/src/config/config.js'],
    ['Gemini runtime', 'packages/cli/src/llm.tsx'],
    ['Gemini runtime', 'packages/cli/dist/src/llm.js'],
    ['ACP agent runtime', 'packages/cli/src/acp-integration/acpAgent.ts'],
    ['ACP agent runtime', 'packages/cli/dist/src/acp-integration/acpAgent.js'],
    ['ACP startup profiler', 'packages/cli/src/utils/acp-startup-profiler.ts'],
    [
      'ACP startup profiler',
      'packages/cli/dist/src/utils/acp-startup-profiler.js',
    ],
    ['Ink TUI runtime', 'node_modules/ink/build/index.js'],
    ['React runtime', 'node_modules/react/index.js'],
  ])('keeps %s input %s out of the entry bootstrap closure', (label, input) => {
    const metafile = makeMetafile({
      'dist/cli.js': output({
        inputs: ['packages/cli/src/cli.ts'],
        imports: [staticImport('dist/chunks/late-runtime.js')],
      }),
      'dist/chunks/late-runtime.js': output({ inputs: [input] }),
    });

    expect(findEntryBootstrapOffenders(metafile)).toEqual([
      expect.objectContaining({ label, matchedInput: input }),
    ]);
  });

  it('throws when dist/cli.js is missing from the metafile', () => {
    const metafile = makeMetafile({});
    delete metafile.outputs['dist/cli.js'];

    expect(() => findEntryBootstrapOffenders(metafile)).toThrow(
      /Missing dist\/cli\.js in the esbuild metafile/,
    );
  });

  it('reads a metafile path and exits non-zero with diagnostics for entry offenders', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'entry-bootstrap-boundary-'));
    try {
      const metafilePath = writeMetafile(
        tempDir,
        makeMetafile({
          'dist/cli.js': output({
            inputs: ['packages/cli/src/cli.ts'],
            imports: [staticImport('dist/chunks/core-barrel.js')],
          }),
          'dist/chunks/core-barrel.js': output({
            inputs: ['packages/core/src/index.ts'],
          }),
        }),
      );

      expect(checkEntryBootstrapBoundary({ metafilePath })).toEqual({
        ok: false,
        offenders: [
          expect.objectContaining({
            label: 'Core package barrel',
            matchedInput: 'packages/core/src/index.ts',
          }),
        ],
      });

      const result = spawnSync(process.execPath, [checkScriptPath], {
        cwd: tempDir,
        encoding: 'utf8',
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /CLI bootstrap entry static closure includes forbidden runtime modules/,
      );
      expect(result.stderr).toContain('- Core package barrel');
      expect(result.stderr).toContain('input: packages/core/src/index.ts');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
