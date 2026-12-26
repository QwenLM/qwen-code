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
  checkMovedModules,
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
    'packages/serve/package.json': '{}',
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
  it('collects every kind of reference from serve into the CLI', () => {
    const root = makeTree({
      'packages/cli/src/config/config.ts': '',
      'packages/cli/src/utils/a.ts': '',
      'packages/cli/src/utils/b.tsx': '',
      'packages/cli/src/utils/dir/index.ts': '',
      'packages/serve/src/x.ts': [
        "import { loadCliConfig } from '../../cli/src/config/config.js';",
        "import type { A } from '../../cli/src/utils/a.js';",
        "export { B } from '../../cli/src/utils/b.js';",
        "const dir = await import('../../cli/src/utils/dir');",
        "type T = import('../../cli/src/utils/a.js').A;",
      ].join('\n'),
      'packages/serve/src/nested/x.test.ts': [
        "vi.mock('../../../cli/src/config/config.js');",
        "const actual = await vi.importActual('../../../cli/src/utils/a.js');",
        "import { cli } from '@qwen-code/cli-x/export';",
      ].join('\n'),
    });

    const { crossings, scanned, errors } = collectCrossings(root);

    expect(errors).toEqual([]);
    expect(scanned).toBe(2);
    expect(sitesOf(crossings)).toEqual({
      'packages/cli/src/config/config.ts': [
        'packages/serve/src/nested/x.test.ts:1 vi.mock',
        'packages/serve/src/x.ts:1 import',
      ],
      'packages/cli/src/utils/a.ts': [
        'packages/serve/src/nested/x.test.ts:2 vi.importActual',
        'packages/serve/src/x.ts:2 import',
        'packages/serve/src/x.ts:5 import-type',
      ],
      'packages/cli/src/utils/b.tsx': ['packages/serve/src/x.ts:3 export-from'],
      'packages/cli/src/utils/dir/index.ts': [
        'packages/serve/src/x.ts:4 dynamic-import',
      ],
      '@qwen-code/cli-x/export': [
        'packages/serve/src/nested/x.test.ts:3 import',
      ],
    });
  });

  it('ignores imports within serve, into other packages and of other packages', () => {
    const root = makeTree({
      'packages/core/src/z.ts': '',
      'packages/serve/src/y.ts': '',
      'packages/serve/src/x.ts': [
        "import { y } from './y.js';",
        "import { z } from '../../core/src/z.js';",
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
      'packages/serve/src/x.ts':
        "import { gone } from '../../cli/src/gone.js';",
    });

    expect([...collectCrossings(root).crossings.keys()]).toEqual([
      'packages/cli/src/gone.js',
    ]);
  });

  it('does not scan the install and build output of the serve package', () => {
    const root = makeTree({
      'packages/cli/src/utils/a.ts': '',
      'packages/serve/node_modules/dep/index.js':
        "import { a } from '../../../cli/src/utils/a.js';",
      'packages/serve/dist/y.js':
        "import { a } from '../../cli/src/utils/a.js';",
    });

    const { crossings, scanned, errors } = collectCrossings(root);

    expect(errors).toEqual([]);
    expect(scanned).toBe(0);
    expect(crossings.size).toBe(0);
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

  it('fails on a source file in the directory the daemon left', () => {
    const root = makeTree({
      // Imports nothing from the CLI, so nothing else here would notice it.
      'packages/cli/src/serve/routes/late.ts':
        "import { a } from '@qwen-code/serve/a.js';",
      'packages/cli/src/serve/junit.xml': '',
    });

    const { errors } = collectCrossings(root);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('packages/cli/src/serve/routes/late.ts');
    expect(errors[0]).toContain('scripts/codemod/move-serve.mjs');
  });

  it('fails when the serve package is missing', () => {
    const root = makeTree({});
    rmSync(join(root, 'packages/serve'), { recursive: true });

    expect(collectCrossings(root).errors).toEqual(['packages/serve not found']);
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

const reExport = (path) => `export * from '@qwen-code/serve/support/${path}';`;
const settingsReExport = (path) =>
  `export * from '@qwen-code/settings/${path}';`;
const noneMoved = {
  'packages/serve/src/support': 0,
  'packages/settings/src': 0,
};
const header = [
  '/**',
  ' * @license',
  ' */',
  '',
  '// Moved to the serve package (#19476).',
  '',
].join('\n');

describe('checkMovedModules', () => {
  it('does nothing until a package a module moves to exists', () => {
    const root = makeTree({
      'packages/cli/src/runtime/a.ts': '',
      'packages/cli/src/runtime/a.test.ts': "vi.mock('./a.js');",
    });

    expect(checkMovedModules(root)).toEqual({
      moved: 0,
      movedTo: noneMoved,
      notReExports: [],
      mocks: [],
    });
  });

  it('accepts an old path that holds the re-export and comments, with either line ending', () => {
    const root = makeTree({
      'packages/serve/src/support/runtime/a.ts': '',
      'packages/serve/src/support/ui/b.tsx': '',
      'packages/serve/src/support/written-in-serve.ts': '',
      'packages/settings/src/config/c.ts': '',
      'packages/settings/src/written-in-settings.ts': '',
      'packages/cli/src/runtime/a.ts': `${header}${reExport('runtime/a.js')}\n`,
      'packages/cli/src/ui/b.tsx': `${header}${reExport('ui/b.js')} // b\n`
        .split('\n')
        .join('\r\n'),
      'packages/cli/src/config/c.ts': `${header}${settingsReExport('config/c.js')}\n`,
    });

    expect(checkMovedModules(root)).toEqual({
      moved: 3,
      movedTo: {
        'packages/serve/src/support': 2,
        'packages/settings/src': 1,
      },
      notReExports: [],
      mocks: [],
    });
  });

  it('reports an old path that holds anything but the re-export', () => {
    const files = {
      a: `${header}${reExport('a.js')}\nexport const edited = 1;\n`,
      b: `${header}export const edited = 1;\n${reExport('b.js')}\n`,
      c: `${header}export * as c from '@qwen-code/serve/support/c.js';\n`,
      d: `${header}${reExport('elsewhere.js')}\n`,
      e: [
        '<<<<<<< HEAD',
        reExport('e.js'),
        '=======',
        'export const edited = 1;',
        '>>>>>>> branch',
        '',
      ].join('\n'),
    };
    const root = makeTree({
      ...Object.fromEntries(
        Object.entries(files).flatMap(([name, content]) => [
          [`packages/serve/src/support/${name}.ts`, ''],
          [`packages/cli/src/${name}.ts`, content],
        ]),
      ),
      // A settings module whose old path re-exports the serve package.
      'packages/settings/src/f.ts': '',
      'packages/cli/src/f.ts': `${header}${reExport('f.js')}\n`,
    });

    const { moved, notReExports } = checkMovedModules(root);

    expect(moved).toBe(6);
    expect(notReExports.map(({ oldPath }) => oldPath)).toEqual([
      ...Object.keys(files).map((name) => `packages/cli/src/${name}.ts`),
      'packages/cli/src/f.ts',
    ]);
    expect(notReExports[0]).toEqual({
      oldPath: 'packages/cli/src/a.ts',
      newPath: 'packages/serve/src/support/a.ts',
      reExport: reExport('a.js'),
    });
    expect(notReExports[5]).toEqual({
      oldPath: 'packages/cli/src/f.ts',
      newPath: 'packages/settings/src/f.ts',
      reExport: settingsReExport('f.js'),
    });
  });

  it('reports a vi.mock or vi.doMock of an old path in the CLI, serve, settings and the integration tests', () => {
    const root = makeTree({
      'packages/serve/src/support/runtime/a.ts': '',
      'packages/serve/src/support/runtime/dir/index.ts': '',
      'packages/settings/src/config/s.ts': '',
      'packages/cli/src/runtime/a.ts': reExport('runtime/a.js'),
      'packages/cli/src/runtime/dir/index.ts': reExport('runtime/dir/index.js'),
      'packages/cli/src/config/s.ts': settingsReExport('config/s.js'),
      'packages/cli/src/config/s.test.ts': [
        "vi.mock('./s.js');",
        "vi.mock('@qwen-code/settings/config/s.js');",
      ].join('\n'),
      'packages/settings/src/config/s.test.ts':
        "vi.mock('../../../cli/src/config/s.js');",
      'packages/cli/src/acp-integration/x.test.ts': [
        "import { a } from '../runtime/a.js';",
        "vi.mock('../runtime/a.js');",
        "vi.mock('@qwen-code/serve/support/runtime/a.js');",
        "const actual = await vi.importActual('../runtime/a.js');",
      ].join('\n'),
      'packages/cli/src/runtime/z.test.ts': "vi.doMock('./dir');",
      'packages/serve/src/support/runtime/a.test.ts': [
        "vi.mock('./a.js');",
        "vi.mock('../../../../cli/src/runtime/a');",
      ].join('\n'),
      'integration-tests/y.test.ts':
        "vi.mock('../packages/cli/src/runtime/a.js', () => ({}));",
    });

    const { mocks } = checkMovedModules(root);

    expect(
      mocks.map(({ from, line, kind, oldPath }) =>
        [`${from}:${line}`, kind, oldPath].join(' '),
      ),
    ).toEqual([
      'packages/cli/src/acp-integration/x.test.ts:2 vi.mock packages/cli/src/runtime/a.ts',
      'packages/cli/src/config/s.test.ts:1 vi.mock packages/cli/src/config/s.ts',
      'packages/cli/src/runtime/z.test.ts:1 vi.doMock packages/cli/src/runtime/dir/index.ts',
      'packages/serve/src/support/runtime/a.test.ts:2 vi.mock packages/cli/src/runtime/a.ts',
      'packages/settings/src/config/s.test.ts:1 vi.mock packages/cli/src/config/s.ts',
      'integration-tests/y.test.ts:1 vi.mock packages/cli/src/runtime/a.ts',
    ]);
    expect(mocks[0].newPath).toBe('packages/serve/src/support/runtime/a.ts');
    expect(mocks[1].newPath).toBe('packages/settings/src/config/s.ts');
  });

  it('does not see vi.mock(import(...)), which the scanner reads as a dynamic import', () => {
    const root = makeTree({
      'packages/serve/src/support/runtime/a.ts': '',
      'packages/cli/src/runtime/a.ts': reExport('runtime/a.js'),
      'packages/cli/src/runtime/b.test.ts': "vi.mock(import('./a.js'));",
    });

    expect(checkMovedModules(root).mocks).toEqual([]);
  });
});

describe('runCheck', () => {
  const tree = (modules) =>
    makeTree({
      'packages/cli/src/utils/a.ts': '',
      'packages/cli/src/utils/b.ts': '',
      'packages/serve/src/x.ts':
        "import { a } from '../../cli/src/utils/a.js';",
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
    expect(output).toContain(
      'modules moved to packages/serve/src/support whose old path exists: 0\n' +
        '  modules moved to packages/settings/src whose old path exists: 0\n',
    );
  });

  it('fails on a new module and names the importing line', () => {
    const { code, output } = run(tree([]));

    expect(code).toBe(1);
    expect(output).toContain('packages/cli/src/utils/a.ts\n');
    expect(output).toContain('packages/serve/src/x.ts:1  import');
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
      'packages/serve/src/x.ts':
        "import { a } from '../../cli/src/utils/a.js';",
      'scripts/serve-boundary-allowlist.json': '{}',
    });

    const { code, output } = run(root);

    expect(code).toBe(1);
    expect(output).toContain('error: `modules` must be an array of strings');
  });

  it('fails when the allowlist cannot be read', () => {
    const root = makeTree({ 'packages/serve/src/x.ts': '' });

    const { code, output } = run(root);

    expect(code).toBe(1);
    expect(output).toContain(
      'error: could not read scripts/serve-boundary-allowlist.json',
    );
  });

  const movedTree = (oldContent, test) =>
    makeTree({
      'packages/serve/src/support/runtime/a.ts': '',
      'packages/cli/src/runtime/a.ts': oldContent,
      'packages/cli/src/runtime/a.test.ts': test,
      'scripts/serve-boundary-allowlist.json': JSON.stringify({ modules: [] }),
    });

  it('passes when the old path of a moved module holds the re-export and no test mocks it', () => {
    const { code, output } = run(
      movedTree(
        `${header}${reExport('runtime/a.js')}\n`,
        "vi.mock('@qwen-code/serve/support/runtime/a.js');",
      ),
    );

    expect(code).toBe(0);
    expect(output).toContain(
      'modules moved to packages/serve/src/support whose old path exists: 1',
    );
  });

  it('fails on code at the old path of a moved module and names the re-export it should hold', () => {
    const { code, output } = run(
      movedTree(`${reExport('runtime/a.js')}\nexport const edited = 1;\n`, ''),
    );

    expect(code).toBe(1);
    expect(output).toContain(
      '  packages/cli/src/runtime/a.ts (moved to packages/serve/src/support/runtime/a.ts)\n' +
        `    ${reExport('runtime/a.js')}\n`,
    );
  });

  it('fails on a mock of the old path and names the new one', () => {
    const { code, output } = run(
      movedTree(reExport('runtime/a.js'), "\nvi.mock('./a.js');"),
    );

    expect(code).toBe(1);
    expect(output).toContain(
      '  packages/cli/src/runtime/a.test.ts:2  vi.mock packages/cli/src/runtime/a.ts\n' +
        '    mock packages/serve/src/support/runtime/a.ts\n',
    );
  });
});
