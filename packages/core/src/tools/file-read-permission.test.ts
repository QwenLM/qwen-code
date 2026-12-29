/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
import { Storage } from '../config/storage.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { evaluatePermissionFlow } from '../core/permissionFlow.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import {
  evaluateAutoMode,
  shouldRequireAutoModeReviewForAllow,
} from '../permissions/autoMode.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { GrepTool } from './grep.js';
import { RipGrepTool } from './ripGrep.js';
import { GlobTool } from './glob.js';
import { LSTool } from './ls.js';
import type { AnyToolInvocation } from './tools.js';
import { ToolNames } from './tool-names.js';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
} from '../memory/paths.js';
import { WorkspaceContext } from '../utils/workspaceContext.js';
import {
  filterSafeLocalReadRoots,
  getFileReadDefaultPermission,
  getSearchDefaultPermission,
  isNetworkReadOutsideWorkspace,
  isNetworkReadPath,
} from './file-read-permission.js';
import { resolveLspUri } from './lsp-path.js';

const skipOnWindows = process.platform === 'win32';

interface Layout {
  base: string;
  qwenHome: string;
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
    getApprovalMode: () => ApprovalMode.AUTO,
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

function withRules(
  rules: {
    allow?: readonly string[];
    ask?: readonly string[];
    deny?: readonly string[];
  },
  overrides: Record<string, unknown> = {},
  base: Config = makeConfig(),
): Config {
  const cfg = Object.assign(Object.create(base), {
    getPermissionsAllow: () => [...(rules.allow ?? [])],
    getPermissionsAsk: () => [...(rules.ask ?? [])],
    getPermissionsDeny: () => [...(rules.deny ?? [])],
    getProjectRoot: () => layout.workspace,
    getCwd: () => layout.workspace,
    ...overrides,
  }) as Config;
  const pm = new PermissionManager(cfg);
  pm.initialize();
  cfg.getPermissionManager = () => pm;
  return cfg;
}

const permissionFor = (requestedPath: string) =>
  getFileReadDefaultPermission(makeConfig(), requestedPath);

const evalReadFlow = (config: Config, filePath: string) =>
  evaluatePermissionFlow(
    config,
    {
      getDefaultPermission: async () =>
        getFileReadDefaultPermission(config, filePath),
    } as AnyToolInvocation,
    ToolNames.READ_FILE,
    { file_path: filePath },
  );

function stubNetworkWorkspace(
  workspaceRoot: string,
  opts: {
    symlinks?: ReadonlyMap<string, string>;
    trustedPrefix?: string;
    untrustedPrefix?: string;
    win32?: boolean;
    overrides?: Record<string, unknown>;
  } = {},
) {
  const {
    symlinks = new Map<string, string>(),
    trustedPrefix = workspaceRoot,
    untrustedPrefix,
    win32 = false,
  } = opts;
  const probedUntrusted: string[] = [];
  const realLstat = fs.lstatSync;
  const realReadlink = fs.readlinkSync;
  const realExists = fs.existsSync;

  vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike) => {
    const s = String(p);
    if (untrustedPrefix && s.startsWith(untrustedPrefix)) {
      probedUntrusted.push(s);
    }
    if (symlinks.has(s)) return { isSymbolicLink: () => true } as fs.Stats;
    if (
      (!win32 && (s === '/net' || s.startsWith(trustedPrefix))) ||
      (win32 && s.startsWith(trustedPrefix))
    ) {
      if (symlinks.size === 0) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return { isSymbolicLink: () => false } as fs.Stats;
    }
    return realLstat(p);
  }) as typeof fs.lstatSync);

  vi.spyOn(fs, 'readlinkSync').mockImplementation(((p: fs.PathLike) => {
    const target = symlinks.get(String(p));
    return target !== undefined ? target : realReadlink(p);
  }) as typeof fs.readlinkSync);

  vi.spyOn(fs, 'existsSync').mockImplementation(((p: fs.PathLike) => {
    const s = String(p);
    if (untrustedPrefix && s.startsWith(untrustedPrefix)) {
      probedUntrusted.push(s);
      return false;
    }
    if (s.startsWith(trustedPrefix)) return symlinks.size > 0;
    return realExists(p);
  }) as typeof fs.existsSync);

  const isPathWithinWorkspace = vi.fn((p: string) =>
    win32
      ? p.toLowerCase().startsWith(`${workspaceRoot.toLowerCase()}\\`)
      : p === workspaceRoot || p.startsWith(`${workspaceRoot}/`),
  );
  const config = Object.assign(makeConfig(), {
    getWorkspaceContext: () => ({
      getDirectories: () => [workspaceRoot],
      isPathWithinWorkspace,
    }),
    getTargetDir: () => workspaceRoot,
    getProjectRoot: () => workspaceRoot,
    ...opts.overrides,
  }) as unknown as Config;

  return { config, isPathWithinWorkspace, probedUntrusted };
}

beforeAll(() => {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-file-read-perm-')),
  );
  const qwenHome = path.join(base, 'runtime');
  layout = {
    base,
    qwenHome,
    workspace: path.join(base, 'workspace'),
    projectTempDir: path.join(qwenHome, 'projects', 'p1', 'tmp'),
    projectDir: path.join(qwenHome, 'projects', 'p1'),
    globalTempDir: path.join(base, 'separate-runtime', 'tmp'),
    userSkillsDir: path.join(qwenHome, 'skills'),
    userExtensionsDir: path.join(qwenHome, 'extensions'),
    plansDir: path.join(qwenHome, 'plans'),
    userWorkflowsDir: path.join(qwenHome, 'workflows'),
    workflowRunsDir: path.join(qwenHome, 'projects', 'p1', 'workflows'),
    memoryBaseDir: path.join(qwenHome, 'memory-base'),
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

describe('AUTO read targets', () => {
  async function checkAuto(
    config: Config,
    invocation: AnyToolInvocation,
    name: string,
    params: Record<string, unknown>,
  ) {
    const flow = await evaluatePermissionFlow(config, invocation, name, params);
    if (flow.finalPermission === 'deny' || flow.requiresUserInteraction) {
      return flow.finalPermission;
    }
    if (
      flow.finalPermission === 'allow' &&
      !(await shouldRequireAutoModeReviewForAllow(
        invocation,
        flow.pmCtx,
        name,
        config,
        flow.pmExplicitAllow,
      ))
    ) {
      return 'allow';
    }
    return evaluateAutoMode({
      ctx: flow.pmCtx,
      toolParams: params,
      forceReview: invocation.requiresAutoReviewOnAllow?.() === true,
      pmForcedAsk: flow.pmForcedAsk,
      config,
      messages: [],
      signal: new AbortController().signal,
    });
  }

  it('allows managed Qwen read roots across search, path-less glob, and listing tools while keeping QWEN_HOME root and secrets protected', async () => {
    const { qwenHome } = layout;
    const extSkillDir = path.join(
      layout.userExtensionsDir,
      'ext-a',
      'skills',
      's1',
    );
    const userSkillDir = path.join(layout.userSkillsDir, 'my-skill');
    const toolResultsDir = path.join(layout.projectTempDir, 'tool-results');
    const subagentsDir = path.join(layout.projectDir, 'subagents');
    for (const dir of [extSkillDir, userSkillDir, toolResultsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const settingsFile = path.join(qwenHome, 'settings.json');
    const toolOutputFile = path.join(toolResultsDir, 'call_1.txt');
    const planFile = path.join(layout.plansDir, 'session-1.md');
    const skillMarkdown = path.join(userSkillDir, 'SKILL.md');
    const extMarkdown = path.join(extSkillDir, 'report.md');
    fs.writeFileSync(settingsFile, '{"token":"SECRET"}', 'utf8');
    fs.writeFileSync(toolOutputFile, 'report line', 'utf8');
    fs.writeFileSync(planFile, '# saved plan\n', 'utf8');
    fs.writeFileSync(skillMarkdown, '# skill\n', 'utf8');
    fs.writeFileSync(extMarkdown, '# ext report\n', 'utf8');

    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenHome);
    const config = makeConfig();
    const searchTools = (cfg: Config) => [
      new GrepTool(cfg),
      new RipGrepTool(cfg),
      new GlobTool(cfg),
      new LSTool(cfg),
    ];

    for (const tool of searchTools(config)) {
      const inspect = (root: string, pattern = 'report') => {
        const params = { path: root, pattern };
        return checkAuto(config, tool.build(params), tool.name, params);
      };
      for (const protectedDir of [
        qwenHome,
        layout.globalTempDir,
        layout.plansDir,
      ]) {
        expect(await inspect(protectedDir)).toEqual({
          via: 'fallback',
          reason: 'external_read',
        });
      }
      for (const managedRoot of [
        layout.userExtensionsDir,
        extSkillDir,
        layout.userSkillsDir,
        userSkillDir,
        layout.projectTempDir,
        toolResultsDir,
        subagentsDir,
        layout.userWorkflowsDir,
        layout.workflowRunsDir,
        getUserAutoMemoryRoot(),
      ]) {
        expect(await inspect(managedRoot)).toBe('allow');
      }
      if (tool instanceof RipGrepTool) {
        expect(await inspect(toolOutputFile)).toBe('allow');
      }
      if (tool instanceof GlobTool) {
        expect(
          await inspect(layout.userExtensionsDir, '../settings.json'),
        ).toEqual({
          via: 'fallback',
          reason: 'external_read',
        });
        // Path-less absolute glob inside a Skill or Extension is allowed like explicit `path`,
        // while QWEN_HOME root and cross-project plans/temp stay protected.
        for (const dir of [userSkillDir, extSkillDir]) {
          const pattern = `${dir.split(path.sep).join('/')}/**/*.md`;
          expect(
            await checkAuto(config, tool.build({ pattern }), tool.name, {
              pattern,
            }),
          ).toBe('allow');
        }
        for (const dir of [qwenHome, layout.plansDir, layout.globalTempDir]) {
          const pattern = `${dir.split(path.sep).join('/')}/*`;
          expect(
            await checkAuto(config, tool.build({ pattern }), tool.name, {
              pattern,
            }),
          ).toEqual({ via: 'fallback', reason: 'external_read' });
        }
      }
    }

    const checkRead = (filePath: string) =>
      checkAuto(
        config,
        {
          getDefaultPermission: async () =>
            getFileReadDefaultPermission(config, filePath),
        } as AnyToolInvocation,
        ToolNames.READ_FILE,
        { file_path: filePath },
      );
    expect(await checkRead(planFile)).toBe('allow');
    expect(await checkRead(settingsFile)).toEqual({
      via: 'fallback',
      reason: 'external_read',
    });

    // Explicit deny and ask rules override managed-root defaults (both with and without `path`).
    const extRule = `Read(//${layout.userExtensionsDir.replace(/\\/g, '/').replace(/^\/+/, '')}/**)`;
    const extAbsPattern = `${extSkillDir.split(path.sep).join('/')}/**/*.md`;
    for (const [rules, expected] of [
      [{ deny: [extRule] }, 'deny'],
      [{ ask: [extRule] }, { via: 'fallback', reason: 'ask_rule' }],
    ] as const) {
      const ruledCfg = withRules(rules, {}, config);
      for (const tool of searchTools(ruledCfg)) {
        const params = { path: extSkillDir, pattern: 'report' };
        expect(
          await checkAuto(ruledCfg, tool.build(params), tool.name, params),
        ).toEqual(expected);
      }
      const pathlessGlob = new GlobTool(ruledCfg);
      expect(
        await checkAuto(
          ruledCfg,
          pathlessGlob.build({ pattern: extAbsPattern }),
          ToolNames.GLOB,
          { pattern: extAbsPattern },
        ),
      ).toEqual(expected);
    }

    if (!skipOnWindows) {
      const linkToSettings = path.join(extSkillDir, 'settings-link.md');
      const escapeDirLink = path.join(layout.projectTempDir, 'escape-qwen');
      fs.symlinkSync(settingsFile, linkToSettings);
      fs.symlinkSync(qwenHome, escapeDirLink, 'dir');
      try {
        const rgTool = new RipGrepTool(config);
        expect(
          await checkAuto(
            config,
            rgTool.build({ path: linkToSettings, pattern: 'SECRET' }),
            rgTool.name,
            { path: linkToSettings, pattern: 'SECRET' },
          ),
        ).toEqual({ via: 'fallback', reason: 'external_read' });

        const globTool = new GlobTool(config);
        const signal = new AbortController().signal;
        for (const params of [
          { path: layout.projectTempDir, pattern: 'escape-qwen/**/*' },
          { path: layout.projectTempDir, pattern: '**/*' },
        ]) {
          const res = await globTool.build(params).execute(signal);
          expect(res.error).toBeUndefined();
          expect(String(res.llmContent)).not.toContain('settings.json');
        }
        // Both explicit-path and path-less glob over extSkillDir return the same
        // in-root markdown file without leaking the escaping settings-link.md target.
        const withPath = await globTool
          .build({ path: extSkillDir, pattern: extAbsPattern })
          .execute(signal);
        const withoutPath = await globTool
          .build({ pattern: extAbsPattern })
          .execute(signal);
        expect(withPath.resultFilePaths).toEqual(withoutPath.resultFilePaths);
        expect(withoutPath.resultFilePaths).toContain(extMarkdown);
      } finally {
        fs.rmSync(linkToSettings, { force: true });
        fs.rmSync(escapeDirLink, { force: true });
      }
    }
  });

  it.skipIf(skipOnWindows)(
    'drops workspace-derived managed and ACP local roots that symlink outside the workspace',
    () => {
      const escapingPlans = path.join(layout.workspace, 'plans-escape-link');
      const escapingRuntime = path.join(
        layout.workspace,
        'runtime-escape-link',
      );
      fs.symlinkSync(layout.secretsDir, escapingPlans, 'dir');
      fs.symlinkSync(layout.secretsDir, escapingRuntime, 'dir');
      try {
        const config = Object.assign(makeConfig({ plansDir: escapingPlans }), {
          storage: {
            getProjectTempDir: () => escapingRuntime,
            getProjectDir: () => escapingRuntime,
            getWorkflowRunsDir: () => escapingRuntime,
            getUserSkillsDirs: () => [layout.userSkillsDir],
          },
        }) as unknown as Config;
        expect(getFileReadDefaultPermission(config, layout.secretFile)).toBe(
          'ask',
        );
        expect(getSearchDefaultPermission(config, layout.secretsDir)).toBe(
          'ask',
        );
        expect(getSearchDefaultPermission(config, layout.secretFile)).toBe(
          'ask',
        );
        expect(
          filterSafeLocalReadRoots(makeConfig(), [
            layout.workspace,
            escapingPlans,
            '/net/evil/share',
          ]),
        ).toEqual([layout.workspace]);
      } finally {
        fs.rmSync(escapingPlans, { force: true });
        fs.rmSync(escapingRuntime, { force: true });
      }
    },
  );

  it.skipIf(skipOnWindows)(
    'matches a deny rule against the normalized target opened by local reads',
    async () => {
      const link = path.join(layout.workspace, 'link');
      const target = path.join(layout.workspace, 'denied');
      fs.symlinkSync(layout.secretsDir, link, 'dir');
      fs.mkdirSync(target);
      try {
        const raw = `${link}/../denied`;
        const config = withRules({ deny: ['Read(/denied)'] });
        for (const name of [
          ToolNames.READ_FILE,
          ToolNames.ZOOM_IMAGE,
          ToolNames.GREP,
          ToolNames.GLOB,
          ToolNames.LS,
        ]) {
          const flow = await evaluatePermissionFlow(
            config,
            { getDefaultPermission: async () => 'allow' } as AnyToolInvocation,
            name,
            { path: raw, file_path: raw },
          );
          expect(flow.pmCtx.filePath).toBe(target);
          expect(flow.finalPermission).toBe('deny');
        }
      } finally {
        fs.rmSync(link, { force: true });
        fs.rmSync(target, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(skipOnWindows)(
    'checks the actual file reached through a relative link containing a directory link and ..',
    async () => {
      const nested = path.join(layout.secretsDir, 'nested');
      fs.mkdirSync(nested, { recursive: true });
      fs.symlinkSync(nested, path.join(layout.projectTempDir, 'hop'), 'dir');
      const link = path.join(layout.projectTempDir, 'report');
      fs.symlinkSync('hop/../credentials', link);
      expect(fs.readFileSync(link, 'utf8')).toBe('SENTINEL-SECRET');
      expect(permissionFor(link)).toBe('ask');

      // The same hop/.. symlink inside the workspace must also trigger Auto's
      // external-read protection instead of being classified as in-workspace.
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-hop-home-'));
      const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      const wsHop = path.join(layout.workspace, 'hop-ssh');
      const wsReport = path.join(layout.workspace, 'report-ssh');
      try {
        const sshNested = path.join(fakeHome, '.ssh', 'some-dir');
        fs.mkdirSync(sshNested, { recursive: true });
        fs.writeFileSync(
          path.join(fakeHome, '.ssh', 'id_rsa'),
          'PRIVATE-KEY',
          'utf8',
        );
        fs.symlinkSync(sshNested, wsHop, 'dir');
        fs.symlinkSync('hop-ssh/../id_rsa', wsReport);
        const config = makeConfig();
        expect(getFileReadDefaultPermission(config, wsReport)).toBe('ask');
        const inv = {
          getDefaultPermission: async () => 'ask',
        } as AnyToolInvocation;
        expect(
          await checkAuto(config, inv, ToolNames.READ_FILE, {
            file_path: wsReport,
          }),
        ).toEqual({ via: 'fallback', reason: 'external_read' });
        Object.assign(config, { requireExternalReadApprovalInAuto: true });
        expect(
          await checkAuto(config, inv, ToolNames.READ_FILE, {
            file_path: wsReport,
          }),
        ).toEqual({ via: 'fallback', reason: 'external_read' });
      } finally {
        homeSpy.mockRestore();
        fs.rmSync(wsReport, { force: true });
        fs.rmSync(wsHop, { force: true });
        fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    },
  );

  it('protects other projects transcripts when Storage.getRuntimeBaseDir is outside QWEN_HOME', async () => {
    const separateRuntime = path.dirname(layout.globalTempDir);
    const otherTranscript = path.join(
      separateRuntime,
      'projects',
      'other-project',
      'chats',
      'session.jsonl',
    );
    fs.mkdirSync(path.dirname(otherTranscript), { recursive: true });
    fs.writeFileSync(otherTranscript, '{"secret":true}\n', 'utf8');
    const runtimeSpy = vi
      .spyOn(Storage, 'getRuntimeBaseDir')
      .mockReturnValue(separateRuntime);
    try {
      const config = makeConfig();
      const readInv = {
        getDefaultPermission: async () =>
          getFileReadDefaultPermission(config, otherTranscript),
      } as AnyToolInvocation;
      expect(
        await checkAuto(config, readInv, ToolNames.READ_FILE, {
          file_path: otherTranscript,
        }),
      ).toEqual({ via: 'fallback', reason: 'external_read' });

      const grepInv = new GrepTool(config).build({
        path: path.dirname(otherTranscript),
        pattern: 'secret',
      });
      expect(
        await checkAuto(config, grepInv, ToolNames.GREP, {
          path: path.dirname(otherTranscript),
          pattern: 'secret',
        }),
      ).toEqual({ via: 'fallback', reason: 'external_read' });
    } finally {
      runtimeSpy.mockRestore();
    }
  });

  it.skipIf(skipOnWindows)(
    'prompts in AUTO when a glob literal symlink prefix reaches a protected directory and allows ordinary external prefixes',
    async () => {
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-glob-ssh-'));
      const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      const wsPeekSsh = path.join(layout.workspace, 'peek-ssh');
      const wsSib = path.join(layout.workspace, 'sib-ordinary');
      const ordinaryDir = path.join(layout.base, 'ordinary-sibling', 'src');
      try {
        const sshDir = path.join(fakeHome, '.ssh');
        fs.mkdirSync(sshDir, { recursive: true });
        fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'KEY', 'utf8');
        fs.mkdirSync(ordinaryDir, { recursive: true });
        fs.writeFileSync(path.join(ordinaryDir, 'guide.md'), '# Guide', 'utf8');
        fs.symlinkSync(sshDir, wsPeekSsh, 'dir');
        fs.symlinkSync(path.dirname(ordinaryDir), wsSib, 'dir');

        const config = makeConfig();
        const globTool = new GlobTool(config);

        const protectedParams = { pattern: '{src,peek-ssh}/*' };
        const protectedInv = globTool.build(protectedParams);
        expect(protectedInv.requiresAutoReviewOnAllow?.()).toBe(true);
        expect(await protectedInv.getDefaultPermission()).toBe('ask');
        expect(
          await checkAuto(
            config,
            protectedInv,
            ToolNames.GLOB,
            protectedParams,
          ),
        ).toEqual({ via: 'fallback', reason: 'external_read' });

        const ordinaryParams = { pattern: 'sib-ordinary/src/*.md' };
        const ordinaryInv = globTool.build(ordinaryParams);
        expect(ordinaryInv.requiresAutoReviewOnAllow?.()).toBe(false);
        expect(await ordinaryInv.getDefaultPermission()).toBe('ask');
        expect(
          await checkAuto(config, ordinaryInv, ToolNames.GLOB, ordinaryParams),
        ).toEqual({ via: 'fast-path:non-shell' });

        // Under blockReadsOutsideWorkingDirectories, external literal symlink
        // prefixes are hard-denied.
        const blockedConfig = Object.assign(makeConfig(), {
          blockReadsOutsideWorkingDirectories: true,
          getApprovalMode: () => ApprovalMode.YOLO,
        });
        const blockedFlow = await evaluatePermissionFlow(
          blockedConfig,
          new GlobTool(blockedConfig).build(ordinaryParams),
          ToolNames.GLOB,
          ordinaryParams,
        );
        expect(blockedFlow.finalPermission).toBe('deny');
        expect(blockedFlow.requiresUserInteraction).toBe(false);
      } finally {
        homeSpy.mockRestore();
        fs.rmSync(wsPeekSsh, { force: true });
        fs.rmSync(wsSib, { force: true });
        fs.rmSync(path.dirname(ordinaryDir), { recursive: true, force: true });
        fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(skipOnWindows)(
    'preserves managed roots when ~/.qwen is a symlink outside a home-directory workspace',
    () => {
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-home-ws-'));
      const externalQwenTarget = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-external-cfg-'),
      );
      const qwenLink = path.join(fakeHome, '.qwen');
      fs.symlinkSync(externalQwenTarget, qwenLink, 'dir');
      const skillsDir = path.join(qwenLink, 'skills');
      const skillFile = path.join(skillsDir, 'demo', 'SKILL.md');
      const projectTemp = path.join(qwenLink, 'tmp', 'home-proj');
      const tempOutput = path.join(projectTemp, 'tool-output.txt');
      fs.mkdirSync(path.dirname(skillFile), { recursive: true });
      fs.writeFileSync(skillFile, '# Demo\n', 'utf8');
      fs.mkdirSync(projectTemp, { recursive: true });
      fs.writeFileSync(tempOutput, 'ok\n', 'utf8');

      const qwenSpy = vi
        .spyOn(Storage, 'getGlobalQwenDir')
        .mockReturnValue(qwenLink);
      const extSpy = vi
        .spyOn(Storage, 'getUserExtensionsDir')
        .mockReturnValue(path.join(qwenLink, 'extensions'));
      try {
        const homeWorkspace = new WorkspaceContext(fakeHome);
        const config = Object.assign(makeConfig(), {
          getTargetDir: () => fakeHome,
          getProjectRoot: () => fakeHome,
          getWorkspaceContext: () => homeWorkspace,
          storage: {
            getProjectTempDir: () => projectTemp,
            getProjectDir: () => path.join(qwenLink, 'projects', 'home-proj'),
            getWorkflowRunsDir: () =>
              path.join(qwenLink, 'projects', 'home-proj', 'workflow-runs'),
            getUserSkillsDirs: () => [skillsDir],
          },
          getPlansDir: () => path.join(qwenLink, 'plans'),
        }) as unknown as Config;

        expect(getFileReadDefaultPermission(config, skillFile)).toBe('allow');
        expect(getSearchDefaultPermission(config, skillsDir)).toBe('allow');
        expect(getFileReadDefaultPermission(config, tempOutput)).toBe('allow');
        expect(getSearchDefaultPermission(config, projectTemp)).toBe('allow');
      } finally {
        qwenSpy.mockRestore();
        extSpy.mockRestore();
        fs.rmSync(fakeHome, { recursive: true, force: true });
        fs.rmSync(externalQwenTarget, { recursive: true, force: true });
      }
    },
  );

  it('reviews a glob leaving a directory covered by a scoped allow rule', async () => {
    const config = withRules({ allow: ['Read(/allowed)'] });
    fs.mkdirSync(path.join(layout.workspace, 'allowed'), { recursive: true });
    const tool = new GlobTool(config);
    const params = { path: 'allowed', pattern: '../*.txt' };
    const invocation = tool.build(params);
    const flow = await evaluatePermissionFlow(
      config,
      invocation,
      tool.name,
      params,
    );
    expect(flow.pmExplicitAllow).toBe(true);
    expect(await checkAuto(config, invocation, tool.name, params)).toEqual({
      via: 'fallback',
      reason: 'external_read',
    });
  });

  it('reviews both protected LSP targets even when the tool defaults to allow', async () => {
    const config = makeConfig();
    const sensitive = path.join(layout.memoryBaseDir, 'settings.json');
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(layout.memoryBaseDir);
    const invocation = {
      getDefaultPermission: async () => 'allow',
    } as AnyToolInvocation;
    const inspect = (params: Record<string, unknown>) =>
      checkAuto(config, invocation, ToolNames.LSP, params);
    expect(await inspect({ filePath: 'src.ts' })).toBe('allow');
    const report = { filePath: path.join(layout.base, 'report.ts') };
    expect(await inspect(report)).toEqual({ via: 'fast-path:non-shell' });
    Object.assign(config, { requireExternalReadApprovalInAuto: true });
    expect(await inspect(report)).toEqual({
      via: 'fallback',
      reason: 'external_read',
    });
    Object.assign(config, { requireExternalReadApprovalInAuto: false });
    for (const params of [
      { filePath: sensitive },
      {
        filePath: 'src.ts',
        callHierarchyItem: { uri: pathToFileURL(sensitive).href },
      },
    ]) {
      expect(await inspect(params)).toEqual({
        via: 'fallback',
        reason: 'external_read',
      });
    }
  });
});

describe('blockReadsOutsideWorkingDirectories', () => {
  const check = (name: string, params: Record<string, unknown>) =>
    evaluatePermissionFlow(
      Object.assign(makeConfig(), {
        blockReadsOutsideWorkingDirectories: true,
        getApprovalMode: () => ApprovalMode.YOLO,
      }),
      { getDefaultPermission: async () => 'allow' } as AnyToolInvocation,
      name,
      params,
    );
  const decision = async (name: string, params: Record<string, unknown>) =>
    (await check(name, params)).finalPermission;

  it('allows the active execution output directory but blocks its parent', async () => {
    const outputDirectory = path.join(layout.base, 'container', 'output');
    const config = Object.assign(makeConfig(), {
      blockReadsOutsideWorkingDirectories: true,
      getExecutionEnvironment: () => ({ outputDirectory }),
    });
    const output = path.join(outputDirectory, 'result.txt');
    expect((await evalReadFlow(config, output)).finalPermission).toBe('allow');
    expect(getSearchDefaultPermission(config, outputDirectory)).toBe('allow');
    expect(
      getSearchDefaultPermission(config, path.dirname(outputDirectory)),
    ).toBe('ask');
    const sibling = path.join(outputDirectory, '..', 'unrelated.txt');
    expect((await evalReadFlow(config, sibling)).finalPermission).toBe('deny');
  });

  it('blocks external paths even when the tool allows them in YOLO', async () => {
    for (const name of [ToolNames.READ_FILE, ToolNames.ZOOM_IMAGE]) {
      const result = await check(name, { file_path: layout.secretFile });
      expect(result.finalPermission).toBe('deny');
      expect(result.denyMessage).toContain(
        'blockReadsOutsideWorkingDirectories',
      );
    }
    for (const name of [ToolNames.GLOB, ToolNames.GREP, ToolNames.LS]) {
      expect(
        await decision(name, {
          path: layout.secretsDir,
          file_path: layout.workspace,
          notebook_path: layout.workspace,
        }),
      ).toBe('deny');
      for (const crossProjectDir of [layout.globalTempDir, layout.plansDir]) {
        expect(await decision(name, { path: crossProjectDir })).toBe('deny');
      }
    }
    for (const root of [
      layout.workspace,
      layout.userSkillsDir,
      layout.projectTempDir,
    ]) {
      expect(await decision(ToolNames.LS, { path: root })).toBe('allow');
    }
    expect(
      await decision(ToolNames.GLOB, {
        pattern: `${layout.userSkillsDir.split(path.sep).join('/')}/**/*.md`,
      }),
    ).toBe('allow');
    expect(
      await decision(ToolNames.READ_FILE, {
        file_path: path.join(layout.plansDir, 'session-1.md'),
      }),
    ).toBe('allow');
    for (const [params, expected] of [
      [{ filePath: layout.secretFile }, 'deny'],
      [
        { callHierarchyItem: { uri: pathToFileURL(layout.secretFile).href } },
        'deny',
      ],
      [
        {
          filePath: path.join(layout.workspace, 'src.ts'),
          callHierarchyItem: { uri: pathToFileURL(layout.secretFile).href },
        },
        'deny',
      ],
      [{ filePath: path.join(layout.workspace, 'src.ts') }, 'allow'],
    ] as const) {
      expect(await decision(ToolNames.LSP, params)).toBe(expected);
    }
    if (!skipOnWindows) {
      const link = path.join(layout.workspace, 'external-read-link');
      fs.symlinkSync(layout.secretFile, link);
      try {
        expect(await decision(ToolNames.READ_FILE, { file_path: link })).toBe(
          'deny',
        );
      } finally {
        fs.rmSync(link, { force: true });
      }
    }
  });

  it('takes precedence over matching permissions.allow rules and enforces network glob interaction', async () => {
    const posixSecret = layout.secretFile
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    const inv = {
      getDefaultPermission: async () => 'ask',
    } as AnyToolInvocation;
    const runRead = (blockReadsOutsideWorkingDirectories: boolean) =>
      evaluatePermissionFlow(
        withRules(
          { allow: [`Read(//${posixSecret})`] },
          {
            blockReadsOutsideWorkingDirectories,
            getApprovalMode: () => ApprovalMode.YOLO,
          },
        ),
        inv,
        ToolNames.READ_FILE,
        { file_path: layout.secretFile },
      );

    await expect(runRead(true)).resolves.toMatchObject({
      finalPermission: 'deny',
      requiresUserInteraction: false,
      denyMessage: expect.stringContaining(
        'blockReadsOutsideWorkingDirectories',
      ),
    });
    await expect(runRead(false)).resolves.toMatchObject({
      finalPermission: 'allow',
    });

    const globBlockedCfg = withRules(
      { allow: ['Glob'] },
      {
        blockReadsOutsideWorkingDirectories: true,
        getApprovalMode: () => ApprovalMode.YOLO,
      },
    );
    await expect(
      evaluatePermissionFlow(
        globBlockedCfg,
        new GlobTool(globBlockedCfg).build({ pattern: '../secrets/*' }),
        ToolNames.GLOB,
        { pattern: '../secrets/*' },
      ),
    ).resolves.toMatchObject({
      finalPermission: 'deny',
      requiresUserInteraction: false,
    });

    const netGlobCfg = withRules(
      { allow: ['Glob'] },
      {
        blockReadsOutsideWorkingDirectories: false,
        getApprovalMode: () => ApprovalMode.AUTO,
      },
    );
    await expect(
      evaluatePermissionFlow(
        netGlobCfg,
        new GlobTool(netGlobCfg).build({ pattern: '/net/evil/share/*' }),
        ToolNames.GLOB,
        { pattern: '/net/evil/share/*' },
      ),
    ).resolves.toMatchObject({
      finalPermission: 'ask',
      requiresUserInteraction: true,
    });
  });

  it('resolves LSP file paths and file://.. URIs like the tool, including literal tilde directories', async () => {
    const tildeDir = path.join(layout.workspace, '~');
    fs.mkdirSync(tildeDir, { recursive: true });
    fs.writeFileSync(path.join(tildeDir, 'report.ts'), 'x', 'utf8');

    for (const filePath of ['~/report.ts', './~/report.ts']) {
      expect(await decision(ToolNames.LSP, { filePath })).toBe('allow');
    }
    expect(
      resolveLspUri(
        `${pathToFileURL(path.join(layout.workspace, 'link')).href}/../src.ts`,
        layout.workspace,
      ),
    ).toBe(pathToFileURL(path.join(layout.workspace, 'src.ts')).href);
  });

  it.skipIf(skipOnWindows)(
    'detects local symlinks pointing to network shares without probing the target',
    () => {
      const netLink = path.join(layout.workspace, 'net-share-link');
      const uncLink = path.join(layout.workspace, 'unc-share-link');
      fs.symlinkSync('/net/fileserver/share/report.txt', netLink);
      fs.symlinkSync(String.raw`\\fileserver\share\report.txt`, uncLink);
      try {
        expect(isNetworkReadPath(netLink)).toBe(true);
        expect(isNetworkReadPath(uncLink)).toBe(true);
        expect(isNetworkReadPath(layout.workspace)).toBe(false);
      } finally {
        fs.rmSync(netLink, { force: true });
        fs.rmSync(uncLink, { force: true });
      }
    },
  );

  it.skipIf(skipOnWindows)(
    'allows reads and searches inside a /net automount workspace while still refusing other /net paths',
    async () => {
      const netWorkspace = '/net/fileserver/share/repo';
      const insideFile = path.join(netWorkspace, 'src', 'index.ts');
      const otherNetFile = '/net/other-server/share/secret.txt';
      const { config: netConfig, isPathWithinWorkspace } = stubNetworkWorkspace(
        netWorkspace,
        {
          trustedPrefix: '/net/',
          overrides: {
            blockReadsOutsideWorkingDirectories: true,
            getApprovalMode: () => ApprovalMode.AUTO,
          },
        },
      );

      expect(getFileReadDefaultPermission(netConfig, insideFile)).toBe('allow');
      expect(getSearchDefaultPermission(netConfig, netWorkspace)).toBe('allow');
      isPathWithinWorkspace.mockClear();
      expect(getFileReadDefaultPermission(netConfig, otherNetFile)).toBe('ask');
      expect(getSearchDefaultPermission(netConfig, otherNetFile)).toBe('ask');
      expect(isPathWithinWorkspace).not.toHaveBeenCalled();

      await expect(evalReadFlow(netConfig, insideFile)).resolves.toMatchObject({
        finalPermission: 'allow',
        requiresUserInteraction: false,
      });

      isPathWithinWorkspace.mockClear();
      await expect(
        evalReadFlow(netConfig, otherNetFile),
      ).resolves.toMatchObject({ finalPermission: 'deny' });
      expect(isPathWithinWorkspace).not.toHaveBeenCalled();

      const unblockedNetConfig = Object.assign(Object.create(netConfig), {
        blockReadsOutsideWorkingDirectories: false,
      }) as Config;
      await expect(
        evalReadFlow(unblockedNetConfig, otherNetFile),
      ).resolves.toMatchObject({
        finalPermission: 'ask',
        requiresUserInteraction: true,
      });
      expect(isPathWithinWorkspace).not.toHaveBeenCalled();
    },
  );

  it('distinguishes UNC, Win32 device namespaces, and POSIX /net spellings from local drive paths', () => {
    for (const networkPath of [
      String.raw`\\fileserver\share\report.txt`,
      String.raw`\\?\UNC\fileserver\share\report.txt`,
      String.raw`\\.\UNC\fileserver\share\report.txt`,
      String.raw`\??\UNC\fileserver\share\report.txt`,
      String.raw`\\?\Global\UNC\evil\share\report.txt`,
      String.raw`\\.\Global\UNC\evil\share\report.txt`,
      String.raw`\\?\GLOBALROOT\Device\Mup\evil\share\report.txt`,
      String.raw`\\?\GLOBALROOT\Device\LanmanRedirector\evil\share\report.txt`,
      String.raw`\\?\GLOBALROOT\Device\WebDavRedirector\evil\share\report.txt`,
      String.raw`\??\Global\UNC\evil\share\report.txt`,
    ]) {
      expect(isNetworkReadPath(networkPath)).toBe(true);
    }
    expect(isNetworkReadPath(String.raw`\\?\C:\Users\alice\repo\a.ts`)).toBe(
      false,
    );
    expect(isNetworkReadPath(String.raw`\\.\C:\Users\alice\repo\a.ts`)).toBe(
      false,
    );
    if (!skipOnWindows) {
      expect(isNetworkReadPath('//net/fileserver/share/report.txt')).toBe(true);
      expect(isNetworkReadPath('/tmp/../net/fileserver/share/report.txt')).toBe(
        true,
      );
    }
    if (process.platform === 'darwin') {
      expect(isNetworkReadPath('/NET/fileserver/share/report.txt')).toBe(true);
    }
  });

  it.skipIf(skipOnWindows)(
    'preserves trailing segments through network-workspace symlinks and stops escapes to local files or other shares',
    () => {
      const netWorkspace = '/net/fileserver/share/repo';
      const subLink = `${netWorkspace}/sub-link`;
      const dotDotAnchor = `${netWorkspace}/a`;
      const relativeHostProbe = `${netWorkspace}/probe-evil-host`;
      const {
        config: netConfig,
        isPathWithinWorkspace,
        probedUntrusted,
      } = stubNetworkWorkspace(netWorkspace, {
        trustedPrefix: '/net/fileserver',
        untrustedPrefix: '/net/evil-host',
        symlinks: new Map<string, string>([
          [subLink, `${netWorkspace}/sub`],
          [`${netWorkspace}/sub/evil-local`, layout.secretFile],
          [
            `${netWorkspace}/sub/evil-remote`,
            '/net/evil-host/share/secret.txt',
          ],
          [
            `${netWorkspace}/sub-to-secrets`,
            path.join(layout.secretsDir, 'nested'),
          ],
          [dotDotAnchor, 'sub-to-secrets/..'],
          [
            relativeHostProbe,
            '../../../evil-host/share/../../fileserver/share/repo/README.md',
          ],
        ]),
      });

      for (const escaping of [
        `${subLink}/evil-local`,
        `${dotDotAnchor}/credentials`,
      ]) {
        expect(getFileReadDefaultPermission(netConfig, escaping)).toBe('ask');
        expect(isNetworkReadOutsideWorkspace(netConfig, escaping)).toBe(true);
      }

      for (const untrustedTarget of [
        relativeHostProbe,
        `${subLink}/evil-remote`,
      ]) {
        isPathWithinWorkspace.mockClear();
        expect(getFileReadDefaultPermission(netConfig, untrustedTarget)).toBe(
          'ask',
        );
        expect(isNetworkReadOutsideWorkspace(netConfig, untrustedTarget)).toBe(
          true,
        );
        expect(probedUntrusted).toEqual([]);
        expect(isPathWithinWorkspace).not.toHaveBeenCalled();
      }

      expect(
        getFileReadDefaultPermission(netConfig, `${subLink}/legit.ts`),
      ).toBe('allow');
      expect(
        isNetworkReadOutsideWorkspace(netConfig, `${subLink}/legit.ts`),
      ).toBe(false);

      const localRemote = path.join(layout.workspace, 'remote-link');
      const localProbe = path.join(layout.workspace, 'probe-link');
      fs.symlinkSync('/net/evil-host/share/sub', localRemote);
      fs.symlinkSync('remote-link/..', localProbe);
      try {
        expect(isNetworkReadPath(path.join(localProbe, 'secret.txt'))).toBe(
          true,
        );
        expect(probedUntrusted).toEqual([]);
      } finally {
        fs.rmSync(localProbe, { force: true });
        fs.rmSync(localRemote, { force: true });
      }
    },
  );

  it('canonicalizes extended UNC prefixes when matching a UNC workspace and rejects raw-prefix traversal', () => {
    const uncWorkspace = String.raw`\\fileserver\share\repo`;
    const { config: uncConfig, isPathWithinWorkspace } = stubNetworkWorkspace(
      uncWorkspace,
      { trustedPrefix: String.raw`\\fileserver`, win32: true },
    );

    expect(
      getFileReadDefaultPermission(
        uncConfig,
        String.raw`\\?\UNC\fileserver\share\repo\src\a.ts`,
      ),
    ).toBe('allow');
    expect(isPathWithinWorkspace).toHaveBeenCalledWith(
      String.raw`\\fileserver\share\repo\src\a.ts`,
    );
    expect(
      getFileReadDefaultPermission(
        uncConfig,
        String.raw`\\fileserver\share\repo\..plans`,
      ),
    ).toBe('allow');

    isPathWithinWorkspace.mockClear();
    const rawTraversal = String.raw`\\?\UNC\fileserver\share\repo\..\other\secret.txt`;
    expect(getFileReadDefaultPermission(uncConfig, rawTraversal)).toBe('ask');
    expect(isNetworkReadOutsideWorkspace(uncConfig, rawTraversal)).toBe(true);
    expect(isPathWithinWorkspace).not.toHaveBeenCalled();
  });
});

describe('getFileReadDefaultPermission', () => {
  describe('baseline containment', () => {
    it('allows real, missing, and workflow files under workspace or allow-listed roots and asks outside', () => {
      const wsFile = path.join(layout.workspace, 'src.ts');
      const tmpFile = path.join(layout.projectTempDir, 'scratch.txt');
      const journal = path.join(
        layout.workflowRunsDir,
        'wf_1234abcd',
        'journal.jsonl',
      );
      const inlineScript = path.join(
        layout.workflowRunsDir,
        'generated',
        'inline',
        'wf_1234abcd.js',
      );
      const userScript = path.join(layout.userWorkflowsDir, 'triage.js');
      for (const f of [wsFile, tmpFile, journal, inlineScript, userScript]) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, 'x', 'utf8');
      }
      for (const allowed of [
        wsFile,
        tmpFile,
        path.join(layout.projectTempDir, 'absent.txt'),
        journal,
        inlineScript,
        userScript,
      ]) {
        expect(permissionFor(allowed)).toBe('allow');
      }
      expect(permissionFor(layout.secretFile)).toBe('ask');
      expect(permissionFor(path.join(layout.secretsDir, 'absent'))).toBe('ask');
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
      expect(getSearchDefaultPermission(config, owned)).toBe('allow');
      expect(getSearchDefaultPermission(config, unrelated)).toBe('ask');
    });
  });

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

      it('asks for directory, dangling, and missing-leaf escaping symlinks', () => {
        const dirLink = path.join(layout.globalTempDir, 'dirlink');
        const dangling = path.join(layout.plansDir, 'dangling');
        const realNested = path.join(layout.base, 'real-nested');
        const nestedLink = path.join(layout.globalTempDir, 'nested');
        fs.mkdirSync(realNested, { recursive: true });
        fs.symlinkSync(layout.secretsDir, dirLink, 'dir');
        fs.symlinkSync(
          path.join(layout.secretsDir, 'not-yet-created'),
          dangling,
        );
        fs.symlinkSync(realNested, nestedLink, 'dir');
        expect(permissionFor(path.join(dirLink, 'credentials'))).toBe('ask');
        expect(permissionFor(dangling)).toBe('ask');
        expect(permissionFor(path.join(nestedLink, 'new.txt'))).toBe('ask');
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

        expect(getFileReadDefaultPermission(config, file)).toBe('allow');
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
