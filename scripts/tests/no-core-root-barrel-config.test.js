import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';
import { CORE_BARREL_SPECIFIERS } from '../../eslint-rules/no-core-root-barrel-import.js';
import { legacyCoreBarrelImports } from '../../eslint.legacy-core-barrel-imports.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function isScopedCliProductionFile(file) {
  return (
    /^packages\/cli\/src\/.+\.(?:ts|tsx)$/.test(file) &&
    !/\.(?:test|spec)\.(?:ts|tsx)$/.test(file) &&
    !/(?:^|\/)(?:__tests__|fixtures)\//.test(file)
  );
}

// Extracts only import/export statements targeting CORE_BARREL_SPECIFIERS so real
// ESLint can judge every allowlisted file quickly without maintaining a hand-written
// semantic mirror of `@typescript-eslint/no-restricted-imports`.
function extractCoreBarrelDeclarations(sourceText, filePath) {
  const scriptKind = filePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    scriptKind,
  );
  const declarations = [];

  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      CORE_BARREL_SPECIFIERS.has(node.moduleSpecifier.text)
    ) {
      declarations.push(
        sourceText.slice(node.getStart(sourceFile), node.getEnd()),
      );
      return;
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression) &&
      CORE_BARREL_SPECIFIERS.has(node.moduleReference.expression.text)
    ) {
      declarations.push(
        sourceText.slice(node.getStart(sourceFile), node.getEnd()),
      );
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return declarations
    .map((decl) => (decl.endsWith(';') ? decl : `${decl};`))
    .join('\n');
}

// Matches either a directive naming `no-restricted-imports` or a blanket
// `eslint-disable` / `eslint-disable-next-line` / `eslint-disable-line` without a rule id.
const MAY_DISABLE_RESTRICTED_IMPORTS_RE =
  /no-restricted-imports|eslint-disable(?:-(?:next-)?line)?[ \t]*(?:\*\/|\r?\n|$|--)/;

async function hasRestrictedCoreBarrelImport(eslint, sourceText, filePath) {
  const probeFile = resolve(
    REPO_ROOT,
    filePath.endsWith('.tsx')
      ? 'packages/cli/src/__barrel-freshness-probe__.tsx'
      : 'packages/cli/src/__barrel-freshness-probe__.ts',
  );
  // Fall back to full source when a directive could suppress no-restricted-imports
  // so inline or file-level disables preserve exact full-file ESLint behavior.
  const textToLint = MAY_DISABLE_RESTRICTED_IMPORTS_RE.test(sourceText)
    ? sourceText
    : extractCoreBarrelDeclarations(sourceText, filePath);
  if (!textToLint) return false;
  const results = await eslint.lintText(`${textToLint}\n`, {
    filePath: probeFile,
  });
  return results.some((r) =>
    r.messages.some(
      (m) => m.ruleId === '@typescript-eslint/no-restricted-imports',
    ),
  );
}

describe('core root barrel flat-config integration', () => {
  it('reports production self-imports (static, type-only, inline-type, and dynamic), ignores tests', async () => {
    const eslint = new ESLint({
      cwd: process.cwd(),
      overrideConfigFile: 'eslint.config.js',
    });
    const [
      prodStatic,
      prodTypeOnly,
      prodInlineType,
      prodDynamic,
      prodToolsStatic,
      testStatic,
    ] = await Promise.all([
      eslint.lintText("import value from '../index.js';", {
        filePath: 'packages/core/src/core/fixture-boundary.ts',
      }),
      eslint.lintText("import type { Value } from '../index.js';", {
        filePath: 'packages/core/src/core/fixture-boundary.ts',
      }),
      eslint.lintText("type Value = import('../index.js').Value;", {
        filePath: 'packages/core/src/core/fixture-boundary.ts',
      }),
      eslint.lintText("import('../index.js');", {
        filePath: 'packages/core/src/core/fixture-boundary.ts',
      }),
      eslint.lintText("import value from '../index.js';", {
        filePath: 'packages/core/src/tools/foo.ts',
      }),
      eslint.lintText("import value from '../index.js';", {
        filePath: 'packages/core/src/core/fixture-boundary.test.ts',
      }),
    ]);

    const hasViolation = (results) =>
      results.some((r) =>
        r.messages.some(
          (m) => m.ruleId === 'architecture/no-core-root-barrel-import',
        ),
      );

    // production files: all import kinds are caught
    expect(hasViolation(prodStatic)).toBe(true);
    expect(hasViolation(prodTypeOnly)).toBe(true);
    expect(hasViolation(prodInlineType)).toBe(true);
    expect(hasViolation(prodDynamic)).toBe(true);
    expect(hasViolation(prodToolsStatic)).toBe(true);
    // test files stay exempt via the rule's own test/fixture exemption
    expect(hasViolation(testStatic)).toBe(false);
  });

  it('reports cli production value imports from the core root, except type-only, tests, and legacy entries', async () => {
    const eslint = new ESLint({
      cwd: process.cwd(),
      overrideConfigFile: 'eslint.config.js',
    });
    const cliFile = 'packages/cli/src/ui/fixture-boundary.ts';
    const [
      valueImport,
      reExport,
      indexSubpath,
      typeOnly,
      inlineTypeOnly,
      ownerModule,
      testFile,
      legacyFile,
    ] = await Promise.all([
      eslint.lintText("import { Storage } from '@qwen-code/qwen-code-core';", {
        filePath: cliFile,
      }),
      eslint.lintText("export { Storage } from '@qwen-code/qwen-code-core';", {
        filePath: cliFile,
      }),
      eslint.lintText(
        "import { Storage } from '@qwen-code/qwen-code-core/index.js';",
        { filePath: cliFile },
      ),
      eslint.lintText(
        "import type { Config } from '@qwen-code/qwen-code-core';",
        { filePath: cliFile },
      ),
      eslint.lintText(
        "import { type Config } from '@qwen-code/qwen-code-core';",
        { filePath: cliFile },
      ),
      eslint.lintText(
        "import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';",
        { filePath: cliFile },
      ),
      eslint.lintText("import { Storage } from '@qwen-code/qwen-code-core';", {
        filePath: 'packages/cli/src/ui/fixture-boundary.test.ts',
      }),
      eslint.lintText("import { Storage } from '@qwen-code/qwen-code-core';", {
        filePath: legacyCoreBarrelImports[0],
      }),
    ]);

    const hasViolation = (results) =>
      results.some((r) =>
        r.messages.some(
          (m) => m.ruleId === '@typescript-eslint/no-restricted-imports',
        ),
      );
    const hasTypeSideEffectViolation = (results) =>
      results.some((r) =>
        r.messages.some(
          (m) =>
            m.ruleId === 'architecture/no-core-root-barrel-type-side-effect',
        ),
      );

    expect(hasViolation(valueImport)).toBe(true);
    expect(hasViolation(reExport)).toBe(true);
    expect(hasViolation(indexSubpath)).toBe(true);
    expect(hasViolation(typeOnly)).toBe(false);
    expect(hasTypeSideEffectViolation(typeOnly)).toBe(false);
    expect(hasViolation(inlineTypeOnly)).toBe(false);
    expect(hasTypeSideEffectViolation(inlineTypeOnly)).toBe(true);
    expect(hasViolation(ownerModule)).toBe(false);
    expect(hasViolation(testFile)).toBe(false);
    expect(hasTypeSideEffectViolation(testFile)).toBe(false);
    expect(hasViolation(legacyFile)).toBe(false);
  });

  it('rejects inline-type-only core root imports and exports that emit side effects under verbatimModuleSyntax', async () => {
    const eslint = new ESLint({
      cwd: REPO_ROOT,
      overrideConfigFile: resolve(REPO_ROOT, 'eslint.config.js'),
      ruleFilter: ({ ruleId }) =>
        ruleId === 'architecture/no-core-root-barrel-type-side-effect',
    });
    const cliFile = resolve(REPO_ROOT, 'packages/cli/src/ui/fixture-inline.ts');
    const cases = [
      [
        'inline type-only import',
        "import { type Config } from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'inline type-only export',
        "export { type Config } from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'inline type-only index subpath import',
        "import { type Config } from '@qwen-code/qwen-code-core/index.js';\n",
        true,
      ],
      [
        'declaration-level import type',
        "import type { Config } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'declaration-level export type',
        "export type { Config } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'inline type-only import from owner subpath',
        "import { type Config } from '@qwen-code/qwen-code-core/config/config.js';\n",
        false,
      ],
      [
        'value import stays with no-restricted-imports',
        "import { ApprovalMode } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'mixed value and inline type import',
        "import { ApprovalMode, type Config } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'bare side-effect import',
        "import '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'mixed value and inline type export',
        "export { ApprovalMode, type Config } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
    ];
    for (const [label, code, expected] of cases) {
      const results = await eslint.lintText(code, { filePath: cliFile });
      const flagged = results.some((r) =>
        r.messages.some(
          (m) =>
            m.ruleId === 'architecture/no-core-root-barrel-type-side-effect',
        ),
      );
      expect(flagged, label).toBe(expected);
    }
  });

  it('guards inline-type-only core root imports in every file class its scope claims', async () => {
    const eslint = new ESLint({
      cwd: REPO_ROOT,
      overrideConfigFile: resolve(REPO_ROOT, 'eslint.config.js'),
      ruleFilter: ({ ruleId }) =>
        ruleId === 'architecture/no-core-root-barrel-type-side-effect',
    });
    const code = "import { type Config } from '@qwen-code/qwen-code-core';\n";
    // The legacy allowlist exempts a file from the value-import rule only; an
    // inline type import emits a hidden side-effect import wherever it lands.
    // The last three pin the scope's breadth: both other packages and `.tsx`.
    const guardedPaths = [
      'packages/cli/src/ui/fixture-inline.test.ts',
      'packages/cli/src/ui/fixtures/fixture-inline.ts',
      legacyCoreBarrelImports[0],
      'packages/serve/src/fixture-inline.ts',
      'packages/settings/src/fixture-inline.ts',
      'packages/cli/src/ui/fixture-inline.tsx',
    ];
    for (const path of guardedPaths) {
      const results = await eslint.lintText(code, {
        filePath: resolve(REPO_ROOT, path),
      });
      const flagged = results.some((r) =>
        r.messages.some(
          (m) =>
            m.ruleId === 'architecture/no-core-root-barrel-type-side-effect',
        ),
      );
      expect(flagged, path).toBe(true);
    }
  });

  it('lists only existing in-scope cli production files', () => {
    expect(legacyCoreBarrelImports.length).toBeGreaterThan(0);
    const outOfScope = legacyCoreBarrelImports.filter(
      (file) => !isScopedCliProductionFile(file),
    );
    expect(outOfScope).toEqual([]);
    const missing = legacyCoreBarrelImports.filter(
      (file) => !existsSync(resolve(REPO_ROOT, file)),
    );
    expect(missing).toEqual([]);
  });

  it('has no duplicate entries in the legacy allowlist', () => {
    const seen = new Set();
    const duplicates = [];
    for (const file of legacyCoreBarrelImports) {
      if (seen.has(file)) duplicates.push(file);
      seen.add(file);
    }
    expect(duplicates).toEqual([]);
  });

  it('matches full-file ESLint no-restricted-imports across import and export forms', async () => {
    const eslint = new ESLint({
      cwd: REPO_ROOT,
      overrideConfigFile: resolve(REPO_ROOT, 'eslint.config.js'),
      ruleFilter: ({ ruleId }) =>
        ruleId === '@typescript-eslint/no-restricted-imports',
    });
    const cliFile = resolve(REPO_ROOT, 'packages/cli/src/ui/fixture-parity.ts');
    const samples = [
      ['bare side-effect', "import '@qwen-code/qwen-code-core';\n", true],
      [
        'empty named import',
        "import {} from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'empty type named import',
        "import type {} from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'value named import',
        "import { Storage } from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'inline type-only named',
        "import { type Config } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'inline mixed type+value',
        "import { type Config, Storage } from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'default import',
        "import core from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'type default import',
        "import type core from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'namespace import',
        "import * as core from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'type namespace import',
        "import type * as core from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      ['export * from', "export * from '@qwen-code/qwen-code-core';\n", true],
      [
        'export * as ns from',
        "export * as core from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'export type * from',
        "export type * from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'export type * as ns from',
        "export type * as core from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      ['export {} from', "export {} from '@qwen-code/qwen-code-core';\n", true],
      [
        'export type {} from',
        "export type {} from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'export value from index subpath',
        "export { Storage } from '@qwen-code/qwen-code-core/index.js';\n",
        true,
      ],
      [
        'export inline type from',
        "export { type Config } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'import equals require',
        "import core = require('@qwen-code/qwen-code-core');\n",
        true,
      ],
      [
        'import type equals require',
        "import type core = require('@qwen-code/qwen-code-core');\n",
        false,
      ],
      [
        'export import equals require',
        "export import core = require('@qwen-code/qwen-code-core');\n",
        true,
      ],
      [
        'inline eslint-disable comment',
        "// eslint-disable-next-line @typescript-eslint/no-restricted-imports\nimport { Storage } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'blanket eslint-disable comment',
        "/* eslint-disable */\nimport { Storage } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'blanket eslint-disable-next-line with reason',
        "// eslint-disable-next-line -- intentional\nimport { Storage } from '@qwen-code/qwen-code-core';\n",
        false,
      ],
      [
        'unrelated eslint-disable-next-line comment',
        "// eslint-disable-next-line no-console\nimport { Storage } from '@qwen-code/qwen-code-core';\n",
        true,
      ],
      [
        'dynamic import()',
        "export const load = () => import('@qwen-code/qwen-code-core');\n",
        false,
      ],
      [
        'type import()',
        "export type C = import('@qwen-code/qwen-code-core').Config;\n",
        false,
      ],
      [
        'owner subpath value import',
        "import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';\n",
        false,
      ],
    ];

    const fullFileResults = await Promise.all(
      samples.map(([, code]) => eslint.lintText(code, { filePath: cliFile })),
    );

    for (let i = 0; i < samples.length; i++) {
      const [label, code, expected] = samples[i];
      const fullFileFlagged = fullFileResults[i].some((r) =>
        r.messages.some(
          (m) => m.ruleId === '@typescript-eslint/no-restricted-imports',
        ),
      );
      expect(fullFileFlagged, `ESLint verdict for ${label}`).toBe(expected);
      expect(
        await hasRestrictedCoreBarrelImport(eslint, code, cliFile),
        `extractor+ESLint verdict for ${label}`,
      ).toBe(fullFileFlagged);
    }
  });

  it('drops migrated files from the legacy allowlist once they no longer import core root values', async () => {
    const eslint = new ESLint({
      cwd: REPO_ROOT,
      overrideConfigFile: resolve(REPO_ROOT, 'eslint.config.js'),
      ruleFilter: ({ ruleId }) =>
        ruleId === '@typescript-eslint/no-restricted-imports',
    });
    const stale = [];
    for (const file of legacyCoreBarrelImports) {
      const fullPath = resolve(REPO_ROOT, file);
      if (!existsSync(fullPath)) continue;
      const sourceText = readFileSync(fullPath, 'utf8');
      if (
        !(await hasRestrictedCoreBarrelImport(eslint, sourceText, fullPath))
      ) {
        stale.push(file);
      }
    }
    expect(stale).toEqual([]);
  });
});
