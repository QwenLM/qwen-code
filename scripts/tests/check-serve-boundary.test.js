/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  collectCrossings,
  compareWithAllowlist,
  runCheck,
} from '../check-serve-boundary.mjs';

const temporaryDirectories = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeTree(files) {
  const root = mkdtempSync(join(tmpdir(), 'serve-boundary-'));
  temporaryDirectories.push(root);
  const all = {
    'packages/cli/package.json': JSON.stringify({ name: '@qwen-code/cli-x' }),
    ...files,
  };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

const sitesOf = (crossings) =>
  Object.fromEntries(
    [...crossings].map(([module, sites]) => [
      module,
      sites.map(({ from, line, kind }) => `${from}:${line} ${kind}`),
    ]),
  );

describe('collectCrossings', () => {
  it('collects every kind of reference from serve into the rest of the CLI', () => {
    const root = makeTree({
      'packages/cli/src/config/config.ts': '',
      'packages/cli/src/utils/a.ts': '',
      'packages/cli/src/utils/b.tsx': '',
      'packages/cli/src/utils/dir/index.ts': '',
      'packages/cli/src/serve/x.ts': [
        "import { loadCliConfig } from '../config/config.js';",
        "import type { A } from '../utils/a.js';",
        "export { B } from '../utils/b.js';",
        "const dir = await import('../utils/dir');",
        "type T = import('../utils/a.js').A;",
      ].join('\n'),
      'packages/cli/src/serve/nested/x.test.ts': [
        "vi.mock('../../config/config.js');",
        "const actual = await vi.importActual('../../utils/a.js');",
        "import { cli } from '@qwen-code/cli-x/export';",
      ].join('\n'),
    });

    const { crossings, scanned, errors } = collectCrossings(root);

    expect(errors).toEqual([]);
    expect(scanned).toBe(2);
    expect(sitesOf(crossings)).toEqual({
      'packages/cli/src/config/config.ts': [
        'packages/cli/src/serve/nested/x.test.ts:1 vi.mock',
        'packages/cli/src/serve/x.ts:1 import',
      ],
      'packages/cli/src/utils/a.ts': [
        'packages/cli/src/serve/nested/x.test.ts:2 vi.importActual',
        'packages/cli/src/serve/x.ts:2 import',
        'packages/cli/src/serve/x.ts:5 import-type',
      ],
      'packages/cli/src/utils/b.tsx': [
        'packages/cli/src/serve/x.ts:3 export-from',
      ],
      'packages/cli/src/utils/dir/index.ts': [
        'packages/cli/src/serve/x.ts:4 dynamic-import',
      ],
      '@qwen-code/cli-x/export': [
        'packages/cli/src/serve/nested/x.test.ts:3 import',
      ],
    });
  });

  it('ignores imports within serve, into other packages and of other packages', () => {
    const root = makeTree({
      'packages/core/src/z.ts': '',
      'packages/cli/src/serve/y.ts': '',
      'packages/cli/src/serve/x.ts': [
        "import { y } from './y.js';",
        "import { z } from '../../../core/src/z.js';",
        "import { Config } from '@qwen-code/qwen-code-core';",
        "import yargs from 'yargs';",
      ].join('\n'),
    });

    const { crossings, errors } = collectCrossings(root);

    expect(errors).toEqual([]);
    expect(crossings.size).toBe(0);
  });

  it('keeps a specifier that resolves to no file, as written', () => {
    const root = makeTree({
      'packages/cli/src/serve/x.ts': "import { gone } from '../gone.js';",
    });

    expect([...collectCrossings(root).crossings.keys()]).toEqual([
      'packages/cli/src/gone.js',
    ]);
  });

  it('scans packages/serve once it exists, where any import of the CLI crosses', () => {
    const root = makeTree({
      'packages/cli/src/serve/x.ts': '',
      'packages/cli/src/utils/a.ts': '',
      'packages/serve/src/y.ts': [
        "import { a } from '../../cli/src/utils/a.js';",
        "import { x } from '../../cli/src/serve/x.js';",
      ].join('\n'),
      'packages/serve/node_modules/dep/index.js':
        "import { a } from '../../../cli/src/utils/a.js';",
      'packages/serve/dist/y.js':
        "import { a } from '../../cli/src/utils/a.js';",
    });

    const { crossings, errors } = collectCrossings(root);

    expect(errors).toEqual([]);
    expect(sitesOf(crossings)).toEqual({
      'packages/cli/src/utils/a.ts': ['packages/serve/src/y.ts:1 import'],
      'packages/cli/src/serve/x.ts': ['packages/serve/src/y.ts:2 import'],
    });
  });

  it('fails on a build directory inside the scanned sources', () => {
    const root = makeTree({
      'packages/cli/src/serve/dist/x.js': '',
      'packages/serve/src/dist/y.js': '',
    });

    expect(collectCrossings(root).errors).toEqual([
      `skippable directory inside the scanned tree: ${join(root, 'packages/cli/src/serve/dist')}`,
      `skippable directory inside the scanned tree: ${join(root, 'packages/serve/src/dist')}`,
    ]);
  });

  it('fails when the serve directory is missing', () => {
    const root = makeTree({});

    expect(collectCrossings(root).errors).toEqual([
      'packages/cli/src/serve not found',
    ]);
  });
});

describe('compareWithAllowlist', () => {
  const crossings = new Map([
    ['packages/cli/src/a.ts', [{ from: 'f', line: 1, kind: 'import' }]],
    ['packages/cli/src/b.ts', [{ from: 'g', line: 2, kind: 'vi.mock' }]],
  ]);

  it('passes when the list names exactly the modules serve imports', () => {
    expect(
      compareWithAllowlist(crossings, [
        'packages/cli/src/a.ts',
        'packages/cli/src/b.ts',
      ]),
    ).toEqual({ added: [], stale: [], errors: [] });
  });

  it('reports a module serve imports that is not on the list, with its sites', () => {
    expect(
      compareWithAllowlist(crossings, ['packages/cli/src/a.ts']).added,
    ).toEqual([
      {
        module: 'packages/cli/src/b.ts',
        sites: [{ from: 'g', line: 2, kind: 'vi.mock' }],
      },
    ]);
  });

  it('reports a module on the list that serve no longer imports', () => {
    expect(
      compareWithAllowlist(crossings, [
        'packages/cli/src/a.ts',
        'packages/cli/src/b.ts',
        'packages/cli/src/c.ts',
      ]).stale,
    ).toEqual(['packages/cli/src/c.ts']);
  });

  it('rejects a list that is unsorted, repeats an entry or is not a string array', () => {
    expect(
      compareWithAllowlist(crossings, [
        'packages/cli/src/b.ts',
        'packages/cli/src/a.ts',
      ]).errors,
    ).toHaveLength(1);
    expect(
      compareWithAllowlist(crossings, [
        'packages/cli/src/a.ts',
        'packages/cli/src/a.ts',
        'packages/cli/src/b.ts',
      ]).errors,
    ).toHaveLength(1);
    expect(compareWithAllowlist(crossings, undefined).errors).toEqual([
      '`modules` must be an array of strings',
    ]);
  });
});

describe('runCheck', () => {
  const tree = (modules) =>
    makeTree({
      'packages/cli/src/utils/a.ts': '',
      'packages/cli/src/utils/b.ts': '',
      'packages/cli/src/serve/x.ts': "import { a } from '../utils/a.js';",
      'scripts/serve-boundary-allowlist.json': JSON.stringify({ modules }),
    });
  const run = (root) => {
    let output = '';
    const code = runCheck(root, (text) => {
      output += text;
    });
    return { code, output };
  };

  it('passes when the allowlist matches', () => {
    const { code, output } = run(tree(['packages/cli/src/utils/a.ts']));

    expect(code).toBe(0);
    expect(output).toContain(
      'scanned 1 files; serve imports 1 modules of the CLI package; the allowlist has 1',
    );
  });

  it('fails on a new module and names the importing line', () => {
    const { code, output } = run(tree([]));

    expect(code).toBe(1);
    expect(output).toContain('packages/cli/src/utils/a.ts\n');
    expect(output).toContain('packages/cli/src/serve/x.ts:1  import');
  });

  it('fails on a stale entry and says to delete it', () => {
    const { code, output } = run(
      tree(['packages/cli/src/utils/a.ts', 'packages/cli/src/utils/b.ts']),
    );

    expect(code).toBe(1);
    expect(output).toContain('Serve no longer imports these modules');
    expect(output).toContain('  packages/cli/src/utils/b.ts\n');
  });

  it('fails when the allowlist has no module list', () => {
    const root = makeTree({
      'packages/cli/src/utils/a.ts': '',
      'packages/cli/src/serve/x.ts': "import { a } from '../utils/a.js';",
      'scripts/serve-boundary-allowlist.json': '{}',
    });

    const { code, output } = run(root);

    expect(code).toBe(1);
    expect(output).toContain('error: `modules` must be an array of strings');
  });

  it('fails when the allowlist cannot be read', () => {
    const root = makeTree({ 'packages/cli/src/serve/x.ts': '' });

    const { code, output } = run(root);

    expect(code).toBe(1);
    expect(output).toContain(
      'error: could not read scripts/serve-boundary-allowlist.json',
    );
  });
});
