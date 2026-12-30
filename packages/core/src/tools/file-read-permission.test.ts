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
import { PermissionManager } from '../permissions/permission-manager.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import type { AnyToolInvocation } from './tools.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
} from '../memory/paths.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  getFileReadDefaultPermission,
  getSearchDefaultPermission,
  globPatternEscapesExplicitPath,
} from './file-read-permission.js';
import { GlobTool } from './glob.js';
import { GrepTool } from './grep.js';
import { LSTool } from './ls.js';
import { RipGrepTool } from './ripGrep.js';
import { ToolNames } from './tool-names.js';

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
    getFileService: () => new FileDiscoveryService(layout.workspace),
    getFileExclusions: () => ({ getGlobExcludes: () => [] }),
    getTruncateToolOutputLines: () => 100,
    getPlansDir: () => overrides.plansDir ?? layout.plansDir,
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
      { pattern: '*/../*' },
      { pattern: '[.][.]/*' },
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

  it('allows in-workspace brace globs by default and in block mode', async () => {
    const tool = new GlobTool(makeConfig());
    for (const pattern of ['*.{ts,tsx}', '{src,test}/**/*.ts']) {
      expect(await tool.build({ pattern }).getDefaultPermission()).toBe(
        'allow',
      );
      expect((await check(ToolNames.GLOB, { pattern })).finalPermission).toBe(
        'allow',
      );
    }
  });

  it.skipIf(skipOnWindows)(
    'checks network workspace case, symlinks, and ENOENT/EACCES handling',
    () => {
      const root = '/net/team/project';
      const config = makeConfig();
      vi.spyOn(config.getWorkspaceContext(), 'getDirectories').mockReturnValue([
        root,
      ]);
      const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      const realpath = vi
        .spyOn(fs.realpathSync, 'native')
        .mockImplementation((target) => {
          const p = String(target);
          if (p === root + '/src') return root + '/src';
          if (p === root + '/link') return layout.secretFile;
          if (p === root + '/new-file.ts') throw enoent;
          if (p === root + '/unreadable') throw eacces;
          return p;
        });
      const read = (file: string) => getFileReadDefaultPermission(config, file);
      expect(read(root + '/src')).toBe('allow');
      expect(read(root + '/link')).toBe('ask');
      expect(read('/net/team/PROJECT/file')).toBe('ask');
      // Missing leaf inside the network root falls back to nearest-existing resolution.
      expect(read(root + '/new-file.ts')).toBe('allow');
      // Non-ENOENT errors fail closed.
      expect(read(root + '/unreadable')).toBe('ask');
      expect(
        realpath.mock.calls.some(
          ([p]) => String(p) === '/net/team/PROJECT/file',
        ),
      ).toBe(false);
    },
  );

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
    const transcript = path.join(
      transcriptDir,
      '0f4c1a2e-9b7d-4a51-8c3e-6d2f0a9b7c41.jsonl',
    );
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.mkdirSync(userProjectDir, { recursive: true });
    fs.writeFileSync(transcript, '{}');
    fs.writeFileSync(path.join(userProjectDir, 'query.sql'), 'SELECT 1;');
    // Ordinary business data beside a user's own documents.
    fs.writeFileSync(path.join(userProjectDir, 'events.jsonl'), '{"e":1}');
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(extRuntime);
    expect(isProtectedExternalRead(transcript, ToolNames.READ_FILE)).toBe(true);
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
    expect(
      isProtectedExternalRead(
        path.join(userProjectDir, 'events.jsonl'),
        ToolNames.READ_FILE,
      ),
    ).toBe(false);
    expect(getSearchDefaultPermission(makeConfig(), transcriptDir)).toBe('ask');
    expect(isProtectedExternalRead(layout.globalTempDir, ToolNames.GREP)).toBe(
      false,
    );
    expect(
      isProtectedExternalRead(
        path.join(layout.globalTempDir, 'other-project'),
        ToolNames.GLOB,
      ),
    ).toBe(false);
    expect(isProtectedExternalRead(layout.plansDir, ToolNames.GLOB)).toBe(
      false,
    );
    expect(
      isProtectedExternalRead(
        path.join(os.homedir(), '.envrc'),
        ToolNames.READ_FILE,
      ),
    ).toBe(true);
  });

  it('keeps AUTO globs under a shared runtime root prompt-free from either working directory', async () => {
    const sharedRoot = path.join(layout.base, 'shared-runtime');
    const agentDir = path.join(sharedRoot, 'w', 'agent');
    const reportsDir = path.join(sharedRoot, 'projects', 'reports');
    const chatsDir = path.join(sharedRoot, 'projects', '-mnt-w-agent', 'chats');
    for (const dir of [agentDir, reportsDir, chatsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(reportsDir, 'guide.md'), '# guide\n');
    fs.writeFileSync(path.join(reportsDir, 'events.jsonl'), '{"e":1}');
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(sharedRoot);
    const posix = (p: string) => p.replaceAll(path.sep, '/');
    const autoConfig = (cwd: string) =>
      Object.assign(makeConfig(), {
        getWorkspaceContext: () => new WorkspaceContext(cwd),
        getTargetDir: () => cwd,
        getApprovalMode: () => ApprovalMode.AUTO,
      }) as Config;

    for (const cwd of [agentDir, sharedRoot]) {
      const config = autoConfig(cwd);
      const glob = new GlobTool(config);
      for (const pattern of [
        `${posix(sharedRoot)}/**/sample.py`,
        `${posix(reportsDir)}/**/*.md`,
      ]) {
        expect({
          cwd,
          pattern,
          review: glob.build({ pattern }).requiresAutoReviewOnAllow?.(),
          auto: await evaluateAutoMode({
            ctx: {
              toolName: ToolNames.GLOB,
              filePath: cwd,
              toolParams: { pattern },
            },
            pmForcedAsk: false,
            toolParams: { pattern },
            messages: [],
            config,
            signal: new AbortController().signal,
          }),
        }).toEqual({
          cwd,
          pattern,
          review: false,
          auto: { via: 'fast-path:non-shell' },
        });
      }
    }

    // The Qwen-owned subtree of the same shared root stays gated.
    expect(isProtectedExternalRead(chatsDir, ToolNames.GLOB)).toBe(true);
    expect(
      new GlobTool(autoConfig(agentDir))
        .build({ pattern: `${posix(chatsDir)}/*` })
        .requiresAutoReviewOnAllow?.(),
    ).toBe(true);
  });

  it('keeps an authorized absolute target prompt-free when the glob path is explicit', async () => {
    const addedWorkspace = path.join(layout.base, 'added-workspace');
    fs.mkdirSync(addedWorkspace, { recursive: true });
    const posix = (p: string) => p.replaceAll(path.sep, '/');
    const config = Object.assign(makeConfig(), {
      getWorkspaceContext: () =>
        new WorkspaceContext(layout.workspace, [addedWorkspace]),
      getApprovalMode: () => ApprovalMode.AUTO,
    }) as Config;
    const glob = new GlobTool(config);
    for (const pattern of [
      `${posix(addedWorkspace)}/*.txt`,
      `${posix(layout.userSkillsDir)}/*/*.md`,
      `${posix(layout.userExtensionsDir)}/*/*.md`,
    ]) {
      expect({
        pattern,
        escapes: globPatternEscapesExplicitPath(config, pattern, '.'),
        permission: await glob
          .build({ pattern, path: '.' })
          .getDefaultPermission(),
      }).toEqual({ pattern, escapes: false, permission: 'allow' });
    }
    expect(
      globPatternEscapesExplicitPath(
        config,
        `${posix(layout.secretsDir)}/*`,
        '.',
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

  it('preserves prompt-free AUTO reads/searches and exact matches across multi-workspace sibling, temp, Qwen subdirs, and scoped rules (R1-1..R1-5)', async () => {
    const runtimeRoot = path.join(layout.base, 'multi-runtime');
    const qwenHome = path.join(layout.base, 'multi-qwen-home');
    const agentWs = path.join(runtimeRoot, 'w', 'agent');
    const agentSrc = path.join(agentWs, 'src');
    const addedWs = path.join(runtimeRoot, 'w', 'added');
    const siblingDir = path.join(runtimeRoot, 'w', 'sibling');
    const sharedTmp = path.join(runtimeRoot, 'tmp');
    const otherTmp = path.join(sharedTmp, 'other-project-hash');
    const multiSkills = path.join(qwenHome, 'skills', 'demo');
    const multiExts = path.join(qwenHome, 'extensions', 'ext');
    const ordinaryQwenDirs = [
      'plans',
      'commands',
      'agents',
      'output-styles',
    ].map((name) => path.join(qwenHome, name));
    const otherTranscriptDir = path.join(
      runtimeRoot,
      'projects',
      'other-project',
    );
    const otherTranscript = path.join(
      otherTranscriptDir,
      '3b9f0d51-7c2a-4e68-9f41-2a5c8e70b1d6.jsonl',
    );
    for (const dir of [
      agentSrc,
      addedWs,
      siblingDir,
      otherTmp,
      multiSkills,
      multiExts,
      ...ordinaryQwenDirs,
      otherTranscriptDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(agentWs, 'top.txt'), 'TOP', 'utf8');
    fs.writeFileSync(path.join(addedWs, 'added.md'), 'ADDED', 'utf8');
    fs.writeFileSync(path.join(siblingDir, 'note.md'), 'SIBLING_NOTE', 'utf8');
    fs.writeFileSync(path.join(sharedTmp, 'root.md'), 'TMP_ROOT', 'utf8');
    fs.writeFileSync(path.join(otherTmp, 'out.md'), 'TMP_OTHER', 'utf8');
    fs.writeFileSync(path.join(multiSkills, 'SKILL.md'), 'SKILL_DOC', 'utf8');
    fs.writeFileSync(path.join(multiExts, 'ext.md'), 'EXT_DOC', 'utf8');
    for (const dir of ordinaryQwenDirs) {
      fs.writeFileSync(path.join(dir, 'guide.md'), 'QWEN_GUIDE', 'utf8');
    }
    fs.writeFileSync(path.join(qwenHome, 'settings.json'), '{}', 'utf8');
    fs.writeFileSync(otherTranscript, '{}');

    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenHome);
    vi.spyOn(Storage, 'getRuntimeBaseDir').mockReturnValue(runtimeRoot);
    vi.spyOn(Storage, 'getGlobalTempDir').mockReturnValue(sharedTmp);
    vi.spyOn(Storage, 'getUserExtensionsDir').mockReturnValue(
      path.join(qwenHome, 'extensions'),
    );

    const makeMultiConfig = (rules?: {
      allow?: string[];
      ask?: string[];
      deny?: string[];
    }): Config => {
      const wsCtx = new WorkspaceContext(agentWs, [addedWs]);
      const cfg = Object.assign(Object.create(makeConfig()), {
        getApprovalMode: () => ApprovalMode.AUTO,
        requireExternalReadApprovalInAuto: false,
        getWorkspaceContext: () => wsCtx,
        getTargetDir: () => agentWs,
        getProjectRoot: () => agentWs,
        getCwd: () => agentWs,
        getFileService: () => new FileDiscoveryService(agentWs),
        getFileFilteringOptions: () => ({}),
        getTruncateToolOutputThreshold: () => 10_000,
        getPlansDir: () => path.join(qwenHome, 'plans'),
        getUseRipgrep: () => false,
        getPermissionsAllow: () => rules?.allow ?? [],
        getPermissionsAsk: () => rules?.ask ?? [],
        getPermissionsDeny: () => rules?.deny ?? [],
        storage: {
          getProjectTempDir: () => path.join(sharedTmp, 'agent-hash'),
          getProjectDir: () => path.join(runtimeRoot, 'projects', '-agent'),
          getWorkflowRunsDir: () => path.join(runtimeRoot, 'workflow-runs'),
          getUserSkillsDirs: () => [path.join(qwenHome, 'skills')],
        },
      }) as Config;
      if (rules) {
        const pm = new PermissionManager(cfg);
        pm.initialize();
        cfg.getPermissionManager = () => pm;
      }
      return cfg;
    };

    const assertPromptFreeAndContains = async (
      cfg: Config,
      toolName: string,
      inv: AnyToolInvocation,
      params: Record<string, unknown>,
      expectedSubstring: string,
    ) => {
      const flow = await evaluatePermissionFlow(cfg, inv, toolName, params);
      expect(flow.finalPermission).not.toBe('deny');
      if (flow.finalPermission !== 'allow') {
        const auto = await evaluateAutoMode({
          ctx: flow.pmCtx,
          pmForcedAsk: flow.pmForcedAsk,
          forceReview: inv.requiresAutoReviewOnAllow?.() === true,
          toolParams: params,
          messages: [],
          config: cfg,
          signal: new AbortController().signal,
        });
        expect(auto).toEqual({ via: 'fast-path:non-shell' });
      }
      const res = await inv.execute(new AbortController().signal);
      expect(String(res.llmContent)).toContain(expectedSubstring);
    };

    // R1-5 + R1-1: multi-workspace sibling searches stay prompt-free and return hits
    // both with and without unrelated allow rules.
    for (const cfg of [
      makeMultiConfig(),
      makeMultiConfig({
        allow: [`Read(/${addedWs.replaceAll(path.sep, '/')}/**)`],
      }),
    ]) {
      const glob = new GlobTool(cfg);
      for (const params of [
        { pattern: '../sibling/*.md' },
        { pattern: `${siblingDir.replaceAll(path.sep, '/')}/*.md` },
        { path: siblingDir, pattern: '*.md' },
      ]) {
        await assertPromptFreeAndContains(
          cfg,
          ToolNames.GLOB,
          glob.build(params),
          params,
          'note.md',
        );
      }
      // In-workspace parent-relative glob stays prompt-free and returns match.
      const inWsParent = { path: agentSrc, pattern: '../*.txt' };
      await assertPromptFreeAndContains(
        cfg,
        ToolNames.GLOB,
        glob.build(inWsParent),
        inWsParent,
        'top.txt',
      );
    }

    // R1-2: ordinary temporary output searches under P/tmp and P/tmp/<other-project>.
    const autoCfg = makeMultiConfig();
    const glob = new GlobTool(autoCfg);
    const grep = new GrepTool(autoCfg);
    const ls = new LSTool(autoCfg);
    for (const [dir, expected] of [
      [sharedTmp, 'root.md'],
      [otherTmp, 'out.md'],
    ] as const) {
      await assertPromptFreeAndContains(
        autoCfg,
        ToolNames.GLOB,
        glob.build({ path: dir, pattern: '**/*.md' }),
        { path: dir, pattern: '**/*.md' },
        expected,
      );
      await assertPromptFreeAndContains(
        autoCfg,
        ToolNames.GLOB,
        glob.build({ pattern: `${dir.replaceAll(path.sep, '/')}/**/*.md` }),
        { pattern: `${dir.replaceAll(path.sep, '/')}/**/*.md` },
        expected,
      );
      await assertPromptFreeAndContains(
        autoCfg,
        ToolNames.LS,
        ls.build({ path: dir }),
        { path: dir },
        expected,
      );
      await assertPromptFreeAndContains(
        autoCfg,
        ToolNames.GREP,
        grep.build({ pattern: 'TMP_', path: dir }),
        { pattern: 'TMP_', path: dir },
        expected,
      );
    }

    // R1-3: ordinary Markdown under default Qwen directories stays prompt-free and returns guide.md.
    for (const dir of ordinaryQwenDirs) {
      await assertPromptFreeAndContains(
        autoCfg,
        ToolNames.GLOB,
        glob.build({ path: dir, pattern: '*.md' }),
        { path: dir, pattern: '*.md' },
        'guide.md',
      );
      await assertPromptFreeAndContains(
        autoCfg,
        ToolNames.LS,
        ls.build({ path: dir }),
        { path: dir },
        'guide.md',
      );
    }

    // R1-4: primary-workspace ask/deny rules do not block absolute pathless globs targeting
    // added workspace, user skills, or user extensions.
    const primaryRule = `Read(/${agentWs.replaceAll(path.sep, '/')}/**)`;
    for (const rules of [{ ask: [primaryRule] }, { deny: [primaryRule] }]) {
      const scopedCfg = makeMultiConfig(rules);
      const scopedGlob = new GlobTool(scopedCfg);
      for (const [dir, expected] of [
        [addedWs, 'added.md'],
        [multiSkills, 'SKILL.md'],
        [multiExts, 'ext.md'],
      ] as const) {
        const pattern = `${dir.replaceAll(path.sep, '/')}/*.md`;
        await assertPromptFreeAndContains(
          scopedCfg,
          ToolNames.GLOB,
          scopedGlob.build({ pattern }),
          { pattern },
          expected,
        );
      }
      const primaryInv = scopedGlob.build({ pattern: '*.txt' });
      const primaryFlow = await evaluatePermissionFlow(
        scopedCfg,
        primaryInv,
        ToolNames.GLOB,
        { pattern: '*.txt' },
      );
      expect(primaryFlow.finalPermission).toBe('ask' in rules ? 'ask' : 'deny');
    }

    // Safeguards preserved: sensitive Qwen settings and other-project transcripts still prompt.
    for (const target of [
      path.join(qwenHome, 'settings.json'),
      otherTranscript,
    ]) {
      expect(
        await evaluateAutoMode({
          ctx: {
            toolName: ToolNames.READ_FILE,
            filePath: target,
            toolParams: { file_path: target },
          },
          pmForcedAsk: false,
          toolParams: { file_path: target },
          messages: [],
          config: autoCfg,
          signal: new AbortController().signal,
        }),
      ).toEqual({ via: 'fallback', reason: 'external_read' });
    }
  });

  it.skipIf(skipOnWindows)(
    'reuses precomputed roots per AUTO glob execution instead of re-resolving roots per match',
    async () => {
      const bulkDir = path.join(layout.base, 'bulk-external');
      const fakeHome = path.join(layout.base, 'bulk-home');
      const fakeSsh = path.join(fakeHome, '.ssh');
      fs.mkdirSync(bulkDir, { recursive: true });
      fs.mkdirSync(fakeSsh, { recursive: true });
      const fileCount = 25;
      for (let i = 0; i < fileCount; i += 1) {
        fs.writeFileSync(path.join(bulkDir, `item-${i}.md`), `# ${i}`, 'utf8');
      }
      fs.writeFileSync(path.join(fakeSsh, 'id_rsa'), 'KEY', 'utf8');
      fs.symlinkSync(
        path.join(fakeSsh, 'id_rsa'),
        path.join(bulkDir, 'leak.md'),
      );
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);

      const autoConfig = Object.assign(makeConfig(), {
        getApprovalMode: () => ApprovalMode.AUTO,
        requireExternalReadApprovalInAuto: false,
        getUseRipgrep: () => false,
      });
      const inv = new GlobTool(autoConfig).build({
        path: bulkDir,
        pattern: '*.md',
      });
      const realpathSpy = vi.spyOn(fs.realpathSync, 'native');
      const res = await inv.execute(new AbortController().signal);
      expect(res.collectedFilePaths?.length).toBe(fileCount);
      expect(String(res.llmContent)).not.toContain('leak.md');
      // Pre-fix code re-resolved all workspace/managed/home/qwen roots per match
      // (>20 calls per match = 500+ calls for 25 matches); per-execute reuse keeps
      // it bounded to one setup pass plus ~1 canonical lookup per entry.
      expect(realpathSpy.mock.calls.length).toBeLessThan(fileCount * 4);
    },
  );
});

describe('managed read root alignment across search and list tools', () => {
  it('aligns grep, ripgrep, glob (explicit & pathless), and ls on allowed managed roots while gating QWEN_HOME root and cross-project dirs', async () => {
    const config = makeConfig();
    const skillDir = path.join(layout.userSkillsDir, 'demo');
    const extSkillDir = path.join(layout.userExtensionsDir, 'ext', 'skills');
    const subagentsDir = path.join(layout.projectDir, 'subagents');
    const autoMemDir = getAutoMemoryRoot(layout.workspace);
    const qwenHome = path.join(layout.base, 'qwen-home');
    for (const d of [
      skillDir,
      extSkillDir,
      subagentsDir,
      autoMemDir,
      qwenHome,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# Skill\n', 'utf8');
    fs.writeFileSync(path.join(extSkillDir, 'ref.md'), '# Ext\n', 'utf8');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenHome);

    const grep = new GrepTool(config);
    const rg = new RipGrepTool(config);
    const glob = new GlobTool(config);
    const ls = new LSTool(config);

    for (const dir of [
      layout.workspace,
      skillDir,
      extSkillDir,
      layout.projectTempDir,
      subagentsDir,
      layout.userWorkflowsDir,
      layout.workflowRunsDir,
      autoMemDir,
    ]) {
      expect(getSearchDefaultPermission(config, dir)).toBe('allow');
      expect(
        await grep
          .build({ pattern: 'Skill', path: dir })
          .getDefaultPermission(),
      ).toBe('allow');
      expect(
        await rg.build({ pattern: 'Skill', path: dir }).getDefaultPermission(),
      ).toBe('allow');
      expect(
        await glob
          .build({ pattern: '**/*.md', path: dir })
          .getDefaultPermission(),
      ).toBe('allow');
      expect(await ls.build({ path: dir }).getDefaultPermission()).toBe(
        'allow',
      );
    }

    for (const gated of [
      qwenHome,
      path.join(qwenHome, 'settings.json'),
      layout.globalTempDir,
      layout.plansDir,
      layout.secretsDir,
    ]) {
      expect(getSearchDefaultPermission(config, gated)).toBe('ask');
    }
    expect(getFileReadDefaultPermission(config, layout.globalTempDir)).toBe(
      'allow',
    );
    expect(getFileReadDefaultPermission(config, layout.plansDir)).toBe('allow');

    // Explicit-path and path-less glob over Skill and Extension roots agree and contain planted symlinks.
    if (!skipOnWindows) {
      fs.symlinkSync(
        layout.secretsDir,
        path.join(skillDir, 'escape-link'),
        'dir',
      );
    }
    for (const dir of [skillDir, extSkillDir]) {
      const absPattern = `${dir.replaceAll(path.sep, '/')}/*.md`;
      const withPath = glob.build({ path: dir, pattern: '*.md' });
      const withoutPath = glob.build({ pattern: absPattern });
      expect(await withPath.getDefaultPermission()).toBe('allow');
      expect(await withoutPath.getDefaultPermission()).toBe('allow');

      const resWithPath = await withPath.execute(new AbortController().signal);
      const resWithoutPath = await withoutPath.execute(
        new AbortController().signal,
      );
      expect(resWithPath.collectedFilePaths).toEqual(
        resWithoutPath.collectedFilePaths,
      );
      expect(resWithoutPath.collectedFilePaths?.length).toBe(1);
      expect(String(resWithoutPath.llmContent)).not.toContain('secret.txt');
    }

    expect(
      await glob
        .build({ pattern: `${qwenHome.replaceAll(path.sep, '/')}/*` })
        .getDefaultPermission(),
    ).toBe('ask');
  });

  it('enforces PermissionManager deny/ask rules on path-less managed-root globs', async () => {
    const skillDir = path.join(layout.userSkillsDir, 'blocked-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    const base = makeConfig();
    const cfg = Object.assign(Object.create(base), {
      getPermissionsAllow: () => [] as string[],
      getPermissionsAsk: () => [] as string[],
      getPermissionsDeny: () => [
        `Read(/${skillDir.replaceAll(path.sep, '/')}/**)`,
      ],
      getProjectRoot: () => layout.workspace,
      getCwd: () => layout.workspace,
    }) as Config;
    const pm = new PermissionManager(cfg);
    pm.initialize();
    cfg.getPermissionManager = () => pm;

    const pattern = `${skillDir.replaceAll(path.sep, '/')}/*.md`;
    const inv = new GlobTool(cfg).build({ pattern });
    const res = await evaluatePermissionFlow(cfg, inv, ToolNames.GLOB, {
      pattern,
    });
    expect(res.finalPermission).toBe('deny');
  });

  it.skipIf(skipOnWindows)(
    'rejects repo-derived symlinked managed roots while keeping ~/.qwen symlinked outside a home workspace',
    () => {
      const escapedTemp = path.join(layout.workspace, '.qwen-escaped-tmp');
      fs.symlinkSync(layout.secretsDir, escapedTemp, 'dir');
      const escapedCfg = makeConfig();
      escapedCfg.storage.getProjectTempDir = () => escapedTemp;
      expect(
        getSearchDefaultPermission(
          escapedCfg,
          path.join(escapedTemp, 'secret.txt'),
        ),
      ).toBe('ask');

      const fakeHome = path.join(layout.base, 'fake-home');
      const externalQwen = path.join(layout.base, 'dotfile-repo-qwen');
      const extSkills = path.join(externalQwen, 'skills');
      fs.mkdirSync(fakeHome, { recursive: true });
      fs.mkdirSync(extSkills, { recursive: true });
      fs.symlinkSync(externalQwen, path.join(fakeHome, '.qwen'), 'dir');
      vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(
        path.join(fakeHome, '.qwen'),
      );
      const homeWs = new WorkspaceContext(fakeHome);
      const homeCfg = Object.assign(Object.create(makeConfig()), {
        getWorkspaceContext: () => homeWs,
        getTargetDir: () => fakeHome,
        storage: {
          ...makeConfig().storage,
          getUserSkillsDirs: () => [path.join(fakeHome, '.qwen', 'skills')],
        },
      }) as Config;
      expect(
        getSearchDefaultPermission(
          homeCfg,
          path.join(fakeHome, '.qwen', 'skills', 'my-skill'),
        ),
      ).toBe('allow');
    },
  );

  it.skipIf(skipOnWindows)(
    'gates a pathless glob reaching a repo-derived symlink that escapes the workspace',
    async () => {
      const linkRoot = path.join(layout.workspace, 'linked-skills');
      fs.symlinkSync(layout.secretsDir, linkRoot, 'dir');
      const cfg = Object.assign(Object.create(makeConfig()), {
        storage: {
          ...makeConfig().storage,
          getUserSkillsDirs: () => [linkRoot],
        },
      }) as Config;
      expect(getSearchDefaultPermission(cfg, linkRoot)).toBe('ask');

      const glob = new GlobTool(cfg);
      for (const pattern of [
        `${linkRoot.replaceAll(path.sep, '/')}/*`,
        'linked-skills/*',
      ]) {
        expect(await glob.build({ pattern }).getDefaultPermission()).toBe(
          'ask',
        );
      }
    },
  );

  it('enforces path-scoped rules on a pathless glob across every workspace directory', async () => {
    const secondary = path.join(layout.base, 'secondary-ws');
    fs.mkdirSync(path.join(secondary, 'private'), { recursive: true });
    const cfg = Object.assign(Object.create(makeConfig()), {
      getWorkspaceContext: () =>
        new WorkspaceContext(layout.workspace, [secondary]),
      getPermissionsAllow: () => [] as string[],
      getPermissionsAsk: () => [] as string[],
      getPermissionsDeny: () => [
        `Read(/${secondary.replaceAll(path.sep, '/')}/private/**)`,
      ],
      getProjectRoot: () => layout.workspace,
      getCwd: () => layout.workspace,
    }) as Config;
    const pm = new PermissionManager(cfg);
    pm.initialize();
    cfg.getPermissionManager = () => pm;

    const pattern = 'private/**';
    const inv = new GlobTool(cfg).build({ pattern });
    const res = await evaluatePermissionFlow(cfg, inv, ToolNames.GLOB, {
      pattern,
    });
    expect(res.finalPermission).toBe('deny');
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
