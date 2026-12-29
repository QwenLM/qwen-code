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

describe('AUTO read targets', () => {
  function withRules(allow: string[], deny: string[]) {
    const pm = new PermissionManager({
      getPermissionsAllow: () => allow,
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => deny,
      getProjectRoot: () => layout.workspace,
      getCwd: () => layout.workspace,
    });
    pm.initialize();
    return Object.assign(makeConfig(), { getPermissionManager: () => pm });
  }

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

  it('allows managed Qwen read roots across search and listing tools while keeping the Qwen root and secrets protected', async () => {
    const qwenHome = path.join(layout.base, 'qwen-home-scoped');
    const extDir = path.join(qwenHome, 'extensions');
    const extSkillDir = path.join(extDir, 'ext-a', 'skills', 's1');
    const skillsDir = path.join(qwenHome, 'skills');
    const userSkillDir = path.join(skillsDir, 'my-skill');
    const plansDir = path.join(qwenHome, 'plans');
    const workflowsDir = path.join(qwenHome, 'workflows');
    const globalTempDir = path.join(qwenHome, 'tmp');
    const projectTempDir = path.join(globalTempDir, 'proj-hash');
    const toolResultsDir = path.join(projectTempDir, 'tool-results');
    const subagentsDir = path.join(qwenHome, 'projects', 'p1', 'subagents');
    const workflowRunsDir = path.join(qwenHome, 'projects', 'p1', 'workflows');
    for (const dir of [
      extSkillDir,
      userSkillDir,
      plansDir,
      workflowsDir,
      toolResultsDir,
      subagentsDir,
      workflowRunsDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const settingsFile = path.join(qwenHome, 'settings.json');
    const envFile = path.join(qwenHome, '.env');
    const secretsFile = path.join(qwenHome, 'extension-secrets-v1.json');
    const toolOutputFile = path.join(toolResultsDir, 'call_1.txt');
    const planFile = path.join(plansDir, 'session-1.md');
    fs.writeFileSync(settingsFile, '{"token":"SECRET"}', 'utf8');
    fs.writeFileSync(envFile, 'API_KEY=SECRET', 'utf8');
    fs.writeFileSync(secretsFile, '{"ext":"SECRET"}', 'utf8');
    fs.writeFileSync(toolOutputFile, 'report line', 'utf8');
    fs.writeFileSync(planFile, '# saved plan\n', 'utf8');

    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenHome);
    vi.spyOn(Storage, 'getGlobalTempDir').mockReturnValue(globalTempDir);
    vi.spyOn(Storage, 'getUserExtensionsDir').mockReturnValue(extDir);
    vi.spyOn(Storage, 'getUserWorkflowsDir').mockReturnValue(workflowsDir);
    const config = Object.assign(makeConfig({ plansDir }), {
      storage: {
        getProjectTempDir: () => projectTempDir,
        getProjectDir: () => path.join(qwenHome, 'projects', 'p1'),
        getWorkflowRunsDir: () => workflowRunsDir,
        getUserSkillsDirs: () => [skillsDir],
      },
    }) as unknown as Config;

    for (const tool of [
      new GrepTool(config),
      new RipGrepTool(config),
      new GlobTool(config),
      new LSTool(config),
    ]) {
      const inspect = (root: string, pattern = 'report') => {
        const params = { path: root, pattern };
        return checkAuto(config, tool.build(params), tool.name, params);
      };
      // Whole QWEN_HOME root and cross-project global temp / plans dirs stay protected.
      for (const protectedDir of [qwenHome, globalTempDir, plansDir]) {
        expect(await inspect(protectedDir)).toEqual({
          via: 'fallback',
          reason: 'external_read',
        });
      }
      // Managed read roots under QWEN_HOME are consistently allowed across all search/list tools.
      for (const managedRoot of [
        extDir,
        extSkillDir,
        skillsDir,
        userSkillDir,
        projectTempDir,
        toolResultsDir,
        subagentsDir,
        workflowsDir,
        workflowRunsDir,
        getUserAutoMemoryRoot(),
      ]) {
        expect(await inspect(managedRoot)).toBe('allow');
      }
      if (tool instanceof RipGrepTool) {
        expect(await inspect(toolOutputFile)).toBe('allow');
      }
      if (tool instanceof GlobTool) {
        // Escaping past an allowed managed root still triggers manual approval.
        expect(await inspect(extDir, '../settings.json')).toEqual({
          via: 'fallback',
          reason: 'external_read',
        });
      }
    }

    // Single-file reads of a named saved plan remain allowed, while sensitive
    // files directly inside QWEN_HOME still require approval via checkAuto.
    expect(
      await checkAuto(
        config,
        {
          getDefaultPermission: async () =>
            getFileReadDefaultPermission(config, planFile),
        } as AnyToolInvocation,
        ToolNames.READ_FILE,
        { file_path: planFile },
      ),
    ).toBe('allow');
    for (const sensitive of [settingsFile, envFile, secretsFile]) {
      expect(
        await checkAuto(
          config,
          {
            getDefaultPermission: async () =>
              getFileReadDefaultPermission(config, sensitive),
          } as AnyToolInvocation,
          ToolNames.READ_FILE,
          { file_path: sensitive },
        ),
      ).toEqual({ via: 'fallback', reason: 'external_read' });
    }

    // Explicit deny and ask rules still override managed-root defaults.
    const extRule = `Read(//${extDir.replace(/\\/g, '/').replace(/^\/+/, '')}/**)`;
    const denyPm = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [extRule],
      getProjectRoot: () => layout.workspace,
      getCwd: () => layout.workspace,
    });
    denyPm.initialize();
    const deniedConfig = Object.assign(Object.create(config), {
      getPermissionManager: () => denyPm,
    }) as Config;
    for (const tool of [
      new GrepTool(deniedConfig),
      new RipGrepTool(deniedConfig),
      new GlobTool(deniedConfig),
      new LSTool(deniedConfig),
    ]) {
      const params = { path: extSkillDir, pattern: 'report' };
      expect(
        await checkAuto(deniedConfig, tool.build(params), tool.name, params),
      ).toBe('deny');
    }

    const askPm = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [extRule],
      getPermissionsDeny: () => [],
      getProjectRoot: () => layout.workspace,
      getCwd: () => layout.workspace,
    });
    askPm.initialize();
    const askedConfig = Object.assign(Object.create(config), {
      getPermissionManager: () => askPm,
    }) as Config;
    for (const tool of [
      new GrepTool(askedConfig),
      new RipGrepTool(askedConfig),
      new GlobTool(askedConfig),
      new LSTool(askedConfig),
    ]) {
      const params = { path: extSkillDir, pattern: 'report' };
      expect(
        await checkAuto(askedConfig, tool.build(params), tool.name, params),
      ).toEqual({ via: 'fallback', reason: 'ask_rule' });
    }

    if (!skipOnWindows) {
      const linkToSettings = path.join(extSkillDir, 'settings-link');
      fs.symlinkSync(settingsFile, linkToSettings);
      const rgTool = new RipGrepTool(config);
      expect(
        await checkAuto(
          config,
          rgTool.build({ path: linkToSettings, pattern: 'SECRET' }),
          rgTool.name,
          { path: linkToSettings, pattern: 'SECRET' },
        ),
      ).toEqual({ via: 'fallback', reason: 'external_read' });

      // A symlink planted inside an L3-allowed managed root must not let Glob
      // enumerate files outside that root, while legitimate in-root files still match.
      const escapeDirLink = path.join(projectTempDir, 'escape-qwen');
      fs.symlinkSync(qwenHome, escapeDirLink, 'dir');
      const globTool = new GlobTool(config);
      const escapeGlobResult = await globTool
        .build({ path: projectTempDir, pattern: 'escape-qwen/**/*' })
        .execute(new AbortController().signal);
      expect(escapeGlobResult.error).toBeUndefined();
      expect(String(escapeGlobResult.llmContent)).not.toContain(
        'settings.json',
      );
      const inRootGlobResult = await globTool
        .build({ path: projectTempDir, pattern: '**/*' })
        .execute(new AbortController().signal);
      expect(inRootGlobResult.error).toBeUndefined();
      expect(String(inRootGlobResult.llmContent)).toContain('call_1.txt');
      expect(String(inRootGlobResult.llmContent)).not.toContain(
        'settings.json',
      );
    }
  });

  it.skipIf(skipOnWindows)(
    'drops workspace-derived managed roots that symlink outside the workspace',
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
      fs.symlinkSync(layout.secretsDir, link, 'dir');
      const target = path.join(layout.workspace, 'denied');
      fs.mkdirSync(target);
      const raw = link + '/../denied';
      const config = withRules([], ['Read(/denied)']);
      for (const name of [
        ToolNames.READ_FILE,
        ToolNames.ZOOM_IMAGE,
        ToolNames.GREP,
        ToolNames.GLOB,
        ToolNames.LS,
      ]) {
        const flow = await evaluatePermissionFlow(
          config,
          {
            getDefaultPermission: async () => 'allow',
          } as AnyToolInvocation,
          name,
          { path: raw, file_path: raw },
        );
        expect(flow.pmCtx.filePath).toBe(target);
        expect(flow.finalPermission).toBe('deny');
      }
    },
  );

  it('reviews a glob leaving a directory covered by a scoped allow rule', async () => {
    const config = withRules(['Read(/allowed)'], []);
    fs.mkdirSync(path.join(layout.workspace, 'allowed'));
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
        (
          await check(name, {
            path: layout.secretsDir,
            file_path: layout.workspace,
            notebook_path: layout.workspace,
          })
        ).finalPermission,
      ).toBe('deny');
    }
    for (const root of [
      layout.workspace,
      layout.userSkillsDir,
      layout.projectTempDir,
    ]) {
      expect((await check(ToolNames.LS, { path: root })).finalPermission).toBe(
        'allow',
      );
    }
    // Cross-project temp and plans roots remain blocked for directory search/listing
    // even while single-file reads of a specific path stay allowed.
    for (const name of [ToolNames.GLOB, ToolNames.GREP, ToolNames.LS]) {
      for (const crossProjectDir of [layout.globalTempDir, layout.plansDir]) {
        expect(
          (await check(name, { path: crossProjectDir })).finalPermission,
        ).toBe('deny');
      }
    }
    expect(
      (
        await check(ToolNames.READ_FILE, {
          file_path: path.join(layout.plansDir, 'session-1.md'),
        })
      ).finalPermission,
    ).toBe('allow');
    expect(
      (await check(ToolNames.LSP, { filePath: layout.secretFile }))
        .finalPermission,
    ).toBe('deny');
    expect(
      (
        await check(ToolNames.LSP, {
          callHierarchyItem: { uri: pathToFileURL(layout.secretFile).href },
        })
      ).finalPermission,
    ).toBe('deny');
    expect(
      (
        await check(ToolNames.LSP, {
          filePath: path.join(layout.workspace, 'src.ts'),
          callHierarchyItem: { uri: pathToFileURL(layout.secretFile).href },
        })
      ).finalPermission,
    ).toBe('deny');
    expect(
      (
        await check(ToolNames.LSP, {
          filePath: path.join(layout.workspace, 'src.ts'),
        })
      ).finalPermission,
    ).toBe('allow');
  });

  it('takes precedence over matching permissions.allow rules and stays terminal', async () => {
    const posixSecret = layout.secretFile.replace(/\\/g, '/');
    const allowRule = `Read(//${posixSecret.replace(/^\/+/, '')})`;
    const runWithAllowRule = async (
      blockReadsOutsideWorkingDirectories: boolean,
    ) => {
      const config = Object.assign(makeConfig(), {
        blockReadsOutsideWorkingDirectories,
        getApprovalMode: () => ApprovalMode.YOLO,
        getPermissionsAllow: () => [allowRule],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => [],
      }) as Config;
      const pm = new PermissionManager(config);
      pm.initialize();
      config.getPermissionManager = () => pm;
      const invocation = {
        getDefaultPermission: async () => 'ask',
      } as AnyToolInvocation;
      return evaluatePermissionFlow(config, invocation, ToolNames.READ_FILE, {
        file_path: layout.secretFile,
      });
    };

    const blocked = await runWithAllowRule(true);
    expect(blocked.finalPermission).toBe('deny');
    expect(blocked.requiresUserInteraction).toBe(false);
    expect(blocked.denyMessage).toContain(
      'blockReadsOutsideWorkingDirectories',
    );

    const unblocked = await runWithAllowRule(false);
    expect(unblocked.finalPermission).toBe('allow');

    // Path-less escaping glob patterns stay denied under the block even with
    // broad Glob allow rules, and network glob patterns force interaction.
    const globAllowConfig = Object.assign(makeConfig(), {
      blockReadsOutsideWorkingDirectories: true,
      getApprovalMode: () => ApprovalMode.YOLO,
      getPermissionsAllow: () => ['Glob'],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
    }) as Config;
    const globPm = new PermissionManager(globAllowConfig);
    globPm.initialize();
    globAllowConfig.getPermissionManager = () => globPm;
    const globTool = new GlobTool(globAllowConfig);
    const escapingGlob = await evaluatePermissionFlow(
      globAllowConfig,
      globTool.build({ pattern: '../secrets/*' }),
      ToolNames.GLOB,
      { pattern: '../secrets/*' },
    );
    expect(escapingGlob.finalPermission).toBe('deny');
    expect(escapingGlob.requiresUserInteraction).toBe(false);

    const netGlobConfig = Object.assign(makeConfig(), {
      blockReadsOutsideWorkingDirectories: false,
      getApprovalMode: () => ApprovalMode.AUTO,
      getPermissionsAllow: () => ['Glob'],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
    }) as Config;
    netGlobConfig.getPermissionManager = () => globPm;
    const netGlob = await evaluatePermissionFlow(
      netGlobConfig,
      new GlobTool(netGlobConfig).build({ pattern: '/net/evil/share/*' }),
      ToolNames.GLOB,
      { pattern: '/net/evil/share/*' },
    );
    expect(netGlob.requiresUserInteraction).toBe(true);
    expect(netGlob.finalPermission).toBe('ask');
    expect(isNetworkReadPath('//net/fileserver/share/file.txt')).toBe(true);

    expect(
      resolveLspUri(
        `${pathToFileURL(path.join(layout.workspace, 'link')).href}/../src.ts`,
        layout.workspace,
      ),
    ).toBe(pathToFileURL(path.join(layout.workspace, 'src.ts')).href);

    if (!skipOnWindows) {
      const escapingPlans = path.join(layout.workspace, '.qwen', 'plans-link');
      fs.mkdirSync(path.dirname(escapingPlans), { recursive: true });
      fs.symlinkSync(layout.secretsDir, escapingPlans, 'dir');
      try {
        expect(
          filterSafeLocalReadRoots(makeConfig(), [
            layout.workspace,
            escapingPlans,
            '/net/evil/share',
          ]),
        ).toEqual([layout.workspace]);
      } finally {
        fs.rmSync(escapingPlans, { force: true });
      }
    }
  });

  it('resolves LSP file paths like the tool, including literal tilde directories', async () => {
    const tildeDir = path.join(layout.workspace, '~');
    fs.mkdirSync(tildeDir, { recursive: true });
    fs.writeFileSync(path.join(tildeDir, 'report.ts'), 'x', 'utf8');

    for (const filePath of ['~/report.ts', './~/report.ts']) {
      expect((await check(ToolNames.LSP, { filePath })).finalPermission).toBe(
        'allow',
      );
    }
    expect(
      (
        await check(ToolNames.LSP, {
          callHierarchyItem: { uri: pathToFileURL(layout.secretFile).href },
        })
      ).finalPermission,
    ).toBe('deny');
  });

  it.skipIf(skipOnWindows)(
    'detects local symlinks pointing to network shares without probing the target',
    () => {
      const netLink = path.join(layout.workspace, 'net-share-link');
      const uncLink = path.join(layout.workspace, 'unc-share-link');
      fs.symlinkSync('/net/fileserver/share/report.txt', netLink);
      fs.symlinkSync(String.raw`\\fileserver\share\report.txt`, uncLink);
      expect(isNetworkReadPath(netLink)).toBe(true);
      expect(isNetworkReadPath(uncLink)).toBe(true);
      expect(isNetworkReadPath(layout.workspace)).toBe(false);
    },
  );

  it.skipIf(skipOnWindows)(
    'blocks a workspace link to an outside file',
    async () => {
      const link = path.join(layout.workspace, 'external-read-link');
      fs.symlinkSync(layout.secretFile, link);
      const result = await check(ToolNames.READ_FILE, { file_path: link });
      expect(result.finalPermission).toBe('deny');
    },
  );

  it.skipIf(skipOnWindows)(
    'allows reads and searches inside a /net automount workspace while still refusing other /net paths',
    async () => {
      const netWorkspace = '/net/fileserver/share/repo';
      const insideFile = path.join(netWorkspace, 'src', 'index.ts');
      const otherNetFile = '/net/other-server/share/secret.txt';
      const realLstatSync = fs.lstatSync;
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike) => {
        const s = String(p);
        if (s.startsWith('/net/')) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return realLstatSync(p);
      }) as typeof fs.lstatSync);
      const isPathWithinWorkspace = vi.fn(
        (p: string) => p === netWorkspace || p.startsWith(`${netWorkspace}/`),
      );
      const netConfig = Object.assign(makeConfig(), {
        getWorkspaceContext: () => ({
          getDirectories: () => [netWorkspace],
          isPathWithinWorkspace,
        }),
        getTargetDir: () => netWorkspace,
        getProjectRoot: () => netWorkspace,
        blockReadsOutsideWorkingDirectories: true,
        getApprovalMode: () => ApprovalMode.AUTO,
      }) as unknown as Config;

      expect(getFileReadDefaultPermission(netConfig, insideFile)).toBe('allow');
      expect(getSearchDefaultPermission(netConfig, netWorkspace)).toBe('allow');
      isPathWithinWorkspace.mockClear();
      expect(getFileReadDefaultPermission(netConfig, otherNetFile)).toBe('ask');
      expect(getSearchDefaultPermission(netConfig, otherNetFile)).toBe('ask');
      // Untrusted remote targets must reject without consulting WorkspaceContext.realpath.
      expect(isPathWithinWorkspace).not.toHaveBeenCalled();

      const insideFlow = await evaluatePermissionFlow(
        netConfig,
        {
          getDefaultPermission: async () =>
            getFileReadDefaultPermission(netConfig, insideFile),
        } as AnyToolInvocation,
        ToolNames.READ_FILE,
        { file_path: insideFile },
      );
      expect(insideFlow.finalPermission).toBe('allow');
      expect(insideFlow.requiresUserInteraction).toBe(false);

      isPathWithinWorkspace.mockClear();
      const outsideFlow = await evaluatePermissionFlow(
        netConfig,
        {
          getDefaultPermission: async () =>
            getFileReadDefaultPermission(netConfig, otherNetFile),
        } as AnyToolInvocation,
        ToolNames.READ_FILE,
        { file_path: otherNetFile },
      );
      expect(outsideFlow.finalPermission).toBe('deny');
      expect(isPathWithinWorkspace).not.toHaveBeenCalled();

      isPathWithinWorkspace.mockClear();
      const unblockedNetConfig = Object.assign(Object.create(netConfig), {
        blockReadsOutsideWorkingDirectories: false,
      }) as Config;
      const outsideAskFlow = await evaluatePermissionFlow(
        unblockedNetConfig,
        {
          getDefaultPermission: async () =>
            getFileReadDefaultPermission(unblockedNetConfig, otherNetFile),
        } as AnyToolInvocation,
        ToolNames.READ_FILE,
        { file_path: otherNetFile },
      );
      expect(outsideAskFlow.finalPermission).toBe('ask');
      expect(outsideAskFlow.requiresUserInteraction).toBe(true);
      expect(isPathWithinWorkspace).not.toHaveBeenCalled();
    },
  );

  it('distinguishes UNC and Win32 device namespaces from local drive-letter extended paths', () => {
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
    if (process.platform === 'darwin') {
      expect(isNetworkReadPath('/NET/fileserver/share/report.txt')).toBe(true);
    }
  });

  it.skipIf(skipOnWindows)(
    'preserves trailing segments through network-workspace symlinks and stops escapes to local files or other shares',
    () => {
      const netWorkspace = '/net/fileserver/share/repo';
      const subLink = `${netWorkspace}/sub-link`;
      const evilLocalLink = `${netWorkspace}/sub/evil-local`;
      const evilRemoteLink = `${netWorkspace}/sub/evil-remote`;
      const dotDotAnchor = `${netWorkspace}/a`;
      const dotDotEscape = `${netWorkspace}/sub-to-secrets`;
      const relativeHostProbe = `${netWorkspace}/probe-evil-host`;
      const symlinkTargets = new Map<string, string>([
        [subLink, `${netWorkspace}/sub`],
        [evilLocalLink, layout.secretFile],
        [evilRemoteLink, '/net/evil-host/share/secret.txt'],
        [dotDotEscape, path.join(layout.secretsDir, 'nested')],
        [dotDotAnchor, 'sub-to-secrets/..'],
        [
          relativeHostProbe,
          '../../../evil-host/share/../../fileserver/share/repo/README.md',
        ],
      ]);

      const realLstatSync = fs.lstatSync;
      const realReadlinkSync = fs.readlinkSync;
      const realExistsSync = fs.existsSync;
      const probedEvilHost: string[] = [];
      vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike) => {
        const s = String(p);
        if (s.startsWith('/net/evil-host')) {
          probedEvilHost.push(s);
        }
        if (symlinkTargets.has(s)) {
          return { isSymbolicLink: () => true } as fs.Stats;
        }
        if (s === '/net' || s.startsWith('/net/fileserver')) {
          return { isSymbolicLink: () => false } as fs.Stats;
        }
        return realLstatSync(p);
      }) as typeof fs.lstatSync);
      vi.spyOn(fs, 'readlinkSync').mockImplementation(((p: fs.PathLike) => {
        const target = symlinkTargets.get(String(p));
        if (target !== undefined) return target;
        return realReadlinkSync(p);
      }) as typeof fs.readlinkSync);
      vi.spyOn(fs, 'existsSync').mockImplementation(((p: fs.PathLike) => {
        const s = String(p);
        if (s.startsWith('/net/evil-host')) {
          probedEvilHost.push(s);
          return false;
        }
        if (s.startsWith('/net/fileserver')) {
          return true;
        }
        return realExistsSync(p);
      }) as typeof fs.existsSync);

      const isPathWithinWorkspace = vi.fn(
        (p: string) => p === netWorkspace || p.startsWith(`${netWorkspace}/`),
      );
      const netConfig = Object.assign(makeConfig(), {
        getWorkspaceContext: () => ({
          getDirectories: () => [netWorkspace],
          isPathWithinWorkspace,
        }),
        getTargetDir: () => netWorkspace,
        getProjectRoot: () => netWorkspace,
      }) as unknown as Config;

      // Chained symlink sub-link -> repo/sub followed by sub/evil-local -> secretFile
      // must NOT drop the trailing segment and grant allow.
      expect(
        getFileReadDefaultPermission(netConfig, `${subLink}/evil-local`),
      ).toBe('ask');
      expect(
        isNetworkReadOutsideWorkspace(netConfig, `${subLink}/evil-local`),
      ).toBe(true);

      // Symlink `a -> sub-to-secrets/..` where `sub-to-secrets -> secretsDir/nested`
      // must expand `sub-to-secrets` BEFORE applying `..` (kernel namei order).
      expect(
        getFileReadDefaultPermission(netConfig, `${dotDotAnchor}/credentials`),
      ).toBe('ask');
      expect(
        isNetworkReadOutsideWorkspace(netConfig, `${dotDotAnchor}/credentials`),
      ).toBe(true);

      // Relative symlink traversing out to `/net/evil-host/share` and back must
      // abort before probing `/net/evil-host`.
      isPathWithinWorkspace.mockClear();
      expect(getFileReadDefaultPermission(netConfig, relativeHostProbe)).toBe(
        'ask',
      );
      expect(isNetworkReadOutsideWorkspace(netConfig, relativeHostProbe)).toBe(
        true,
      );
      expect(probedEvilHost).toEqual([]);
      expect(isPathWithinWorkspace).not.toHaveBeenCalled();

      // Chained symlink sub-link -> repo/sub followed by sub/evil-remote -> /net/evil-host/...
      // must reject before probing /net/evil-host.
      isPathWithinWorkspace.mockClear();
      expect(
        getFileReadDefaultPermission(netConfig, `${subLink}/evil-remote`),
      ).toBe('ask');
      expect(
        isNetworkReadOutsideWorkspace(netConfig, `${subLink}/evil-remote`),
      ).toBe(true);
      expect(probedEvilHost).toEqual([]);
      expect(isPathWithinWorkspace).not.toHaveBeenCalled();

      // Legitimate file reached through sub-link inside the same network workspace stays allowed.
      expect(
        getFileReadDefaultPermission(netConfig, `${subLink}/legit.ts`),
      ).toBe('allow');
      expect(
        isNetworkReadOutsideWorkspace(netConfig, `${subLink}/legit.ts`),
      ).toBe(false);

      // In a local workspace, `probe -> remote/..` where `remote -> /net/evil-host/share/sub`
      // must catch `/net/evil-host` before collapsing `..` or probing it.
      const localRemote = path.join(layout.workspace, 'remote-link');
      const localProbe = path.join(layout.workspace, 'probe-link');
      fs.symlinkSync('/net/evil-host/share/sub', localRemote);
      fs.symlinkSync('remote-link/..', localProbe);
      try {
        expect(isNetworkReadPath(path.join(localProbe, 'secret.txt'))).toBe(
          true,
        );
        expect(probedEvilHost).toEqual([]);
      } finally {
        fs.rmSync(localProbe, { force: true });
        fs.rmSync(localRemote, { force: true });
      }
    },
  );

  it('canonicalizes extended UNC prefixes when matching a UNC workspace and rejects raw-prefix traversal', () => {
    const uncWorkspace = String.raw`\\fileserver\share\repo`;
    const realLstatSync = fs.lstatSync;
    const realExistsSync = fs.existsSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((p: fs.PathLike) => {
      if (String(p).startsWith(String.raw`\\fileserver`)) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return realLstatSync(p);
    }) as typeof fs.lstatSync);
    vi.spyOn(fs, 'existsSync').mockImplementation(((p: fs.PathLike) => {
      if (String(p).startsWith(String.raw`\\fileserver`)) {
        return false;
      }
      return realExistsSync(p);
    }) as typeof fs.existsSync);
    const isPathWithinWorkspace = vi.fn((p: string) =>
      p.toLowerCase().startsWith(`${uncWorkspace.toLowerCase()}\\`),
    );
    const uncConfig = Object.assign(makeConfig(), {
      getWorkspaceContext: () => ({
        getDirectories: () => [uncWorkspace],
        isPathWithinWorkspace,
      }),
      getTargetDir: () => uncWorkspace,
      getProjectRoot: () => uncWorkspace,
    }) as unknown as Config;

    // Extended UNC prefix and `..`-prefixed filenames inside the workspace canonicalize cleanly.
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

    // Raw device prefixes containing `..` fail closed without touching WorkspaceContext.
    isPathWithinWorkspace.mockClear();
    expect(
      getFileReadDefaultPermission(
        uncConfig,
        String.raw`\\?\UNC\fileserver\share\repo\..\other\secret.txt`,
      ),
    ).toBe('ask');
    expect(
      isNetworkReadOutsideWorkspace(
        uncConfig,
        String.raw`\\?\UNC\fileserver\share\repo\..\other\secret.txt`,
      ),
    ).toBe(true);
    expect(isPathWithinWorkspace).not.toHaveBeenCalled();
  });

  it.skipIf(skipOnWindows)(
    'detects resolved POSIX /net spellings as network paths',
    () => {
      expect(isNetworkReadPath('//net/fileserver/share/report.txt')).toBe(true);
      expect(isNetworkReadPath('/tmp/../net/fileserver/share/report.txt')).toBe(
        true,
      );
    },
  );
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
      expect(getSearchDefaultPermission(config, owned)).toBe('allow');
      expect(getSearchDefaultPermission(config, unrelated)).toBe('ask');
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
