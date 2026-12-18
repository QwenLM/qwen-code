/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { SimpleGit } from 'simple-git';

interface RepoLayout {
  gitDir: string;
  commonDir: string;
  excludePath: string;
  indexPath: string;
}

export class GitRepoLayout {
  private repoLayoutPromise: Promise<RepoLayout | null> | undefined;

  constructor(
    private readonly sourceRepoPath: string,
    private readonly getGit: () => Promise<SimpleGit>,
  ) {}

  private async computeRepoLayout(): Promise<RepoLayout | null> {
    const git = await this.getGit();
    let rawFlexible: string;
    try {
      rawFlexible = await git.raw([
        'rev-parse',
        '--absolute-git-dir',
        '--git-common-dir',
        '--git-path',
        'info/exclude',
        '--git-path',
        'index',
      ]);
    } catch {
      return null;
    }
    const stripTrailingLineEnding = (value: string): string =>
      value.replace(/\r?\n$/, '');
    const body = stripTrailingLineEnding(rawFlexible);
    const lines = body.split('\n').map((line) => line.replace(/\r$/, ''));
    let gitDirRaw: string;
    let commonDirRaw: string;
    let excludeRel: string;
    let indexRel: string;
    if (lines.length === 4) {
      gitDirRaw = lines[0]!;
      commonDirRaw = lines[1]!;
      excludeRel = lines[2]!;
      indexRel = lines[3]!;
    } else {
      // A repository path containing a newline splits the combined answer
      // across lines, so fall back to the single-value queries in parallel.
      const [gitDirOut, commonDirOut, excludeOut, indexOut] = await Promise.all(
        [
          git
            .raw(['rev-parse', '--absolute-git-dir'])
            .then((out) => out.replace(/\r?\n$/, ''))
            .catch(() => ''),
          git
            .raw(['rev-parse', '--git-common-dir'])
            .then((out) => out.trim())
            .catch(() => ''),
          git
            .raw(['rev-parse', '--git-path', 'info/exclude'])
            .then((out) => out.trim())
            .catch(() => ''),
          git
            .raw(['rev-parse', '--git-path', 'index'])
            .then((out) => out.trim())
            .catch(() => ''),
        ],
      );
      gitDirRaw = gitDirOut.trim();
      commonDirRaw = commonDirOut;
      excludeRel = excludeOut;
      indexRel = indexOut;
    }
    if (
      gitDirRaw.length === 0 ||
      commonDirRaw.length === 0 ||
      excludeRel.length === 0 ||
      indexRel.length === 0
    ) {
      return null;
    }
    const resolveGitPath = (value: string): string =>
      path.isAbsolute(value) ? value : path.resolve(this.sourceRepoPath, value);
    return {
      gitDir: resolveGitPath(gitDirRaw),
      commonDir: resolveGitPath(commonDirRaw),
      excludePath: resolveGitPath(excludeRel),
      indexPath: resolveGitPath(indexRel),
    };
  }

  get(): Promise<RepoLayout | null> {
    if (!this.repoLayoutPromise) {
      const pending = this.computeRepoLayout();
      this.repoLayoutPromise = pending;
      const clearIfUnusable = (layout: RepoLayout | null): void => {
        if (!layout && this.repoLayoutPromise === pending) {
          this.repoLayoutPromise = undefined;
        }
      };
      void pending.then(clearIfUnusable, () => clearIfUnusable(null));
    }
    return this.repoLayoutPromise;
  }

  async getCommonDir(): Promise<string> {
    const layout = await this.get().catch(() => null);
    if (layout) return layout.commonDir;
    const commonDir = (
      await (await this.getGit()).raw(['rev-parse', '--git-common-dir'])
    ).trim();
    return path.isAbsolute(commonDir)
      ? commonDir
      : path.resolve(this.sourceRepoPath, commonDir);
  }

  async getExcludePath(): Promise<string> {
    const layout = await this.get().catch(() => null);
    if (layout) return layout.excludePath;
    const git = await this.getGit();
    const excludeRel = (
      await git.raw(['rev-parse', '--git-path', 'info/exclude'])
    ).trim();
    return path.resolve(this.sourceRepoPath, excludeRel);
  }
}
