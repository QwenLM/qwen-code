/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Dependency boundary gate for the shared sidebar layer (sidebar-core).
 *
 * Mirrors the analysis shape of chat-core/boundary.test.ts (AST import
 * extraction + tsconfig-aware module resolution + fail-closed handling of
 * computed imports) without modifying that file. Rule set:
 *
 * - sidebar-core production files must not import the Daemon backend:
 *   `@qwen-code/sdk`, `@qwen-code/web-shell/daemon-react-sdk`, any `daemon/`
 *   module — value OR type, static OR dynamic (same predicate as chat-core).
 * - sidebar-core production files must not import the Managed feature layer
 *   `components/managed/**` (backend clients, provider, data hooks, and
 *   Managed-specific UI) — value OR type. Managed-specific behavior stays in
 *   the Managed caller; shared UI lives in sidebar-core itself.
 * - Unresolved specifiers and computed dynamic imports/requires fail closed.
 *
 * The production scan must include the shared row. Synthetic controls and
 * real consumers exercise both sides of the boundary.
 *
 * The transitive managed-host zero-daemon gate stays in
 * chat-core/boundary.test.ts: once a slice wires sidebar-core into the
 * Managed entry, that BFS covers it automatically.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const PACKAGE_ROOT = path.resolve(__dirname, '../..');
const CLIENT_ROOT = path.resolve(__dirname, '..');
const SIDEBAR_CORE_DIR = __dirname;
const CHAT_CORE_DIR = path.join(CLIENT_ROOT, 'chat-core');
const DAEMON_SIDEBAR_CONSUMER = path.join(
  CLIENT_ROOT,
  'components/sidebar/WebShellSidebar.tsx',
);
const MANAGED_ROW_CONSUMER = path.join(
  CLIENT_ROOT,
  'components/managed/ManagedSessionNavigationRow.tsx',
);
const MANAGED_PROVIDER_MODULE = path.join(
  CLIENT_ROOT,
  'components/managed/managed-agent-provider.ts',
);

const NON_CODE_ASSET_RE =
  /\.(?:css|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot)$/i;
const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE_RE = /\.test\.(?:[cm]?[jt]sx?)$/;

function loadWebShellCompilerOptions(): ts.CompilerOptions {
  const tsconfigPath = path.join(PACKAGE_ROOT, 'tsconfig.json');
  const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readResult.error) {
    throw new Error(
      `Failed to read ${tsconfigPath}: ${ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n')}`,
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    PACKAGE_ROOT,
  );
  return { ...parsed.options, allowJs: true };
}

const COMPILER_OPTIONS = loadWebShellCompilerOptions();

function stripQueryAndHash(specifier: string): string {
  return specifier.split(/[?#]/, 1)[0]!;
}

// Same daemon predicate as chat-core/boundary.test.ts.
function isDaemonSpecifier(specifier: string): boolean {
  const clean = stripQueryAndHash(specifier);
  return (
    clean === '@qwen-code/sdk' ||
    clean.startsWith('@qwen-code/sdk/') ||
    clean === '@qwen-code/web-shell' ||
    clean === '@qwen-code/web-shell/daemon-react-sdk' ||
    clean.startsWith('@qwen-code/web-shell/daemon-react-sdk/') ||
    /(?:^|\/)daemon(?:\/|$|\.(?:[cm]?[jt]sx?)$)/.test(clean) ||
    /(?:^|\/)daemon-react-sdk(?:\.(?:[cm]?[jt]sx?))?$/.test(clean)
  );
}

function pathCandidates(resolvedPath: string): string[] {
  const candidates = [resolvedPath];
  try {
    const real = fs.realpathSync(resolvedPath);
    if (real !== resolvedPath) candidates.push(real);
  } catch {
    // Non-existent path; inspect resolvedPath directly.
  }
  return candidates;
}

function isDaemonResolvedPath(resolvedPath: string): boolean {
  for (const candidate of pathCandidates(resolvedPath)) {
    const relToClient = path
      .relative(CLIENT_ROOT, candidate)
      .replace(/\\/g, '/');
    if (
      relToClient === 'daemon.ts' ||
      relToClient === 'daemon.js' ||
      relToClient.startsWith('daemon/') ||
      /^daemon-react-sdk(?:\.(?:[cm]?[jt]sx?|d\.ts))?$/.test(relToClient)
    ) {
      return true;
    }
    const normalized = candidate.replace(/\\/g, '/');
    if (
      normalized.includes('/packages/sdk-typescript/') ||
      normalized.includes('/node_modules/@qwen-code/sdk/')
    ) {
      return true;
    }
  }
  return false;
}

function isManagedBackendResolvedPath(resolvedPath: string): boolean {
  for (const candidate of pathCandidates(resolvedPath)) {
    const relToClient = path
      .relative(CLIENT_ROOT, candidate)
      .replace(/\\/g, '/');
    if (relToClient.startsWith('components/managed/')) {
      return true;
    }
  }
  return false;
}

interface ExtractedImport {
  readonly specifier: string;
  readonly isUnresolvedDynamic: boolean;
}

function getStaticStringLiteral(
  node: ts.Expression | undefined,
): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

// Same AST extraction as chat-core/boundary.test.ts: static import/export
// declarations (type-only included), dynamic import(), require(), import=,
// and inline import() types. Type-only imports are NOT exempt: sidebar-core
// must not name backend types either.
function extractModuleSpecifiers(
  fileName: string,
  sourceText: string,
): ExtractedImport[] {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') || fileName.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS,
  );
  const found: ExtractedImport[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === 'managedMode') {
      throw new Error(`${fileName}: managedMode is not a shared UI capability`);
    }
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push({
        specifier: node.moduleSpecifier.text,
        isUnresolvedDynamic: false,
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push({
        specifier: node.moduleSpecifier.text,
        isUnresolvedDynamic: false,
      });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const literal = getStaticStringLiteral(node.arguments[0]);
      found.push(
        literal !== null
          ? { specifier: literal, isUnresolvedDynamic: false }
          : { specifier: '<unresolved-dynamic>', isUnresolvedDynamic: true },
      );
    } else if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'require'
    ) {
      const literal = getStaticStringLiteral(node.arguments[0]);
      found.push(
        literal !== null
          ? { specifier: literal, isUnresolvedDynamic: false }
          : { specifier: '<unresolved-require>', isUnresolvedDynamic: true },
      );
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      const literal = getStaticStringLiteral(node.moduleReference.expression);
      found.push({
        specifier: literal ?? '<unresolved-require>',
        isUnresolvedDynamic: literal === null,
      });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      (ts.isStringLiteral(node.argument.literal) ||
        ts.isNoSubstitutionTemplateLiteral(node.argument.literal))
    ) {
      found.push({
        specifier: node.argument.literal.text,
        isUnresolvedDynamic: false,
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return found;
}

function listSourceFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (
        entry.isFile() &&
        SOURCE_FILE_RE.test(entry.name) &&
        !TEST_FILE_RE.test(entry.name)
      ) {
        results.push(path.relative(dir, fullPath).replace(/\\/g, '/'));
      }
    }
  };
  walk(dir);
  return results.sort();
}

interface SidebarScanResult {
  /** Scanned production files, relative to the label root, sorted. */
  readonly files: string[];
  readonly violations: string[];
  /** Every extracted specifier, type-only included: proof the scan read code. */
  readonly specifierCount: number;
}

function scanSourceFiles(
  absoluteFiles: readonly string[],
  labelRoot: string,
): SidebarScanResult {
  const files: string[] = [];
  const violations: string[] = [];
  let specifierCount = 0;
  for (const fullPath of absoluteFiles) {
    const label = path.relative(labelRoot, fullPath).replace(/\\/g, '/');
    files.push(label);
    const sourceText = fs.readFileSync(fullPath, 'utf8');
    for (const { specifier, isUnresolvedDynamic } of extractModuleSpecifiers(
      fullPath,
      sourceText,
    )) {
      specifierCount += 1;
      if (isUnresolvedDynamic || isDaemonSpecifier(specifier)) {
        violations.push(`${label} => ${specifier}`);
        continue;
      }
      const clean = stripQueryAndHash(specifier);
      if (NON_CODE_ASSET_RE.test(clean)) continue;
      const resolution = ts.resolveModuleName(
        clean,
        fullPath,
        COMPILER_OPTIONS,
        ts.sys,
      ).resolvedModule;
      if (!resolution) {
        violations.push(`${label} => <unresolved:${specifier}>`);
        continue;
      }
      const resolvedPath = path.resolve(resolution.resolvedFileName);
      if (
        isDaemonResolvedPath(resolvedPath) ||
        isManagedBackendResolvedPath(resolvedPath)
      ) {
        violations.push(`${label} => ${specifier}`);
      }
    }
  }
  return { files: files.sort(), violations, specifierCount };
}

function scanDirectory(dir: string): SidebarScanResult {
  const relative = listSourceFilesRecursively(dir);
  return scanSourceFiles(
    relative.map((file) => path.join(dir, file)),
    dir,
  );
}

describe('sidebar-core dependency boundary', () => {
  it('negative control: flags every daemon/managed violation class and fails closed on computed imports', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'sidebar-core-guard-'),
    );
    try {
      const nestedDir = path.join(tempDir, 'nested');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(
        path.join(nestedDir, 'Row.tsx'),
        [
          `import { DaemonClient } from '@qwen-code/sdk';`,
          `import type { DaemonHttpError } from '@qwen-code/sdk/daemon';`,
          `import { useConnection } from '@qwen-code/web-shell/daemon-react-sdk';`,
          `import { availability } from '../daemon/availability-context.js';`,
          // Absolute specifier so the Managed rule is exercised through real
          // module resolution, not through the fail-closed unresolved branch.
          `import { isManagedSessionRunning } from ${JSON.stringify(MANAGED_PROVIDER_MODULE)};`,
          `import type { ManagedAgentSessionSummary } from ${JSON.stringify(MANAGED_PROVIDER_MODULE)};`,
          `type Inline = import('@qwen-code/sdk/daemon').DaemonEvent;`,
          `const dyn = (p: string) => import(p);`,
          `const req = (p: string) => require(p);`,
          `import type { Hidden } from '@unmodeled/alias';`,
          `export { DaemonClient, useConnection, availability, isManagedSessionRunning, dyn, req, type DaemonHttpError, type ManagedAgentSessionSummary, type Inline, type Hidden };`,
        ].join('\n'),
      );
      fs.writeFileSync(
        path.join(nestedDir, 'Row.test.tsx'),
        `import { DaemonClient } from '@qwen-code/sdk';\nexport { DaemonClient };\n`,
      );
      // Relative sibling module: a bare package like react would not resolve
      // from a /tmp fixture (no node_modules above it) and would fail closed
      // for an environmental reason, masking the clean-fixture claim.
      fs.writeFileSync(
        path.join(tempDir, 'helper.ts'),
        `export type Helper = string;\nexport function helper(): Helper { return 'ok'; }\n`,
      );
      fs.writeFileSync(
        path.join(tempDir, 'Clean.tsx'),
        [
          `import { helper } from './helper';`,
          `import type { Helper } from './helper';`,
          `import styles from './Row.module.css';`,
          `export function Clean({ children }: { children: Helper }) {`,
          `  return helper() === 'ok' ? children : null;`,
          `}`,
          `export { styles };`,
        ].join('\n'),
      );

      const scan = scanDirectory(tempDir);
      expect(scan.files).toEqual(['Clean.tsx', 'helper.ts', 'nested/Row.tsx']);
      expect(scan.specifierCount).toBe(13);
      expect(scan.violations).toEqual([
        'nested/Row.tsx => @qwen-code/sdk',
        'nested/Row.tsx => @qwen-code/sdk/daemon',
        'nested/Row.tsx => @qwen-code/web-shell/daemon-react-sdk',
        'nested/Row.tsx => ../daemon/availability-context.js',
        `nested/Row.tsx => ${MANAGED_PROVIDER_MODULE}`,
        `nested/Row.tsx => ${MANAGED_PROVIDER_MODULE}`,
        'nested/Row.tsx => @qwen-code/sdk/daemon',
        'nested/Row.tsx => <unresolved-dynamic>',
        'nested/Row.tsx => <unresolved-require>',
        'nested/Row.tsx => <unresolved:@unmodeled/alias>',
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects backend switches but ignores comments', () => {
    expect(() =>
      extractModuleSpecifiers('Row.tsx', 'if (props.managedMode) show();'),
    ).toThrow(/managedMode/);
    expect(extractModuleSpecifiers('Row.tsx', '// managedMode')).toEqual([]);
  });

  it('negative control: a clean fixture passes with a non-empty scan', () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'sidebar-core-clean-'),
    );
    try {
      fs.writeFileSync(
        path.join(tempDir, 'helper.ts'),
        `export type Helper = string;\nexport function helper(): Helper { return 'ok'; }\n`,
      );
      fs.writeFileSync(
        path.join(tempDir, 'Row.tsx'),
        [
          `import { helper, type Helper } from './helper';`,
          `import styles from './Row.module.css';`,
          `export function Row({ label }: { label: Helper }) {`,
          `  return <div className={styles.sessionRow}>{label}{helper()}</div>;`,
          `}`,
        ].join('\n'),
      );
      const scan = scanDirectory(tempDir);
      expect(scan.files).toEqual(['Row.tsx', 'helper.ts']);
      expect(scan.specifierCount).toBe(2);
      expect(scan.violations).toEqual([]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('real positive witness: reads real shared code (chat-core) with zero false positives', () => {
    const scan = scanDirectory(CHAT_CORE_DIR);
    expect(scan.files.length).toBeGreaterThan(3);
    expect(scan.specifierCount).toBeGreaterThan(10);
    expect(scan.violations).toEqual([]);
  });

  it('real violation witness: flags the real Daemon imports of the Daemon sidebar consumer', () => {
    expect(fs.existsSync(DAEMON_SIDEBAR_CONSUMER)).toBe(true);
    const scan = scanSourceFiles([DAEMON_SIDEBAR_CONSUMER], CLIENT_ROOT);
    expect(scan.specifierCount).toBeGreaterThan(50);
    expect(scan.violations).toEqual(
      expect.arrayContaining([
        'components/sidebar/WebShellSidebar.tsx => @qwen-code/web-shell/daemon-react-sdk',
        'components/sidebar/WebShellSidebar.tsx => @qwen-code/sdk/daemon',
        'components/sidebar/WebShellSidebar.tsx => ../../daemon/availability-context.js',
        'components/sidebar/WebShellSidebar.tsx => ../managed/ManagedArchivedSessions',
      ]),
    );
  });

  it('real violation witness: flags the real Managed backend imports of the Managed row consumer, not shared sidebar UI', () => {
    expect(fs.existsSync(MANAGED_ROW_CONSUMER)).toBe(true);
    const scan = scanSourceFiles([MANAGED_ROW_CONSUMER], CLIENT_ROOT);
    expect(scan.specifierCount).toBeGreaterThan(5);
    expect(scan.violations).toEqual([
      'components/managed/ManagedSessionNavigationRow.tsx => ./ManagedStandaloneSidebar',
      'components/managed/ManagedSessionNavigationRow.tsx => ./ManagedSessionWorktrees',
      'components/managed/ManagedSessionNavigationRow.tsx => ./managed-agent-provider',
      'components/managed/ManagedSessionNavigationRow.tsx => ./managed-session-details',
    ]);
  });

  it.each(['sidebar/WorkspaceSection', 'managed/ManagedWorkspaceNavigation'])(
    '%s imports the shared workspace group',
    (consumer) => {
      const file = path.join(CLIENT_ROOT, 'components', `${consumer}.tsx`);
      const imports = extractModuleSpecifiers(
        file,
        fs.readFileSync(file, 'utf8'),
      );
      expect(
        imports.some(
          ({ specifier }) =>
            ts.resolveModuleName(specifier, file, COMPILER_OPTIONS, ts.sys)
              .resolvedModule?.resolvedFileName ===
            path
              .join(SIDEBAR_CORE_DIR, 'WorkspaceGroup.tsx')
              .replace(/\\/g, '/'),
        ),
      ).toBe(true);
    },
  );

  it.each([
    'sidebar/SessionMenu',
    'sidebar/SessionActionMenuItems',
    'managed/ManagedSessionActions',
  ])('%s imports the shared desktop action menu', (consumer) => {
    const file = path.join(CLIENT_ROOT, 'components', `${consumer}.tsx`);
    const imports = extractModuleSpecifiers(
      file,
      fs.readFileSync(file, 'utf8'),
    );
    expect(
      imports.some(
        ({ specifier }) =>
          ts.resolveModuleName(specifier, file, COMPILER_OPTIONS, ts.sys)
            .resolvedModule?.resolvedFileName ===
          path
            .join(SIDEBAR_CORE_DIR, 'SidebarActionMenu.tsx')
            .replace(/\\/g, '/'),
      ),
    ).toBe(true);
  });

  it('enforces zero daemon and Managed-backend imports across sidebar-core production files', () => {
    const scan = scanDirectory(SIDEBAR_CORE_DIR);
    // Independent cross-check of the walker (Node recursive readdir, no
    // shared code): an empty scan must mean real absence, not a walker bug.
    const independent = fs
      .readdirSync(SIDEBAR_CORE_DIR, { recursive: true, encoding: 'utf8' })
      .map((entry) => String(entry).replace(/\\/g, '/'))
      .filter(
        (entry) => SOURCE_FILE_RE.test(entry) && !TEST_FILE_RE.test(entry),
      )
      .sort();
    expect(scan.files).toEqual(independent);

    expect(scan.files).toContain('SessionRow.tsx');
    expect(scan.files).toContain('SidebarActionMenu.tsx');

    // Real positive witness inside sidebar-core itself: the scan must have
    // read actual imports, not just found files.
    expect(scan.specifierCount).toBeGreaterThan(0);
    expect(scan.violations).toEqual([]);
  });
});
