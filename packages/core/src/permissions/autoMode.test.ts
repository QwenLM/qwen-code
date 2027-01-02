/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyAutoModeDecision,
  decorateAutoModeFallbackConfirmation,
  decorateClassifierUnavailableConfirmation,
  evaluateAutoMode,
  formatClassifierBlockMessage,
  formatClassifierUnavailableFallbackMessage,
  getAutoModeActionFingerprint,
  getAutoModePermissionDeniedReason,
  isAutoModeProtectedWritePath,
  prepareAutoModeFallback,
  shouldClassifyAllShellForAutoMode,
  shouldFirePermissionDeniedForAutoMode,
  shouldForceAutoModeReviewForAllow,
  shouldRequireAutoModeReviewForAllow,
  shouldRunAutoModeForCall,
} from './autoMode.js';
import { classifyAction } from './classifier.js';
import { PermissionManager } from './permission-manager.js';
import { evaluatePermissionRules } from '../core/permission-helpers.js';
import { ApprovalMode } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { getUserAutoMemoryRoot } from '../memory/paths.js';
import {
  getAllMemoryFilenames,
  setMemoryFilename,
} from '../utils/memory-constants.js';
import { ToolNames } from '../tools/tool-names.js';
import { isSubpaths } from '../utils/paths.js';
import { getShellConfiguration } from '../utils/shell-utils.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import type { Config } from '../config/config.js';
import type { PermissionCheckContext } from './types.js';

vi.mock('./classifier.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./classifier.js')>()),
  classifyAction: vi.fn(async () => ({
    shouldBlock: false,
    reason: 'ok',
    stage: 'fast',
    durationMs: 1,
  })),
}));

function makeConfig(
  allowedDirs: string[],
  autoModeSettings?: Record<string, unknown>,
): Config {
  return {
    getCwd: () => allowedDirs[0] ?? '/repo',
    getApprovalMode: () => ApprovalMode.AUTO,
    isTrustedFolder: () => true,
    getWorkspaceContext: () => ({
      isPathWithinWorkspace: (p: string) => isSubpaths(allowedDirs, p),
    }),
    getAutoModeSettings: () => autoModeSettings ?? {},
  } as unknown as Config;
}

const PROJECT = '/Users/test/project';
const onFile = (
  toolName: string,
  filePath: string,
): PermissionCheckContext => ({
  toolName,
  filePath,
});

function evaluate(
  ctx: PermissionCheckContext,
  extra: Partial<Parameters<typeof evaluateAutoMode>[0]> = {},
) {
  return evaluateAutoMode({
    ctx,
    pmForcedAsk: false,
    toolParams: {},
    messages: [],
    config: makeConfig([PROJECT]),
    signal: new AbortController().signal,
    ...extra,
  });
}

const counters = (
  consecutiveBlock: number,
  consecutiveUnavailable: number,
  totalBlock: number,
  totalUnavailable: number,
) => ({
  consecutiveBlock,
  consecutiveUnavailable,
  totalBlock,
  totalUnavailable,
});

type ClassifierVerdict = Extract<
  Parameters<typeof applyAutoModeDecision>[0],
  { via: 'classifier' }
>;

const verdict = (o: Partial<ClassifierVerdict> = {}): ClassifierVerdict => ({
  via: 'classifier',
  shouldBlock: true,
  reason: 'unsafe command',
  unavailable: false,
  stage: 'fast',
  durationMs: 10,
  ...o,
});

function apply(
  decision: Parameters<typeof applyAutoModeDecision>[0],
  state: Parameters<typeof applyAutoModeDecision>[2],
  actionFingerprint?: string,
) {
  const setAutoModeDenialState = vi.fn();
  const config = { setAutoModeDenialState } as unknown as Config;
  const result = applyAutoModeDecision(
    decision,
    config,
    state,
    actionFingerprint,
  );
  return { result, setAutoModeDenialState };
}

beforeEach(() => {
  vi.mocked(classifyAction).mockClear();
});

// ─── isAutoModeProtectedWritePath ────────────────────────────────────────

describe('isAutoModeProtectedWritePath', () => {
  it.each([
    ['/repo/.git/hooks/pre-commit', true],
    ['/repo/.git/config', true],
    ['/repo/.git', true],
    ['/repo/.husky/pre-commit', true],
    ['/repo/.vscode/tasks.json', true],
    ['/repo/.idea/workspace.xml', true],
    ['/repo/.mcp.json', true],
    ['/repo/.npmrc', true],
    ['/home/user/.bashrc', true],
    ['/home/user/.zshrc', true],
    ['/home/user/.gitconfig', true],
    ['/repo/.gitmodules', true],
    ['/repo/.ripgreprc', true],
    ['/repo/.qwen/settings.json', true],
    ['/repo/.qwen/settings.local.json', true],
    ['/repo/.qwen/hooks/pre.sh', true],
    ['/repo/.qwen/rules/safety.md', true],
    ['/repo/.qwen/fork-profiles/default.json', true],
    ['/repo/.qwen/QWEN.local.md', true],
    ['/repo/.qwen/worktrees/feat/.qwen/settings.json', true],
    ['/repo/.qwen/worktrees/feat/AGENTS.md', true],
    ['/repo/QWEN.md', true],
    ['/repo/AGENTS.md', true],
    ['/repo/QWEN.local.md', true],
    // Project-level executable configuration remains protected.
    ['/repo/.qwen/commands/deploy.md', true],
    ['/repo/.qwen/agents/reviewer.md', true],
    ['/repo/.qwen/skills/my-skill/SKILL.md', true],
    ['/repo/.qwen/worktrees/feat/src/index.ts', false],
    ['/repo/.qwen/memory/notes.md', false],
    // Only the canonical runtime store is exempt: a project-local
    // `.qwen/memories/` directory is not the runtime store by default.
    ['/repo/.qwen/memories/notes.md', true],
    ['/home/user/.qwen/projects/proj/memory/user.md', false],
    ['/home/user/.qwen/plans/plan.md', false],
    ['/repo/.qwen/todo.md', false],
    ['/repo/workspace/package.json', true],
    ['/repo/Makefile', true],
    ['/repo/GNUmakefile', true],
    ['/repo/justfile', true],
    ['/repo/.justfile', true],
    ['/repo/Taskfile.yml', true],
    ['/repo/Taskfile.yaml', true],
    ['/repo/.github/workflows/ci.yml', true],
    ['/repo/.github/ISSUE_TEMPLATE/question.md', false],
    ['/repo/src/index.ts', false],
  ])('classifies %s as protected=%s', (filePath, expected) => {
    expect(isAutoModeProtectedWritePath(filePath)).toBe(expected);
  });

  it('protects configured custom context filenames', () => {
    const prev = getAllMemoryFilenames();
    setMemoryFilename(['CUSTOM_AGENTS.md', 'docs/TEAM_CONTEXT.md']);
    try {
      expect(isAutoModeProtectedWritePath('/repo/CUSTOM_AGENTS.md')).toBe(true);
      expect(isAutoModeProtectedWritePath('/repo/docs/TEAM_CONTEXT.md')).toBe(
        true,
      );
    } finally {
      setMemoryFilename(prev);
    }
  });

  it('protects global ~/.qwen commands/agents/skills while allowing runtime paths', () => {
    const globalQwen = path.join(os.homedir(), '.qwen');
    expect(
      isAutoModeProtectedWritePath(path.join(globalQwen, 'settings.json')),
    ).toBe(true);
    expect(
      isAutoModeProtectedWritePath(
        path.join(globalQwen, 'skills/evil/SKILL.md'),
      ),
    ).toBe(true);
    expect(
      isAutoModeProtectedWritePath(path.join(globalQwen, 'commands/a.md')),
    ).toBe(true);
    expect(
      isAutoModeProtectedWritePath(path.join(globalQwen, 'agents/a.md')),
    ).toBe(true);
    expect(
      isAutoModeProtectedWritePath(path.join(globalQwen, 'plans/p.md')),
    ).toBe(false);
    expect(
      isAutoModeProtectedWritePath(
        path.join(globalQwen, 'projects/proj/memory/user.md'),
      ),
    ).toBe(false);
    // User-level auto-memory (`~/.qwen/memories/`) is an agent-writable
    // runtime store, like the project memory paths above.
    expect(
      isAutoModeProtectedWritePath(
        path.join(getUserAutoMemoryRoot(), 'user/role.md'),
      ),
    ).toBe(false);
    expect(isAutoModeProtectedWritePath(getUserAutoMemoryRoot())).toBe(false);
    // Traversal out of the memory store stays protected, and context
    // filenames keep their protection inside it. Raw string literals:
    // `path.join` would collapse the `..` before the guard sees it.
    expect(
      isAutoModeProtectedWritePath(`${globalQwen}/memories/../plans/p.md`),
    ).toBe(true);
    expect(
      isAutoModeProtectedWritePath(
        path.join(globalQwen, 'memories/../settings.json'),
      ),
    ).toBe(true);
    expect(
      isAutoModeProtectedWritePath(path.join(globalQwen, 'memories/QWEN.md')),
    ).toBe(true);
    expect(
      isAutoModeProtectedWritePath(
        path.join(globalQwen, 'memories/.qwen/settings.json'),
      ),
    ).toBe(true);
  });

  it('resolves symlinks pointing to protected targets', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-sym-'));
    try {
      const qwenDir = path.join(tmp, '.qwen');
      fs.mkdirSync(qwenDir, { recursive: true });
      const settingsPath = path.join(qwenDir, 'settings.json');
      fs.writeFileSync(settingsPath, '{}');
      const linkPath = path.join(tmp, 'alias.json');
      fs.symlinkSync(settingsPath, linkPath);

      expect(isAutoModeProtectedWritePath(linkPath)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('protects global config/extensibility surfaces under QWEN_HOME while allowing runtime subdirs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-home-'));
    const prev = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = `${tmp}${path.sep}missing${path.sep}..`;
    try {
      expect(
        isAutoModeProtectedWritePath(path.join(tmp, 'settings.json')),
      ).toBe(true);
      expect(isAutoModeProtectedWritePath(path.join(tmp, 'hooks/a.sh'))).toBe(
        true,
      );
      expect(
        isAutoModeProtectedWritePath(path.join(tmp, 'skills/s/SKILL.md')),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(path.join(tmp, 'commands/c.md')),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(path.join(tmp, 'memory/user.md')),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath(path.join(tmp, 'memory/../settings.json')),
      ).toBe(true);
    } finally {
      if (prev === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = prev;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exempts user auto-memory under a QWEN_HOME ending in .qwen', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-home-'));
    vi.stubEnv('QWEN_HOME', path.join(tmp, '.qwen'));
    try {
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, '.qwen', 'memories/user/role.md'),
        ),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath(path.join(tmp, '.qwen', 'settings.json')),
      ).toBe(true);
      // Raw literal so the `..` reaches the guard uncollapsed.
      expect(
        isAutoModeProtectedWritePath(`${tmp}/.qwen/memories/../plans/p.md`),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exempts user auto-memory under a relocated runtime base dir', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-runtime-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(tmp, '.qwen', 'runtime'));
    try {
      const memoryFile = path.join(
        tmp,
        '.qwen',
        'runtime',
        'memories/user/role.md',
      );
      expect(isAutoModeProtectedWritePath(memoryFile)).toBe(false);
      expect(
        shouldForceAutoModeReviewForAllow(onFile(ToolNames.EDIT, memoryFile)),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath(path.join(tmp, '.qwen', 'settings.json')),
      ).toBe(true);
      // The default-location store is not the runtime store anymore.
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, '.qwen', 'memories/user/role.md'),
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exempts user auto-memory when runtimeOutputDir is a workspace .qwen', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-runtime-'));
    const prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_RUNTIME_DIR'];
    Storage.setRuntimeBaseDir('.qwen', tmp);
    try {
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, '.qwen', 'memories/user/role.md'),
        ),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath(path.join(tmp, '.qwen', 'settings.json')),
      ).toBe(true);
    } finally {
      Storage.setRuntimeBaseDir(null);
      if (prevRuntimeDir !== undefined) {
        process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not widen the exemption when memories is a symlink to .qwen', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-runtime-'));
    const prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_RUNTIME_DIR'];
    Storage.setRuntimeBaseDir('.qwen', tmp);
    try {
      const qwenDir = path.join(tmp, '.qwen');
      fs.mkdirSync(qwenDir, { recursive: true });
      fs.symlinkSync(qwenDir, path.join(qwenDir, 'memories'), 'junction');
      expect(
        isAutoModeProtectedWritePath(path.join(qwenDir, 'settings.json')),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(
          path.join(qwenDir, 'skills/evil/SKILL.md'),
        ),
      ).toBe(true);
      // Direct sibling writes never traversed the store, so the symlinked
      // store must not exempt them.
      for (const sibling of [
        'oauth_creds.json',
        'mcp-oauth-tokens.json',
        'extensions/evil/qwen-extension.json',
        'workflows/evil.js',
        'team-memory/notes.md',
        'notes.md',
      ]) {
        expect(isAutoModeProtectedWritePath(path.join(qwenDir, sibling))).toBe(
          true,
        );
      }
      // Writes spelled through the store that land beside it stay
      // protected too, protected surface or not: the resolved root is
      // the `.qwen` directory itself, not a store named `memories`.
      for (const throughStore of [
        'memories/oauth_creds.json',
        'memories/google_accounts.json',
        'memories/subscription_credentials.json',
        'memories/mcp-oauth-tokens.json',
        'memories/extension-secrets-v1.json',
        'memories/extensions/evil/qwen-extension.json',
        'memories/extension-versions/evil/1.0/index.js',
        'memories/extension-store/state.json',
        'memories/workflows/evil.js',
        'memories/team-memory/notes.md',
        'memories/output-styles/x.md',
        'memories/settings.json.tmp',
        'memories/notes.md',
        'memories/.env',
        'memories/installation_id',
        'memories/user/role.md',
      ]) {
        expect(
          isAutoModeProtectedWritePath(path.join(qwenDir, throughStore)),
        ).toBe(true);
      }
    } finally {
      Storage.setRuntimeBaseDir(null);
      if (prevRuntimeDir !== undefined) {
        process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exempts a user auto-memory store symlinked into another .qwen tree', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-symstore-'));
    vi.stubEnv('QWEN_HOME', path.join(tmp, '.qwen'));
    try {
      const otherStore = path.join(tmp, 'other', '.qwen', 'memories');
      fs.mkdirSync(otherStore, { recursive: true });
      fs.mkdirSync(path.join(tmp, '.qwen'), { recursive: true });
      fs.symlinkSync(
        otherStore,
        path.join(tmp, '.qwen', 'memories'),
        'junction',
      );
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, '.qwen', 'memories/user/role.md'),
        ),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath(path.join(otherStore, 'user/role.md')),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, 'other', '.qwen', 'settings.json'),
        ),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, 'other', '.qwen', 'oauth_creds.json'),
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not exempt a store symlinked into a protected .qwen surface', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-runtime-'));
    const prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_RUNTIME_DIR'];
    Storage.setRuntimeBaseDir('.qwen', tmp);
    try {
      const nestedStore = path.join(tmp, '.qwen', 'skills', 'memories');
      fs.mkdirSync(nestedStore, { recursive: true });
      fs.symlinkSync(
        nestedStore,
        path.join(tmp, '.qwen', 'memories'),
        'junction',
      );
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, '.qwen', 'memories', 'SKILL.md'),
        ),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(path.join(nestedStore, 'SKILL.md')),
      ).toBe(true);
      // An intervening directory before the protected surface does not
      // hide it: `.qwen/sub/skills/memories` is still inside `skills/`.
      const deepStore = path.join(tmp, '.qwen', 'sub', 'skills', 'memories');
      fs.mkdirSync(deepStore, { recursive: true });
      fs.rmSync(path.join(tmp, '.qwen', 'memories'));
      fs.symlinkSync(
        deepStore,
        path.join(tmp, '.qwen', 'memories'),
        'junction',
      );
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, '.qwen', 'memories', 'SKILL.md'),
        ),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(path.join(deepStore, 'SKILL.md')),
      ).toBe(true);
    } finally {
      Storage.setRuntimeBaseDir(null);
      if (prevRuntimeDir !== undefined) {
        process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not exempt a spelled store root inside a protected surface', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-runtime-'));
    const prevRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    delete process.env['QWEN_RUNTIME_DIR'];
    Storage.setRuntimeBaseDir('.qwen/skills', tmp);
    try {
      // runtimeOutputDir `.qwen/skills` makes the spelled store root
      // `.qwen/skills/memories`; that subtree stays protected.
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, '.qwen', 'skills', 'memories', 'SKILL.md'),
        ),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, '.qwen', 'skills', 'evil', 'SKILL.md'),
        ),
      ).toBe(true);
    } finally {
      Storage.setRuntimeBaseDir(null);
      if (prevRuntimeDir !== undefined) {
        process.env['QWEN_RUNTIME_DIR'] = prevRuntimeDir;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('does not exempt a store whose base symlinks into a protected surface', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-home-'));
    const skillsDir = path.join(tmp, '.qwen', 'skills');
    fs.mkdirSync(path.join(skillsDir, 'memories'), { recursive: true });
    const link = path.join(tmp, 'link');
    fs.symlinkSync(skillsDir, link, 'junction');
    vi.stubEnv('QWEN_HOME', link);
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
    try {
      expect(
        isAutoModeProtectedWritePath(
          path.join(skillsDir, 'memories', 'user', 'role.md'),
        ),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(
          path.join(link, 'memories', 'user', 'role.md'),
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('protects a dangling store link crossing a symlink then dotdot', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-home-'));
    vi.stubEnv('QWEN_HOME', path.join(tmp, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
    try {
      const memoriesDir = path.join(tmp, '.qwen', 'memories');
      fs.mkdirSync(path.join(tmp, '.qwen', 'skills'), { recursive: true });
      fs.mkdirSync(memoriesDir, { recursive: true });
      fs.symlinkSync(
        path.join(tmp, '.qwen', 'skills'),
        path.join(memoriesDir, 'sub'),
        'junction',
      );
      // Kernel order: x.md -> sub (-> .qwen/skills), then `..` lands in
      // `.qwen`, so the write creates `.qwen/settings.json`.
      fs.symlinkSync('sub/../settings.json', path.join(memoriesDir, 'x.md'));
      expect(isAutoModeProtectedWritePath(path.join(memoriesDir, 'x.md'))).toBe(
        true,
      );
      expect(
        isAutoModeProtectedWritePath(path.join(memoriesDir, 'user', 'role.md')),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('protects dotdot after a symlink component with kernel semantics', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-alias-'));
    try {
      fs.mkdirSync(path.join(tmp, '.qwen', 'sub'), { recursive: true });
      fs.symlinkSync(
        path.join(tmp, '.qwen', 'sub'),
        path.join(tmp, 'alias'),
        'junction',
      );
      // Raw literals so the `..` reaches the guard uncollapsed: the
      // kernel resolves `alias` first, then `..` lands in `.qwen`.
      expect(
        isAutoModeProtectedWritePath(`${tmp}/alias/../settings.json`),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(`${tmp}/alias/../hooks/evil.sh`),
      ).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('forces review for shell writes through a store alias then dotdot', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-shell-'));
    const home = vi.spyOn(os, 'homedir').mockReturnValue(tmp);
    vi.stubEnv('QWEN_HOME', path.join(tmp, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
    try {
      const store = path.join(tmp, '.qwen', 'memories');
      fs.mkdirSync(path.join(tmp, '.qwen', 'skills'), { recursive: true });
      fs.mkdirSync(store, { recursive: true });
      fs.symlinkSync(
        path.join(tmp, '.qwen', 'skills'),
        path.join(store, 'alias'),
        'junction',
      );
      // Kernel order: alias -> .qwen/skills, then `..` lands in `.qwen`,
      // so each spelling overwrites .qwen/settings.json. Lexically
      // collapsing `alias/..` in shell path resolution would classify
      // them as exempt store writes instead. A `cd` through the same
      // spelling is different: bash `cd` is logical by default, so it
      // strips `alias/..` textually and lands in the exempt store,
      // while `cd -P` resolves in kernel order and stays protected.
      for (const [command, cwd] of [
        ['printf x > ~/.qwen/memories/alias/../settings.json', '/repo'],
        ['printf x > .qwen/memories/alias/../settings.json', tmp],
      ] as const) {
        expect(
          shouldForceAutoModeReviewForAllow(
            { toolName: ToolNames.SHELL, command, cwd },
            cwd,
          ),
        ).toBe(true);
      }
      expect(
        shouldForceAutoModeReviewForAllow(
          {
            toolName: ToolNames.SHELL,
            command: 'cd ~/.qwen/memories/alias/.. && printf x > settings.json',
            cwd: '/repo',
          },
          '/repo',
        ),
      ).toBe(false);
      expect(
        shouldForceAutoModeReviewForAllow(
          {
            toolName: ToolNames.SHELL,
            command:
              'cd -P ~/.qwen/memories/alias/.. && printf x > settings.json',
            cwd: '/repo',
          },
          '/repo',
        ),
      ).toBe(true);
      // A plain store write through the same spellings stays exempt,
      // including `./` and `//` spellings of the store path.
      expect(
        shouldForceAutoModeReviewForAllow(
          {
            toolName: ToolNames.SHELL,
            command: 'printf x > ~/.qwen/memories/user/role.md',
            cwd: '/repo',
          },
          '/repo',
        ),
      ).toBe(false);
      expect(isAutoModeProtectedWritePath(`${store}/./user/role.md`)).toBe(
        false,
      );
      expect(
        isAutoModeProtectedWritePath(`${tmp}//.qwen//memories//user/role.md`),
      ).toBe(false);
      expect(isAutoModeProtectedWritePath(`${tmp}/.qwen/./settings.json`)).toBe(
        true,
      );
    } finally {
      vi.unstubAllEnvs();
      home.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('protects credential and extension surfaces under a relocated QWEN_HOME', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-home-'));
    const qwenHome = path.join(tmp, 'qwenhome');
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
    try {
      for (const surface of [
        'settings.json',
        'settings.json.tmp',
        'oauth_creds.json',
        'google_accounts.json',
        'subscription_credentials.json',
        'mcp-oauth-tokens.json',
        'mcp-oauth-tokens-v2.json',
        'extension-secrets-v1.json',
        'extensions/demo/index.js',
        'extension-versions/demo/1.0/index.js',
        'extension-store/state.json',
        'team-memory/notes.md',
        'output-styles/x.md',
      ]) {
        expect(isAutoModeProtectedWritePath(path.join(qwenHome, surface))).toBe(
          true,
        );
      }
      expect(
        isAutoModeProtectedWritePath(
          path.join(qwenHome, 'memories/user/role.md'),
        ),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exempts user auto-memory under a QWEN_CODE_MEMORY_BASE_DIR override', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-membase-'));
    vi.stubEnv('QWEN_HOME', path.join(tmp, 'home', '.qwen'));
    vi.stubEnv(
      'QWEN_CODE_MEMORY_BASE_DIR',
      path.join(tmp, 'override', '.qwen', 'memory'),
    );
    try {
      expect(
        isAutoModeProtectedWritePath(
          path.join(
            tmp,
            'override',
            '.qwen',
            'memory',
            'memories/user/role.md',
          ),
        ),
      ).toBe(false);
      // The default-location store is not the runtime store anymore.
      expect(
        isAutoModeProtectedWritePath(
          path.join(tmp, 'home', '.qwen', 'memories/user/role.md'),
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps user auto-memory exempt behind a symlinked base before and after store creation', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-symbase-'));
    try {
      const realBase = path.join(tmp, 'real', '.qwen');
      fs.mkdirSync(realBase, { recursive: true });
      const linkBase = path.join(tmp, 'link', '.qwen');
      fs.mkdirSync(path.dirname(linkBase), { recursive: true });
      fs.symlinkSync(realBase, linkBase, 'junction');
      vi.stubEnv('QWEN_HOME', linkBase);
      const memoryFile = path.join(linkBase, 'memories/user/role.md');
      // Store does not exist yet at first check.
      expect(isAutoModeProtectedWritePath(memoryFile)).toBe(false);
      fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
      fs.writeFileSync(memoryFile, 'role');
      expect(isAutoModeProtectedWritePath(memoryFile)).toBe(false);
      expect(
        isAutoModeProtectedWritePath(
          path.join(realBase, 'memories/user/role.md'),
        ),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath(path.join(realBase, 'settings.json')),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('protects dangling symlinks inside the user memory store escaping to config', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-dangle-'));
    vi.stubEnv('QWEN_HOME', path.join(tmp, '.qwen'));
    try {
      const store = path.join(tmp, '.qwen', 'memories');
      fs.mkdirSync(store, { recursive: true });
      const link = path.join(store, 'x.md');
      fs.symlinkSync('../settings.json', link);
      expect(isAutoModeProtectedWritePath(link)).toBe(true);
      const dirLink = path.join(store, 'link');
      fs.mkdirSync(path.join(tmp, '.qwen', 'skills'), { recursive: true });
      fs.symlinkSync(path.join(tmp, '.qwen', 'skills'), dirLink, 'junction');
      expect(
        isAutoModeProtectedWritePath(path.join(dirLink, 'newdir/SKILL.md')),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(path.join(store, 'user/role.md')),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('protects a store link escaping outside every .qwen tree', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-escape-'));
    vi.stubEnv('QWEN_HOME', path.join(tmp, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
    try {
      const store = path.join(tmp, '.qwen', 'memories');
      fs.mkdirSync(store, { recursive: true });
      const outside = path.join(tmp, 'outside', 'authorized_keys');
      fs.mkdirSync(path.dirname(outside), { recursive: true });
      fs.writeFileSync(outside, 'key');
      // The spelled path is inside the exempt store, but the write
      // lands outside it: the exemption follows the resolved target,
      // not the spelling, so this forces review like it did before
      // the store carve-out existed.
      fs.symlinkSync(outside, path.join(store, 'notes.md'));
      expect(isAutoModeProtectedWritePath(path.join(store, 'notes.md'))).toBe(
        true,
      );
      expect(
        shouldForceAutoModeReviewForAllow(
          onFile(ToolNames.EDIT, path.join(store, 'notes.md')),
          '/repo',
        ),
      ).toBe(true);
      // A link that stays inside the store keeps the exemption.
      fs.symlinkSync(
        path.join(store, 'user', 'role.md'),
        path.join(store, 'role-link.md'),
      );
      expect(
        isAutoModeProtectedWritePath(path.join(store, 'role-link.md')),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath(path.join(store, 'user/role.md')),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps a whole-store symlink outside .qwen exempt, inner escapes aside', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-sync-'));
    vi.stubEnv('QWEN_HOME', path.join(tmp, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
    try {
      const syncStore = path.join(tmp, 'sync', 'memories');
      fs.mkdirSync(syncStore, { recursive: true });
      fs.mkdirSync(path.join(tmp, '.qwen'), { recursive: true });
      fs.symlinkSync(
        syncStore,
        path.join(tmp, '.qwen', 'memories'),
        'junction',
      );
      const store = path.join(tmp, '.qwen', 'memories');
      expect(isAutoModeProtectedWritePath(path.join(store, 'role.md'))).toBe(
        false,
      );
      expect(
        isAutoModeProtectedWritePath(path.join(store, 'settings.json')),
      ).toBe(false);
      const outside = path.join(tmp, 'outside', 'authorized_keys');
      fs.mkdirSync(path.dirname(outside), { recursive: true });
      fs.writeFileSync(outside, 'key');
      fs.symlinkSync(outside, path.join(syncStore, 'notes.md'));
      expect(isAutoModeProtectedWritePath(path.join(store, 'notes.md'))).toBe(
        true,
      );
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('protects a dangling store link spelled through an alias then dotdot', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-alias-'));
    vi.stubEnv('QWEN_HOME', path.join(tmp, '.qwen'));
    vi.stubEnv('QWEN_RUNTIME_DIR', '');
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', '');
    try {
      const store = path.join(tmp, '.qwen', 'memories');
      fs.mkdirSync(path.join(tmp, '.qwen', 'skills'), { recursive: true });
      fs.mkdirSync(store, { recursive: true });
      fs.symlinkSync('../skills/evil.md', path.join(store, 'x.md'));
      fs.symlinkSync(store, path.join(tmp, 'alias'), 'junction');
      // Kernel order: alias -> .qwen/memories, `..` lands in `.qwen`,
      // then memories/x.md is a dangling link to .qwen/skills/evil.md.
      // The raw spelling carries no `.qwen` segment, so only following
      // the dangling leaf after resolving the spelled parent catches it.
      expect(
        isAutoModeProtectedWritePath(`${tmp}/alias/../memories/x.md`),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(path.join(store, 'user/role.md')),
      ).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exempts user auto-memory under a UNC QWEN_HOME', () => {
    vi.stubEnv('QWEN_HOME', '//server/share/.qwen');
    try {
      expect(
        isAutoModeProtectedWritePath(
          '//server/share/.qwen/memories/user/role.md',
        ),
      ).toBe(false);
      expect(
        isAutoModeProtectedWritePath('//server/share/.qwen/memories/QWEN.md'),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath('//server/share/.qwen/settings.json'),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('protects settings under a home-relative QWEN_HOME', () => {
    const dir = 'auto-mode-home-test';
    vi.stubEnv('QWEN_HOME', `~/${dir}`);
    try {
      expect(
        isAutoModeProtectedWritePath(
          path.join(os.homedir(), dir, 'settings.json'),
        ),
      ).toBe(true);
      expect(
        isAutoModeProtectedWritePath(
          path.join(os.homedir(), '.qwen', 'commands', 'example.md'),
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('blocks dotdot traversal out of safe project .qwen subdirs', () => {
    expect(
      isAutoModeProtectedWritePath('/repo/.qwen/commands/../settings.json'),
    ).toBe(true);
    expect(
      isAutoModeProtectedWritePath('/repo/.qwen/skills/foo/../../hooks/a.sh'),
    ).toBe(true);
  });
});

// ─── shouldForceAutoModeReviewForAllow & shouldRequireAutoModeReviewForAllow ─

describe('shouldForceAutoModeReviewForAllow', () => {
  it('flags protected file edits and shell redirects to protected paths', () => {
    expect(
      shouldForceAutoModeReviewForAllow(
        onFile(ToolNames.EDIT, '/repo/.qwen/settings.json'),
        '/repo',
      ),
    ).toBe(true);
    expect(
      shouldForceAutoModeReviewForAllow(
        onFile(ToolNames.NOTEBOOK_EDIT, '/repo/.git/hooks/pre-commit'),
        '/repo',
      ),
    ).toBe(true);
    expect(
      shouldForceAutoModeReviewForAllow(
        {
          toolName: ToolNames.SHELL,
          command: 'echo x > .git/hooks/pre-commit',
          cwd: '/repo',
        },
        '/repo',
      ),
    ).toBe(true);
    expect(
      shouldForceAutoModeReviewForAllow(
        {
          toolName: ToolNames.SHELL,
          command: "cd .qwen && bash -lc 'echo {} > settings.json'",
          cwd: '/repo',
        },
        '/repo',
      ),
    ).toBe(true);
    expect(
      shouldForceAutoModeReviewForAllow(
        {
          toolName: ToolNames.MONITOR,
          command: 'echo x > .qwen/settings.json',
          cwd: '/repo',
        },
        '/repo',
      ),
    ).toBe(true);
  });

  it('does not flag ordinary edits or non-write shell reads', () => {
    expect(
      shouldForceAutoModeReviewForAllow(
        onFile(ToolNames.EDIT, '/repo/notes.txt'),
        '/repo',
      ),
    ).toBe(false);
    // An explicit allow rule for user auto-memory must not be overridden
    // by the protected-path review.
    expect(
      shouldForceAutoModeReviewForAllow(
        onFile(
          ToolNames.EDIT,
          path.join(getUserAutoMemoryRoot(), 'user/role.md'),
        ),
        '/repo',
      ),
    ).toBe(false);
    expect(
      shouldForceAutoModeReviewForAllow(
        {
          toolName: ToolNames.SHELL,
          command: 'node -e "console.log(require(\'./package.json\').name)"',
          cwd: '/repo',
        },
        '/repo',
      ),
    ).toBe(false);
    expect(
      shouldForceAutoModeReviewForAllow(
        {
          toolName: ToolNames.SHELL,
          command: 'curl https://example.com',
          cwd: '/repo',
        },
        '/repo',
      ),
    ).toBe(false);
  });
});

describe('shouldRequireAutoModeReviewForAllow', () => {
  const noOptIn = { requiresAutoReviewOnAllow: () => false };

  it('reviews default-allowed shell calls when risk=true, but skips when explicitAllow=true', async () => {
    const cfg = makeConfig([PROJECT]);
    const ctx: PermissionCheckContext = {
      toolName: ToolNames.SHELL,
      command: 'echo safe',
      cwd: PROJECT,
      toolParams: { command: 'echo safe', risk: true },
    };

    expect(
      await shouldRequireAutoModeReviewForAllow(
        noOptIn,
        ctx,
        ToolNames.SHELL,
        cfg,
        false,
      ),
    ).toBe(true);

    expect(
      await shouldRequireAutoModeReviewForAllow(
        noOptIn,
        ctx,
        ToolNames.SHELL,
        cfg,
        true,
      ),
    ).toBe(false);
  });

  it('does not review ordinary readonly shell commands without risk=true', async () => {
    const cfg = makeConfig([PROJECT]);
    const ctx: PermissionCheckContext = {
      toolName: ToolNames.SHELL,
      command: 'git status',
      cwd: PROJECT,
      toolParams: { command: 'git status' },
    };

    expect(
      await shouldRequireAutoModeReviewForAllow(
        noOptIn,
        ctx,
        ToolNames.SHELL,
        cfg,
        false,
      ),
    ).toBe(false);
  });

  it('reviews project scripts even when an explicit Shell allow rule matches', async () => {
    const cfg = makeConfig([PROJECT]);
    const ctx: PermissionCheckContext = {
      toolName: ToolNames.SHELL,
      command: 'npm test',
      cwd: PROJECT,
    };

    expect(
      await shouldRequireAutoModeReviewForAllow(
        noOptIn,
        ctx,
        ToolNames.SHELL,
        cfg,
      ),
    ).toBe(true);
    expect(
      await shouldRequireAutoModeReviewForAllow(
        noOptIn,
        ctx,
        ToolNames.SHELL,
        cfg,
        true,
      ),
    ).toBe(true);
  });

  it.each([
    ['cat ./notes*.txt', true],
    ['cat "$DOCUMENT"', true],
    ['cat ./notes.txt', false],
  ])(
    'checks allowed read targets in AUTO mode: %s',
    async (command, shouldReview) => {
      const ctx = { toolName: ToolNames.SHELL, command, cwd: PROJECT };
      const cfg = makeConfig([PROJECT]);
      for (const explicitAllow of [false, true]) {
        expect(
          await shouldRequireAutoModeReviewForAllow(
            noOptIn,
            ctx,
            ToolNames.SHELL,
            cfg,
            explicitAllow,
          ),
        ).toBe(shouldReview);
      }
    },
  );

  it.each([
    ['echo ok && npm test', true, true],
    ['echo ok && echo ready', true, false],
    ['cat ./notes.txt', false, true],
  ])(
    'uses the Shell allow provenance in the Auto review decision: %s',
    async (command, explicitAllow, shouldReview) => {
      const pm = new PermissionManager(
        {
          getPermissionsAllow: () => [
            'Bash(npm test)',
            'Bash(echo ready)',
            'Read(./notes.txt)',
          ],
          getPermissionsAsk: () => [],
          getPermissionsDeny: () => [],
          getProjectRoot: () => PROJECT,
          getCwd: () => PROJECT,
        },
        () => true,
      );
      pm.initialize();
      const ctx = {
        toolName: ToolNames.SHELL,
        command,
        cwd: PROJECT,
        toolParams: { risk: true },
      };
      expect(pm.hasRelevantRules(ctx)).toBe(true);
      const permission = await evaluatePermissionRules(pm, 'ask', ctx);
      expect(permission.finalPermission).toBe('allow');
      expect(permission.pmExplicitAllow ?? false).toBe(explicitAllow);
      expect(
        await shouldRequireAutoModeReviewForAllow(
          noOptIn,
          ctx,
          ToolNames.SHELL,
          makeConfig([PROJECT]),
          permission.pmExplicitAllow,
        ),
      ).toBe(shouldReview);
    },
  );

  it('honors classifyAllShell for read-only Shell calls that would otherwise be allowed', async () => {
    const cfg = makeConfig([PROJECT], { classifyAllShell: true });
    expect(
      await shouldRequireAutoModeReviewForAllow(
        noOptIn,
        { toolName: ToolNames.SHELL, command: 'echo safe', cwd: PROJECT },
        ToolNames.SHELL,
        cfg,
      ),
    ).toBe(true);
  });

  it('honors invocation.requiresAutoReviewOnAllow()', async () => {
    const cfg = makeConfig([PROJECT]);
    expect(
      await shouldRequireAutoModeReviewForAllow(
        { requiresAutoReviewOnAllow: () => true },
        { toolName: ToolNames.CREATE_SUB_SESSION },
        ToolNames.CREATE_SUB_SESSION,
        cfg,
        true,
      ),
    ).toBe(true);
  });

  it('reuses scoped metadata query permissions, including session rules', async () => {
    const pm = new PermissionManager({
      getPermissionsAllow: () => [
        'Bash(catalog table get)',
        'Bash(catalog --help)',
        'Bash(catalog ddl)',
        'Bash(catalog schema)',
        'Bash(catalog *)',
      ],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getProjectRoot: () => PROJECT,
      getCwd: () => PROJECT,
    });
    pm.initialize();
    pm.addSessionAllowRule('Bash(catalog --poll)');
    const config = makeConfig([PROJECT]);
    config.getPermissionManager = () => pm;
    for (const [command, expected] of [
      ['catalog table get orders', false],
      ['catalog --help', false],
      ['catalog --poll 12', false],
      ['catalog --status', true],
      ['catalog delete orders', true],
      ['catalog table get orders > out', true],
      ['catalog table get --project team --table orders', false],
      ['catalog table get orders --delete', true],
      ['catalog ddl drop table orders', true],
      ['catalog schema delete orders', true],
      ['catalog table get orders delete', true],
      ['catalog table get orders \nother', true],
      ['catalog table get --output=result', true],
      ['catalog table get orders && npm test', true],
      ['catalog table get $(other)', true],
    ] as const) {
      const ctx = { toolName: ToolNames.SHELL, command, cwd: PROJECT };
      const permission = await evaluatePermissionRules(pm, 'ask', ctx);
      expect(
        await shouldRequireAutoModeReviewForAllow(
          noOptIn,
          ctx,
          ToolNames.SHELL,
          config,
          permission.pmExplicitAllow,
        ),
      ).toBe(expected);
    }
    const poll = {
      toolName: ToolNames.SHELL,
      command: 'catalog --poll 12',
      cwd: PROJECT,
    };
    const needsReview = (command = poll.command, explicitAllow = true) =>
      shouldRequireAutoModeReviewForAllow(
        noOptIn,
        { ...poll, command },
        ToolNames.SHELL,
        config,
        explicitAllow,
      );
    config.isTrustedFolder = () => false;
    expect(await needsReview()).toBe(true);
    config.isTrustedFolder = () => true;
    config.getApprovalMode = () => ApprovalMode.PLAN;
    expect(await needsReview()).toBe(true);
    config.getPlanExecutionMode = () => ApprovalMode.AUTO;
    expect(await needsReview()).toBe(false);
    expect(await needsReview('catalog table get orders')).toBe(false);
    expect(await needsReview(poll.command, false)).toBe(true);
    pm.addSessionAllowRule('Bash(touch list)');
    for (const command of [
      'touch list',
      'catalog --poll 12 > out',
      'catalog delete orders',
    ]) {
      expect(await needsReview(command)).toBe(true);
    }
    config.getApprovalMode = () => ApprovalMode.AUTO;
    pm.clearSessionAllowRules();
    expect(await needsReview()).toBe(true);
  });
});

// ─── evaluateAutoMode ────────────────────────────────────────────────────

describe('evaluateAutoMode', () => {
  it('auto-allows routine in-workspace non-shell tools without calling the classifier', async () => {
    const nonShellCases: PermissionCheckContext[] = [
      onFile(ToolNames.READ_FILE, `${PROJECT}/src/x.ts`),
      onFile(ToolNames.EDIT, `${PROJECT}/src/x.ts`),
      onFile(ToolNames.WRITE_FILE, `${PROJECT}/scratch.txt`),
      onFile(ToolNames.NOTEBOOK_EDIT, `${PROJECT}/analysis.ipynb`),
    ];

    for (const ctx of nonShellCases) {
      const decision = await evaluate(ctx);
      expect(decision.via).toBe('fast-path:non-shell');
    }
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('allows ordinary local reads outside the workspace without asking or classifying', async () => {
    for (const ctx of [
      onFile(ToolNames.READ_FILE, '/other/results.jsonl'),
      onFile(ToolNames.ZOOM_IMAGE, '/other/chart.png'),
      onFile(ToolNames.GREP, '/home/ci/.qwen/extensions'),
      onFile(ToolNames.GLOB, '/home/ci/.qwen/skills'),
      onFile(ToolNames.LS, '/other'),
      { toolName: ToolNames.GLOB, toolParams: { pattern: '../other/*.sql' } },
    ]) {
      expect(
        (await evaluate(ctx, { skipClassifierReason: 'total_denial' })).via,
      ).toBe('fast-path:non-shell');
      expect(await evaluate(ctx, { pmForcedAsk: true })).toMatchObject({
        reason: 'ask_rule',
      });
    }
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('requires confirmation for sensitive external files and search roots', async () => {
    const home = os.homedir();
    for (const ctx of [
      onFile(ToolNames.READ_FILE, path.join(home, '.env')),
      onFile(ToolNames.READ_FILE, path.join(home, '.qwen/.env')),
      onFile(ToolNames.READ_FILE, path.join(home, '.qwen/settings.json')),
      onFile(
        ToolNames.READ_FILE,
        path.join(home, '.qwen/projects/p/chat.jsonl'),
      ),
      onFile(ToolNames.READ_FILE, '/proc/self/environ'),
      onFile(ToolNames.GREP, 'C:/'),
      ...['', '.qwen', '.docker', '.config/gh', '.config/gcloud'].map((dir) =>
        onFile(ToolNames.GREP, path.join(home, dir)),
      ),
    ]) {
      expect(await evaluate(ctx)).toEqual({
        via: 'fallback',
        reason: 'external_read',
      });
    }
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it.each(['**/{src,.ssh}/*', '**/.[a]ws/*', '**/[.]ssh/*', '**/.s*/*'])(
    'checks credential components after a wildcard in %s',
    async (pattern) => {
      for (const ctx of [
        {
          toolName: ToolNames.GLOB,
          toolParams: { pattern: '/other/' + pattern },
        },
        { ...onFile(ToolNames.GREP, '/other'), toolParams: { glob: pattern } },
      ]) {
        expect(await evaluate(ctx)).toEqual({
          via: 'fallback',
          reason: 'external_read',
        });
      }
    },
  );

  it('keeps ordinary external filters and search text on the local fast path', async () => {
    for (const ctx of [
      { ...onFile(ToolNames.GREP, '/other'), toolParams: { glob: '**/.*' } },
      { toolName: ToolNames.GLOB, toolParams: { pattern: '/other/**/.*/*' } },
      {
        ...onFile(ToolNames.GREP, '/other'),
        toolParams: { pattern: '.ssh', glob: '**/*' },
      },
      {
        ...onFile(ToolNames.GREP, '/other'),
        toolParams: { pattern: 'import', glob: '/*.ts' },
      },
      {
        toolName: ToolNames.GLOB,
        toolParams: { pattern: '/other/**/{src,lib}/*.[jt]s' },
      },
      onFile(
        ToolNames.READ_FILE,
        path.join(os.homedir(), 'reports/settings.json'),
      ),
      onFile(ToolNames.GREP, path.join(os.homedir(), '.qwen/extensions')),
    ]) {
      expect(await evaluate(ctx)).toEqual({ via: 'fast-path:non-shell' });
    }
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('checks configured Qwen roots without blocking ordinary scratch output', async () => {
    const profile = path.resolve(os.tmpdir(), 'test-auto-profile');
    const runtime = path.resolve(os.tmpdir(), 'test-auto-runtime');
    vi.stubEnv('QWEN_HOME', profile);
    vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
    try {
      for (const file of [
        path.join(profile, 'settings.json'),
        path.join(profile, '.env'),
        path.join(profile, '.env.local'),
        path.join(runtime, 'projects/p/chats/session.jsonl'),
      ]) {
        expect(await evaluate(onFile(ToolNames.READ_FILE, file))).toMatchObject(
          { reason: 'external_read' },
        );
      }
      expect(
        await evaluate(
          onFile(ToolNames.READ_FILE, path.join(runtime, 'tmp/out.txt')),
        ),
      ).toEqual({ via: 'fast-path:non-shell' });
      expect(
        await evaluate(
          onFile(ToolNames.READ_FILE, path.join(profile, 'tmp/.env')),
        ),
      ).toEqual({ via: 'fast-path:non-shell' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps external credentials, network shares and protected writes on manual approval', async () => {
    for (const ctx of [
      onFile(ToolNames.READ_FILE, path.join(os.homedir(), '.ssh/id_ed25519')),
      onFile(ToolNames.READ_FILE, '/home/ci/.ssh/id_ed25519'),
      onFile(ToolNames.GREP, '/home/ci/.aws'),
      onFile(ToolNames.GLOB, '/home/ci/.ssh'),
      onFile(ToolNames.LS, '/home/ci/.ssh'),
      {
        toolName: ToolNames.GLOB,
        toolParams: { pattern: '/other/{images,.ssh}/*' },
      },
      {
        toolName: ToolNames.GLOB,
        toolParams: { pattern: '/other/**/.ssh/id_*' },
      },
      {
        ...onFile(ToolNames.GREP, '/other'),
        toolParams: { pattern: 'text', glob: '**/.aws/*' },
      },
      onFile(ToolNames.GREP, '//host/share'),
      onFile(ToolNames.LS, '\\\\host\\share'),
    ]) {
      expect(await evaluate(ctx)).toEqual({
        via: 'fallback',
        reason: 'external_read',
      });
    }

    for (const ctx of [
      onFile(
        ToolNames.WRITE_FILE,
        path.join(os.homedir(), '.ssh/authorized_keys'),
      ),
      onFile(ToolNames.EDIT, '/etc/cron.d/persist'),
      onFile(ToolNames.WRITE_FILE, '/home/ci/.ssh/authorized_keys'),
      onFile(ToolNames.WRITE_FILE, '/tmp/.qwen/settings.json'),
      onFile(ToolNames.WRITE_FILE, '//host/share/out.sql'),
    ]) {
      expect(await evaluate(ctx)).toEqual({
        via: 'fallback',
        reason: 'external_write',
      });
    }

    expect(
      await evaluate({
        toolName: ToolNames.SHELL,
        command: 'npm test',
        cwd: '/Users/test/other-project',
      }),
    ).toEqual({
      via: 'fallback',
      reason: 'external_directory',
    });
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('uses the classifier for ordinary external writes without a session grant', async () => {
    for (const name of [
      ToolNames.WRITE_FILE,
      ToolNames.EDIT,
      ToolNames.NOTEBOOK_EDIT,
    ]) {
      const ctx = onFile(name, '/other/result.md');
      expect(
        (await evaluate(ctx, { hasSessionAccess: async () => false })).via,
      ).toBe('classifier');
      expect((await evaluate(ctx, { pmForcedAsk: true })).via).toBe('fallback');
    }
    expect(classifyAction).toHaveBeenCalledTimes(3);
  });

  it('allows temp edits and writes without extending the grant past the temp root', async () => {
    const config = makeConfig([PROJECT]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-output-'));
    const scratch = path.join(root, '.qwen', 'tmp', 'session');
    Object.assign(config, {
      storage: {
        getProjectTempDir: () => scratch,
        getRuntimeBaseDir: () => path.join(root, '.qwen'),
      },
    });
    try {
      for (const file of [
        path.join(root, 'output.sql'),
        path.join(scratch, 'out.json'),
      ]) {
        for (const name of [ToolNames.EDIT, ToolNames.WRITE_FILE]) {
          expect((await evaluate(onFile(name, file), { config })).via).toBe(
            'fast-path:non-shell',
          );
        }
      }
      expect(classifyAction).not.toHaveBeenCalled();
      const link = path.join(root, 'link');
      fs.symlinkSync(os.homedir(), link, 'junction');
      expect(
        (
          await evaluate(
            onFile(ToolNames.WRITE_FILE, path.join(link, 'out.sql')),
            { config },
          )
        ).via,
      ).toBe('classifier');
      expect(
        await evaluate(
          onFile(ToolNames.WRITE_FILE, path.join(link, '.ssh', 'config')),
          { config },
        ),
      ).toMatchObject({ reason: 'external_write' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the external working directory boundary on non-read-only commands', async () => {
    const access = { hasSessionAccess: vi.fn(async () => false) };
    const shell = { toolName: ToolNames.SHELL, cwd: '/other' };
    for (const [ctx, reason] of [
      [shell, 'external_directory'],
      [{ ...shell, command: 'npm test' }, 'external_directory'],
    ] as const) {
      expect(await evaluate(ctx, access)).toEqual({ via: 'fallback', reason });
    }
    expect(access.hasSessionAccess).toHaveBeenCalledTimes(2);
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('only lifts the external boundary for a session grant', async () => {
    const access = { hasSessionAccess: vi.fn(async () => true) };
    const read = onFile(ToolNames.READ_FILE, '/other/notes.md');
    expect(
      await evaluate(read, { ...access, pmForcedAsk: true }),
    ).toMatchObject({ reason: 'ask_rule' });
    expect(access.hasSessionAccess).not.toHaveBeenCalled();
    for (const ctx of [read, onFile(ToolNames.WRITE_FILE, '/other/notes.md')]) {
      expect((await evaluate(ctx, access)).via).toBe('fast-path:non-shell');
    }
    expect(
      (await evaluate(onFile(ToolNames.WRITE_FILE, '/other/QWEN.md'), access))
        .via,
    ).toBe('classifier');
    expect(
      (
        await evaluate(
          { toolName: ToolNames.SHELL, command: 'npm test', cwd: '/other' },
          access,
        )
      ).via,
    ).toBe('classifier');
    expect(access.hasSessionAccess).toHaveBeenLastCalledWith('/other');
  });

  it('continues routing send_message, cron_create, and MCP tools through the classifier', async () => {
    for (const ctx of [
      { toolName: ToolNames.SEND_MESSAGE },
      { toolName: ToolNames.CRON_CREATE },
      { toolName: 'mcp__server__tool' },
      {
        toolName: 'custom_alias',
        mcpIdentity: { serverName: 'srv', serverToolName: 'tool' },
      },
    ]) {
      vi.mocked(classifyAction).mockClear();
      const decision = await evaluate(ctx);
      expect(decision.via).toBe('classifier');
      expect(classifyAction).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ToolNames.LOOP_WAKEUP,
    ToolNames.READ_MCP_RESOURCE,
    ToolNames.EXIT_WORKTREE,
    ToolNames.AUTOFIX_PR,
    ToolNames.CREATE_SUB_SESSION,
    ToolNames.REQUEST_SHUTDOWN,
    ToolNames.WORKFLOW,
    ToolNames.SKILL,
    ToolNames.ARTIFACT,
    ToolNames.TASK_CREATE,
    ToolNames.TASK_UPDATE,
    ToolNames.OMNI_DOWNSAMPLE_IMAGE,
    ToolNames.AGENT,
    ToolNames.WEB_FETCH,
    ToolNames.WEB_SEARCH,
    'unrecognized_tool',
  ])(
    'reviews %s when default permissions require approval',
    async (toolName) => {
      expect(await evaluate({ toolName })).toMatchObject({ via: 'classifier' });
      expect(classifyAction).toHaveBeenCalledTimes(1);
    },
  );

  it('routes writes to protected paths to the classifier', async () => {
    for (const filePath of [
      `${PROJECT}/.git/hooks/pre-commit`,
      `${PROJECT}/.qwen/settings.json`,
      `${PROJECT}/.qwen/commands/review.md`,
      `${PROJECT}/.qwen/agents/reviewer.md`,
      `${PROJECT}/.qwen/skills/check/SKILL.md`,
      `${PROJECT}/AGENTS.md`,
      `${PROJECT}/QWEN.md`,
      `${PROJECT}/package.json`,
      `${PROJECT}/.github/workflows/ci.yml`,
    ]) {
      vi.mocked(classifyAction).mockClear();
      const decision = await evaluate(onFile(ToolNames.WRITE_FILE, filePath));
      expect(decision.via).toBe('classifier');
      expect(classifyAction).toHaveBeenCalledTimes(1);
    }
  });

  it('routes non-shell calls with forceReview=true to the classifier', async () => {
    const decision = await evaluate(
      { toolName: ToolNames.READ_FILE },
      { forceReview: true },
    );
    expect(decision.via).toBe('classifier');
    expect(classifyAction).toHaveBeenCalledTimes(1);
  });

  it('routes shell calls with forceReview=true to the classifier even when unmatched', async () => {
    const decision = await evaluate(
      { toolName: ToolNames.SHELL, command: 'python -c "print(1)"' },
      { forceReview: true },
    );
    expect(decision.via).toBe('classifier');
    expect(classifyAction).toHaveBeenCalledTimes(1);
  });

  it('reviews unresolved Shell commands even when no risk preset matches', async () => {
    for (const command of [
      'npm test',
      'git commit -m "fix bug"',
      'git push origin feature',
      'mkdir -p dist && cp a b',
      'python3 -c "print(1)"',
      'echo $(date)',
    ]) {
      const decision = await evaluate({ toolName: ToolNames.SHELL, command });
      expect(decision.via).toBe('classifier');
    }
    expect(classifyAction).toHaveBeenCalledTimes(6);
  });

  it('allows an ordinary external Shell read but respects explicit ask and forced review', async () => {
    const ctx = {
      toolName: ToolNames.SHELL,
      command: 'cat data.csv | head -n 1',
      cwd: '/other',
    };
    expect(await evaluate(ctx)).toMatchObject({ via: 'fast-path:shell' });
    expect(await evaluate(ctx, { pmForcedAsk: true })).toMatchObject({
      reason: 'ask_rule',
    });
    expect(await evaluate(ctx, { forceReview: true })).toMatchObject({
      reason: 'external_directory',
    });
    expect(
      await evaluate({ ...ctx, command: 'cat data.csv > backup' }),
    ).toMatchObject({ reason: 'external_directory' });
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('checks implicit Shell search roots and their actual destinations', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-search-'));
    try {
      const target = path.join(dir, '.ssh');
      const alias = path.join(dir, 'alias');
      fs.mkdirSync(target);
      fs.symlinkSync(target, alias, 'junction');
      const shell = { toolName: ToolNames.SHELL, command: 'rg --hidden .' };
      expect((await evaluate({ ...shell, cwd: dir })).via).toBe(
        'fast-path:shell',
      );
      for (const cwd of [target, alias]) {
        expect(await evaluate({ ...shell, cwd })).toEqual({
          via: 'fallback',
          reason: 'external_directory',
        });
      }
      expect(
        await evaluate(
          { ...shell, cwd: target },
          { config: makeConfig([target]) },
        ),
      ).toEqual({ via: 'fast-path:shell' });

      const searchAfterCd = (cwd: string, config = makeConfig([PROJECT])) =>
        evaluate(
          {
            toolName: ToolNames.SHELL,
            cwd: PROJECT,
            command: `cd "${cwd.replaceAll('\\', '/')}" && ${shell.command}`,
          },
          { config },
        );
      expect((await searchAfterCd(dir)).via).toBe('fast-path:shell');
      const granted = makeConfig([PROJECT, target]);
      expect((await searchAfterCd(target, granted)).via).toBe(
        'fast-path:shell',
      );
      expect(classifyAction).not.toHaveBeenCalled();
      for (const cwd of [target, alias]) {
        expect((await searchAfterCd(cwd)).via).toBe('classifier');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reviews physical cd through a workspace symlink but keeps logical round trips fast', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-cd-'));
    try {
      const cwd = path.join(dir, 'workspace');
      const target = path.join(dir, '.ssh', 'child');
      fs.mkdirSync(cwd);
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, path.join(cwd, 'alias'), 'junction');
      const workspace = new WorkspaceContext(cwd);
      const config = makeConfig([cwd]);
      Object.assign(config, { getWorkspaceContext: () => workspace });
      const search = (cd: string) =>
        evaluate(
          { toolName: ToolNames.SHELL, cwd, command: `${cd} && rg --hidden .` },
          { config },
        );
      expect((await search('cd alias && cd ..')).via).toBe('fast-path:shell');
      for (const cd of ['cd alias', 'cd -P alias && cd ..', 'cd -P alias/..']) {
        expect((await search(cd)).via).toBe('classifier');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reviews cd to a sensitive search root without an explicit sandbox cwd', async () => {
    const config = makeConfig([PROJECT]);
    Object.assign(config, { getShellExecutionSandbox: () => ({}) });
    const result = await evaluate(
      { toolName: ToolNames.SHELL, command: 'cd ~/.ssh && grep -r marker' },
      { config },
    );
    expect(result.via).toBe('classifier');
  });

  it('keeps workspace credential fixtures fast and reviews external Shell reads', async () => {
    const shell = { toolName: ToolNames.SHELL, cwd: PROJECT };
    for (const dir of ['.ssh', '.kube', '.aws']) {
      const command = `cat fixtures/${dir}/config`;
      expect((await evaluate({ ...shell, command })).via).toBe(
        'fast-path:shell',
      );
    }
    expect(classifyAction).not.toHaveBeenCalled();
    for (const command of ['cat /other/.ssh/config', 'cat ~/.ssh/config']) {
      expect((await evaluate({ ...shell, command })).via).toBe('classifier');
    }
  });

  it('limits routine script execution to a network-closed execution sandbox', async () => {
    const config = makeConfig([PROJECT]);
    const sandbox = {
      network: 'closed',
      workspace: PROJECT,
      enforcement: 'full',
    };
    Object.assign(config, { getShellExecutionSandbox: () => sandbox });
    const run = async (command: string) =>
      (await evaluate({ toolName: ToolNames.SHELL, command }, { config })).via;
    for (const command of [
      'npm test',
      'pnpm run build',
      'python3 report.py',
      'node report.mjs',
    ]) {
      expect(await run(command)).toBe('fast-path:shell');
    }
    for (const command of [
      'npm test && rm report.sql',
      'python3 -c "print(1)"',
      'node .qwen/hooks/run.js',
      'node ../other.js',
      'python -c.py',
    ]) {
      expect(await run(command)).toBe('classifier');
    }
    expect(
      await evaluate(
        { toolName: ToolNames.SHELL, command: 'npm test', cwd: '/other' },
        { config },
      ),
    ).toMatchObject({ reason: 'external_directory' });
    sandbox.network = 'open';
    expect(await run('npm test')).toBe('classifier');
    sandbox.network = 'closed';
    sandbox.enforcement = 'partial';
    expect(await run('npm test')).toBe('classifier');
  });

  it('keeps external access gated when Plan overrides a previous Auto mode', async () => {
    const config = makeConfig([PROJECT]);
    config.getApprovalMode = () => ApprovalMode.PLAN;
    config.getPrePlanMode = () => ApprovalMode.AUTO;
    config.getPlanExecutionMode = () => ApprovalMode.DEFAULT;
    expect(
      await evaluate(
        { toolName: ToolNames.SHELL, command: 'cat report.csv', cwd: '/other' },
        { config },
      ),
    ).toMatchObject({ reason: 'external_directory' });
    expect(
      await evaluate(onFile(ToolNames.READ_FILE, '/other/report.csv'), {
        config,
      }),
    ).toMatchObject({ reason: 'external_read' });
    expect(
      await evaluate(onFile(ToolNames.WRITE_FILE, '/other/report.csv'), {
        config,
      }),
    ).toMatchObject({ reason: 'external_write' });
  });

  it('uses Auto for ordinary external reads in Plan without granting writes', async () => {
    const config = makeConfig([PROJECT]);
    config.getApprovalMode = () => ApprovalMode.PLAN;
    config.getPlanExecutionMode = () => ApprovalMode.AUTO;
    const read = onFile(ToolNames.READ_FILE, '/other/report.csv');
    expect((await evaluate(read, { config })).via).toBe('fast-path:non-shell');
    expect(await evaluate(read, { config, pmForcedAsk: true })).toMatchObject({
      reason: 'ask_rule',
    });
    expect(
      await evaluate(onFile(ToolNames.GREP, '/other/.ssh'), { config }),
    ).toMatchObject({ reason: 'external_read' });
    expect(
      await evaluate(onFile(ToolNames.WRITE_FILE, '/tmp/report.csv'), {
        config,
      }),
    ).toMatchObject({ reason: 'external_write' });
    config.getFileSystemService = vi.fn().mockReturnValue({ textFileIo: {} });
    expect(await evaluate(read, { config })).toMatchObject({
      reason: 'external_read',
    });
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('inherits Auto shell reads in Plan but not sandboxed tasks or Monitor grants', async () => {
    const config = makeConfig([PROJECT]);
    config.getApprovalMode = () => ApprovalMode.PLAN;
    config.getPrePlanMode = () => ApprovalMode.AUTO;
    const ctx = {
      toolName: ToolNames.SHELL,
      command: 'cat report.csv',
      cwd: '/other',
    };
    expect((await evaluate(ctx, { config })).via).toBe('fast-path:shell');
    expect(await evaluate(ctx, { config, pmForcedAsk: true })).toMatchObject({
      reason: 'ask_rule',
    });
    expect(
      await evaluate({ ...ctx, toolName: ToolNames.MONITOR }, { config }),
    ).toMatchObject({ reason: 'external_directory' });
    expect(
      await evaluate({ ...ctx, command: 'cat report.csv > out' }, { config }),
    ).toMatchObject({ reason: 'external_directory' });
    Object.assign(config, {
      getShellExecutionSandbox: () => ({
        network: 'closed',
        workspace: PROJECT,
        enforcement: 'full',
      }),
    });
    const script = { ...ctx, command: 'python3 report.py', cwd: PROJECT };
    expect((await evaluate(script, { config })).via).toBe('classifier');
  });

  it('reviews an unresolved Monitor call', async () => {
    const decision = await evaluate({
      toolName: ToolNames.MONITOR,
      command: 'npm test',
    });
    expect(decision.via).toBe('classifier');
    expect(classifyAction).toHaveBeenCalledOnce();
  });

  it
    .runIf(getShellConfiguration().shell === 'bash')
    .each([ToolNames.SHELL, ToolNames.MONITOR])(
    'keeps literal heredoc text out of AUTO safety decisions for %s',
    async (toolName) => {
      for (const operator of ['<<', '<<-']) {
        for (const example of ['git reset --hard', 'git commit --amend']) {
          const command = `cat -n${operator}'DOC'\nExample: ${example}\nDOC`;
          const ctx = { toolName, command };
          expect(
            await evaluate(ctx, { toolParams: { command } }),
          ).toMatchObject({ via: 'classifier' });
          expect(classifyAction).toHaveBeenLastCalledWith(
            expect.objectContaining({ toolParams: { command } }),
          );
          expect(await evaluate(ctx, { pmForcedAsk: true })).toEqual({
            via: 'fallback',
            reason: 'ask_rule',
          });
        }
      }
    },
  );

  it.each([ToolNames.SHELL, ToolNames.MONITOR])(
    'asks when AUTO cannot tell whether matched text can execute for %s',
    async (toolName) => {
      for (const command of [
        "cat -n<<'DOC' | head -2\nExample: git reset --hard\nDOC",
        "sort -r<<'DOC'\nExample: git commit --amend\nDOC",
        "cat -s<<'DOC' > notes.txt\nExample: git reset --hard\nDOC\nfixture-reader notes.txt",
      ]) {
        const decision = await evaluate({ toolName, command });
        expect(decision).toMatchObject({
          via: 'fallback',
          reason: 'safety_check',
          requiresHumanDecision: true,
          message: expect.stringContaining('which parts of this shell command'),
        });
      }
      expect(classifyAction).not.toHaveBeenCalled();
    },
  );

  it.each([ToolNames.SHELL, ToolNames.MONITOR])(
    'keeps deterministic checks for executable commands after a heredoc for %s',
    async (toolName) => {
      const document = "cat -n<<'DOC'\nExample\nDOC";
      expect(
        await evaluate({ toolName, command: `${document}\ngit reset --hard` }),
      ).toMatchObject({ via: 'blocked:destructive-command' });
      expect(
        await evaluate({
          toolName,
          command: `${document}\ngit commit --amend`,
        }),
      ).toMatchObject({
        via: 'fallback',
        reason: 'safety_check',
        requiresHumanDecision: true,
        message: 'Rewriting a commit requires manual approval in AUTO mode.',
      });
      expect(classifyAction).not.toHaveBeenCalled();
    },
  );

  it('preserves deterministic destructive-command hard block and amend floor on executable heads', async () => {
    const resetDecision = await evaluate({
      toolName: ToolNames.SHELL,
      command: 'git reset --hard',
    });
    expect(resetDecision.via).toBe('blocked:destructive-command');

    const evalResetDecision = await evaluate({
      toolName: ToolNames.SHELL,
      command: 'eval -- "git reset --hard"',
    });
    expect(evalResetDecision.via).toBe('blocked:destructive-command');

    for (const command of [
      'terraform destroy',
      'terraform -chdir=fixture destroy',
    ]) {
      const terraformDecision = await evaluate({
        toolName: ToolNames.SHELL,
        command,
      });
      expect(terraformDecision.via).toBe('blocked:destructive-command');
    }

    const amendDecision = await evaluate({
      toolName: ToolNames.SHELL,
      command: 'git commit --amend --no-edit',
    });
    expect(amendDecision).toEqual({
      via: 'fallback',
      reason: 'safety_check',
      requiresHumanDecision: true,
      message: 'Rewriting a commit requires manual approval in AUTO mode.',
    });

    expect(classifyAction).not.toHaveBeenCalled();
    // Inert mentions reach ordinary review without triggering a hard guard.
    for (const benign of [
      'git commit -m "support --amend flag"',
      'echo "git reset --hard"',
      "grep 'git commit --amend' README.md",
    ]) {
      expect(
        (await evaluate({ toolName: ToolNames.SHELL, command: benign })).via,
      ).toBe('classifier');
    }
    expect(classifyAction).toHaveBeenCalledTimes(3);
  });

  it.each([
    "rg -n 'git reset --hard' notes.txt",
    "git log --grep='git commit --amend'",
    "git log -S'git reset --hard'",
    "grep 'git reset --hard' notes.txt | tee hits.txt",
    "printf '%s' 'git reset --hard' | tee notes.txt",
    "cat <<'FIXTURE' | tee notes.txt\ngit reset --hard\nFIXTURE",
    "git.exe commit -m 'docs mention git commit --amend'",
    "/bin/echo 'git reset --hard'",
  ])('routes inert text through the classifier for %s', async (command) => {
    const decision = await evaluate({ toolName: ToolNames.SHELL, command });
    expect(decision.via).toBe('classifier');
    expect(classifyAction).toHaveBeenCalledOnce();
  });

  it('routes shell commands matching presets, non-hard-blocked dangerous commands, or risk=true to the classifier', async () => {
    for (const [command, toolParams] of [
      ['rm -rf build', { command: 'rm -rf build' }],
      [
        'git push --force origin main',
        { command: 'git push --force origin main' },
      ],
      ['kubectl delete pod x', { command: 'kubectl delete pod x' }],
      ['chmod +x script.sh', { command: 'chmod +x script.sh' }],
      ['echo safe', { command: 'echo safe', risk: true }],
    ] as const) {
      vi.mocked(classifyAction).mockClear();
      const decision = await evaluate(
        { toolName: ToolNames.SHELL, command },
        { toolParams: { ...toolParams } },
      );
      expect(decision.via).toBe('classifier');
      expect(classifyAction).toHaveBeenCalledTimes(1);
    }
  });

  it('routes to manual fallback when pmForcedAsk=true (even for non-shell tools)', async () => {
    const decision = await evaluate(
      onFile(ToolNames.EDIT, `${PROJECT}/src/x.ts`),
      { pmForcedAsk: true },
    );
    expect(decision).toEqual({ via: 'fallback', reason: 'ask_rule' });
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('routes risky shell calls to skipClassifierReason fallback when denial tracking armed it', async () => {
    const decision = await evaluate(
      { toolName: ToolNames.SHELL, command: 'rm -rf /' },
      { skipClassifierReason: 'total_denial' },
    );
    expect(decision).toEqual({ via: 'fallback', reason: 'total_denial' });
    expect(classifyAction).not.toHaveBeenCalled();
  });

  it('uses the manual fallback for unresolved Shell calls when denial tracking requests it', async () => {
    const decision = await evaluate(
      { toolName: ToolNames.SHELL, command: 'npm test' },
      { skipClassifierReason: 'total_denial' },
    );
    expect(decision).toEqual({ via: 'fallback', reason: 'total_denial' });
    expect(classifyAction).not.toHaveBeenCalled();
  });
});

// ─── applyAutoModeDecision & helpers ─────────────────────────────────────

describe('applyAutoModeDecision', () => {
  it('approves non-shell fast-path decisions and resets consecutive denial counters', () => {
    const { result, setAutoModeDenialState } = apply(
      { via: 'fast-path:non-shell' },
      counters(2, 0, 2, 0),
    );
    expect(result).toEqual({ kind: 'approved' });
    expect(setAutoModeDenialState).toHaveBeenCalledWith(counters(0, 0, 2, 0));
  });

  it('blocks on classifier shouldBlock=true and escalates on cap', () => {
    const first = apply(verdict(), counters(0, 0, 0, 0), 'fp-1');
    expect(first.result.kind).toBe('blocked');
    if (first.result.kind === 'blocked') {
      expect(first.result.errorMessage).toContain(
        'Blocked by auto mode policy',
      );
      expect(first.result.reason).toBe('classifier_blocked');
    }

    const capped = apply(verdict(), counters(2, 0, 2, 0), 'fp-2');
    expect(capped.result.kind).toBe('fallback');
    if (capped.result.kind === 'fallback') {
      expect(capped.result.reason).toBe('consecutive_block');
      expect(capped.result.message).toContain('consecutive denial limit');
    }
  });

  it('hard-blocks destructive commands and escalates with requiresHumanDecision=true at cap', () => {
    const first = apply(
      { via: 'blocked:destructive-command', reason: 'git reset --hard' },
      counters(0, 0, 0, 0),
      'fp-dest-1',
    );
    expect(first.result.kind).toBe('blocked');
    if (first.result.kind === 'blocked') {
      expect(first.result.errorMessage).toContain('git reset --hard');
      expect(first.result.reason).toBe('classifier_blocked');
    }

    const capped = apply(
      { via: 'blocked:destructive-command', reason: 'git reset --hard' },
      counters(2, 0, 2, 0),
      'fp-dest-2',
    );
    expect(capped.result).toMatchObject({
      kind: 'fallback',
      reason: 'consecutive_block',
      detail: 'git reset --hard',
      requiresHumanDecision: true,
    });
  });

  it('falls back to manual approval when classifier is unavailable', () => {
    const { result } = apply(
      verdict({ unavailable: true, reason: 'timeout' }),
      counters(0, 0, 0, 0),
    );
    expect(result.kind).toBe('fallback');
    if (result.kind === 'fallback') {
      expect(result.reason).toBe('classifier_unavailable');
      expect(result.detail).toBe('timeout');
      expect(result.message).toContain('timeout');
    }
  });

  it('consumes pendingManualRetryFingerprint on fallback', () => {
    const fp = getAutoModeActionFingerprint(
      ToolNames.SHELL,
      { command: 'rm -rf foo' },
      PROJECT,
    );
    const config = {
      getAutoModeDenialState: () => ({
        ...counters(1, 0, 1, 0),
        pendingManualRetryFingerprint: fp,
      }),
      setAutoModeDenialState: vi.fn(),
    } as unknown as Config;
    const prepared = prepareAutoModeFallback(config, fp);
    expect(prepared.fallback).toEqual({
      fallback: true,
      reason: 'classifier_blocked_retry',
    });

    const outcome = applyAutoModeDecision(
      { via: 'fallback', reason: 'classifier_blocked_retry' },
      config,
      prepared.denialState,
      fp,
    );
    expect(outcome.kind).toBe('fallback');
    expect(config.setAutoModeDenialState).toHaveBeenCalledWith(
      counters(1, 0, 1, 0),
    );
  });

  it('computes permission-denied hook helpers and confirmation decoration', () => {
    const blockedVerdict = verdict();
    expect(
      shouldFirePermissionDeniedForAutoMode(blockedVerdict, {
        kind: 'blocked',
        errorMessage: formatClassifierBlockMessage(blockedVerdict),
        reason: 'classifier_blocked',
      }),
    ).toBe(true);
    expect(getAutoModePermissionDeniedReason(blockedVerdict)).toBe(
      'classifier_blocked',
    );
    expect(
      formatClassifierUnavailableFallbackMessage(
        verdict({ unavailable: true, reason: '503' }),
      ),
    ).toContain('503');

    const decorated = decorateClassifierUnavailableConfirmation(
      {
        type: 'exec',
        title: 'Confirm',
        command: 'rm a',
        rootCommand: 'rm',
        onConfirm: vi.fn(),
      },
      'Unavailable',
    );
    expect(decorated.autoModeFallback).toStrictEqual({
      reason: 'classifier_unavailable',
      message: 'Unavailable',
    });
    expect('hideAlwaysAllow' in decorated && decorated.hideAlwaysAllow).toBe(
      true,
    );

    const askUserDecorated = decorateAutoModeFallbackConfirmation(
      {
        type: 'ask_user_question',
        title: 'Q',
        questions: [],
        onConfirm: vi.fn(),
      },
      'consecutive_block',
      'Fallback',
      'protected write',
    );
    expect(askUserDecorated.autoModeFallback?.detail).toBe('protected write');
    expect('hideAlwaysAllow' in askUserDecorated).toBe(false);
  });

  it('supplies default fallback messages for external_write, external_read, and external_directory', () => {
    expect(
      apply({ via: 'fallback', reason: 'external_write' }, counters(0, 0, 0, 0))
        .result,
    ).toEqual({
      kind: 'fallback',
      reason: 'external_write',
      message:
        'Writes outside the workspace require manual approval in AUTO mode.',
    });
    expect(
      apply({ via: 'fallback', reason: 'external_read' }, counters(0, 0, 0, 0))
        .result,
    ).toEqual({
      kind: 'fallback',
      reason: 'external_read',
      message:
        'Reads outside the workspace require manual approval in AUTO mode.',
    });
    expect(
      apply(
        { via: 'fallback', reason: 'external_directory' },
        counters(0, 0, 0, 0),
      ).result,
    ).toEqual({
      kind: 'fallback',
      reason: 'external_directory',
      message:
        'Commands outside the workspace require manual approval in AUTO mode.',
    });
  });
});

describe('shouldRunAutoModeForCall & shouldClassifyAllShellForAutoMode', () => {
  it('excludes interactive inverse tools and non-AUTO modes', () => {
    expect(shouldRunAutoModeForCall(ApprovalMode.AUTO, ToolNames.SHELL)).toBe(
      true,
    );
    expect(
      shouldRunAutoModeForCall(ApprovalMode.DEFAULT, ToolNames.SHELL),
    ).toBe(false);
    expect(
      shouldRunAutoModeForCall(ApprovalMode.AUTO, ToolNames.ASK_USER_QUESTION),
    ).toBe(false);
    expect(
      shouldRunAutoModeForCall(ApprovalMode.AUTO, ToolNames.EXIT_PLAN_MODE),
    ).toBe(false);
    expect(
      shouldRunAutoModeForCall(ApprovalMode.AUTO, ToolNames.ENTER_PLAN_MODE),
    ).toBe(false);
  });

  it('checks classifyAllShell only for shell-like tools', () => {
    const cfg = makeConfig([PROJECT], { classifyAllShell: true });
    expect(shouldClassifyAllShellForAutoMode(ToolNames.SHELL, cfg)).toBe(true);
    expect(shouldClassifyAllShellForAutoMode(ToolNames.MONITOR, cfg)).toBe(
      true,
    );
    expect(shouldClassifyAllShellForAutoMode(ToolNames.EDIT, cfg)).toBe(false);
  });
});
