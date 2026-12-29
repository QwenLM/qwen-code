/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { Storage } from '../config/storage.js';
import { evaluatePermissionFlow } from '../core/permissionFlow.js';
import { evaluateAutoMode } from '../permissions/autoMode.js';
import { isProtectedExternalRead } from '../permissions/auto-shell-review.js';
import type { AnyToolInvocation } from './tools.js';
import { ToolNames } from './tool-names.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
} from '../memory/paths.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import { GlobTool } from './glob.js';
import {
  getFileReadDefaultPermission,
  getSearchDefaultPermission,
} from './file-read-permission.js';

const skipOnWindows = process.platform === 'win32';

/**
 * Layout built once for the whole suite. The temp base is realpath'd up front
 * so assertions do not depend on macOS resolving `/var` to `/private/var`
 * partway through a comparison.
 */
interface Layout {
  base: string;
  workspace: string;
  projectTempDir: string;
  projectDir: string;
  globalTempDir: string;
  userSkillsDir: string;
  userExtensionsDir: string;
  plansDir: string;
  userWorkflowsDir: string;
  workflowRunsDir: string;
  memoryBaseDir: string;
  /** Outside the workspace and outside every allow-listed root. */
  secretsDir: string;
  secretFile: string;
}

let layout: Layout;
let originalMemoryBaseDir: string | undefined;

function makeConfig(overrides: { plansDir?: string } = {}): Config {
  const workspaceContext = new WorkspaceContext(layout.workspace);
  return {
    getWorkspaceContext: () => workspaceContext,
    getTargetDir: () => layout.workspace,
    getPlansDir: () => overrides.plansDir ?? layout.plansDir,
    getFileService: () => ({
      shouldIgnoreFile: () => false,
      shouldQwenIgnoreFile: () => false,
      getQwenIgnorePatterns: () => [],
      getQwenIgnoreFilePaths: () => [],
      filterFiles: (paths: string[]) => paths,
      getProjectRoot: () => layout.workspace,
    }),
    storage: {
      getProjectTempDir: () => layout.projectTempDir,
      getProjectDir: () => layout.projectDir,
      getWorkflowRunsDir: () => layout.workflowRunsDir,
      getUserSkillsDirs: () => [layout.userSkillsDir],
    },
  } as unknown as Config;
}

function permissionFor(requestedPath: string) {
  return getFileReadDefaultPermission(makeConfig(), requestedPath);
}

beforeAll(() => {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-file-read-perm-')),
  );
  layout = {
    base,
    workspace: path.join(base, 'workspace'),
    projectTempDir: path.join(base, 'runtime', 'projects', 'p1', 'tmp'),
    projectDir: path.join(base, 'runtime', 'projects', 'p1'),
    globalTempDir: path.join(base, 'runtime', 'tmp'),
    userSkillsDir: path.join(base, 'runtime', 'skills'),
    userExtensionsDir: path.join(base, 'runtime', 'extensions'),
    plansDir: path.join(base, 'runtime', 'plans'),
    userWorkflowsDir: path.join(base, 'home', '.qwen', 'workflows'),
    workflowRunsDir: path.join(base, 'runtime', 'workflow-runs-sentinel'),
    memoryBaseDir: path.join(base, 'runtime', 'memory-base'),
    secretsDir: path.join(base, 'secrets'),
    secretFile: path.join(base, 'secrets', 'credentials'),
  };

  for (const dir of [
    layout.workspace,
    layout.projectTempDir,
    path.join(layout.projectDir, 'subagents'),
    layout.globalTempDir,
    layout.userSkillsDir,
    layout.userExtensionsDir,
    layout.plansDir,
    layout.userWorkflowsDir,
    layout.workflowRunsDir,
    layout.memoryBaseDir,
    layout.secretsDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(layout.secretFile, 'SENTINEL-SECRET', 'utf8');

  // Keep the auto-memory branch hermetic: point it at an empty temp base so no
  // candidate below can accidentally land inside a real ~/.qwen/memories.
  originalMemoryBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  process.env['QWEN_CODE_MEMORY_BASE_DIR'] = layout.memoryBaseDir;
  clearAutoMemoryRootCache();
});

afterAll(() => {
  if (originalMemoryBaseDir === undefined) {
    delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
  } else {
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = originalMemoryBaseDir;
  }
  clearAutoMemoryRootCache();
  fs.rmSync(layout.base, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(Storage, 'getGlobalTempDir').mockReturnValue(layout.globalTempDir);
  vi.spyOn(Storage, 'getUserExtensionsDir').mockReturnValue(
    layout.userExtensionsDir,
  );
  vi.spyOn(Storage, 'getUserWorkflowsDir').mockReturnValue(
    layout.userWorkflowsDir,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('blockReadsOutsideWorkingDirectories & AUTO containment', () => {
  const check = async (name: string, params: Record<string, unknown>) => {
    const config = Object.assign(makeConfig(), {
      blockReadsOutsideWorkingDirectories: true,
      getApprovalMode: () => ApprovalMode.YOLO,
    });
    const invocation = {
      getDefaultPermission: async () => 'allow',
    } as AnyToolInvocation;
    return evaluatePermissionFlow(config, invocation, name, params);
  };

  it('blocks external paths and escaping globs even in YOLO while allowing workspace and managed roots', async () => {
    for (const name of [ToolNames.READ_FILE, ToolNames.ZOOM_IMAGE]) {
      const result = await check(name, { file_path: layout.secretFile });
      expect(result.finalPermission).toBe('deny');
      expect(result.denyMessage).toContain(
        'blockReadsOutsideWorkingDirectories',
      );
    }
    for (const params of [
      { path: layout.secretsDir },
      { pattern: '../secrets/*' },
    ]) {
      expect((await check(ToolNames.GLOB, params)).finalPermission).toBe(
        'deny',
      );
    }
    for (const root of [layout.workspace, layout.userSkillsDir]) {
      expect((await check(ToolNames.LS, { path: root })).finalPermission).toBe(
        'allow',
      );
    }
  });

  it.skipIf(skipOnWindows)(
    'resolves hop/.. nested symlinks consistently across default permissions, block mode, and AUTO mode',
    async () => {
      const hopTarget = path.join(layout.secretsDir, 'nested');
      fs.mkdirSync(hopTarget, { recursive: true });
      const hop = path.join(layout.workspace, 'hop');
      const report = path.join(layout.workspace, 'report-hop');
      fs.symlinkSync(hopTarget, hop);
      fs.symlinkSync('hop/../credentials', report);

      expect(permissionFor(report)).toBe('ask');
      expect(
        (await check(ToolNames.READ_FILE, { file_path: report }))
          .finalPermission,
      ).toBe('deny');
      const autoDecision = await evaluateAutoMode({
        ctx: {
          toolName: ToolNames.READ_FILE,
          filePath: report,
          toolParams: { file_path: report },
        },
        pmForcedAsk: false,
        toolParams: { file_path: report },
        messages: [],
        config: Object.assign(makeConfig(), {
          requireExternalReadApprovalInAuto: true,
        }),
        signal: new AbortController().signal,
      });
      expect(autoDecision).toEqual({
        via: 'fallback',
        reason: 'external_read',
      });
    },
  );

  it('protects transcripts under an external QWEN_RUNTIME_DIR while allowing ordinary project folders', () => {
    const extRuntime = path.join(layout.base, 'external-runtime');
    const transcriptDir = path.join(extRuntime, 'projects', 'other-project');
    const userProjectDir = path.join(extRuntime, 'projects', 'c25');
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.mkdirSync(userProjectDir, { recursive: true });
    fs.writeFileSync(path.join(transcriptDir, 'session.jsonl'), '{}');
    fs.writeFileSync(path.join(userProjectDir, 'query.sql'), 'SELECT 1;');
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(extRuntime);
    expect(
      isProtectedExternalRead(
        path.join(transcriptDir, 'session.jsonl'),
        ToolNames.READ_FILE,
      ),
    ).toBe(true);
    expect(isProtectedExternalRead(transcriptDir, ToolNames.GREP)).toBe(true);
    expect(
      isProtectedExternalRead(
        path.join(extRuntime, 'projects', '-other-workspace', 'chats'),
        ToolNames.GREP,
      ),
    ).toBe(true);
    expect(
      isProtectedExternalRead(
        path.join(extRuntime, 'projects'),
        ToolNames.GREP,
      ),
    ).toBe(true);
    expect(
      isProtectedExternalRead(
        path.join(userProjectDir, 'query.sql'),
        ToolNames.READ_FILE,
      ),
    ).toBe(false);
    expect(isProtectedExternalRead(userProjectDir, ToolNames.GREP)).toBe(false);
    expect(getSearchDefaultPermission(makeConfig(), transcriptDir)).toBe('ask');
    expect(getSearchDefaultPermission(makeConfig(), layout.globalTempDir)).toBe(
      'allow',
    );
    expect(
      getSearchDefaultPermission(
        makeConfig(),
        path.join(layout.globalTempDir, 'other-project'),
      ),
    ).toBe('allow');
    expect(getSearchDefaultPermission(makeConfig(), layout.plansDir)).toBe(
      'allow',
    );
    expect(
      isProtectedExternalRead(
        path.join(os.homedir(), '.envrc'),
        ToolNames.READ_FILE,
      ),
    ).toBe(true);
  });

  it.skipIf(skipOnWindows)(
    'handles glob hop/.., literal symlinks, and path-less skill patterns across block and AUTO',
    async () => {
      const fakeHome = path.join(layout.base, 'fake-home');
      const sshNested = path.join(fakeHome, '.ssh', 'nested');
      const awsDir = path.join(fakeHome, '.aws');
      const sibling = path.join(layout.base, 'ordinary-sibling');
      fs.mkdirSync(sshNested, { recursive: true });
      fs.mkdirSync(awsDir, { recursive: true });
      fs.mkdirSync(sibling, { recursive: true });
      fs.writeFileSync(path.join(fakeHome, '.ssh', 'id_rsa'), 'KEY');
      fs.writeFileSync(path.join(awsDir, 'credentials'), 'AWS');
      fs.writeFileSync(path.join(sibling, 'guide.md'), '# Guide');
      fs.writeFileSync(path.join(layout.userSkillsDir, 'SKILL.md'), '# Skill');
      const peekSsh = path.join(layout.workspace, 'peek-ssh');
      const hopSsh = path.join(layout.workspace, 'hop-ssh');
      const homeLink = path.join(layout.workspace, 'homelink');
      const sibLink = path.join(layout.workspace, 'sib-link');
      fs.symlinkSync(path.join(fakeHome, '.ssh'), peekSsh);
      fs.symlinkSync(sshNested, hopSsh);
      fs.symlinkSync(fakeHome, homeLink);
      fs.symlinkSync(sibling, sibLink);
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);

      const autoConfig = Object.assign(makeConfig(), {
        getApprovalMode: () => ApprovalMode.AUTO,
        requireExternalReadApprovalInAuto: false,
      });
      const globTool = new GlobTool(autoConfig);

      // Protected literal prefixes (including nested or missing subpaths under a home symlink) and `hop-ssh/../*` prompt in AUTO.
      for (const pattern of [
        'peek-ssh/*',
        '{src,peek-ssh}/*',
        'hop-ssh/../*',
        'homelink/.aws/*',
        'homelink/.config/gh/*',
        path.join(fakeHome, '.ssh', '*'),
      ]) {
        const inv = globTool.build({ pattern });
        expect(inv.requiresAutoReviewOnAllow?.()).toBe(true);
        const flow = await evaluatePermissionFlow(
          autoConfig,
          inv,
          ToolNames.GLOB,
          { pattern },
        );
        expect(flow.finalPermission).toBe('ask');
        expect(
          await evaluateAutoMode({
            ctx: flow.pmCtx,
            pmForcedAsk: flow.pmForcedAsk,
            forceReview: inv.requiresAutoReviewOnAllow?.() === true,
            toolParams: { pattern },
            messages: [],
            config: autoConfig,
            signal: new AbortController().signal,
          }),
        ).toEqual({ via: 'fallback', reason: 'external_read' });
      }

      // Ordinary external literal symlink (`sib-link/*.md`) and path-less skill glob take fast-path in Operator AUTO with 0 classifier calls.
      for (const pattern of [
        'sib-link/*.md',
        path.join(layout.userSkillsDir, '**/*.md'),
      ]) {
        const inv = globTool.build({ pattern });
        expect(inv.requiresAutoReviewOnAllow?.()).toBe(false);
        const flow = await evaluatePermissionFlow(
          autoConfig,
          inv,
          ToolNames.GLOB,
          { pattern },
        );
        if (flow.finalPermission !== 'allow') {
          expect(
            await evaluateAutoMode({
              ctx: flow.pmCtx,
              pmForcedAsk: flow.pmForcedAsk,
              forceReview: inv.requiresAutoReviewOnAllow?.() === true,
              toolParams: { pattern },
              messages: [],
              config: autoConfig,
              signal: new AbortController().signal,
            }),
          ).toEqual({ via: 'fast-path:non-shell' });
        }
      }

      // With blockReadsOutsideWorkingDirectories, external literal symlink hard-denies while path-less skill glob stays allowed.
      const blockConfig = Object.assign(makeConfig(), {
        blockReadsOutsideWorkingDirectories: true,
        getApprovalMode: () => ApprovalMode.YOLO,
      });
      const blockTool = new GlobTool(blockConfig);
      expect(
        (
          await evaluatePermissionFlow(
            blockConfig,
            blockTool.build({ pattern: 'sib-link/*.md' }),
            ToolNames.GLOB,
            { pattern: 'sib-link/*.md' },
          )
        ).finalPermission,
      ).toBe('deny');
      expect(
        (
          await evaluatePermissionFlow(
            blockConfig,
            blockTool.build({
              pattern: path.join(layout.userSkillsDir, '**/*.md'),
            }),
            ToolNames.GLOB,
            { pattern: path.join(layout.userSkillsDir, '**/*.md') },
          )
        ).finalPermission,
      ).toBe('allow');
    },
  );

  it.skipIf(skipOnWindows)(
    'drops repo-planted plans symlink escapes while preserving ~/.qwen symlinked outside a home workspace',
    () => {
      const repoPlansLink = path.join(layout.workspace, 'escaped-plans');
      fs.symlinkSync(layout.secretsDir, repoPlansLink);
      const escapedPlansConfig = makeConfig({ plansDir: repoPlansLink });
      expect(
        getFileReadDefaultPermission(
          escapedPlansConfig,
          path.join(repoPlansLink, 'credentials'),
        ),
      ).toBe('ask');

      const homeWs = path.join(layout.base, 'home-workspace');
      const externalQwen = path.join(layout.base, 'external-qwen-store');
      const extSkills = path.join(externalQwen, 'skills');
      fs.mkdirSync(homeWs, { recursive: true });
      fs.mkdirSync(extSkills, { recursive: true });
      const qwenSymlink = path.join(homeWs, '.qwen');
      fs.symlinkSync(externalQwen, qwenSymlink);
      vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenSymlink);

      const homeWsCtx = new WorkspaceContext(homeWs);
      const homeConfig = {
        getWorkspaceContext: () => homeWsCtx,
        getTargetDir: () => homeWs,
        getPlansDir: () => path.join(qwenSymlink, 'plans'),
        storage: {
          getProjectTempDir: () => path.join(qwenSymlink, 'tmp', 'p1'),
          getProjectDir: () => path.join(qwenSymlink, 'projects', 'p1'),
          getWorkflowRunsDir: () => path.join(qwenSymlink, 'workflow-runs'),
          getUserSkillsDirs: () => [path.join(qwenSymlink, 'skills')],
        },
      } as unknown as Config;

      expect(
        getFileReadDefaultPermission(
          homeConfig,
          path.join(qwenSymlink, 'skills', 'demo', 'SKILL.md'),
        ),
      ).toBe('allow');
      expect(
        getSearchDefaultPermission(
          homeConfig,
          path.join(qwenSymlink, 'skills', 'demo'),
        ),
      ).toBe('allow');
    },
  );

  it('scopes remote SSH reads to remoteWorkspaceRoot while retaining remote write approval', async () => {
    const config = Object.assign(makeConfig(), {
      blockReadsOutsideWorkingDirectories: true,
      getApprovalMode: () => ApprovalMode.AUTO,
    });
    const remoteInv = {
      getDefaultPermission: async () => 'allow' as const,
      getRemoteWorkspaceRoot: () => '/remote/work',
    } as AnyToolInvocation;

    expect(
      (
        await evaluatePermissionFlow(config, remoteInv, ToolNames.READ_FILE, {
          file_path: '/remote/work/src/index.ts',
        })
      ).finalPermission,
    ).toBe('allow');
    expect(
      (
        await evaluatePermissionFlow(config, remoteInv, ToolNames.READ_FILE, {
          file_path: '/remote/work/../etc/passwd',
        })
      ).finalPermission,
    ).toBe('deny');
    expect(
      await evaluateAutoMode({
        ctx: {
          toolName: ToolNames.WRITE_FILE,
          filePath: '/remote/work/new.ts',
          remoteWorkspaceRoot: '/remote/work',
          toolParams: { file_path: '/remote/work/new.ts' },
        },
        pmForcedAsk: false,
        toolParams: { file_path: '/remote/work/new.ts' },
        messages: [],
        config,
        signal: new AbortController().signal,
      }),
    ).toEqual({ via: 'fallback', reason: 'external_write' });
  });
});

describe('getFileReadDefaultPermission', () => {
  describe('baseline containment', () => {
    it('allows a real file inside the workspace', () => {
      const file = path.join(layout.workspace, 'src.ts');
      fs.writeFileSync(file, 'x', 'utf8');
      expect(permissionFor(file)).toBe('allow');
    });

    it('allows a real file inside an allow-listed root', () => {
      const file = path.join(layout.projectTempDir, 'scratch.txt');
      fs.writeFileSync(file, 'x', 'utf8');
      expect(permissionFor(file)).toBe('allow');
    });

    it('allows project memory through the bound owner after a worktree move', () => {
      vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', undefined);
      const config = makeConfig();
      const owner = {
        cwd: path.join(layout.base, 'launch'),
        memoryBaseDir: path.join(layout.base, 'launch-memory'),
      };
      config.getProjectMemoryOwner = () => owner;
      const owned = path.join(
        getAutoMemoryRoot(layout.workspace, owner),
        'topic.md',
      );
      const unrelated = path.join(
        getAutoMemoryRoot(layout.workspace),
        'topic.md',
      );

      expect(getFileReadDefaultPermission(config, owned)).toBe('allow');
      expect(getFileReadDefaultPermission(config, unrelated)).toBe('ask');
    });

    it('allows a not-yet-created file under a real allow-listed root', () => {
      // The nearest-existing walk must not downgrade a legitimate root just
      // because the leaf is absent — write/edit pre-reads hit this constantly.
      expect(
        permissionFor(path.join(layout.projectTempDir, 'absent.txt')),
      ).toBe('allow');
    });

    // Every workflow result and completion notification names a path under
    // the run dir — the resume journal above all — so reading one back must
    // not stall on a confirmation prompt the model cannot answer.
    it('allows a workflow run journal', () => {
      const journal = path.join(
        layout.workflowRunsDir,
        'wf_1234abcd',
        'journal.jsonl',
      );
      fs.mkdirSync(path.dirname(journal), { recursive: true });
      fs.writeFileSync(journal, '{}\n', 'utf8');
      expect(permissionFor(journal)).toBe('allow');
    });

    it('allows a persisted inline workflow script', () => {
      const script = path.join(
        layout.workflowRunsDir,
        'generated',
        'inline',
        'wf_1234abcd.js',
      );
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, 'return 1;', 'utf8');
      expect(permissionFor(script)).toBe('allow');
    });

    it('allows a user-scope saved workflow script', () => {
      const script = path.join(layout.userWorkflowsDir, 'triage.js');
      fs.writeFileSync(script, 'return 1;', 'utf8');
      expect(permissionFor(script)).toBe('allow');
    });

    it('asks for a plain file outside every root', () => {
      expect(permissionFor(layout.secretFile)).toBe('ask');
    });

    it('asks for a missing file outside every root', () => {
      expect(permissionFor(path.join(layout.secretsDir, 'absent'))).toBe('ask');
    });
  });

  // The regression this suite exists for. A lexical `path.resolve` classifies
  // a symlink by where it SITS, and every root below is agent-writable — so
  // the old check handed out a silent `allow` for any file on the host, with
  // no confirmation prompt at all.
  describe.skipIf(skipOnWindows)(
    'symlinks planted inside an allow-listed root',
    () => {
      const roots: Array<[string, () => string]> = [
        ['project-temp-dir', () => layout.projectTempDir],
        ['subagents-dir', () => path.join(layout.projectDir, 'subagents')],
        ['global-temp-dir', () => layout.globalTempDir],
        ['user-skills-dir', () => layout.userSkillsDir],
        ['user-extensions-dir', () => layout.userExtensionsDir],
        ['plans-dir', () => layout.plansDir],
        ['user-workflows-dir', () => layout.userWorkflowsDir],
        ['workflow-runs-dir', () => layout.workflowRunsDir],
      ];

      it.each(roots)('asks for a file symlink under the %s', (name, root) => {
        const link = path.join(root(), `escape-${name}`);
        fs.symlinkSync(layout.secretFile, link);
        expect(permissionFor(link)).toBe('ask');
      });

      it('asks when a directory symlink is traversed', () => {
        const link = path.join(layout.globalTempDir, 'dirlink');
        fs.symlinkSync(layout.secretsDir, link, 'dir');
        expect(permissionFor(path.join(link, 'credentials'))).toBe('ask');
      });

      it('asks for a dangling symlink whose target is outside', () => {
        // fs.existsSync() follows links and reports a dangling one as missing,
        // so a naive nearest-existing walk would stop at the root and allow it.
        const link = path.join(layout.plansDir, 'dangling');
        fs.symlinkSync(path.join(layout.secretsDir, 'not-yet-created'), link);
        expect(permissionFor(link)).toBe('ask');
      });

      it('asks for a not-yet-created file behind an escaping dir symlink', () => {
        const realNested = path.join(layout.base, 'real-nested');
        fs.mkdirSync(realNested, { recursive: true });
        const link = path.join(layout.globalTempDir, 'nested');
        fs.symlinkSync(realNested, link, 'dir');
        expect(permissionFor(path.join(link, 'new.txt'))).toBe('ask');
      });
    },
  );

  describe.skipIf(skipOnWindows)(
    'symlinked roots still match, because both sides are canonicalized',
    () => {
      it('allows a file reached through a symlinked allow-listed root', () => {
        const realRoot = path.join(layout.base, 'real-plans');
        fs.mkdirSync(realRoot, { recursive: true });
        const file = path.join(realRoot, 'plan.md');
        fs.writeFileSync(file, 'x', 'utf8');

        const linkedPlans = path.join(layout.base, 'linked-plans');
        fs.symlinkSync(realRoot, linkedPlans, 'dir');
        const config = makeConfig({ plansDir: linkedPlans });

        // Requested by real path while the configured root is the symlink.
        expect(getFileReadDefaultPermission(config, file)).toBe('allow');
        // ...and by the symlink while the file resolves to the real path.
        expect(
          getFileReadDefaultPermission(
            config,
            path.join(linkedPlans, 'plan.md'),
          ),
        ).toBe('allow');
      });
    },
  );
});
