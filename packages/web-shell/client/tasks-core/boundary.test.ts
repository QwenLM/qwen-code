import fs from 'node:fs';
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
    /(?:^|\/)daemon(?:\/|$)/.test(clean) ||
    clean.includes('/managed/') ||
    clean.includes('/messages/') ||
    clean.includes('/artifacts/') ||
    clean.includes('/workflow/') ||
    clean.includes('/workflows/')
  );
}

function extractSpecifiers(source: string): string[] {
  const found: string[] = [];
  const staticRe =
    /(?:import|export)\s+(?:type\s+)?[^'";]*?from\s+['"]([^'"]+)['"]/g;
  const bareImportRe = /import\s+['"]([^'"]+)['"]/g;
  const dynamicRe = /import\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [staticRe, bareImportRe, dynamicRe]) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) found.push(match[1]!);
  }
  return found;
}

function listSourceFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.(?:[cm]?[jt]sx?)$/.test(entry.name) &&
        !/\.test\.(?:[cm]?[jt]sx?)$/.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort();
}

describe('tasks-core boundary guard', () => {
  it('has zero protocol or protocol-specific component imports', () => {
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

  it('catches a forbidden import planted in a scanned source shape', () => {
    const sample = [
      `import type { DaemonSessionTaskStatus } from '@qwen-code/sdk/daemon';`,
      `import { ManagedTaskPanel } from '../components/managed/ManagedTaskPanel';`,
      `const load = () => import('../daemon/client.js');`,
    ].join('\n');
    const violations = extractSpecifiers(sample).filter(isForbiddenSpecifier);
    expect(violations).toEqual([
      '@qwen-code/sdk/daemon',
      '../components/managed/ManagedTaskPanel',
      '../daemon/client.js',
    ]);
  });
});
