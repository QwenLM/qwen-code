/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  extractCodeReviewSection,
  loadCombined,
  loadRulesCommand,
  nestedAncestorDirs,
  scopeRulesForPaths,
} from './load-rules.js';
import { isolateHostGitConfig } from './lib/test-utils.js';

const repoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRel(root: string, rel: string, content: string): void {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function initRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'load-rules-test-'));
  gitIn(dir, 'init', '-b', 'main');
  gitIn(dir, 'config', 'user.name', 'Test');
  gitIn(dir, 'config', 'user.email', 'test@example.com');
  for (const [rel, content] of Object.entries(files)) {
    writeRel(dir, rel, content);
  }
  gitIn(dir, 'add', '.');
  gitIn(dir, 'commit', '-m', 'base');
  return dir;
}

describe('extractCodeReviewSection', () => {
  it('returns null when there is no Code Review heading', () => {
    expect(extractCodeReviewSection('# T\n## Other\nbody\n')).toBeNull();
  });

  it('captures from the heading to the next top-level heading', () => {
    const md = '## Code Review\n- rule one\n- rule two\n## Next\nother\n';
    const got = extractCodeReviewSection(md);
    expect(got).toContain('- rule one');
    expect(got).toContain('- rule two');
    expect(got).not.toContain('## Next');
    expect(got).not.toContain('other');
  });

  it('captures to end of file when nothing follows', () => {
    const got = extractCodeReviewSection('## Code Review\n- only rule\n');
    expect(got).toContain('- only rule');
  });

  it('matches the heading case-insensitively', () => {
    expect(extractCodeReviewSection('## code review\n- r\n')).toContain('- r');
  });

  it('does not treat a ### subheading as the section boundary', () => {
    const md = '## Code Review\n- a\n### Sub\n- b\n## End\n';
    const got = extractCodeReviewSection(md)!;
    expect(got).toContain('- a');
    expect(got).toContain('### Sub');
    expect(got).toContain('- b');
    expect(got).not.toContain('## End');
  });

  it('ignores ## headings inside fenced code blocks and documentation samples', () => {
    const md =
      '## Example\n```md\n## Code Review\n- sample\n```\n' +
      '## Code Review\n- real\n```md\n## Fake boundary\n```\n- after fence\n## End\n';
    const got = extractCodeReviewSection(md)!;
    expect(got).toContain('- real');
    expect(got).toContain('## Fake boundary');
    expect(got).toContain('- after fence');
    expect(got).not.toContain('## End');
  });

  // The whole point of #3: this repo's own AGENTS.md must carry a section the
  // loader can find, or every /review in the repo runs with zero project rules.
  it('AGENTS.md has a Code Review section the loader extracts non-empty', () => {
    const agentsMd = readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8');
    const section = extractCodeReviewSection(agentsMd);
    expect(section).not.toBeNull();
    expect(section!.length).toBeGreaterThan(200);
    expect(section).toContain('## Code Review');
    // must stop at the next section, not bleed into it
    expect(section).not.toContain('## GitHub Operations');
  });
});

describe('nestedAncestorDirs', () => {
  it('collects unique non-root ancestor dirs ordered shallow-to-deep', () => {
    expect(
      nestedAncestorDirs([
        'README.md',
        'packages/web-shell/client/components/App.tsx',
        'packages/web-shell/client/hooks/useFoo.ts',
        'apps/admin/index.ts',
      ]),
    ).toEqual([
      'apps',
      'packages',
      'apps/admin',
      'packages/web-shell',
      'packages/web-shell/client',
      'packages/web-shell/client/components',
      'packages/web-shell/client/hooks',
    ]);
  });

  it('rejects absolute, traversal, backslash, empty-segment, and control paths', () => {
    expect(
      nestedAncestorDirs([
        '/etc/passwd',
        '../outside/a.ts',
        'packages/../secret/a.ts',
        'packages/./web/a.ts',
        'packages//web/a.ts',
        'packages\\web\\a.ts',
        'packages/bad\nline/a.ts',
        'packages/bad\0nul/a.ts',
        'ok/src/[id]/page.tsx',
      ]),
    ).toEqual(['ok', 'ok/src', 'ok/src/[id]']);
  });
});

describe('scopeRulesForPaths', () => {
  const combined = [
    '### From AGENTS.md\n\n## Code Review\n- root rule',
    '### From packages/web-shell/AGENTS.md (applies to `packages/web-shell/**`)\n\n## Code Review\n- web-shell rule',
    '### From packages/managed-agent-server/AGENTS.md (applies to `packages/managed-agent-server/**`)\n\n## Code Review\n- java rule',
  ].join('\n\n---\n\n');

  it('keeps root sections and only nested sections matching the target paths', () => {
    const got = scopeRulesForPaths(combined, [
      'packages/web-shell/client/App.tsx',
    ]);
    expect(got).toContain('- root rule');
    expect(got).toContain('- web-shell rule');
    expect(got).not.toContain('- java rule');
  });

  it('does not collide on sibling directory prefixes', () => {
    const got = scopeRulesForPaths(combined, [
      'packages/web-shell-extra/index.ts',
    ]);
    expect(got).toContain('- root rule');
    expect(got).not.toContain('- web-shell rule');
    expect(got).not.toContain('- java rule');
  });

  it('returns empty string when only non-matching nested rules exist', () => {
    const nestedOnly =
      '### From packages/web-shell/AGENTS.md (applies to `packages/web-shell/**`)\n\n## Code Review\n- web-shell rule';
    expect(scopeRulesForPaths(nestedOnly, ['packages/cli/src/index.ts'])).toBe(
      '',
    );
  });

  it('preserves hand-written unscoped rules and fenced --- markers verbatim', () => {
    const withFence = [
      '### From AGENTS.md\n\n## Code Review\n- root rule\n\n```md\n\n---\n\n### From fake/AGENTS.md (applies to `fake/**`)\n```\n- after fence',
      '### From packages/web-shell/AGENTS.md (applies to `packages/web-shell/**`)\n\n## Code Review\n- web-shell rule',
    ].join('\n\n---\n\n');
    const scoped = scopeRulesForPaths(withFence, ['packages/cli/a.ts']);
    expect(scoped).toContain('- after fence');
    expect(scoped).not.toContain('- web-shell rule');

    const custom = 'Never ship `any` in production code.\n';
    expect(scopeRulesForPaths(custom, ['packages/cli/a.ts'])).toBe(custom);
    expect(scopeRulesForPaths(combined, [])).toBe(combined);
  });

  it('does not treat an inline triple-backtick span at line start as an unclosed fence', () => {
    const withInlineTicks = [
      '### From AGENTS.md\n\n## Code Review\n```foo``` inline code at line start',
      '### From packages/web-shell/AGENTS.md (applies to `packages/web-shell/**`)\n\n## Code Review\n- web-shell rule',
    ].join('\n\n---\n\n');
    const scoped = scopeRulesForPaths(withInlineTicks, ['packages/cli/a.ts']);
    expect(scoped).toContain('```foo``` inline code at line start');
    expect(scoped).not.toContain('- web-shell rule');
  });
});

describe('loadCombined and load-rules CLI with nested AGENTS.md / QWEN.md', () => {
  let gitIsolation: ReturnType<typeof isolateHostGitConfig>;
  let savedCwd: string;
  const dirsToClean: string[] = [];

  beforeEach(() => {
    gitIsolation = isolateHostGitConfig();
    savedCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(savedCwd);
    for (const d of dirsToClean.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
    gitIsolation.dispose();
  });

  it('loads root and matching nested AGENTS.md / QWEN.md shallow-to-deep and skips untouched siblings', () => {
    const repo = initRepo({
      'AGENTS.md': '# Root\n## Code Review\n- root agents rule\n',
      'packages/AGENTS.md': '# Pkgs\n## Code Review\n- pkgs shared rule\n',
      'packages/web/AGENTS.md':
        '# Web\n## Code Review\n- web agents rule\n## Other\nignored\n',
      'packages/web/QWEN.md': '# Web Qwen\n## Code Review\n- web qwen rule\n',
      'packages/web/ui/AGENTS.md': '# No review heading here\n## Notes\nx\n',
      'packages/server/AGENTS.md':
        '# Server\n## Code Review\n- server rule must not load\n',
      'packages/web/ui/App.tsx': 'export const App = () => null;\n',
    });
    dirsToClean.push(repo);

    process.chdir(repo);
    const res = loadCombined('main', {
      paths: ['packages/web/ui/App.tsx'],
    });

    expect(res.unread).toEqual([]);
    expect(res.truncatedDirs).toBe(0);
    expect(res.loaded).toEqual([
      'AGENTS.md',
      'packages/AGENTS.md',
      'packages/web/AGENTS.md',
      'packages/web/QWEN.md',
    ]);
    expect(res.combined).toContain('### From AGENTS.md');
    expect(res.combined).toContain(
      '### From packages/AGENTS.md (applies to `packages/**`)',
    );
    expect(res.combined).toContain(
      '### From packages/web/AGENTS.md (applies to `packages/web/**`)',
    );
    expect(res.combined).toContain(
      '### From packages/web/QWEN.md (applies to `packages/web/**`)',
    );
    expect(res.combined).not.toContain('server rule must not load');
    expect(res.combined).not.toContain('ignored');
    expect(res.combined.indexOf('- root agents rule')).toBeLessThan(
      res.combined.indexOf('- pkgs shared rule'),
    );
    expect(res.combined.indexOf('- pkgs shared rule')).toBeLessThan(
      res.combined.indexOf('- web agents rule'),
    );
  });

  it('reads nested rules strictly from trusted baseRef, ignoring PR branch and working tree edits', () => {
    const repo = initRepo({
      'packages/web/AGENTS.md':
        '# Web\n## Code Review\n- trusted base web rule\n',
      'packages/web/App.tsx': 'export const a = 1;\n',
    });
    dirsToClean.push(repo);

    gitIn(repo, 'checkout', '-b', 'pr-branch');
    writeRel(
      repo,
      'packages/web/AGENTS.md',
      '# Web\n## Code Review\n- MALICIOUS PR OVERRIDE\n',
    );
    writeRel(
      repo,
      'packages/newpkg/AGENTS.md',
      '# New\n## Code Review\n- MALICIOUS PR NEW FILE\n',
    );
    writeRel(repo, 'packages/newpkg/index.ts', 'export const x = 1;\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-m', 'untrusted pr changes');

    process.chdir(repo);
    const res = loadCombined('main', {
      paths: ['packages/web/App.tsx', 'packages/newpkg/index.ts'],
    });

    expect(res.loaded).toEqual(['packages/web/AGENTS.md']);
    expect(res.combined).toContain('- trusted base web rule');
    expect(res.combined).not.toContain('MALICIOUS');
  });

  it('ignores committed symlinks and directories named AGENTS.md and keeps literal pathspecs', () => {
    const repo = initRepo({
      'secret.md': '## Code Review\n- secret via symlink\n',
      'src/app/i/AGENTS.md': '## Code Review\n- glob trap rule\n',
      'src/app/[id]/AGENTS.md': '## Code Review\n- literal bracket rule\n',
      'src/app/[id]/page.tsx':
        'export default function Page() { return null; }\n',
      'packages/dirtrap/AGENTS.md/file.txt': 'directory named AGENTS.md\n',
      'packages/dirtrap/index.ts': 'export const x = 1;\n',
    });
    dirsToClean.push(repo);

    mkdirSync(join(repo, 'packages/sym'), { recursive: true });
    symlinkSync('../../secret.md', join(repo, 'packages/sym/AGENTS.md'));
    writeRel(repo, 'packages/sym/index.ts', 'export const y = 1;\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-m', 'add symlink');

    // Run from a subdirectory to also prove `--full-tree` works outside repo root.
    process.chdir(join(repo, 'packages/sym'));
    const res = loadCombined('HEAD', {
      paths: [
        'packages/sym/index.ts',
        'packages/dirtrap/index.ts',
        'src/app/[id]/page.tsx',
      ],
    });

    expect(res.loaded).toEqual(['src/app/[id]/AGENTS.md']);
    expect(res.combined).toContain('- literal bracket rule');
    expect(res.combined).not.toContain('secret via symlink');
    expect(res.combined).not.toContain('glob trap rule');
  });

  it('supports --plan (including renameFrom) and --path in CLI handler and fails closed on corrupt --plan', async () => {
    const repo = initRepo({
      'packages/old-mod/AGENTS.md': '## Code Review\n- old module rule\n',
      'packages/new-mod/AGENTS.md': '## Code Review\n- new module rule\n',
      'packages/other/AGENTS.md': '## Code Review\n- other module rule\n',
      'packages/new-mod/a.ts': 'export const a = 1;\n',
    });
    dirsToClean.push(repo);
    process.chdir(repo);

    const planPath = join(repo, 'plan.json');
    const outPath = join(repo, 'rules.md');
    writeFileSync(
      planPath,
      JSON.stringify({
        files: [
          {
            path: 'packages/new-mod/a.ts',
            renameFrom: 'packages/old-mod/a.ts',
          },
        ],
      }),
    );

    const handler = loadRulesCommand.handler as (
      argv: unknown,
    ) => Promise<void>;
    await handler({ base_ref: 'main', out: outPath, plan: planPath });

    const written = readFileSync(outPath, 'utf8');
    expect(written).toContain('- old module rule');
    expect(written).toContain('- new module rule');
    expect(written).not.toContain('- other module rule');

    const pathOut = join(repo, 'rules-path.md');
    await handler({
      base_ref: 'main',
      out: pathOut,
      path: ['./packages/other/file.ts'],
    });
    const pathWritten = readFileSync(pathOut, 'utf8');
    expect(pathWritten).toContain('- other module rule');
    expect(pathWritten).not.toContain('- new module rule');

    await expect(
      handler({
        base_ref: 'main',
        out: outPath,
        plan: join(repo, 'missing-plan.json'),
      }),
    ).rejects.toThrow(/cannot read plan/);
  });

  it('caps deep ancestor scans while preserving shallowest directories', () => {
    const repo = initRepo({
      'a/AGENTS.md': '## Code Review\n- shallow a rule\n',
      'a/b/c/d/AGENTS.md': '## Code Review\n- deep d rule\n',
      'a/b/c/d/file.ts': 'export const x = 1;\n',
    });
    dirsToClean.push(repo);
    process.chdir(repo);

    const res = loadCombined('main', {
      paths: ['a/b/c/d/file.ts'],
      maxNestedDirs: 2,
    });
    expect(res.truncatedDirs).toBe(2);
    expect(res.loaded).toEqual(['a/AGENTS.md']);
    expect(res.combined).toContain('- shallow a rule');
    expect(res.combined).not.toContain('- deep d rule');
  });

  it('probes nested candidate paths in batches and finds rules in a later batch', () => {
    const dir = Array.from(
      { length: 101 },
      (_, i) => `l${String(i).padStart(3, '0')}`,
    ).join('/');
    const repo = initRepo({
      [`${dir}/AGENTS.md`]: '## Code Review\n- later batch rule\n',
      [`${dir}/file.ts`]: 'export const x = 1;\n',
    });
    dirsToClean.push(repo);
    process.chdir(repo);

    const res = loadCombined('main', { paths: [`${dir}/file.ts`] });
    expect(res.loaded).toEqual([`${dir}/AGENTS.md`]);
    expect(res.combined).toContain('- later batch rule');
  });

  it('treats option-like baseRef and nonexistent baseRef safely without false unread warnings', () => {
    const repo = initRepo({
      'packages/web/AGENTS.md': '## Code Review\n- web rule\n',
      'packages/web/App.tsx': 'export const a = 1;\n',
    });
    dirsToClean.push(repo);
    process.chdir(repo);

    for (const badRef of ['nonexistent-ref-xyz', '--help']) {
      const res = loadCombined(badRef, { paths: ['packages/web/App.tsx'] });
      expect(res.loaded).toEqual([]);
      expect(res.unread).toEqual([]);
      expect(res.combined).toBe('');
    }
  });

  it('loads real nested AGENTS.md from this repository HEAD for web-shell paths', () => {
    process.chdir(repoRoot);
    const res = loadCombined('HEAD', {
      paths: ['packages/web-shell/client/App.tsx'],
    });
    expect(res.loaded).toContain('AGENTS.md');
    expect(res.loaded).toContain('packages/web-shell/AGENTS.md');
    expect(res.loaded).not.toContain('packages/managed-agent-server/AGENTS.md');
    expect(res.combined).toContain(
      '### From packages/web-shell/AGENTS.md (applies to `packages/web-shell/**`)',
    );
  });
});
