import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const TASKS_CORE_DIR = __dirname;

// tasks-core is the protocol-agnostic presentation layer shared by the
// Daemon and Managed task surfaces. It must stay free of any backend
// protocol or protocol-specific component import so the managed-host
// zero-daemon boundary holds when ManagedTaskPanel consumes it.
function isForbiddenSpecifier(specifier: string): boolean {
  const clean = specifier.split(/[?#]/, 1)[0]!;
  return (
    clean === '@qwen-code/sdk' ||
    clean.startsWith('@qwen-code/sdk/') ||
    clean.includes('daemon-react-sdk') ||
    /(?:^|\/)(?:daemon|managed|messages|artifacts|workflow|workflows)(?:\/|$)/.test(
      clean,
    )
  );
}

function extractSpecifiers(source: string): string[] {
  const found: string[] = [];
  const staticRe =
    /(?:import|export)\s+(?:type\s+)?[^'";]*?from\s+['"]([^'"]+)['"]/g;
  const bareImportRe = /import\s+['"]([^'"]+)['"]/g;
  const dynamicRe = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
  const requireRe = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [staticRe, bareImportRe, dynamicRe, requireRe]) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) found.push(match[1]!);
  }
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
      for (const specifier of extractSpecifiers(source)) {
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
      `const load = () => import('../daemon/client.js');`,
      `import { ManagedTaskPanel } from '../components/managed/ManagedTaskPanel';`,
      `import { TasksStatusMessage } from '../components/messages/TasksStatusMessage';`,
      `import { SubagentDetail } from '../components/artifacts/SubagentDetail';`,
      `import { SessionWorkflowInspector } from '../components/workflow/SessionWorkflowInspector';`,
      `const wf = require('../components/workflows/WorkflowRunsPage');`,
    ];
    for (const line of forbiddenSamples) {
      const matches = extractSpecifiers(line).filter(isForbiddenSpecifier);
      expect({ line, count: matches.length }).toEqual({ line, count: 1 });
    }

    const allowedSamples = [
      `import { Badge } from '../components/ui/badge';`,
      `import { useI18n } from '../i18n';`,
      `import { normalizeTaskStatus } from './task-status';`,
    ];
    for (const line of allowedSamples) {
      const matches = extractSpecifiers(line).filter(isForbiddenSpecifier);
      expect({ line, matches }).toEqual({ line, matches: [] });
    }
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
      expect(extractSpecifiers(source).filter(isForbiddenSpecifier)).toEqual([
        '@qwen-code/sdk/daemon',
      ]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
