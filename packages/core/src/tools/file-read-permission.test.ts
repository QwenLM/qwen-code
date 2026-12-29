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
  getFileReadDefaultPermission,
  isNetworkReadPath,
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
    getApprovalMode: () => ApprovalMode.AUTO,
    getFileService: () => new FileDiscoveryService(layout.workspace),
    getFileExclusions: () => ({ getGlobExcludes: () => [] }),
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

  it('keeps the whole Qwen directory out of search and listing grants', async () => {
    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(layout.memoryBaseDir);
    const config = makeConfig();
    for (const tool of [
      new GrepTool(config),
      new RipGrepTool(config),
      new GlobTool(config),
      new LSTool(config),
    ]) {
      const inspect = (root: string) => {
        const params = { path: root, pattern: 'report' };
        return checkAuto(config, tool.build(params), tool.name, params);
      };
      expect(await inspect(layout.memoryBaseDir)).toEqual({
        via: 'fallback',
        reason: 'external_read',
      });
      if (!(tool instanceof RipGrepTool)) {
        expect(await inspect(getUserAutoMemoryRoot())).toBe('allow');
      }
      if (tool instanceof LSTool) {
        expect(await inspect(layout.userSkillsDir)).toBe('allow');
      }
    }
  });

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
    for (const root of [layout.workspace, layout.userSkillsDir]) {
      expect((await check(ToolNames.LS, { path: root })).finalPermission).toBe(
        'allow',
      );
    }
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
