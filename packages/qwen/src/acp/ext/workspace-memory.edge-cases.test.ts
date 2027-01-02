/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { truncateIndexContent, type Config } from '@qwen-code/core';
import {
  createWorkspaceMemoryHandlers,
  withMemoryIndexLock,
  type WorkspaceMemoryHost,
  type WorkspaceMemoryModelRequest,
} from './workspace-memory.js';

function createFakeConfig(options: {
  cwd: string;
  projectMemoryDir: string;
}): Config {
  return {
    getSessionId: () => 'session-1',
    getWorkingDir: () => options.cwd,
    getTargetDir: () => options.cwd,
    isAutoMemoryEnabled: () => true,
    isAutoMemoryProjectScopeEnabled: () => true,
    isAutoMemoryUserScopeEnabled: () => true,
    dispose: vi.fn(async () => {}),
    storage: {
      getProjectMemoryTempDir: () => options.projectMemoryDir,
    },
  } as unknown as Config;
}

const CONFIG_HOME_DIR_OVERRIDE_KEY = Symbol.for('cli.configHomeDirOverride');

describe('workspace memory edge cases', () => {
  let root: string;
  let workspace: string;
  let configHome: string;
  let projectMem: string;
  let userMem: string;
  let prevConfigHomeOverride: string | undefined;

  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ws-mem-edge-')),
    );
    workspace = path.join(root, 'workspace');
    configHome = path.join(root, 'qwen-home');
    projectMem = path.join(configHome, 'projects', 'ws', 'memory');
    userMem = path.join(configHome, 'memory');
    await Promise.all([
      fs.mkdir(workspace, { recursive: true }),
      fs.mkdir(configHome, { recursive: true }),
    ]);
    const globalObj = globalThis as Record<symbol, string | undefined>;
    prevConfigHomeOverride = globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY];
    globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY] = configHome;
  });

  afterEach(async () => {
    const globalObj = globalThis as Record<symbol, string | undefined>;
    if (prevConfigHomeOverride === undefined) {
      delete globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY];
    } else {
      globalObj[CONFIG_HOME_DIR_OVERRIDE_KEY] = prevConfigHomeOverride;
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  function setup(
    runModel: (req: WorkspaceMemoryModelRequest) => Promise<string>,
  ) {
    const config = createFakeConfig({
      cwd: workspace,
      projectMemoryDir: projectMem,
    });
    const host: WorkspaceMemoryHost = {
      getActiveSessionIds: () => ['s1'],
      getSessionConfig: (id) => (id === 's1' ? config : undefined),
      getPrimaryDirectory: () => workspace,
      isWorkspaceTrusted: () => true,
      runModel,
    };
    const handlers = Object.fromEntries(createWorkspaceMemoryHandlers(host));
    return {
      remember: (params: unknown) =>
        handlers[SERVE_CONTROL_EXT_METHODS.workspaceMemoryRemember]!(params),
      forget: (params: unknown) =>
        handlers[SERVE_CONTROL_EXT_METHODS.workspaceMemoryForget]!(params),
    };
  }

  it('rejects symlinked MEMORY.md before creating or deleting topic files', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    const outsideIndex = path.join(root, 'outside-index.md');
    await fs.writeFile(outsideIndex, 'outside', 'utf8');
    await fs.symlink(outsideIndex, path.join(projectMem, 'MEMORY.md'));
    const existingTopic = path.join(projectMem, 'keep.md');
    await fs.writeFile(
      existingTopic,
      '---\nname: keep\ndescription: Keep me\nmetadata:\n  type: project\n---\n\nKeep me.\n',
      'utf8',
    );

    const api = setup(async (req) =>
      req.forkLabel === 'workspace_memory_remember'
        ? JSON.stringify({
            action: 'create',
            scope: 'project',
            type: 'project',
            name: 'new-topic',
            description: 'Should not be written',
            content: 'Should not be written.',
          })
        : JSON.stringify({ ids: ['project/keep.md'] }),
    );

    await expect(
      api.remember({ cwd: workspace, content: 'save', scope: 'project' }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'remember_path_escape' },
    });
    await expect(
      fs.access(path.join(projectMem, 'new-topic.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(
      api.forget({ cwd: workspace, query: 'keep', scope: 'project' }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'forget_failed' },
    });
    expect(await fs.readFile(existingTopic, 'utf8')).toContain('Keep me.');
  });

  it('allows symlinked user memory root (dotfiles layout) while rejecting symlinked project root', async () => {
    const dotfilesTarget = path.join(root, 'dotfiles-memory');
    const projectTarget = path.join(root, 'outside-project-memory');
    await Promise.all([
      fs.mkdir(dotfilesTarget, { recursive: true }),
      fs.mkdir(projectTarget, { recursive: true }),
      fs.mkdir(path.dirname(projectMem), { recursive: true }),
    ]);
    await fs.symlink(dotfilesTarget, userMem);
    await fs.symlink(projectTarget, projectMem);

    const api = setup(async (req) => {
      if (req.forkLabel === 'workspace_memory_forget') {
        return JSON.stringify({ ids: ['user/editor.md'] });
      }
      const scope = req.prompt.includes('allowedScopes: project')
        ? 'project'
        : 'user';
      return (
        'Note {dotfiles-note} before JSON:\n' +
        JSON.stringify({
          action: 'create',
          scope,
          type: scope,
          name: 'editor',
          description: 'Uses Neovim',
          content: 'Uses Neovim.',
        })
      );
    });

    await api.remember({
      cwd: workspace,
      content: 'I use Neovim',
      scope: 'user',
    });
    expect(
      await fs.readFile(path.join(dotfilesTarget, 'editor.md'), 'utf8'),
    ).toContain('Uses Neovim.');
    expect(
      await fs.readFile(path.join(dotfilesTarget, 'MEMORY.md'), 'utf8'),
    ).toContain('(editor.md)');

    const forgotten = await api.forget({
      cwd: workspace,
      query: 'Neovim',
      scope: 'user',
    });
    expect(forgotten).toMatchObject({
      summary: 'Forgot 1 memory.',
      touchedScopes: ['user'],
    });
    await expect(
      fs.access(path.join(dotfilesTarget, 'editor.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(
      api.remember({
        cwd: workspace,
        content: 'Project fact',
        scope: 'project',
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'remember_path_escape' },
    });
  });

  it('bounds candidate prompt bytes while keeping candidate ids addressable', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    const bigBody = 'z'.repeat(8 * 1024);
    for (let i = 0; i < 12; i++) {
      await fs.writeFile(
        path.join(projectMem, `mem-${i}.md`),
        `---\nname: mem-${i}\ndescription: Large memory ${i}\nmetadata:\n  type: project\n---\n\n${bigBody}\n`,
        'utf8',
      );
    }

    let capturedPrompt = '';
    const api = setup(async (req) => {
      capturedPrompt = req.prompt;
      return JSON.stringify({ ids: ['project/mem-11.md'] });
    });

    const res = await api.forget({
      cwd: workspace,
      query: 'mem-11',
      scope: 'project',
    });
    expect(res).toMatchObject({ summary: 'Forgot 1 memory.' });
    expect(Buffer.byteLength(capturedPrompt, 'utf8')).toBeLessThan(40 * 1024);
    expect(capturedPrompt).toContain('project/mem-11.md');
  });

  it('ranks >400 candidates by query tokens and reports truncation on empty forget', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    const oldestFile = path.join(projectMem, 'ancient-pnpm-rule.md');
    await fs.writeFile(
      oldestFile,
      '---\nname: ancient-pnpm-rule\ndescription: Always use pnpm\nmetadata:\n  type: project\n---\n\nUse pnpm for packages.\n',
      'utf8',
    );
    const oldTime = new Date(Date.now() - 86_400_000);
    await fs.utimes(oldestFile, oldTime, oldTime);

    await Promise.all(
      Array.from({ length: 405 }, (_, i) =>
        fs.writeFile(
          path.join(projectMem, `filler-${String(i).padStart(3, '0')}.md`),
          `---\nname: filler-${i}\ndescription: Unrelated note ${i}\nmetadata:\n  type: project\n---\n\nFiller ${i}.\n`,
          'utf8',
        ),
      ),
    );

    const prompts: string[] = [];
    let mode: 'match' | 'miss' = 'match';
    const api = setup(async (req) => {
      prompts.push(req.prompt);
      return mode === 'match'
        ? JSON.stringify({ ids: ['project/ancient-pnpm-rule.md'] })
        : JSON.stringify({ ids: [] });
    });

    // Natural-language query does not appear verbatim as one substring, yet
    // token scoring surfaces the oldest matching file ahead of 405 newer ones.
    const matched = await api.forget({
      cwd: workspace,
      query: 'please remove my old pnpm package preference',
      scope: 'project',
    });
    expect(matched).toMatchObject({ summary: 'Forgot 1 memory.' });
    expect(prompts[0]).toContain('project/ancient-pnpm-rule.md');
    expect(prompts[0]).toContain('showing ');

    mode = 'miss';
    const missed = await api.forget({
      cwd: workspace,
      query: 'something totally absent',
      scope: 'project',
    });
    expect((missed as { summary: string }).summary).toContain('Searched ');
    expect((missed as { summary: string }).summary).toContain(' of 405 ');
  });

  it('refuses updating a candidate whose body was omitted for byte budget (R1-6)', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    const hugeBody = 'h'.repeat(34 * 1024);
    const hugeFile = path.join(projectMem, 'huge-spec.md');
    await fs.writeFile(
      hugeFile,
      `---\nname: huge-spec\ndescription: Large design spec\nmetadata:\n  type: project\n---\n\n${hugeBody}\n`,
      'utf8',
    );

    let capturedPrompt = '';
    const api = setup(async (req) => {
      capturedPrompt = req.prompt;
      return JSON.stringify({
        action: 'update',
        target: 'project/huge-spec.md',
        scope: 'project',
        type: 'project',
        name: 'huge-spec',
        description: 'Truncated replacement',
        content: 'Short replacement that would wipe the 34 KB body.',
      });
    });

    await expect(
      api.remember({
        cwd: workspace,
        content: 'Add a note to huge-spec',
        scope: 'project',
      }),
    ).rejects.toMatchObject({
      code: -32099,
      data: { errorKind: 'remember_no_update' },
    });
    expect(capturedPrompt).toContain('"contentOmitted":true');
    expect(await fs.readFile(hugeFile, 'utf8')).toContain(hugeBody);
  });

  it('does not let a large user-scope block starve equal-score or unmatched project candidates out of the byte budget (R2-2, R3-8)', async () => {
    await Promise.all([
      fs.mkdir(userMem, { recursive: true }),
      fs.mkdir(projectMem, { recursive: true }),
    ]);
    // Pad each user-scope description so 200 entries exceed the 32 KiB prompt
    // budget by ~25 KiB regardless of minor length changes, ensuring both the
    // equal-score matched query and the unmatched query fail without interleave.
    const pad = 'x'.repeat(210);
    const older = new Date(Date.now() - 120_000);
    const projectTarget = path.join(projectMem, 'proj-deploy-rule.md');
    await fs.writeFile(
      projectTarget,
      '---\nname: proj-deploy-rule\ndescription: Project deploy rule\nmetadata:\n  type: project\n---\n\nProject deploy rule.\n',
      'utf8',
    );
    await fs.utimes(projectTarget, older, older);
    await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        fs.writeFile(
          path.join(projectMem, `proj-note-${String(i).padStart(3, '0')}.md`),
          `---\nname: proj-note-${i}\ndescription: Generic project note ${i}\nmetadata:\n  type: project\n---\n\nProject note ${i}.\n`,
          'utf8',
        ),
      ),
    );
    await Promise.all(
      Array.from({ length: 201 }, (_, i) =>
        fs.writeFile(
          path.join(userMem, `user-deploy-${String(i).padStart(3, '0')}.md`),
          `---\nname: user-deploy-${i}\ndescription: User deploy preference ${i} ${pad}\nmetadata:\n  type: user\n---\n\nUser deploy note ${i}.\n`,
          'utf8',
        ),
      ),
    );

    const prompts: string[] = [];
    let nextIds: string[] = ['project/proj-deploy-rule.md'];
    const api = setup(async (req) => {
      prompts.push(req.prompt);
      return JSON.stringify({ ids: nextIds });
    });

    const equalScoreRes = await api.forget({
      cwd: workspace,
      query: 'deploy',
    });
    const matchedProjPos = prompts[0]!.indexOf('project/proj-deploy-rule.md');
    const matchedUserCountBefore =
      prompts[0]!.slice(0, matchedProjPos).match(/"id":"user\/user-deploy-/g)
        ?.length ?? 0;
    expect(matchedProjPos).toBeGreaterThan(-1);
    expect(matchedUserCountBefore).toBeLessThanOrEqual(2);
    expect(equalScoreRes).toMatchObject({
      summary: 'Forgot 1 memory.',
      touchedScopes: ['project'],
    });

    // Unmatched query must also interleave project candidates early in the 32 KiB window.
    nextIds = [];
    await api.forget({
      cwd: workspace,
      query: 'totally-unmatched-needle',
    });
    const unmatchedProjPos = prompts[1]!.indexOf('"id":"project/proj-note-');
    const unmatchedUserCountBefore =
      prompts[1]!.slice(0, unmatchedProjPos).match(/"id":"user\/user-deploy-/g)
        ?.length ?? 0;
    expect(unmatchedProjPos).toBeGreaterThan(-1);
    expect(unmatchedUserCountBefore).toBeLessThanOrEqual(2);
  });

  it('caps query scoring tokens so beyond-cap tokens do not outrank within-cap matches (R2-4)', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    const earlyFile = path.join(projectMem, 'early-match.md');
    const lateFile = path.join(projectMem, 'late-match.md');
    await fs.writeFile(
      earlyFile,
      '---\nname: early-match\ndescription: Matches token00\nmetadata:\n  type: project\n---\n\nContains token00.\n',
      'utf8',
    );
    const older = new Date(Date.now() - 60_000);
    await fs.utimes(earlyFile, older, older);
    await fs.writeFile(
      lateFile,
      '---\nname: late-match\ndescription: Matches token70\nmetadata:\n  type: project\n---\n\nContains token70.\n',
      'utf8',
    );

    let capturedPrompt = '';
    const api = setup(async (req) => {
      capturedPrompt = req.prompt;
      return JSON.stringify({ ids: [] });
    });
    const query = Array.from(
      { length: 75 },
      (_, i) => `token${String(i).padStart(2, '0')}`,
    ).join(' ');
    await api.forget({ cwd: workspace, query, scope: 'project' });

    const earlyIdx = capturedPrompt.indexOf('project/early-match.md');
    const lateIdx = capturedPrompt.indexOf('project/late-match.md');
    expect(earlyIdx).toBeGreaterThan(-1);
    expect(lateIdx).toBeGreaterThan(-1);
    expect(earlyIdx).toBeLessThan(lateIdx);
  });

  it('serializes MEMORY.md updates across independent handler instances via cross-process index lock (R2-3)', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    const total = 12;
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    await Promise.all(
      Array.from({ length: total }, (_, i) => {
        // Each call uses its own createWorkspaceMemoryHandlers instance (distinct
        // in-process dirLocks Map), so only .memory-index.lock + CAS protect MEMORY.md.
        const api = setup(async () => {
          arrived++;
          if (arrived === total) release();
          await gate;
          return JSON.stringify({
            action: 'create',
            scope: 'project',
            type: 'project',
            name: `concurrent-entry-${i}`,
            description: `Concurrent description ${i}`,
            content: `Concurrent body ${i}.`,
          });
        });
        return api.remember({
          cwd: workspace,
          content: `Fact ${i}`,
          scope: 'project',
        });
      }),
    );

    const index = await fs.readFile(path.join(projectMem, 'MEMORY.md'), 'utf8');
    for (let i = 0; i < total; i++) {
      expect(index).toContain(`(concurrent-entry-${i}.md)`);
    }
  });

  it('quotes YAML-special frontmatter scalars, promotes updated over-cap entries, and bounds lock/metadata edge cases (R3-4, R3-6, R3-9, R3-11, R3-12)', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    // Seed 210 index entries with target sitting past line 200.
    const lines: string[] = [];
    for (let i = 1; i <= 209; i++) {
      lines.push(`- [item-${i}](item-${i}.md) — Filler entry ${i}`);
    }
    lines.push('- [tail-entry](tail-entry.md) — Old tail description');
    await fs.writeFile(
      path.join(projectMem, 'MEMORY.md'),
      `${lines.join('\n')}\n`,
      'utf8',
    );
    const tailFile = path.join(projectMem, 'tail-entry.md');
    await fs.writeFile(
      tailFile,
      '---\nname: tail-entry\ndescription: Old tail description\nmetadata:\n  type: project\n---\n\nOld body.\n',
      'utf8',
    );
    // Oversized description must not evict tail-entry from candidate packing.
    await fs.writeFile(
      path.join(projectMem, 'giant-meta.md'),
      `---\nname: giant-meta\ndescription: ${'d'.repeat(40_000)}\nmetadata:\n  type: project\n---\n\nBody.\n`,
      'utf8',
    );

    const api = setup(async () =>
      JSON.stringify({
        action: 'update',
        target: 'project/tail-entry.md',
        scope: 'project',
        type: 'project',
        name: 'Rule: pnpm',
        description: 'Decision: use pnpm for JS',
        content: 'Always use pnpm.',
      }),
    );

    await api.remember({
      cwd: workspace,
      content: 'Update tail-entry',
      scope: 'project',
    });

    // R3-6: colon-space scalar is valid YAML with 0 parse errors.
    const saved = await fs.readFile(tailFile, 'utf8');
    const fmMatch = saved.match(/^---\n([\s\S]*?)\n---/);
    expect(fmMatch).not.toBeNull();
    const doc = parseDocument(fmMatch![1]!, { schema: 'core' });
    expect(doc.errors).toEqual([]);
    expect((doc.toJS() as Record<string, unknown>)['description']).toBe(
      'Decision: use pnpm for JS',
    );

    // R3-9: updated over-cap entry is promoted into the loaded prefix.
    const updatedIndex = await fs.readFile(
      path.join(projectMem, 'MEMORY.md'),
      'utf8',
    );
    expect(truncateIndexContent(updatedIndex)).toContain(
      '- [Rule: pnpm](tail-entry.md) — Decision: use pnpm for JS',
    );

    // R3-4 & R3-11: regular-file stale lock times out cleanly (no spin) and
    // stale lock directory is reclaimed.
    const lockPath = path.join(projectMem, '.memory-index.lock');
    await fs.writeFile(lockPath, 'not a dir', 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(lockPath, oldTime, oldTime);
    await expect(
      withMemoryIndexLock(projectMem, async () => 'ok', {
        staleMs: 20,
        timeoutMs: 80,
      }),
    ).rejects.toThrow(/Timed out waiting for MEMORY\.md index lock/);

    // AbortSignal stops waiting immediately.
    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    await expect(
      withMemoryIndexLock(projectMem, async () => 'ok', {
        signal: ac.signal,
        timeoutMs: 5_000,
      }),
    ).rejects.toThrow(/cancelled/);
    await fs.rm(lockPath, { force: true });

    // Stale directory lock is reclaimed cleanly.
    await fs.mkdir(lockPath);
    await fs.utimes(lockPath, oldTime, oldTime);
    await expect(
      withMemoryIndexLock(projectMem, async () => 'reclaimed', {
        staleMs: 20,
        timeoutMs: 200,
      }),
    ).resolves.toBe('reclaimed');
  });

  it('parses block and folded YAML frontmatter scalars and verifies lock ownership on stale-steal release (R5-2, R5-3)', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    await fs.writeFile(
      path.join(projectMem, 'literal-note.md'),
      [
        '---',
        'name: literal-note',
        'description: |',
        '  Always deploy via staging first',
        'metadata:',
        '  type: project',
        '---',
        '',
        'Deploy staging first.',
        '',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(projectMem, 'folded-note.md'),
      [
        '---',
        'name: folded-note',
        'description: >-',
        '  Prefer vitest over jest',
        '  for unit tests',
        'type: feedback',
        '---',
        '',
        'Use vitest.',
        '',
      ].join('\n'),
      'utf8',
    );

    let capturedPrompt = '';
    const api = setup(async (req) => {
      capturedPrompt = req.prompt;
      return JSON.stringify({ ids: [] });
    });
    await api.forget({ cwd: workspace, query: 'staging', scope: 'project' });
    expect(capturedPrompt).toContain('Always deploy via staging first');
    expect(capturedPrompt).toContain('Prefer vitest over jest for unit tests');
    expect(capturedPrompt).not.toContain('"description":"|"');
    expect(capturedPrompt).not.toContain('"description":">-"');

    // R5-3: when B steals a stale lock from live holder A, A's exit must not
    // delete B's lock and let C enter before B finishes.
    let releaseA!: () => void;
    let releaseB!: () => void;
    let aEntered!: () => void;
    let bEntered!: () => void;
    const aEnteredP = new Promise<void>((r) => {
      aEntered = r;
    });
    const bEnteredP = new Promise<void>((r) => {
      bEntered = r;
    });
    let bDone = false;
    let cEnteredBeforeBDone = false;

    const pA = withMemoryIndexLock(
      projectMem,
      async () => {
        aEntered();
        await new Promise<void>((r) => {
          releaseA = r;
        });
      },
      { staleMs: 30, timeoutMs: 2_000 },
    );
    await aEnteredP;
    await new Promise((r) => setTimeout(r, 50));

    const pB = withMemoryIndexLock(
      projectMem,
      async () => {
        bEntered();
        await new Promise<void>((r) => {
          releaseB = r;
        });
        bDone = true;
      },
      { staleMs: 30, timeoutMs: 2_000 },
    );
    await bEnteredP;

    // A releases after B stole the lock; A must not remove B's lock.
    releaseA();
    await pA;

    const pC = withMemoryIndexLock(
      projectMem,
      async () => {
        cEnteredBeforeBDone = !bDone;
      },
      { staleMs: 500, timeoutMs: 2_000 },
    );
    await new Promise((r) => setTimeout(r, 60));
    releaseB();
    await Promise.all([pB, pC]);
    expect(cEnteredBeforeBDone).toBe(false);
  });

  it('preserves full content for high-ranked matches when 400 candidates compete for the 32 KiB budget and handles ENOENT/partial errors during batch forget', async () => {
    await Promise.all([
      fs.mkdir(userMem, { recursive: true }),
      fs.mkdir(projectMem, { recursive: true }),
    ]);

    // Seed 200 user + 199 project low-score notes (matching common token "note")
    // plus 1 exact-phrase high-score project match with a ~20 KiB body (> 16 KiB
    // half-budget, <= 32 KiB full budget) created at 0o600 (R7-2, R7-3).
    const exactBody = `${'Production canary rollouts require a 30-minute bake window with zero 5xx spikes before promoting to 100% traffic. '.repeat(180)}END-MARKER`;
    const exactFile = path.join(projectMem, 'canary-rollout.md');
    await fs.writeFile(
      exactFile,
      [
        '---',
        'name: canary-rollout',
        'description: Canary rollout bake window note',
        'metadata:',
        '  type: project',
        '---',
        '',
        exactBody,
        '',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o600 },
    );
    await Promise.all([
      ...Array.from({ length: 200 }, (_, i) =>
        fs.writeFile(
          path.join(userMem, `note-${String(i).padStart(3, '0')}.md`),
          `---\nname: user-note-${i}\ndescription: Generic note ${i} about misc topic\nmetadata:\n  type: user\n---\n\nShort note ${i}.\n`,
          'utf8',
        ),
      ),
      ...Array.from({ length: 199 }, (_, i) =>
        fs.writeFile(
          path.join(projectMem, `note-${String(i).padStart(3, '0')}.md`),
          `---\nname: proj-note-${i}\ndescription: Generic note ${i} about misc topic\nmetadata:\n  type: project\n---\n\nShort note ${i}.\n`,
          'utf8',
        ),
      ),
    ]);

    let rememberPrompt = '';
    const api = setup(async (req) => {
      if (req.prompt.includes('Store the user memory request')) {
        rememberPrompt = req.prompt;
        return JSON.stringify({
          action: 'update',
          target: 'project/canary-rollout.md',
          scope: 'project',
          name: 'canary-rollout',
          description: 'Canary rollout 45-minute bake window note',
          type: 'project',
          content: 'Updated: 45-minute bake window before 100% traffic.',
        });
      }
      return JSON.stringify({
        ids: ['project/canary-rollout.md', 'project/note-000.md'],
      });
    });

    // Exact match receives full content (not contentOmitted) even when all 400
    // user + project candidates compete for the 32 KiB prompt budget.
    const remRes = await api.remember({
      cwd: workspace,
      content: 'Update canary rollout bake window note to 45 minutes',
    });
    expect(rememberPrompt).toContain(exactBody);
    expect(rememberPrompt).toContain('"id":"user/note-');
    expect(rememberPrompt).not.toContain(
      '"id":"project/canary-rollout.md","scope":"project","type":"project","name":"canary-rollout","description":"Canary rollout bake window note","contentOmitted":true',
    );
    expect(remRes.filesTouched).toEqual([exactFile]);
    expect(await fs.readFile(exactFile, 'utf8')).toContain(
      '45-minute bake window',
    );
    if (process.platform !== 'win32') {
      const updatedStat = await fs.stat(exactFile);
      expect(updatedStat.mode & 0o777).toBe(0o600);
      const createdApi = setup(async () =>
        JSON.stringify({
          action: 'create',
          scope: 'project',
          name: 'private-note',
          description: 'Private note',
          type: 'project',
          content: 'Sensitive memory.',
        }),
      );
      const createdRes = await createdApi.remember({
        cwd: workspace,
        content: 'Remember sensitive note',
        scope: 'project',
      });
      const createdStat = await fs.stat(createdRes.filesTouched[0]!);
      expect(createdStat.mode & 0o777).toBe(0o600);
      await fs.unlink(createdRes.filesTouched[0]!);
    }

    // Batch forget: ENOENT during unlink skips gracefully without failing, and
    // a later unlink error still cleans up MEMORY.md for already-unlinked files.
    await fs.writeFile(
      path.join(projectMem, 'MEMORY.md'),
      [
        '- [canary-rollout](canary-rollout.md) — Canary rollout 45-minute bake window note',
        '- [proj-note-0](note-000.md) — Generic note 0 about misc topic',
        '',
      ].join('\n'),
      'utf8',
    );
    const origUnlink = fs.unlink.bind(fs);
    let unlinkCalls = 0;
    const unlinkSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (p) => {
      unlinkCalls++;
      if (String(p).endsWith('note-000.md') && unlinkCalls === 2) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return origUnlink(p);
    });
    try {
      const forgetRes = await api.forget({
        cwd: workspace,
        query: 'canary rollout note',
        scope: 'project',
      });
      expect(forgetRes.removedEntries).toHaveLength(1);
      expect(forgetRes.summary).toContain('Skipped 1 memory file(s)');
      const indexAfter = await fs.readFile(
        path.join(projectMem, 'MEMORY.md'),
        'utf8',
      );
      expect(indexAfter).not.toContain('(canary-rollout.md)');
      expect(indexAfter).toContain('(note-000.md)');
    } finally {
      unlinkSpy.mockRestore();
    }

    // Mid-batch hard unlink error still strips already-deleted entries from MEMORY.md.
    await fs.writeFile(
      path.join(projectMem, 'canary-rollout.md'),
      '---\nname: canary-rollout\ndescription: Canary rollout note\nmetadata:\n  type: project\n---\n\nCanary.\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(projectMem, 'MEMORY.md'),
      [
        '- [canary-rollout](canary-rollout.md) — Canary rollout note',
        '- [proj-note-0](note-000.md) — Generic note 0 about misc topic',
        '',
      ].join('\n'),
      'utf8',
    );
    const hardErrSpy = vi.spyOn(fs, 'unlink').mockImplementation(async (p) => {
      if (String(p).endsWith('note-000.md')) {
        const err = new Error('EACCES') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origUnlink(p);
    });
    try {
      await expect(
        api.forget({
          cwd: workspace,
          query: 'canary rollout note',
          scope: 'project',
        }),
      ).rejects.toMatchObject({
        code: -32099,
        data: { errorKind: 'forget_failed' },
      });
      const indexAfterFail = await fs.readFile(
        path.join(projectMem, 'MEMORY.md'),
        'utf8',
      );
      expect(indexAfterFail).not.toContain('(canary-rollout.md)');
      expect(indexAfterFail).toContain('(note-000.md)');
    } finally {
      hardErrSpy.mockRestore();
    }
  });

  it('caps multiple medium memories at the 16 KiB half-budget so tail metadata remains visible', async () => {
    await fs.mkdir(projectMem, { recursive: true });
    const mediumBody =
      'Medium memory detail for rollout policy checks. '.repeat(85); // ~4 KiB each
    await Promise.all([
      ...Array.from({ length: 12 }, (_, i) =>
        fs.writeFile(
          path.join(projectMem, `med-${String(i).padStart(2, '0')}.md`),
          `---\nname: med-${i}\ndescription: Rollout policy ${i}\nmetadata:\n  type: project\n---\n\n${mediumBody}\n`,
          'utf8',
        ),
      ),
      ...Array.from({ length: 20 }, (_, i) =>
        fs.writeFile(
          path.join(projectMem, `tail-${String(i).padStart(2, '0')}.md`),
          `---\nname: tail-${i}\ndescription: Tail note ${i}\nmetadata:\n  type: project\n---\n\nShort tail ${i}.\n`,
          'utf8',
        ),
      ),
    ]);

    let capturedPrompt = '';
    const api = setup(async (req) => {
      capturedPrompt = req.prompt;
      return JSON.stringify({ ids: [] });
    });

    await api.forget({
      cwd: workspace,
      query: 'rollout policy',
      scope: 'project',
    });

    // At most ~4 medium (~4 KiB) bodies fit in the 16 KiB half-budget;
    // remaining medium entries degrade to contentOmitted so all 20 tail entries
    // stay visible as metadata within the 32 KiB cap.
    expect(capturedPrompt).toContain('"contentOmitted":true');
    for (let i = 0; i < 20; i++) {
      expect(capturedPrompt).toContain(
        `"id":"project/tail-${String(i).padStart(2, '0')}.md"`,
      );
    }
  });
});
