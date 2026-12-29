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
  mockLlmClient,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session AUTO external and managed-root reads', () => {
  setupSessionTests();

  let tmpBase: string;
  let workspaceDir: string;
  let siblingDir: string;
  let qwenHome: string;
  let runtimeDir: string;
  let extDir: string;
  let extSkillDir: string;
  let skillsDir: string;
  let userSkillDir: string;
  let projectTempDir: string;
  let toolResultsDir: string;
  let siblingReport: string;
  let settingsFile: string;
  let envFile: string;
  let secretsFile: string;
  let skillFile: string;

  function configureSession(options?: {
    ask?: string[];
    deny?: string[];
    blockReadsOutsideWorkingDirectories?: boolean;
  }) {
    const workspaceContext = new WorkspaceContext(workspaceDir);
    const fileService = new FileDiscoveryService(workspaceDir);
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
      getProjectRoot: () => workspaceDir,
      getCwd: () => workspaceDir,
    });
    pm.initialize();

    const storage = {
      getProjectTempDir: () => projectTempDir,
      getProjectDir: () => path.join(runtimeDir, 'projects', 'p1'),
      getWorkflowRunsDir: () =>
        path.join(runtimeDir, 'projects', 'p1', 'workflows'),
      getUserSkillsDirs: () => [skillsDir],
    };

    Object.assign(mockConfig, {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.AUTO),
      getSessionApprovalMode: vi.fn().mockReturnValue(ApprovalMode.AUTO),
      getApprovalModeRevision: vi.fn().mockReturnValue(0),
      getTargetDir: vi.fn().mockReturnValue(workspaceDir),
      getProjectRoot: vi.fn().mockReturnValue(workspaceDir),
      getCwd: vi.fn().mockReturnValue(workspaceDir),
      getWorkspaceContext: vi.fn().mockReturnValue(workspaceContext),
      getFileService: vi.fn().mockReturnValue(fileService),
      getFileSystemService: vi.fn().mockReturnValue(fileSystemService),
      getFileReadCache: vi.fn().mockReturnValue(fileReadCache),
      getFileReadCacheDisabled: vi.fn().mockReturnValue(false),
      getFileFilteringOptions: vi.fn().mockReturnValue({
        respectGitIgnore: false,
        respectQwenIgnore: false,
      }),
      getFileExclusions: vi.fn().mockReturnValue({ getGlobExcludes: () => [] }),
      getPlansDir: vi.fn().mockReturnValue(path.join(qwenHome, 'plans')),
      getTruncateToolOutputThreshold: vi.fn().mockReturnValue(100_000),
      getTruncateToolOutputLines: vi.fn().mockReturnValue(1000),
      getUseRipgrep: vi.fn().mockReturnValue(false),
      getUseBuiltinRipgrep: vi.fn().mockReturnValue(false),
      getEffectiveInputModalities: vi.fn().mockReturnValue({}),
      getPermissionManager: vi.fn().mockReturnValue(pm),
      getDisableAllHooks: vi.fn().mockReturnValue(true),
      getMessageBus: vi.fn().mockReturnValue(undefined),
      getAutoModeSettings: vi.fn().mockReturnValue({}),
      getAutoModeDenialState: vi.fn(() => denialState),
      setAutoModeDenialState: vi.fn((next: AutoModeDenialState) => {
        denialState = next;
      }),
      getLlmClient: vi.fn().mockReturnValue(mockLlmClient),
      getBaseLlmClient: vi.fn().mockReturnValue({
        generateJson: vi.fn(),
      }),
      requireExternalReadApprovalInAuto: false,
      blockReadsOutsideWorkingDirectories:
        options?.blockReadsOutsideWorkingDirectories ?? false,
      storage,
    });

    (
      mockLlmClient as unknown as { getHistoryTail: ReturnType<typeof vi.fn> }
    ).getHistoryTail = vi.fn().mockReturnValue([]);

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
  }

  async function runToolCalls(
    calls: Array<{ id: string; name: string; args: Record<string, unknown> }>,
  ) {
    mockChat.sendMessageStream = vi
      .fn()
      .mockResolvedValueOnce(
        createStreamWithChunks([
          {
            type: StreamEventType.CHUNK,
            value: { functionCalls: calls },
          },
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

  beforeEach(() => {
    tmpBase = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-acp-auto-reads-')),
    );
    workspaceDir = path.join(tmpBase, 'workspace');
    siblingDir = path.join(tmpBase, 'sibling');
    qwenHome = path.join(tmpBase, 'qwen-home');
    // Default CLI layout places runtime data (tmp/, projects/) under QWEN_HOME,
    // which collides with isProtectedExternalRead unless L3 allows managed roots.
    runtimeDir = qwenHome;
    extDir = path.join(qwenHome, 'extensions');
    extSkillDir = path.join(extDir, 'ext-a', 'skills', 'guide');
    skillsDir = path.join(qwenHome, 'skills');
    userSkillDir = path.join(skillsDir, 'custom-skill');
    projectTempDir = path.join(runtimeDir, 'tmp', 'proj-hash');
    toolResultsDir = path.join(projectTempDir, 'tool-results');

    for (const dir of [
      workspaceDir,
      siblingDir,
      extSkillDir,
      userSkillDir,
      toolResultsDir,
      path.join(qwenHome, 'plans'),
      path.join(qwenHome, 'workflows'),
      path.join(runtimeDir, 'projects', 'p1', 'subagents'),
      path.join(runtimeDir, 'projects', 'p1', 'workflows'),
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    siblingReport = path.join(siblingDir, 'report.txt');
    settingsFile = path.join(qwenHome, 'settings.json');
    envFile = path.join(qwenHome, '.env');
    secretsFile = path.join(qwenHome, 'extension-secrets-v1.json');
    skillFile = path.join(userSkillDir, 'SKILL.md');

    fs.writeFileSync(siblingReport, 'SIBLING-REPORT-OK\n', 'utf8');
    fs.writeFileSync(
      path.join(extSkillDir, 'ref.md'),
      'EXT-REF-ALPHA SECRET-EXT-BODY-111\nEXT-REF-BETA SECRET-EXT-BODY-222\n',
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
    fs.writeFileSync(envFile, 'TOKEN=ENV-SECRET-888\n', 'utf8');
    fs.writeFileSync(secretsFile, '{"secret":"EXT-SECRET-777"}\n', 'utf8');

    vi.spyOn(Storage, 'getGlobalQwenDir').mockReturnValue(qwenHome);
    vi.spyOn(Storage, 'getGlobalTempDir').mockReturnValue(
      path.join(runtimeDir, 'tmp'),
    );
    vi.spyOn(Storage, 'getUserExtensionsDir').mockReturnValue(extDir);
    vi.spyOn(Storage, 'getUserWorkflowsDir').mockReturnValue(
      path.join(qwenHome, 'workflows'),
    );
    vi.stubEnv('QWEN_CODE_MEMORY_BASE_DIR', runtimeDir);
  });

  afterEach(() => {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  it('runs repeated extension, skill, temp, and sibling reads/searches in AUTO with zero permission prompts', async () => {
    configureSession();
    const generateJson = mockConfig.getBaseLlmClient().generateJson;

    const updates = await runToolCalls([
      {
        id: 'ext-grep-1',
        name: ToolNames.GREP,
        args: { path: extSkillDir, pattern: 'EXT-REF-ALPHA' },
      },
      {
        id: 'ext-grep-2',
        name: ToolNames.GREP,
        args: { path: extSkillDir, pattern: 'EXT-REF-BETA' },
      },
      {
        id: 'skill-grep',
        name: ToolNames.GREP,
        args: { path: userSkillDir, pattern: 'SKILL-DOC-MARKER' },
      },
      {
        id: 'ext-glob',
        name: ToolNames.GLOB,
        args: { path: extDir, pattern: '**/*.md' },
      },
      {
        id: 'temp-grep',
        name: ToolNames.GREP,
        args: { path: toolResultsDir, pattern: 'PERSISTED-OUTPUT-OK' },
      },
      {
        id: 'ext-ls',
        name: ToolNames.LS,
        args: { path: extSkillDir },
      },
      {
        id: 'sibling-read',
        name: ToolNames.READ_FILE,
        args: { file_path: siblingReport },
      },
    ]);

    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(generateJson).not.toHaveBeenCalled();

    const completedIds = updates
      .filter(
        (u) =>
          u.sessionUpdate === 'tool_call_update' && u.status === 'completed',
      )
      .map((u) => (u as { toolCallId: string }).toolCallId);
    expect(completedIds).toEqual(
      expect.arrayContaining([
        'ext-grep-1',
        'ext-grep-2',
        'skill-grep',
        'ext-glob',
        'temp-grep',
        'ext-ls',
        'sibling-read',
      ]),
    );
    const serialized = JSON.stringify(updates);
    expect(serialized).toContain('SECRET-EXT-BODY-111');
    expect(serialized).toContain('SECRET-EXT-BODY-222');
    expect(serialized).toContain('SKILL-DOC-MARKER');
    expect(serialized).toContain('PERSISTED-OUTPUT-OK');
    expect(serialized).toContain('SIBLING-REPORT-OK');
    expect(serialized).toContain('ref.md');
  });

  it('still prompts and refuses sensitive QWEN_HOME reads, broad QWEN_HOME searches, escaping globs, and skill edits on host rejection', async () => {
    configureSession();
    vi.mocked(mockClient.requestPermission).mockResolvedValue({
      outcome: { outcome: 'cancelled' },
    });

    // Pre-read the skill file so the edit call reaches the permission gate.
    const preReadUpdates = await runToolCalls([
      {
        id: 'read-skill-before-edit',
        name: ToolNames.READ_FILE,
        args: { file_path: skillFile },
      },
    ]);
    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(
      preReadUpdates.some(
        (u) =>
          u.sessionUpdate === 'tool_call_update' &&
          (u as { toolCallId: string }).toolCallId ===
            'read-skill-before-edit' &&
          (u as { status?: string }).status === 'completed',
      ),
    ).toBe(true);

    const protectedCalls = [
      {
        id: 'read-settings',
        name: ToolNames.READ_FILE,
        args: { file_path: settingsFile },
      },
      {
        id: 'read-env',
        name: ToolNames.READ_FILE,
        args: { file_path: envFile },
      },
      {
        id: 'read-secrets',
        name: ToolNames.READ_FILE,
        args: { file_path: secretsFile },
      },
      {
        id: 'grep-qwen-root',
        name: ToolNames.GREP,
        args: { path: qwenHome, pattern: 'apiKey' },
      },
      {
        id: 'grep-global-temp',
        name: ToolNames.GREP,
        args: { path: path.join(qwenHome, 'tmp'), pattern: 'PERSISTED' },
      },
      {
        id: 'grep-plans-dir',
        name: ToolNames.GREP,
        args: { path: path.join(qwenHome, 'plans'), pattern: 'plan' },
      },
      {
        id: 'glob-escaping-ext',
        name: ToolNames.GLOB,
        args: { path: extDir, pattern: '../settings.json' },
      },
      {
        id: 'edit-skill',
        name: ToolNames.EDIT,
        args: {
          file_path: skillFile,
          old_string: 'SKILL-DOC-MARKER',
          new_string: 'MODIFIED',
        },
      },
    ];

    for (const call of protectedCalls) {
      vi.mocked(mockClient.requestPermission).mockClear();
      vi.mocked(mockClient.sessionUpdate).mockClear();
      const updates = await runToolCalls([call]);
      expect(mockClient.requestPermission).toHaveBeenCalledTimes(1);
      const serialized = JSON.stringify(updates);
      expect(serialized).not.toContain('SETTINGS-SECRET-999');
      expect(serialized).not.toContain('ENV-SECRET-888');
      expect(serialized).not.toContain('EXT-SECRET-777');
    }
    expect(fs.readFileSync(skillFile, 'utf8')).toBe('SKILL-DOC-MARKER\n');
  });

  it('still honors explicit deny and ask rules on managed extension reads and searches in AUTO', async () => {
    const extRule = `Read(//${extDir.replace(/\\/g, '/').replace(/^\/+/, '')}/**)`;
    configureSession({ deny: [extRule] });

    const deniedUpdates = await runToolCalls([
      {
        id: 'denied-ext-grep',
        name: ToolNames.GREP,
        args: { path: extSkillDir, pattern: 'EXT-REF-ALPHA' },
      },
      {
        id: 'denied-ext-glob',
        name: ToolNames.GLOB,
        args: { path: extSkillDir, pattern: '*.md' },
      },
    ]);

    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    const deniedSerialized = JSON.stringify(deniedUpdates);
    expect(deniedSerialized).not.toContain('SECRET-EXT-BODY-111');
    const failedIds = deniedUpdates
      .filter(
        (u) => u.sessionUpdate === 'tool_call_update' && u.status === 'failed',
      )
      .map((u) => (u as { toolCallId: string }).toolCallId);
    expect(failedIds).toEqual(
      expect.arrayContaining(['denied-ext-grep', 'denied-ext-glob']),
    );

    vi.mocked(mockClient.sessionUpdate).mockClear();
    vi.mocked(mockClient.requestPermission)
      .mockReset()
      .mockResolvedValue({ outcome: { outcome: 'cancelled' } });
    configureSession({ ask: [extRule] });

    const askUpdates = await runToolCalls([
      {
        id: 'asked-ext-grep',
        name: ToolNames.GREP,
        args: { path: extSkillDir, pattern: 'EXT-REF-ALPHA' },
      },
    ]);

    expect(mockClient.requestPermission).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(askUpdates)).not.toContain('SECRET-EXT-BODY-111');
  });

  it('allows managed roots while denying sibling reads when blockReadsOutsideWorkingDirectories is enabled', async () => {
    configureSession({ blockReadsOutsideWorkingDirectories: true });

    const updates = await runToolCalls([
      {
        id: 'allowed-ext-grep',
        name: ToolNames.GREP,
        args: { path: extSkillDir, pattern: 'EXT-REF-ALPHA' },
      },
      {
        id: 'blocked-sibling-read',
        name: ToolNames.READ_FILE,
        args: { file_path: siblingReport },
      },
    ]);

    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    const statusById = new Map(
      updates
        .filter((u) => u.sessionUpdate === 'tool_call_update')
        .map((u) => [
          (u as { toolCallId: string }).toolCallId,
          (u as { status: string }).status,
        ]),
    );
    expect(statusById.get('allowed-ext-grep')).toBe('completed');
    expect(statusById.get('blocked-sibling-read')).toBe('failed');
    expect(JSON.stringify(updates)).not.toContain('SIBLING-REPORT-OK');
  });

  it.skipIf(process.platform === 'win32')(
    'prompts and refuses a symlink inside extensions pointing to QWEN_HOME settings.json',
    async () => {
      const linkToSettings = path.join(extSkillDir, 'settings-link');
      fs.symlinkSync(settingsFile, linkToSettings);
      configureSession();
      vi.mocked(mockClient.requestPermission).mockResolvedValue({
        outcome: { outcome: 'cancelled' },
      });

      for (const call of [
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
      ]) {
        vi.mocked(mockClient.requestPermission).mockClear();
        vi.mocked(mockClient.sessionUpdate).mockClear();
        const updates = await runToolCalls([call]);
        expect(mockClient.requestPermission).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(updates)).not.toContain('SETTINGS-SECRET-999');
      }
    },
  );
});
