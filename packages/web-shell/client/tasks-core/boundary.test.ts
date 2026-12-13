import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const TASKS_CORE_DIR = __dirname;

// tasks-core is the protocol-agnostic presentation layer shared by the
// Daemon and Managed task surfaces. It must stay free of any backend
// protocol or protocol-specific component import so the managed-host
// zero-daemon boundary holds when ManagedTaskPanel consumes it.
function isForbiddenSpecifier(specifier: string): boolean {
  if (specifier === '<unresolved-dynamic>') return true;
  const clean = specifier.split(/[?#]/, 1)[0]!;
  return (
    clean === '@qwen-code/sdk' ||
    clean.startsWith('@qwen-code/sdk/') ||
    clean === '@qwen-code/web-shell' ||
    clean.startsWith('@qwen-code/web-shell/') ||
    clean.includes('daemon-react-sdk') ||
    // Prefix-match the segment so daemon-bearing siblings such as
    // `../workflowDetailsContext` (which imports `@qwen-code/sdk/daemon`)
    // are caught, not only exact `workflow/` directories.
    /(?:^|\/)(?:daemon|managed|messages|artifacts|workflow|workflows)/.test(
      clean,
    )
  );
}

function staticStringLiteral(node: ts.Expression | undefined): string | null {
  if (
    node &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
  ) {
    return node.text;
  }
  return null;
}

// AST-based extraction (same technique as chat-core/boundary.test.ts) so a
// template-literal or computed `import()`/`require()` is recorded as
// `<unresolved-dynamic>` rather than silently invisible to a quoted-literal
// regex. Type-only imports are included: they still edge the module graph.
function extractSpecifiers(source: string, fileName = 'probe.tsx'): string[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith('.tsx') || fileName.endsWith('.jsx')
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS,
  );
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    ) {
      const literal = staticStringLiteral(node.arguments[0]);
      found.push(literal ?? '<unresolved-dynamic>');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function listSourceFiles(dir: string, prefix = ''): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...listSourceFiles(path.join(dir, entry.name), rel));
    } else if (
      entry.isFile() &&
      /\.(?:[cm]?[jt]sx?)$/.test(entry.name) &&
      !/\.test\.(?:[cm]?[jt]sx?)$/.test(entry.name)
    ) {
      results.push(rel);
    }
  }
  return results.sort();
}

describe('tasks-core boundary guard', () => {
  it('has zero protocol or protocol-specific component imports (recursive)', () => {
    const files = listSourceFiles(TASKS_CORE_DIR);
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files) {
      const source = fs.readFileSync(path.join(TASKS_CORE_DIR, file), 'utf8');
      for (const specifier of extractSpecifiers(source, file)) {
        if (isForbiddenSpecifier(specifier)) {
          violations.push(`${file} => ${specifier}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('catches every forbidden specifier shape and allows shared UI/i18n imports', () => {
    const forbiddenSamples = [
      `import { sdk } from '@qwen-code/sdk';`,
      `import type { DaemonSessionTaskStatus } from '@qwen-code/sdk/daemon';`,
      `import { useDaemon } from '@qwen-code/web-shell/daemon-react-sdk';`,
      `import { root } from '@qwen-code/web-shell';`,
      `const load = () => import('../daemon/client.js');`,
      `import { ManagedTaskPanel } from '../components/managed/ManagedTaskPanel';`,
      `import { TasksStatusMessage } from '../components/messages/TasksStatusMessage';`,
      `import { SubagentDetail } from '../components/artifacts/SubagentDetail';`,
      `import { SessionWorkflowInspector } from '../components/workflow/SessionWorkflowInspector';`,
      `import { ctx } from '../workflowDetailsContext';`,
      `const wf = require('../components/workflows/WorkflowRunsPage');`,
      'const surface = "managed"; const v = import(`../components/${surface}/Viewer.js`);',
      'const p = "../daemon/client.js"; const v = import(p);',
      'const p = "../daemon/client.js"; const v = require(p);',
    ];
    for (const line of forbiddenSamples) {
      const matches = extractSpecifiers(line).filter(isForbiddenSpecifier);
      expect({ line, count: matches.length }).toEqual({ line, count: 1 });
    }

    const allowedSamples = [
      `import { Badge } from '../components/ui/badge';`,
      `import { useI18n } from '../i18n';`,
      `import { normalizeTaskStatus } from './task-status';`,
      `import styles from './tasks-core.module.css';`,
    ];
    for (const line of allowedSamples) {
      const matches = extractSpecifiers(line).filter(isForbiddenSpecifier);
      expect({ line, matches }).toEqual({ line, matches: [] });
    }
  });

  it('flags non-literal dynamic import/require as unresolved-dynamic', () => {
    expect(extractSpecifiers('const v = import(`../x/${name}.js`);')).toEqual([
      '<unresolved-dynamic>',
    ]);
    expect(extractSpecifiers('const v = require(computed);')).toEqual([
      '<unresolved-dynamic>',
    ]);
    expect(isForbiddenSpecifier('<unresolved-dynamic>')).toBe(true);
  });

  it('scans nested subdirectories recursively', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-core-boundary-'));
    try {
      const nested = path.join(tmp, 'nested');
      fs.mkdirSync(nested, { recursive: true });
      fs.writeFileSync(
        path.join(nested, 'leak.ts'),
        `import type { DaemonSessionTaskStatus } from '@qwen-code/sdk/daemon';\n`,
      );
      fs.writeFileSync(
        path.join(nested, 'leak.test.ts'),
        `import '@qwen-code/sdk/daemon';\n`,
      );
      const files = listSourceFiles(tmp);
      expect(files).toEqual(['nested/leak.ts']);
      const source = fs.readFileSync(path.join(tmp, files[0]!), 'utf8');
      expect(
        extractSpecifiers(source, files[0]!).filter(isForbiddenSpecifier),
      ).toEqual(['@qwen-code/sdk/daemon']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
