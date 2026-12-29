/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Real-git tests for ShellTool commit attribution recognition:
 * - loose commit spellings (control-flow keywords, `time`, absolute and `.exe`
 *   git paths) and cwd-shift guards (`cd`, `git -C`) feeding `Co-authored-by`
 *   trailers;
 * - `isAmendCommit` recognition feeding the amend delta (`preHead..postHead`)
 *   into `attachCommitAttribution`'s `refs/notes/ai-attribution` note.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Config } from '../config/config.js';
import type {
  ShellExecutionConfig,
  ShellExecutionResult,
} from '../services/shellExecutionService.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { ShellTool, ShellToolInvocation } from './shell.js';

const realExecute = vi.hoisted(() => vi.fn());

vi.mock('../services/shellExecutionService.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/shellExecutionService.js')
  >()),
  ShellExecutionService: { execute: realExecute },
}));

const AMEND_COMMAND = 'git commit --amend --no-edit';
const COMMIT_FEATURE = 'git add feature.txt && git commit -m "feature"';
type RepoOpts = Partial<Record<'email' | 'name' | 'seed' | 'subject', string>>;

describe.skipIf(process.platform === 'win32')(
  'ShellTool commit attribution recognition',
  () => {
    let repoDir: string;
    let shellTool: ShellTool;
    let mockConfig: Config;
    let mockAbortSignal: AbortSignal;
    let tempDirs: string[];

    function rawGit(args: string, cwd = repoDir): string {
      return execSync(`git ${args}`, { cwd, encoding: 'utf-8' }).trim();
    }

    function headSha(cwd = repoDir): string {
      return rawGit('rev-parse HEAD', cwd);
    }

    function lastLog(format: string, cwd = repoDir): string {
      return rawGit(`log -1 --pretty=${format}`, cwd);
    }

    function rawCommit(
      file: string,
      text: string,
      subject: string,
      dir = repoDir,
    ) {
      fs.writeFileSync(path.join(dir, file), text);
      rawGit(`add ${file}`, dir);
      rawGit(`commit -q -m "${subject}"`, dir);
    }

    function initRepo(dir: string, opts: RepoOpts = {}): string {
      const { seed = 'seed\n', subject = 'initial commit' } = opts;
      rawGit('init -q --initial-branch=main', dir);
      rawGit(`config user.email ${opts.email ?? 'agent@example.com'}`, dir);
      rawGit(`config user.name ${opts.name ?? 'Agent'}`, dir);
      rawGit('config commit.gpgsign false', dir);
      rawCommit('seed.txt', seed, subject, dir);
      return dir;
    }

    function makeScratchDir(prefix: string): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      tempDirs.push(dir);
      return dir;
    }

    function makeOtherRepo(): string {
      return initRepo(makeScratchDir('qwen-commit-attr-other-'), {
        email: 'other@example.com',
        name: 'Other',
        seed: 'other seed\n',
        subject: 'other seed',
      });
    }

    function writeFeature(stage = false): string {
      fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'work\n');
      if (stage) rawGit('add feature.txt');
      return headSha();
    }

    async function runShellCommand(command: string) {
      const invocation = shellTool.build({ command, is_background: false });
      return invocation.execute(mockAbortSignal);
    }

    function expectFeatureCommitWithTrailer(preHead: string): void {
      expect(headSha()).not.toBe(preHead);
      expect(lastLog('%s')).toBe('feature');
      expect(lastLog('%B')).toContain(
        'Co-authored-by: Qwen-Coder <qwen-coder@alibabacloud.com>',
      );
    }

    async function expectTrailerApplied(command: string, stage = true) {
      const preHead = writeFeature(stage);
      await runShellCommand(command);
      expectFeatureCommitWithTrailer(preHead);
    }

    beforeEach(() => {
      vi.clearAllMocks();
      tempDirs = [];
      vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
      vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');

      realExecute.mockImplementation(
        async (
          commandToExecute: string,
          cwd: string,
          onOutputEvent: (event: { type: 'data'; chunk: string }) => void,
          _signal: AbortSignal,
          _usePty: boolean,
          _config: ShellExecutionConfig,
        ) => {
          const spawned = spawnSync('/bin/bash', ['-c', commandToExecute], {
            cwd,
            encoding: 'utf-8',
            timeout: 30000,
          });
          const output = `${spawned.stdout ?? ''}${spawned.stderr ?? ''}`;
          if (output.length > 0) {
            onOutputEvent({ type: 'data', chunk: output });
          }
          const result: ShellExecutionResult = {
            rawOutput: Buffer.from(output),
            output,
            exitCode: spawned.status,
            signal: null,
            error: null,
            aborted: false,
            pid: 4242,
            executionMethod: 'child_process',
          };
          return { pid: 4242, result: Promise.resolve(result) };
        },
      );

      repoDir = initRepo(
        fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-commit-attr-')),
      );

      mockConfig = {
        getCoreTools: vi.fn().mockReturnValue([]),
        getPermissionsAllow: vi.fn().mockReturnValue([]),
        getPermissionsAsk: vi.fn().mockReturnValue([]),
        getPermissionsDeny: vi.fn().mockReturnValue([]),
        getDisabledTools: vi.fn().mockReturnValue(new Set()),
        getDebugMode: vi.fn().mockReturnValue(false),
        getTargetDir: vi.fn().mockReturnValue(repoDir),
        getSessionId: vi.fn().mockReturnValue('test-session'),
        getWorkspaceContext: vi
          .fn()
          .mockReturnValue(createMockWorkspaceContext(repoDir)),
        storage: {
          getUserSkillsDirs: vi.fn().mockReturnValue([]),
          getProjectTempDir: vi.fn().mockReturnValue(repoDir),
          getProjectDir: vi.fn().mockReturnValue(repoDir),
        },
        getTruncateToolOutputThreshold: vi.fn().mockReturnValue(0),
        getTruncateToolOutputLines: vi.fn().mockReturnValue(0),
        isTruncateToolOutputThresholdExplicit: vi.fn().mockReturnValue(false),
        getPermissionManager: vi.fn().mockReturnValue(undefined),
        getLlmClient: vi.fn(),
        getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
        isInteractive: vi.fn().mockReturnValue(true),
        getGitCoAuthor: vi.fn().mockReturnValue({
          commit: true,
          pr: true,
          name: 'Qwen-Coder',
          email: 'qwen-coder@alibabacloud.com',
        }),
        getCommitAttributionService: vi
          .fn()
          .mockReturnValue(new CommitAttributionService()),
        getShouldUseNodePtyShell: vi.fn().mockReturnValue(false),
        getShellDefaultTimeoutMs: vi.fn().mockReturnValue(undefined),
        getShellHeartbeatIntervalMs: vi.fn().mockReturnValue(undefined),
      } as unknown as Config;

      shellTool = new ShellTool(mockConfig);
      mockAbortSignal = new AbortController().signal;
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      for (const dir of [repoDir, ...tempDirs]) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('attributes a commit spelled behind shell control-flow keywords', async () => {
      await expectTrailerApplied('if true; then git commit -m "feature"; fi');
    });

    it('attributes a commit spelled with an absolute git binary path', async () => {
      const gitPath = execSync('command -v git', { encoding: 'utf-8' }).trim();
      expect(path.isAbsolute(gitPath)).toBe(true);
      await expectTrailerApplied(`${gitPath} commit -m "feature"`);
    });

    it('attributes a commit spelled with a leading `time` keyword', async () => {
      await expectTrailerApplied('time git commit -m "feature"');
    });

    it('attributes a commit spelled with a Windows `.exe` git path', async () => {
      const gitPath = execSync('command -v git', { encoding: 'utf-8' }).trim();
      const exePath = path.join(makeScratchDir('qwen-attr-exe-'), 'git.exe');
      fs.copyFileSync(fs.realpathSync(gitPath), exePath);
      fs.chmodSync(exePath, 0o755);
      await expectTrailerApplied(`${exePath} commit -m "feature"`);
    });

    it('does not certify an absolute `cd` whose target carries an env-var reference', async () => {
      const otherDir = makeOtherRepo();
      fs.writeFileSync(path.join(otherDir, 'work.txt'), 'work\n');
      const repoHeadBefore = headSha();
      const escape = path.relative(repoDir, otherDir);

      await runShellCommand(
        `ESCAPE=${escape} && cd ${repoDir}/$ESCAPE && git add work.txt && git commit -m "escaped work"`,
      );

      expect(lastLog('%s', otherDir)).toBe('escaped work');
      expect(headSha()).toBe(repoHeadBefore);
      expect(lastLog('%B', otherDir)).not.toContain(
        'Co-authored-by: Qwen-Coder',
      );
    });

    it('attributes a commit after an absolute `cd` into the same repo root', async () => {
      await expectTrailerApplied(`cd ${repoDir} && ${COMMIT_FEATURE}`, false);
    });

    it('attributes a commit after an absolute `cd` into a subdirectory of the same repo', async () => {
      const subDir = path.join(repoDir, 'sub');
      fs.mkdirSync(subDir, { recursive: true });
      const preHead = headSha();
      fs.writeFileSync(path.join(subDir, 'feature.txt'), 'work\n');
      await runShellCommand(
        `cd ${subDir} && git add feature.txt && git commit -m "feature"`,
      );
      expectFeatureCommitWithTrailer(preHead);
    });

    it('keeps the cwd-shift latch for an absolute `cd` into a sibling directory sharing the repo prefix', async () => {
      const siblingDir = `${repoDir}-sibling`;
      tempDirs.push(siblingDir);
      fs.mkdirSync(siblingDir, { recursive: true });
      initRepo(siblingDir, { subject: 'sibling seed' });
      fs.writeFileSync(path.join(siblingDir, 'work.txt'), 'sibling work\n');
      const repoHeadBefore = headSha();

      await runShellCommand(
        `cd ${siblingDir} && git add work.txt && git commit -m "sibling work"`,
      );

      expect(lastLog('%s', siblingDir)).toBe('sibling work');
      expect(headSha()).toBe(repoHeadBefore);
      expect(lastLog('%B', siblingDir)).not.toContain(
        'Co-authored-by: Qwen-Coder',
      );
    });

    it.each([
      ['if', 'if git commit -m "feature"; then echo ok; fi'],
      [
        'elif',
        'if false; then echo no; elif git commit -m "feature"; then echo ok; fi',
      ],
      ['else', 'if false; then echo no; else git commit -m "feature"; fi'],
      ['while', 'while git commit -m "feature"; do break; done'],
      ['until', 'until git commit -m "feature"; do break; done'],
      ['do', 'for i in 1; do git commit -m "feature"; done'],
      ['{', '{ git commit -m "feature"; }'],
      ['!', '! git commit -m "feature"'],
    ])(
      'attributes a commit whose segment leads with the noise token `%s`',
      (_token, segment) =>
        expectTrailerApplied(`git add feature.txt && ${segment}`, false),
    );

    it('gives the trailer to a later in-cwd commit after a redirected `git -C <other> commit`', async () => {
      const otherDir = makeOtherRepo();
      fs.writeFileSync(path.join(otherDir, 'work.txt'), 'other work\n');
      rawGit('add work.txt', otherDir);

      await expectTrailerApplied(
        `git -C ${otherDir} commit -m "other work" && ${COMMIT_FEATURE}`,
        false,
      );
      expect(lastLog('%B', otherDir)).not.toContain(
        'Co-authored-by: Qwen-Coder',
      );
    });

    it('keeps recognition conservative when a `cd` hides behind a keyword in a branch that never runs', async () => {
      const otherDir = makeOtherRepo();
      const preHead = writeFeature();

      await runShellCommand(
        `if false; then cd ${otherDir}; fi && ${COMMIT_FEATURE}`,
      );

      expect(headSha()).not.toBe(preHead);
      expect(lastLog('%s')).toBe('feature');
      expect(lastLog('%B')).not.toContain('Co-authored-by: Qwen-Coder');
      expect(lastLog('%s', otherDir)).toBe('other seed');
    });

    it('reports an amend reached through an absolute `cd` to the attribution range', async () => {
      writeFeature();
      await runShellCommand(COMMIT_FEATURE);
      fs.writeFileSync(path.join(repoDir, 'feature.txt'), 'work v2\n');
      const amendSpy = vi.spyOn(
        ShellToolInvocation.prototype as unknown as {
          attachCommitAttribution: (
            cwd: string,
            preHead: string | null,
            isAmend: boolean,
          ) => Promise<string | null>;
        },
        'attachCommitAttribution',
      );

      try {
        await runShellCommand(
          `cd ${repoDir} && git add feature.txt && ${AMEND_COMMAND}`,
        );

        expect(amendSpy).toHaveBeenCalledTimes(1);
        expect(amendSpy.mock.calls[0]![2]).toBe(true);
      } finally {
        amendSpy.mockRestore();
      }
    });

    it.each([
      [
        'control-flow keywords',
        () => 'if true; then git commit --amend --no-edit; fi',
      ],
      [
        'absolute git path',
        () =>
          `${execSync('command -v git', { encoding: 'utf-8' }).trim()} commit --amend --no-edit`,
      ],
      ['leading time keyword', () => 'time git commit --amend --no-edit'],
    ])(
      'uses the amend delta in the attribution note for an amend spelled with %s',
      async (_label, buildCommand) => {
        rawCommit('first.txt', 'first version\n', 'add first');
        rawCommit('second.txt', 'second version\n', 'add second');
        fs.writeFileSync(path.join(repoDir, 'first.txt'), 'first amended\n');
        rawGit('add first.txt');
        mockConfig
          .getCommitAttributionService()
          .recordEdit(
            path.join(repoDir, 'first.txt'),
            'first version\n',
            'first amended\n',
          );

        await runShellCommand(buildCommand());

        const note = JSON.parse(
          rawGit('notes --ref=refs/notes/ai-attribution show HEAD'),
        );
        expect(Object.keys(note.files)).toEqual(['first.txt']);
      },
    );
  },
);
