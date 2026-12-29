/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AnyDeclarativeTool,
  AutoModeDenialState,
} from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  FileDiscoveryService,
  FileReadCache,
  PermissionManager,
  StandardFileSystemService,
  Storage,
  StreamEventType,
  ToolNames,
  WorkspaceContext,
} from '@qwen-code/qwen-code-core';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import { GlobTool } from '@qwen-code/qwen-code-core/tools/glob.js';
import { GrepTool } from '@qwen-code/qwen-code-core/tools/grep.js';
import { LSTool } from '@qwen-code/qwen-code-core/tools/ls.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import {
  createEmptyStream,
  createStreamWithChunks,
  mockChat,
  mockClient,
  mockConfig,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session AUTO external and managed-root reads', () => {
  setupSessionTests();

  let fx: {
    tmpBase: string;
    workspaceDir: string;
    qwenHome: string;
    extDir: string;
    extSkillDir: string;
    userSkillDir: string;
    toolResultsDir: string;
    siblingReport: string;
    settingsFile: string;
    skillFile: string;
    extReportFile: string;
    storage: Storage;
  };

  function configureSession(options?: {
    ask?: string[];
    deny?: string[];
    blockReadsOutsideWorkingDirectories?: boolean;
    requireExternalReadApprovalInAuto?: boolean;
  }) {
    const workspaceContext = new WorkspaceContext(fx.workspaceDir);
    const fileService = new FileDiscoveryService(fx.workspaceDir);
    const fileSystemService = new StandardFileSystemService();
    const fileReadCache = new FileReadCache();
    let denialState: AutoModeDenialState = {
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    };
    const pm = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => options?.ask ?? [],
      getPermissionsDeny: () => options?.deny ?? [],
      getProjectRoot: () => fx.workspaceDir,
      getCwd: () => fx.workspaceDir,
    });
    pm.initialize();
    const generateJson = vi.fn();

    Object.assign(mockConfig, {
      getApprovalMode: () => ApprovalMode.AUTO,
      getSessionApprovalMode: () => ApprovalMode.AUTO,
      getTargetDir: () => fx.workspaceDir,
      getProjectRoot: () => fx.workspaceDir,
      getCwd: () => fx.workspaceDir,
      getWorkspaceContext: () => workspaceContext,
      getFileService: () => fileService,
      getFileSystemService: () => fileSystemService,
      getFileReadCache: () => fileReadCache,
      getFileReadCacheDisabled: () => false,
      getFileFilteringOptions: () => ({
        respectGitIgnore: false,
        respectQwenIgnore: false,
      }),
      getFileExclusions: () => ({ getGlobExcludes: () => [] }),
      getPlansDir: () => path.join(fx.qwenHome, 'plans'),
      getTruncateToolOutputLines: () => 1000,
      getUseRipgrep: () => false,
      getUseBuiltinRipgrep: () => false,
      getEffectiveInputModalities: () => ({}),
      getPermissionManager: () => pm,
      getAutoModeSettings: () => ({}),
      getAutoModeDenialState: () => denialState,
      setAutoModeDenialState: (next: AutoModeDenialState) => {
        denialState = next;
      },
      getBaseLlmClient: () => ({ generateJson }),
      requireExternalReadApprovalInAuto:
        options?.requireExternalReadApprovalInAuto ?? false,
      blockReadsOutsideWorkingDirectories:
        options?.blockReadsOutsideWorkingDirectories ?? false,
      storage: fx.storage,
    });

    const tools = new Map<string, AnyDeclarativeTool>([
      [ToolNames.READ_FILE, new ReadFileTool(mockConfig)],
      [ToolNames.GREP, new GrepTool(mockConfig)],
      [ToolNames.GLOB, new GlobTool(mockConfig)],
      [ToolNames.LS, new LSTool(mockConfig)],
      [ToolNames.EDIT, new EditTool(mockConfig)],
    ]);
    mockToolRegistry.getTool.mockImplementation((name: string) =>
      tools.get(name),
    );
    return { generateJson };
  }

  async function runToolCalls(
    calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  ) {
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          { type: StreamEventType.CHUNK, value: { functionCalls: calls } },
        ]),
      )
      .mockResolvedValueOnce(createEmptyStream());

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'inspect skill docs and files' }],
    });
    return vi
      .mocked(mockClient.sessionUpdate)
      .mock.calls.map(([params]) => params.update);
  }

  function toolStatuses(updates: Awaited<ReturnType<typeof runToolCalls>>) {
    return Object.fromEntries(
      updates
        .filter(
          (u): u is Extract<typeof u, { sessionUpdate: 'tool_call_update' }> =>
            u.sessionUpdate === 'tool_call_update',
        )
        .map((u) => [u.toolCallId, u.status]),
    );
  }

  function extractGlobPaths(updates: Awaited<ReturnType<typeof runToolCalls>>) {
    const raw = JSON.stringify(updates);
    return [...raw.matchAll(/[^\s"\\]+\.md/g)].map((m) => m[0]).sort();
  }

  beforeEach(() => {
    const tmpBase = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-acp-auto-reads-')),
    );
    const workspaceDir = path.join(tmpBase, 'workspace');
    const siblingDir = path.join(tmpBase, 'sibling');
    const qwenHome = path.join(tmpBase, 'qwen-home');
    vi.stubEnv('QWEN_HOME', qwenHome);
    vi.stubEnv('QWEN_RUNTIME_DIR', qwenHome);
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', qwenHome);
    const storage = new Storage(workspaceDir, qwenHome);
    const extDir = Storage.getUserExtensionsDir();
    const extSkillDir = path.join(extDir, 'example', 'skills', 'report');
    const userSkillDir = path.join(storage.getUserSkillsDirs()[0]!, 'first');
    const toolResultsDir = path.join(
      storage.getProjectTempDir(),
      'tool-results',
    );
    for (const dir of [
      workspaceDir,
      siblingDir,
      extSkillDir,
      userSkillDir,
      toolResultsDir,
      path.join(qwenHome, 'plans'),
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const siblingReport = path.join(siblingDir, 'report.txt');
    const settingsFile = path.join(qwenHome, 'settings.json');
    const skillFile = path.join(userSkillDir, 'SKILL.md');
    const extReportFile = path.join(extSkillDir, 'ref.md');
    fs.writeFileSync(siblingReport, 'SIBLING-REPORT-OK\n', 'utf8');
    fs.writeFileSync(
      extReportFile,
      'EXT-REF-ALPHA SECRET-EXT-BODY-111\n',
      'utf8',
    );
    fs.writeFileSync(skillFile, 'SKILL-DOC-MARKER\n', 'utf8');
    fs.writeFileSync(
      path.join(toolResultsDir, 'call_1.txt'),
      'PERSISTED-OUTPUT-OK\n',
      'utf8',
    );
    fs.writeFileSync(
      settingsFile,
      '{"apiKey":"SETTINGS-SECRET-999"}\n',
      'utf8',
    );
    fx = {
      tmpBase,
      workspaceDir,
      qwenHome,
      extDir,
      extSkillDir,
      userSkillDir,
      toolResultsDir,
      siblingReport,
      settingsFile,
      skillFile,
      extReportFile,
      storage,
    };
  });

  afterEach(() => {
    fs.rmSync(fx.tmpBase, { recursive: true, force: true });
  });

  it('runs extension, skill, temp, and sibling reads/searches in AUTO with zero permission prompts', async () => {
    const { generateJson } = configureSession();
    const updates = await runToolCalls([
      {
        id: 'ext-grep',
        name: ToolNames.GREP,
        args: { path: fx.extSkillDir, pattern: 'EXT-REF-ALPHA' },
      },
      {
        id: 'skill-grep',
        name: ToolNames.GREP,
        args: { path: fx.userSkillDir, pattern: 'SKILL-DOC-MARKER' },
      },
      {
        id: 'ext-glob',
        name: ToolNames.GLOB,
        args: { path: fx.extDir, pattern: '**/*.md' },
      },
      {
        id: 'temp-grep',
        name: ToolNames.GREP,
        args: { path: fx.toolResultsDir, pattern: 'PERSISTED-OUTPUT-OK' },
      },
      { id: 'ext-ls', name: ToolNames.LS, args: { path: fx.extSkillDir } },
      {
        id: 'sibling-read',
        name: ToolNames.READ_FILE,
        args: { file_path: fx.siblingReport },
      },
    ]);

    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(generateJson).not.toHaveBeenCalled();
    expect(toolStatuses(updates)).toMatchObject({
      'ext-grep': 'completed',
      'skill-grep': 'completed',
      'ext-glob': 'completed',
      'temp-grep': 'completed',
      'ext-ls': 'completed',
      'sibling-read': 'completed',
    });
    const serialized = JSON.stringify(updates);
    for (const marker of [
      'SECRET-EXT-BODY-111',
      'SKILL-DOC-MARKER',
      'PERSISTED-OUTPUT-OK',
      'SIBLING-REPORT-OK',
      'ref.md',
    ]) {
      expect(serialized).toContain(marker);
    }
  });

  it.each([
    { label: 'default Auto', opts: {} },
    {
      label: 'requireExternalReadApprovalInAuto',
      opts: { requireExternalReadApprovalInAuto: true },
    },
    {
      label: 'blockReadsOutsideWorkingDirectories',
      opts: { blockReadsOutsideWorkingDirectories: true },
    },
  ])(
    'matches explicit-path and path-less glob over Skills and Extensions without prompts while containing symlinks ($label)',
    async ({ opts }) => {
      let outsideMd: string | undefined;
      if (process.platform !== 'win32') {
        outsideMd = path.join(fx.qwenHome, 'outside-secret.md');
        fs.writeFileSync(outsideMd, 'OUTSIDE', 'utf8');
        fs.symlinkSync(
          fx.qwenHome,
          path.join(fx.userSkillDir, 'escape-dir'),
          'dir',
        );
        fs.symlinkSync(
          fx.qwenHome,
          path.join(fx.extSkillDir, 'escape-dir'),
          'dir',
        );
      }
      const { generateJson } = configureSession(opts);

      for (const dir of [fx.userSkillDir, fx.extSkillDir]) {
        const pattern = `${dir.replaceAll(path.sep, '/')}/**/*.md`;
        vi.mocked(mockClient.sessionUpdate).mockClear();
        const withPath = await runToolCalls([
          {
            id: 'with-path',
            name: ToolNames.GLOB,
            args: { path: dir, pattern },
          },
        ]);
        vi.mocked(mockClient.sessionUpdate).mockClear();
        const withoutPath = await runToolCalls([
          { id: 'without-path', name: ToolNames.GLOB, args: { pattern } },
        ]);

        expect(mockClient.requestPermission).not.toHaveBeenCalled();
        expect(generateJson).not.toHaveBeenCalled();
        expect(toolStatuses(withPath)['with-path']).toBe('completed');
        expect(toolStatuses(withoutPath)['without-path']).toBe('completed');
        const pathsWith = extractGlobPaths(withPath);
        const pathsWithout = extractGlobPaths(withoutPath);
        expect(pathsWithout).toEqual(pathsWith);
        expect(pathsWithout.length).toBeGreaterThan(0);
        if (outsideMd) {
          expect(
            pathsWithout.some((p) => p.endsWith('outside-secret.md')),
          ).toBe(false);
        }
      }
    },
  );

  it('prompts and refuses sensitive QWEN_HOME reads/symlinks, cross-project searches, escaping globs, and skill edits', async () => {
    configureSession();
    vi.mocked(mockClient.requestPermission).mockResolvedValue({
      outcome: { outcome: 'cancelled' },
    });

    const preRead = await runToolCalls([
      {
        id: 'pre-read-skill',
        name: ToolNames.READ_FILE,
        args: { file_path: fx.skillFile },
      },
    ]);
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(toolStatuses(preRead)['pre-read-skill']).toBe('completed');

    let symlinkCalls: Array<{
      id: string;
      name: string;
      args: Record<string, unknown>;
    }> = [];
    if (process.platform !== 'win32') {
      const linkToSettings = path.join(fx.extSkillDir, 'settings-link');
      fs.symlinkSync(fx.settingsFile, linkToSettings);
      symlinkCalls = [
        {
          id: 'read-symlink-settings',
          name: ToolNames.READ_FILE,
          args: { file_path: linkToSettings },
        },
        {
          id: 'grep-symlink-settings',
          name: ToolNames.GREP,
          args: { path: linkToSettings, pattern: 'apiKey' },
        },
      ];
    }

    for (const call of [
      {
        id: 'read-settings',
        name: ToolNames.READ_FILE,
        args: { file_path: fx.settingsFile },
      },
      {
        id: 'grep-qwen-root',
        name: ToolNames.GREP,
        args: { path: fx.qwenHome, pattern: 'apiKey' },
      },
      {
        id: 'grep-plans-dir',
        name: ToolNames.GREP,
        args: { path: path.join(fx.qwenHome, 'plans'), pattern: 'plan' },
      },
      {
        id: 'glob-escaping-ext',
        name: ToolNames.GLOB,
        args: { path: fx.extDir, pattern: '../settings.json' },
      },
      {
        id: 'edit-skill',
        name: ToolNames.EDIT,
        args: {
          file_path: fx.skillFile,
          old_string: 'SKILL-DOC-MARKER',
          new_string: 'MODIFIED',
        },
      },
      ...symlinkCalls,
    ]) {
      vi.mocked(mockClient.requestPermission).mockClear();
      vi.mocked(mockClient.sessionUpdate).mockClear();
      const updates = await runToolCalls([call]);
      expect(mockClient.requestPermission).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(updates)).not.toContain('SETTINGS-SECRET-999');
    }
    expect(fs.readFileSync(fx.skillFile, 'utf8')).toBe('SKILL-DOC-MARKER\n');
  });

  it('honors explicit deny and ask rules and blockReadsOutsideWorkingDirectories in AUTO', async () => {
    const extRule = `Read(//${fx.extDir.replace(/\\/g, '/').replace(/^\/+/, '')}/**)`;
    const extAbsPattern = `${fx.extSkillDir.replaceAll(path.sep, '/')}/*.md`;
    configureSession({ deny: [extRule] });
    const deniedUpdates = await runToolCalls([
      {
        id: 'denied-ext-grep',
        name: ToolNames.GREP,
        args: { path: fx.extSkillDir, pattern: 'EXT-REF-ALPHA' },
      },
      {
        id: 'denied-ext-glob',
        name: ToolNames.GLOB,
        args: { pattern: extAbsPattern },
      },
    ]);
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(JSON.stringify(deniedUpdates)).not.toContain('SECRET-EXT-BODY-111');
    expect(toolStatuses(deniedUpdates)).toMatchObject({
      'denied-ext-grep': 'failed',
      'denied-ext-glob': 'failed',
    });

    vi.mocked(mockClient.sessionUpdate).mockClear();
    vi.mocked(mockClient.requestPermission)
      .mockReset()
      .mockResolvedValue({ outcome: { outcome: 'cancelled' } });
    configureSession({ ask: [extRule] });
    const askUpdates = await runToolCalls([
      {
        id: 'asked-ext-glob',
        name: ToolNames.GLOB,
        args: { pattern: extAbsPattern },
      },
    ]);
    expect(mockClient.requestPermission).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(askUpdates)).not.toContain('SECRET-EXT-BODY-111');

    vi.mocked(mockClient.requestPermission).mockClear();
    vi.mocked(mockClient.sessionUpdate).mockClear();
    configureSession({ blockReadsOutsideWorkingDirectories: true });
    const blockUpdates = await runToolCalls([
      {
        id: 'allowed-ext-grep',
        name: ToolNames.GREP,
        args: { path: fx.extSkillDir, pattern: 'EXT-REF-ALPHA' },
      },
      {
        id: 'blocked-sibling-read',
        name: ToolNames.READ_FILE,
        args: { file_path: fx.siblingReport },
      },
    ]);
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(toolStatuses(blockUpdates)).toMatchObject({
      'allowed-ext-grep': 'completed',
      'blocked-sibling-read': 'failed',
    });
    expect(JSON.stringify(blockUpdates)).not.toContain('SIBLING-REPORT-OK');
  });
});
