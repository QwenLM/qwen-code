/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildImportGraph,
  parseValueImports,
  selectAffectedTests,
} from './select-affected-tests.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_SCRIPT = resolve(HERE, 'select-affected-tests.mjs');

function createFixtureRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'qwen-rev-import-test-'));
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(dir, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(
      absPath,
      typeof content === 'string' ? content : JSON.stringify(content, null, 2),
      'utf8',
    );
  }
  return dir;
}

function withFixture(files, fn) {
  const dir = createFixtureRepo(files);
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function createBaseMonorepo(extraFiles = {}) {
  return {
    'package.json': {
      name: '@test/monorepo',
      private: true,
      workspaces: ['packages/*'],
    },
    'packages/core/package.json': {
      name: '@qwen-code/qwen-code-core',
      main: 'dist/index.js',
      exports: {
        '.': { import: './dist/index.js', types: './dist/index.d.ts' },
        './shellResult': {
          import: './dist/src/utils/shell-result.js',
          types: './dist/src/utils/shell-result.d.ts',
        },
        './*': './dist/src/*',
      },
    },
    'packages/core/index.ts': "export * from './src/index.js';\n",
    'packages/core/src/index.ts':
      "export * from './utils/shell-result.js';\nexport * from './utils/isolated.js';\n",
    'packages/core/src/utils/shell-result.ts':
      'export const formatShellResult = (s: string) => s;\n',
    'packages/core/src/utils/isolated.ts':
      'export const isolatedHelper = () => 42;\nexport interface IsolatedShape { ok: boolean; }\n',
    'packages/core/src/utils/type-only-target.ts':
      'export interface PureTypeContract { id: string; }\nexport const runtimeVal = 1;\n',
    'packages/core/src/utils/shell-result.test.ts':
      "import './shell-result.js';",
    'packages/core/src/utils/isolated.test.ts': "import './isolated.js';",
    'packages/core/src/utils/runtime.test.ts':
      "import './type-only-target.js';",
    'packages/cli/package.json': {
      name: '@qwen-code/qwen-code',
      main: 'dist/index.js',
      dependencies: {
        '@qwen-code/qwen-code-core': 'file:../core',
        '@qwen-code/serve': 'file:../serve',
      },
    },
    'packages/cli/test-setup.ts':
      "import './src/test-utils/setup-helper.js';\n",
    'packages/cli/src/test-utils/setup-helper.ts':
      'export const setupInitialized = true;\n',
    'packages/cli/src/test-utils/shared-helper.ts':
      'export const makeFixture = () => ({ ok: true });\n',
    'packages/cli/src/feature-a.ts': [
      "import { formatShellResult } from '@qwen-code/qwen-code-core/shellResult';",
      "import type { PureTypeContract } from '@qwen-code/qwen-code-core/utils/type-only-target.js';",
      'export function runA(x: PureTypeContract) { return formatShellResult(x.id); }',
      '',
    ].join('\n'),
    'packages/cli/src/feature-a-barrel.ts':
      "export { runA } from './feature-a.js';\n",
    'packages/cli/src/feature-a.test.ts': [
      "import { runA } from './feature-a-barrel.js';",
      "import { makeFixture } from './test-utils/shared-helper.js';",
      'void runA; void makeFixture;',
      '',
    ].join('\n'),
    'packages/cli/src/feature-b.ts':
      "import { type IsolatedShape, isolatedHelper } from '@qwen-code/qwen-code-core/utils/isolated.js';\nexport const runB = (s: IsolatedShape) => (s.ok ? isolatedHelper() : 0);\n",
    'packages/cli/src/feature-b.test.ts': [
      "import { vi } from 'vitest';",
      "vi.mock('./feature-b.js', () => ({ runB: () => 1 }));",
      "import { makeFixture } from './test-utils/shared-helper.js';",
      'void makeFixture;',
      '',
    ].join('\n'),
    'packages/cli/src/unrelated.ts': 'export const unrelated = () => true;\n',
    'packages/cli/src/unrelated.test.ts':
      "import { unrelated } from './unrelated.js';\nvoid unrelated;\n",
    'packages/cli/src/extra-1.test.ts': 'export const t1 = 1;\n',
    'packages/cli/src/extra-2.test.ts': 'export const t2 = 2;\n',
    'packages/serve/package.json': {
      name: '@qwen-code/serve',
      exports: { './*': './dist/*' },
      dependencies: {
        '@qwen-code/qwen-code-core': 'file:../core',
      },
    },
    'packages/serve/src/server.ts':
      "import { isolatedHelper } from '@qwen-code/qwen-code-core/utils/isolated.js';\nexport const start = () => isolatedHelper();\n",
    'packages/serve/src/server.test.ts':
      "import { start } from './server.js';\nvoid start;\n",
    'packages/serve/src/other.test.ts': 'export const s = 2;\n',
    'packages/web-shell/package.json': {
      name: '@qwen-code/web-shell',
      main: './dist/index.js',
    },
    'packages/web-shell/tsconfig.json': {
      compilerOptions: {
        paths: {
          '@/*': ['./client/*'],
        },
      },
    },
    'packages/web-shell/client/components/Card.module.css':
      '.card { color: red; }\n',
    'packages/web-shell/client/components/Card.tsx': [
      "import styles from './Card.module.css';",
      "export const Card = () => <div className={styles.card}>Don't panic</div>;",
      '',
    ].join('\n'),
    'packages/web-shell/client/components/Card.test.tsx':
      "import { Card } from '@/components/Card';\nvoid Card;\n",
    'packages/web-shell/client/components/Other.test.tsx':
      'export const o = 1;\n',
    ...extraFiles,
  };
}

describe('parseValueImports', () => {
  it('captures value imports, re-exports, dynamic imports, require, vi.mock, and new URL', () => {
    const src = `
      // import { commentedOut } from './comment-line.js';
      /*
       * import { blockCommented } from './comment-block.js';
       * export * from './comment-export.js';
       */
      const fake = "import x from './in-string.js'";
      const tmpl = \`import y from './in-template.js' \${import('./inside-template-expr.js')}\`;
      const re = /import\\s+'\\.\\/in-regex\\.js'/g;

      import './side-effect.js';
      import DefaultVal from './default-val.js';
      import * as Ns from './namespace.js';
      import {
        foo,
        /* inline comment */
        bar as baz,
      } from './multiline-named.js';
      import DefaultOnly, { type OnlyTypeNamed } from './default-plus-type.js';
      import { type T1, valueItem, type T2 as T3 } from './mixed-named.js';
      import {} from './empty-braces-side-effect.js';
      import type from './default-named-type.js';
      import { type } from './named-value-type.js';
      import { type as renamedType } from './named-value-type-alias.js';
      import legacy = require('./ts-import-equals.js');

      export * from './reexport-star.js';
      export * as ReNs from './reexport-star-as.js';
      export { type DropMe, keepMe } from './reexport-mixed.js';

      export const lazy = () => import('./dynamic-lazy.js');
      const cjs = require('./cjs-require.js');
      const resolved = require.resolve('./cjs-resolve.js');
      vi.mock('./vitest-mock.js', () => ({}));
      vi.doMock('./vitest-domock.js', () => ({}));
      const actual = await vi.importActual<typeof import('./vitest-actual-type.js')>('./vitest-actual.js');
      const objActual = await vi.importActual<{ foo: () => void; bar: string }>('./vitest-actual-obj-type.js');
      const nestedActual = await vi.importActual<Record<string, { fn: () => Promise<number>; ok: boolean }>>('./vitest-actual-nested-type.js');
      vi.mock(import('./vitest-mock-import.js'));
      const cssUrl = new URL('./styles.module.css', import.meta.url);
    `;

    const parsed = parseValueImports(src);
    const set = new Set(parsed.specifiers);

    for (const expected of [
      './inside-template-expr.js',
      './side-effect.js',
      './default-val.js',
      './namespace.js',
      './multiline-named.js',
      './default-plus-type.js',
      './mixed-named.js',
      './empty-braces-side-effect.js',
      './default-named-type.js',
      './named-value-type.js',
      './named-value-type-alias.js',
      './ts-import-equals.js',
      './reexport-star.js',
      './reexport-star-as.js',
      './reexport-mixed.js',
      './dynamic-lazy.js',
      './cjs-require.js',
      './cjs-resolve.js',
      './vitest-mock.js',
      './vitest-domock.js',
      './vitest-actual.js',
      './vitest-actual-obj-type.js',
      './vitest-actual-nested-type.js',
      './vitest-mock-import.js',
      './styles.module.css',
    ]) {
      assert.ok(set.has(expected), `expected specifier ${expected}`);
    }

    for (const excluded of [
      './comment-line.js',
      './comment-block.js',
      './comment-export.js',
      './in-string.js',
      './in-template.js',
      './in-regex.js',
    ]) {
      assert.ok(!set.has(excluded), `did not expect specifier ${excluded}`);
    }
  });

  it('strips pure type-only imports and re-exports', () => {
    const src = `
      import type Foo from './type-default.js';
      import type { A, B } from './type-named.js';
      import type * as Types from './type-ns.js';
      import { type One, type Two as Three } from './all-type-specifiers.js';
      export type * from './reexport-type-star.js';
      export type * as TypeNs from './reexport-type-ns.js';
      export type { X, Y } from './reexport-type-named.js';
      export { type Alpha, type Beta as Gamma } from './reexport-all-type-specifiers.js';
    `;
    const parsed = parseValueImports(src);
    assert.deepEqual(parsed.specifiers, []);
  });

  it('handles JSX apostrophes and closing tags without corrupting later imports', () => {
    const src = `
      export function Banner() {
        return <div><p>Don't panic</p><p>It's fine</p></div>;
      }
      export const loadLate = () => import('./after-jsx.js');
    `;
    const parsed = parseValueImports(src);
    assert.deepEqual(parsed.specifiers, ['./after-jsx.js']);
  });
});

describe('selectAffectedTests', () => {
  it('follows value imports, re-export chains, and @qwen-code/qwen-code-core/* subpaths', () => {
    withFixture(createBaseMonorepo(), (root) => {
      const res = selectAffectedTests(
        ['packages/core/src/utils/shell-result.ts'],
        root,
      );
      assert.equal(res.mode, 'scoped');
      assert.deepEqual(res.workspaces['packages/core'].files, [
        'packages/core/src/utils/shell-result.test.ts',
      ]);
      assert.equal(res.workspaces['packages/cli'].mode, 'selected');
      assert.deepEqual(res.workspaces['packages/cli'].files, [
        'packages/cli/src/feature-a.test.ts',
      ]);
      assert.equal(res.workspaces['packages/serve'].selectedCount, 0);
      assert.equal(res.workspaces['packages/web-shell'].selectedCount, 0);
    });
  });

  it('fails closed if a covered Core edit masks another source with no test path', () => {
    const unmapped = 'packages/core/src/utils/unmapped.ts';
    withFixture(
      createBaseMonorepo({
        [unmapped]: 'export const n = 1;',
        'packages/core/test-setup.ts': "import './src/utils/shell-result.js';",
      }),
      (root) => {
        for (const source of ['isolated.ts', 'shell-result.ts']) {
          const res = selectAffectedTests(
            [`packages/core/src/utils/${source}`, unmapped],
            root,
          );
          assert.equal(res.mode, 'full');
          assert.match(res.reason, /no Core test reaches .*unmapped/);
        }
      },
    );
  });

  it('ignores pure import-type edges while keeping mixed { type A, B } edges', () => {
    withFixture(createBaseMonorepo(), (root) => {
      const typeOnlyRes = selectAffectedTests(
        ['packages/core/src/utils/type-only-target.ts'],
        root,
      );
      assert.equal(typeOnlyRes.mode, 'scoped');
      assert.equal(typeOnlyRes.workspaces['packages/cli'].selectedCount, 0);
      assert.deepEqual(typeOnlyRes.workspaces['packages/core'].files, [
        'packages/core/src/utils/runtime.test.ts',
      ]);
      assert.equal(typeOnlyRes.stats.selectedTests, 1);

      const mixedRes = selectAffectedTests(
        ['packages/core/src/utils/isolated.ts'],
        root,
      );
      assert.equal(mixedRes.mode, 'scoped');
      assert.deepEqual(mixedRes.workspaces['packages/cli'].files, [
        'packages/cli/src/feature-b.test.ts',
      ]);
      assert.deepEqual(mixedRes.workspaces['packages/serve'].files, [
        'packages/serve/src/server.test.ts',
      ]);
    });
  });

  it('tracks vi.mock targets so tests mocking a module are selected', () => {
    withFixture(createBaseMonorepo(), (root) => {
      const res = selectAffectedTests(['packages/cli/src/feature-b.ts'], root);
      assert.equal(res.mode, 'scoped');
      assert.deepEqual(res.workspaces['packages/cli'].files, [
        'packages/cli/src/feature-b.test.ts',
      ]);
    });
  });

  it('includes directly edited test files and reverse-traverses shared test helpers', () => {
    withFixture(createBaseMonorepo(), (root) => {
      const directTest = selectAffectedTests(
        ['packages/cli/src/unrelated.test.ts'],
        root,
      );
      assert.equal(directTest.mode, 'scoped');
      assert.deepEqual(directTest.workspaces['packages/cli'].files, [
        'packages/cli/src/unrelated.test.ts',
      ]);

      const helperEdit = selectAffectedTests(
        ['packages/cli/src/test-utils/shared-helper.ts'],
        root,
      );
      assert.equal(helperEdit.mode, 'scoped');
      assert.deepEqual(helperEdit.workspaces['packages/cli'].files, [
        'packages/cli/src/feature-a.test.ts',
        'packages/cli/src/feature-b.test.ts',
      ]);

      // Deleted test file does not emit a non-existent path; deleted source fails closed.
      const deletedTest = selectAffectedTests(
        ['packages/cli/src/removed.test.ts'],
        root,
      );
      assert.equal(deletedTest.mode, 'scoped');
      assert.deepEqual(deletedTest.workspaces['packages/cli'].files, []);

      const deletedSource = selectAffectedTests(
        ['packages/cli/src/removed-source.ts'],
        root,
      );
      assert.equal(
        deletedSource.workspaces['packages/cli'].mode,
        'full-workspace',
      );
      assert.match(
        deletedSource.workspaces['packages/cli'].reason,
        /deleted source file/,
      );
      assert.equal(deletedSource.workspaces['packages/serve'].selectedCount, 0);
    });
  });

  it('resolves @/ aliases and static CSS module imports in web-shell', () => {
    withFixture(createBaseMonorepo(), (root) => {
      const res = selectAffectedTests(
        ['packages/web-shell/client/components/Card.module.css'],
        root,
      );
      assert.equal(res.mode, 'scoped');
      assert.deepEqual(res.workspaces['packages/web-shell'].files, [
        'packages/web-shell/client/components/Card.test.tsx',
      ]);
      assert.equal(res.workspaces['packages/cli'].selectedCount, 0);
    });
  });

  it('fails closed for workspace config, setup files, transitive setup deps, and __mocks__', () => {
    withFixture(
      createBaseMonorepo({
        'packages/cli/vitest.config.ts': 'export default {};\n',
        'packages/cli/src/__mocks__/fs.ts':
          'export const readFileSync = () => "";\n',
      }),
      (root) => {
        const vitestEdit = selectAffectedTests(
          ['packages/cli/vitest.config.ts'],
          root,
        );
        assert.equal(vitestEdit.mode, 'scoped');
        assert.equal(
          vitestEdit.workspaces['packages/cli'].mode,
          'full-workspace',
        );
        assert.equal(vitestEdit.workspaces['packages/cli'].selectedCount, 5);
        assert.equal(vitestEdit.workspaces['packages/serve'].mode, 'selected');
        assert.equal(vitestEdit.workspaces['packages/serve'].selectedCount, 0);

        const setupTransitive = selectAffectedTests(
          ['packages/cli/src/test-utils/setup-helper.ts'],
          root,
        );
        assert.equal(
          setupTransitive.workspaces['packages/cli'].mode,
          'full-workspace',
        );
        assert.match(
          setupTransitive.workspaces['packages/cli'].reason,
          /setup file/i,
        );
        assert.equal(
          setupTransitive.workspaces['packages/serve'].selectedCount,
          0,
        );

        const mockEdit = selectAffectedTests(
          ['packages/cli/src/__mocks__/fs.ts'],
          root,
        );
        assert.equal(
          mockEdit.workspaces['packages/cli'].mode,
          'full-workspace',
        );
        assert.equal(mockEdit.workspaces['packages/serve'].selectedCount, 0);

        // Editing a dependency workspace's package.json fails closed dependents too.
        const servePkgEdit = selectAffectedTests(
          ['packages/serve/package.json'],
          root,
        );
        assert.equal(
          servePkgEdit.workspaces['packages/serve'].mode,
          'full-workspace',
        );
        assert.equal(
          servePkgEdit.workspaces['packages/cli'].mode,
          'full-workspace',
        );
        assert.equal(
          servePkgEdit.workspaces['packages/web-shell'].mode,
          'selected',
        );
      },
    );
  });

  it('handles non-TS runtime assets: fail-closed when unmapped/dir-scanned, scoped when content-referenced', () => {
    withFixture(
      createBaseMonorepo({
        'packages/cli/src/skills/SKILL.md': '# Skill instructions\n',
        'packages/cli/src/data/unmapped-schema.json': '{"v":1}\n',
        'packages/cli/src/fixtures/unique-report-fixture.json': '{"ok":true}\n',
        'packages/cli/src/report-reader.test.ts': [
          "import { readFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          "const data = readFileSync(join(__dirname, 'fixtures/unique-report-fixture.json'), 'utf8');",
          'void data;',
          '',
        ].join('\n'),
        'packages/serve/src/cases/case-1.json': '{"id":1}\n',
        'packages/serve/src/case-loader.test.ts': [
          "import { readdirSync } from 'node:fs';",
          "const entries = readdirSync(join(__dirname, 'cases'));",
          'void entries;',
          '',
        ].join('\n'),
        // Not README.md: the classify-profile gate flags any tracked
        // lightweight Markdown a test names by path, and this tree is synthetic.
        'packages/web-shell/NOTICES.txt': 'Web Shell notices\n',
      }),
      (root) => {
        // Unmapped SKILL.md -> fail closed for owning workspace only
        const skillRes = selectAffectedTests(
          ['packages/cli/src/skills/SKILL.md'],
          root,
        );
        assert.equal(
          skillRes.workspaces['packages/cli'].mode,
          'full-workspace',
        );
        assert.match(
          skillRes.workspaces['packages/cli'].reason,
          /unmapped non-TS runtime asset/i,
        );
        assert.equal(skillRes.workspaces['packages/serve'].selectedCount, 0);

        // Unmapped JSON -> fail closed for owning workspace only
        const jsonRes = selectAffectedTests(
          ['packages/cli/src/data/unmapped-schema.json'],
          root,
        );
        assert.equal(jsonRes.workspaces['packages/cli'].mode, 'full-workspace');

        // Explicitly content-referenced JSON -> scoped to the reading test!
        const refRes = selectAffectedTests(
          ['packages/cli/src/fixtures/unique-report-fixture.json'],
          root,
        );
        assert.equal(refRes.workspaces['packages/cli'].mode, 'selected');
        assert.deepEqual(refRes.workspaces['packages/cli'].files, [
          'packages/cli/src/report-reader.test.ts',
        ]);

        // Directory-enumerated fixture (readdirSync('cases')) -> fail closed!
        const dirEnumRes = selectAffectedTests(
          ['packages/serve/src/cases/case-1.json'],
          root,
        );
        assert.equal(
          dirEnumRes.workspaces['packages/serve'].mode,
          'full-workspace',
        );

        // Inert workspace root doc -> does not fail closed
        const noticesRes = selectAffectedTests(
          ['packages/web-shell/NOTICES.txt'],
          root,
        );
        assert.equal(noticesRes.mode, 'scoped');
        assert.equal(noticesRes.stats.selectedTests, 0);
      },
    );
  });

  it('fails closed on nested workspace tsconfig/vitest configs', () => {
    withFixture(
      createBaseMonorepo({
        'packages/acp-protocol/package.json': {
          name: '@qwen-code/acp-protocol',
          exports: { './*': './dist/*' },
        },
        'packages/acp-protocol/conformance/tsconfig.json': '{}',
        'packages/acp-protocol/conformance/vitest.config.ts':
          'export default {};\n',
        'packages/acp-protocol/conformance/basic.test.ts':
          'export const ok = true;\n',
        'packages/serve/src/tsconfig-mention.test.ts':
          "import { readFileSync } from 'node:fs';\nvoid readFileSync('tsconfig.json');\n",
      }),
      (root) => {
        const nestedTsconfig = selectAffectedTests(
          ['packages/acp-protocol/conformance/tsconfig.json'],
          root,
        );
        assert.equal(
          nestedTsconfig.workspaces['packages/acp-protocol'].mode,
          'full-workspace',
        );
        assert.equal(
          nestedTsconfig.workspaces['packages/acp-protocol'].selectedCount,
          1,
        );
        assert.equal(
          nestedTsconfig.workspaces['packages/serve'].selectedCount,
          0,
        );

        const nestedVitest = selectAffectedTests(
          ['packages/acp-protocol/conformance/vitest.config.ts'],
          root,
        );
        assert.equal(
          nestedVitest.workspaces['packages/acp-protocol'].mode,
          'full-workspace',
        );
      },
    );
  });

  it('prevents fail-open in scanAssetContentReferences on generic names, Array.join/Promise.resolve, cross-workspace basenames, and contracts readdirSync', () => {
    withFixture(
      createBaseMonorepo({
        'packages/cli/src/examples/starter/QWEN.md': '# Starter\n',
        'packages/cli/src/examples/starter/custom-note.md': '# Note\n',
        'packages/cli/src/false-reader.test.ts': [
          "const label = ['a', 'b'].join(',');",
          "const p = Promise.resolve('starter/custom-note.md');",
          "const q = Promise.resolve('QWEN.md');",
          'void label; void p; void q;',
          '',
        ].join('\n'),
        'packages/serve/src/other-note-reader.test.ts': [
          "import { readFileSync } from 'node:fs';",
          "void readFileSync('starter/custom-note.md', 'utf8');",
          '',
        ].join('\n'),
        'packages/serve/src/data/config.json': '{"v":1}\n',
        'packages/serve/src/data/config-consumer.ts':
          "import cfg from './config.json';\nexport const cfgVersion = cfg.v;\n",
        'packages/serve/src/data/config-consumer.test.ts':
          "import { cfgVersion } from './config-consumer.js';\nvoid cfgVersion;\n",
        'packages/serve/src/runtime-config-reader.test.ts': [
          "import { readFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          "void readFileSync(join(__dirname, 'data/config.json'), 'utf8');",
          '',
        ].join('\n'),
        'packages/managed-agent-server/contracts/openapi/events.json':
          '{"v":1}\n',
        'packages/serve/src/contracts-loader.test.ts': [
          "import { readdirSync, readFileSync } from 'node:fs';",
          "void readdirSync('openapi');",
          "void readFileSync('openapi/events.json', 'utf8');",
          '',
        ].join('\n'),
      }),
      (root) => {
        // Generic QWEN.md must fail closed for owning workspace
        const qwenMd = selectAffectedTests(
          ['packages/cli/src/examples/starter/QWEN.md'],
          root,
        );
        assert.equal(qwenMd.workspaces['packages/cli'].mode, 'full-workspace');

        // Array.join/Promise.resolve in cli and an unrelated reader in serve must
        // NOT suppress fail-closed for packages/cli's unmapped custom-note.md
        const customNote = selectAffectedTests(
          ['packages/cli/src/examples/starter/custom-note.md'],
          root,
        );
        assert.equal(
          customNote.workspaces['packages/cli'].mode,
          'full-workspace',
        );

        // A generic basename is never literal-matched, so a static importer
        // cannot prove the independent runtime reader above is covered.
        const genericImported = selectAffectedTests(
          ['packages/serve/src/data/config.json'],
          root,
        );
        assert.equal(
          genericImported.workspaces['packages/serve'].mode,
          'full-workspace',
        );
        assert.match(
          genericImported.workspaces['packages/serve'].reason,
          /generic-basename runtime asset/i,
        );

        // Directory-enumerated managed-agent-server contract must fail closed globally
        const contractRes = selectAffectedTests(
          ['packages/managed-agent-server/contracts/openapi/events.json'],
          root,
        );
        assert.equal(contractRes.mode, 'full');
      },
    );
  });

  it('detects packages/core runtime SCC (direct and transitive) and fails closed for core dependents', () => {
    // Build a 4-node cycle in packages/core/src with coreSccMinSize: 3
    withFixture(
      createBaseMonorepo({
        'packages/core/src/scc/a.ts': "import './b.js'; export const a = 1;\n",
        'packages/core/src/scc/b.ts':
          "import './c.js'; import './leaf-used-by-scc.js'; export const b = 2;\n",
        'packages/core/src/scc/c.ts': "import './a.js'; export const c = 3;\n",
        'packages/core/src/scc/leaf-used-by-scc.ts': 'export const leaf = 4;\n',
      }),
      (root) => {
        const graph = buildImportGraph(root, { coreSccMinSize: 3 });
        assert.equal(graph.coreRuntimeSccNodes.size, 3);

        // Direct SCC edit fails closed core dependents (cli + serve), spares web-shell
        const directScc = selectAffectedTests(
          ['packages/core/src/scc/a.ts'],
          root,
          { graph },
        );
        assert.equal(directScc.mode, 'scoped');
        assert.equal(
          directScc.workspaces['packages/cli'].mode,
          'full-workspace',
        );
        assert.equal(
          directScc.workspaces['packages/serve'].mode,
          'full-workspace',
        );
        assert.equal(
          directScc.workspaces['packages/web-shell'].mode,
          'selected',
        );
        assert.equal(
          directScc.workspaces['packages/web-shell'].selectedCount,
          0,
        );

        // Transitive edit to leaf imported BY the SCC also fails closed core dependents
        const transitiveScc = selectAffectedTests(
          ['packages/core/src/scc/leaf-used-by-scc.ts'],
          root,
          { graph },
        );
        assert.equal(
          transitiveScc.workspaces['packages/cli'].mode,
          'full-workspace',
        );
        assert.equal(
          transitiveScc.workspaces['packages/serve'].mode,
          'full-workspace',
        );
        assert.equal(
          transitiveScc.workspaces['packages/web-shell'].selectedCount,
          0,
        );
      },
    );
  });

  it('falls back to full-workspace when selected test ratio exceeds --max-ratio', () => {
    withFixture(createBaseMonorepo(), (root) => {
      // packages/cli has 5 tests; editing shared-helper selects 2/5 = 40%
      const underThreshold = selectAffectedTests(
        ['packages/cli/src/test-utils/shared-helper.ts'],
        root,
        { maxRatio: 0.5 },
      );
      assert.equal(underThreshold.workspaces['packages/cli'].mode, 'selected');
      assert.equal(underThreshold.workspaces['packages/cli'].selectedCount, 2);

      // With maxRatio: 0.3, 2/5 (40%) > 30% -> falls back to full-workspace
      const overThreshold = selectAffectedTests(
        ['packages/cli/src/test-utils/shared-helper.ts'],
        root,
        { maxRatio: 0.3 },
      );
      assert.equal(
        overThreshold.workspaces['packages/cli'].mode,
        'full-workspace',
      );
      assert.equal(overThreshold.workspaces['packages/cli'].selectedCount, 5);
      assert.match(
        overThreshold.workspaces['packages/cli'].reason,
        /max-ratio/,
      );
    });
  });

  it('fails closed globally on empty, malformed, path-traversal, truncated (>= 300), or root config inputs', () => {
    withFixture(createBaseMonorepo(), (root) => {
      const graph = buildImportGraph(root);

      for (const badInput of [
        [],
        null,
        'not-an-array',
        [''],
        ['../escape.ts'],
        ['/abs/path.ts'],
        [{ status: 'bogus', filename: 'packages/cli/src/a.ts' }],
        [{ status: 'renamed', filename: 'packages/cli/src/a.ts' }],
        Array.from({ length: 300 }, (_, i) => `packages/cli/src/f${i}.ts`),
        ['package.json'],
        ['pnpm-lock.yaml'],
        ['scripts/vitest-global-setup.js'],
      ]) {
        const res = selectAffectedTests(badInput, root, { graph });
        assert.equal(
          res.mode,
          'full',
          `expected full for ${JSON.stringify(badInput)?.slice(0, 60)}`,
        );
        assert.equal(res.stats.reductionPct, 0);
        assert.equal(res.stats.selectedTests, res.stats.totalTests);
        for (const ws of Object.values(res.workspaces)) {
          assert.equal(ws.mode, 'full-workspace');
          assert.equal(ws.selectedCount, ws.totalTests);
        }
      }
    });
  });

  it('supports GitHub PR file entry objects including renamed entries', () => {
    withFixture(createBaseMonorepo(), (root) => {
      const res = selectAffectedTests(
        [
          {
            status: 'renamed',
            previous_filename: 'packages/cli/src/unrelated.test.ts',
            filename: 'packages/cli/src/feature-a.ts',
          },
        ],
        root,
      );
      assert.equal(res.mode, 'scoped');
      assert.deepEqual(res.workspaces['packages/cli'].files, [
        'packages/cli/src/feature-a.test.ts',
        'packages/cli/src/unrelated.test.ts',
      ]);
    });
  });
});

describe('select-affected-tests CLI', () => {
  it('supports --files, stdin JSON, invalid stdin fail-closed, and --base/--head git diff', () => {
    withFixture(createBaseMonorepo(), (root) => {
      // 1. --files JSON array
      const filesOut = JSON.parse(
        execFileSync(
          process.execPath,
          [
            CLI_SCRIPT,
            '--root',
            root,
            '--files',
            JSON.stringify(['packages/cli/src/feature-a.ts']),
          ],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(filesOut.mode, 'scoped');
      assert.deepEqual(filesOut.workspaces['packages/cli'].files, [
        'packages/cli/src/feature-a.test.ts',
      ]);

      // 2. Stdin JSON entries
      const stdinOut = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--root', root], {
          input: JSON.stringify([
            { status: 'modified', filename: 'packages/serve/src/server.ts' },
          ]),
          encoding: 'utf8',
        }),
      );
      assert.equal(stdinOut.mode, 'scoped');
      assert.deepEqual(stdinOut.workspaces['packages/serve'].files, [
        'packages/serve/src/server.test.ts',
      ]);

      // 3. Malformed stdin fails closed safely with exit code 0
      const badStdinOut = JSON.parse(
        execFileSync(process.execPath, [CLI_SCRIPT, '--root', root], {
          input: '{not valid json',
          encoding: 'utf8',
        }),
      );
      assert.equal(badStdinOut.mode, 'full');
      assert.match(badStdinOut.reason, /invalid stdin JSON/);

      // 4. --base <sha> against a real temporary git repo
      const git = (...args) =>
        execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
          cwd: root,
          encoding: 'utf8',
        });
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test User');
      git('add', '.');
      git('commit', '-q', '-m', 'base');
      const baseSha = git('rev-parse', 'HEAD').trim();

      writeFileSync(
        join(root, 'packages/cli/src/unrelated.ts'),
        'export const unrelated = () => false;\n',
        'utf8',
      );
      git('add', 'packages/cli/src/unrelated.ts');
      git('commit', '-q', '-m', 'touch unrelated');

      const gitOut = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_SCRIPT, '--root', root, '--base', baseSha],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(gitOut.mode, 'scoped');
      assert.deepEqual(gitOut.workspaces['packages/cli'].files, [
        'packages/cli/src/unrelated.test.ts',
      ]);
      assert.equal(gitOut.workspaces['packages/serve'].selectedCount, 0);
    });
  });
});
