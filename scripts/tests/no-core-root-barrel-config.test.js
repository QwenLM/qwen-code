import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';
import { CORE_BARREL_SPECIFIERS } from '../../eslint-rules/no-core-root-barrel-import.js';
import { legacyCoreBarrelImports } from '../../eslint.legacy-core-barrel-imports.mjs';

function hasCoreRootValueImport(sourceText, filePath) {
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
  let found = false;

  function visit(node) {
    if (found) return;
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      CORE_BARREL_SPECIFIERS.has(node.moduleSpecifier.text)
    ) {
      const clause = node.importClause;
      if (!clause) {
        found = true;
        return;
      }
      if (!clause.isTypeOnly) {
        if (clause.name) {
          found = true;
          return;
        }
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          found = true;
          return;
        }
        if (
          bindings &&
          ts.isNamedImports(bindings) &&
          bindings.elements.some((el) => !el.isTypeOnly)
        ) {
          found = true;
          return;
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      CORE_BARREL_SPECIFIERS.has(node.moduleSpecifier.text) &&
      !node.isTypeOnly
    ) {
      if (!node.exportClause || ts.isNamespaceExport(node.exportClause)) {
        found = true;
        return;
      }
      if (
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.some((el) => !el.isTypeOnly)
      ) {
        found = true;
        return;
      }
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      CORE_BARREL_SPECIFIERS.has(node.arguments[0].text)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return found;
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

    expect(hasViolation(valueImport)).toBe(true);
    expect(hasViolation(reExport)).toBe(true);
    expect(hasViolation(indexSubpath)).toBe(true);
    expect(hasViolation(typeOnly)).toBe(false);
    expect(hasViolation(inlineTypeOnly)).toBe(false);
    expect(hasViolation(ownerModule)).toBe(false);
    expect(hasViolation(testFile)).toBe(false);
    expect(hasViolation(legacyFile)).toBe(false);
  });

  it('lists only cli files that still exist', () => {
    expect(legacyCoreBarrelImports.length).toBeGreaterThan(0);
    const missing = legacyCoreBarrelImports.filter((file) => !existsSync(file));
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

  it('detects root-barrel value imports accurately across import and export forms', () => {
    expect(
      hasCoreRootValueImport(
        "import { Storage } from '@qwen-code/qwen-code-core';",
        'a.ts',
      ),
    ).toBe(true);
    expect(
      hasCoreRootValueImport(
        "import { type Config, Storage } from '@qwen-code/qwen-code-core';",
        'a.ts',
      ),
    ).toBe(true);
    expect(
      hasCoreRootValueImport(
        "export { Storage } from '@qwen-code/qwen-code-core/index.js';",
        'a.ts',
      ),
    ).toBe(true);
    expect(
      hasCoreRootValueImport(
        "const mod = await import('@qwen-code/qwen-code-core');",
        'a.ts',
      ),
    ).toBe(true);
    expect(
      hasCoreRootValueImport(
        "import type { Config } from '@qwen-code/qwen-code-core';",
        'a.ts',
      ),
    ).toBe(false);
    expect(
      hasCoreRootValueImport(
        "import { type Config } from '@qwen-code/qwen-code-core';",
        'a.ts',
      ),
    ).toBe(false);
    expect(
      hasCoreRootValueImport(
        "type C = import('@qwen-code/qwen-code-core').Config;",
        'a.ts',
      ),
    ).toBe(false);
    expect(
      hasCoreRootValueImport(
        "import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';",
        'a.ts',
      ),
    ).toBe(false);
  });

  it('drops migrated files from the legacy allowlist once they no longer import core root values', () => {
    const stale = legacyCoreBarrelImports.filter(
      (file) =>
        existsSync(file) &&
        !hasCoreRootValueImport(readFileSync(file, 'utf8'), file),
    );
    expect(stale).toEqual([]);
  });
});
