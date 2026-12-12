/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GenerateContentResponse } from '@google/genai';
import { ApprovalMode, Config, deriveConfig } from '../config/config.js';
import { CommitAttributionService } from './commitAttribution.js';
import { WriteFileTool } from '../tools/write-file.js';
import { EditTool } from '../tools/edit.js';
import { NotebookEditTool } from '../tools/notebook-edit.js';
import { ShellTool } from '../tools/shell.js';
import type { SessionRestoreProjection } from './session-transcript-reader.js';
import { LlmClient } from '../core/client.js';
import { LlmChat } from '../core/llm-chat.js';
import type { ContentGenerator } from '../core/contentGenerator.js';
import type {
  ChatRecord,
  ChatRecordingService,
} from './chatRecordingService.js';

describe('CommitAttributionService session isolation', () => {
  let tempRoot: string;
  let dirA: string;
  let dirB: string;
  const abortSignal = new AbortController().signal;

  const makeConfig = (
    sessionId: string,
    cwd: string,
    extra: Partial<ConstructorParameters<typeof Config>[0]> = {},
  ) =>
    new Config({
      sessionId,
      cwd,
      targetDir: cwd,
      model: 'test-model',
      approvalMode: ApprovalMode.YOLO,
      debugMode: false,
      chatRecording: false,
      usageStatisticsEnabled: false,
      fileCheckpointingEnabled: false,
      overrideExtensions: [],
      ...extra,
    });

  beforeEach(() => {
    tempRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'commit-attr-isolation-')),
    );
    dirA = path.join(tempRoot, 'session-a');
    dirB = path.join(tempRoot, 'session-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('isolates file edits, snapshots, and prompt counts across concurrent Config instances', async () => {
    const configA = makeConfig('session-a', dirA);
    const configB = makeConfig('session-b', dirB);

    const fileA = path.join(dirA, 'a.txt');
    const nbA = path.join(dirA, 'a.ipynb');
    const fileB = path.join(dirB, 'b.txt');

    await new WriteFileTool(configA)
      .build({ file_path: fileA, content: 'hello from session A\n' })
      .execute(abortSignal);

    configA
      .getFileReadCache()
      .recordRead(fileA, fs.statSync(fileA), { full: true, cacheable: false });
    await new EditTool(configA)
      .build({
        file_path: fileA,
        old_string: 'session A',
        new_string: 'session A edited',
      })
      .execute(abortSignal);

    fs.writeFileSync(
      nbA,
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [
          {
            id: 'c1',
            cell_type: 'code',
            source: ['x = 1'],
            metadata: {},
            outputs: [],
            execution_count: null,
          },
        ],
      }),
    );
    configA
      .getFileReadCache()
      .recordRead(nbA, fs.statSync(nbA), { full: true, cacheable: false });
    await new NotebookEditTool(configA)
      .build({
        notebook_path: nbA,
        cell_id: 'c1',
        new_source: 'x = 2',
      })
      .execute(abortSignal);

    configA.getCommitAttributionService().incrementPromptCount();
    configA.getCommitAttributionService().incrementPromptCount();

    await new WriteFileTool(configB)
      .build({ file_path: fileB, content: 'hello from session B\n' })
      .execute(abortSignal);
    configB.getCommitAttributionService().incrementPromptCount();

    const snapA = configA.getCommitAttributionService().toSnapshot();
    const snapB = configB.getCommitAttributionService().toSnapshot();

    expect(Object.keys(snapA.fileStates).sort()).toEqual([fileA, nbA].sort());
    expect(snapA.promptCount).toBe(2);
    expect(Object.keys(snapB.fileStates)).toEqual([fileB]);
    expect(snapB.promptCount).toBe(1);

    const shellA = new ShellTool(configA);
    const shellB = new ShellTool(configB);
    const invA = shellA.build({
      command: 'gh pr create --title "A" --body "Body"',
      is_background: false,
    });
    const invB = shellB.build({
      command: 'gh pr create --title "B" --body "Body"',
      is_background: false,
    });
    const cmdA = (
      invA as unknown as { addAttributionToPR(cmd: string): string }
    ).addAttributionToPR('gh pr create --title "A" --body "Body"');
    const cmdB = (
      invB as unknown as { addAttributionToPR(cmd: string): string }
    ).addAttributionToPR('gh pr create --title "B" --body "Body"');

    expect(cmdA).toContain('2-shotted');
    expect(cmdB).toContain('1-shotted');
  });

  it('does not let finalizeSessionRestore or startNewSession clobber a sibling session', () => {
    const restoredFile = path.join(dirA, 'restored.ts');
    const siblingFile = path.join(dirB, 'sibling.ts');

    const snapshotA = new CommitAttributionService();
    snapshotA.recordEdit(restoredFile, null, 'restored content');
    snapshotA.incrementPromptCount();
    snapshotA.incrementPromptCount();
    snapshotA.incrementPromptCount();

    const projection: SessionRestoreProjection = {
      sessionId: 'session-a',
      filePath: path.join(dirA, 'session-a.jsonl'),
      startTime: new Date(0).toISOString(),
      lastUpdated: new Date(0).toISOString(),
      runtime: {
        apiHistory: [],
        uiTelemetryEvents: [],
        recording: { lastCompletedUuid: 'u-1', turnParentUuids: [] },
        goalRecords: [],
        initialTurn: 0,
        backgroundNotificationTaskIds: [],
        attributionSnapshot: snapshotA.toSnapshot(),
      },
    };

    const configA = makeConfig('session-a', dirA, {
      sessionRestoreProjection: projection,
    });
    const configB = makeConfig('session-b', dirB);
    configB
      .getCommitAttributionService()
      .recordEdit(siblingFile, null, 'sibling content');
    configB.getCommitAttributionService().incrementPromptCount();

    configA.finalizeSessionRestore();

    expect(configA.getCommitAttributionService().getPromptCount()).toBe(3);
    expect(
      configA.getCommitAttributionService().getFileAttribution(restoredFile),
    ).toBeDefined();
    expect(
      configA.getCommitAttributionService().getFileAttribution(siblingFile),
    ).toBeUndefined();

    expect(configB.getCommitAttributionService().getPromptCount()).toBe(1);
    expect(
      configB.getCommitAttributionService().getFileAttribution(siblingFile),
    ).toBeDefined();
    expect(
      configB.getCommitAttributionService().getFileAttribution(restoredFile),
    ).toBeUndefined();

    configA.startNewSession();

    expect(configA.getCommitAttributionService().getPromptCount()).toBe(0);
    expect(
      configA.getCommitAttributionService().getFileAttribution(restoredFile),
    ).toBeUndefined();
    expect(configB.getCommitAttributionService().getPromptCount()).toBe(1);
    expect(
      configB.getCommitAttributionService().getFileAttribution(siblingFile),
    ).toBeDefined();
  });

  it('shares parent attribution across deriveConfig, tracks startNewSession resets, and supports explicit override', () => {
    const parent = makeConfig('parent-session', dirA);
    const child = deriveConfig(parent, {});
    const subFile = path.join(dirA, 'subagent.ts');

    child.getCommitAttributionService().recordEdit(subFile, null, 'sub edit');
    expect(
      parent.getCommitAttributionService().getFileAttribution(subFile),
    ).toBeDefined();
    expect(child.getCommitAttributionService()).toBe(
      parent.getCommitAttributionService(),
    );

    parent.startNewSession();
    const childAfterReset = deriveConfig(parent, {});
    expect(childAfterReset.getCommitAttributionService()).toBe(
      parent.getCommitAttributionService(),
    );
    expect(
      childAfterReset.getCommitAttributionService().getFileAttribution(subFile),
    ).toBeUndefined();

    const isolatedService = new CommitAttributionService();
    const isolatedChild = deriveConfig(parent, {
      getCommitAttributionService: () => isolatedService,
    });
    const isolatedFile = path.join(dirA, 'isolated.ts');
    isolatedChild
      .getCommitAttributionService()
      .recordEdit(isolatedFile, null, 'isolated');
    expect(
      parent.getCommitAttributionService().getFileAttribution(isolatedFile),
    ).toBeUndefined();
    expect(isolatedService.getFileAttribution(isolatedFile)).toBeDefined();

    const protoOnly = Object.create(Config.prototype) as Config;
    const lazyService = protoOnly.getCommitAttributionService();
    expect(lazyService).toBeInstanceOf(CommitAttributionService);
    expect(protoOnly.getCommitAttributionService()).toBe(lazyService);
  });

  it('isolates git commit attribution notes and post-commit cleanup across concurrent sessions', async () => {
    const initRepo = (dir: string) => {
      execFileSync('git', ['init'], { cwd: dir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: dir,
      });
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir });
      execFileSync('git', ['config', 'core.hooksPath', '/dev/null'], {
        cwd: dir,
      });
      fs.writeFileSync(path.join(dir, 'init.txt'), 'init\n');
      execFileSync('git', ['add', 'init.txt'], { cwd: dir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
    };
    initRepo(dirA);
    initRepo(dirB);

    const configA = makeConfig('git-session-a', dirA);
    const configB = makeConfig('git-session-b', dirB);
    const fileA = path.join(dirA, 'a.txt');
    const fileB = path.join(dirB, 'b.txt');

    await new WriteFileTool(configA)
      .build({ file_path: fileA, content: 'authored in session A\n' })
      .execute(abortSignal);
    configA.getCommitAttributionService().incrementPromptCount();
    configA.getCommitAttributionService().incrementPromptCount();

    await new WriteFileTool(configB)
      .build({ file_path: fileB, content: 'authored in session B\n' })
      .execute(abortSignal);
    configB.getCommitAttributionService().incrementPromptCount();

    const commitRes = await new ShellTool(configA)
      .build({
        command: 'git add a.txt && git commit -m "add a"',
        is_background: false,
      })
      .execute(abortSignal);
    expect(commitRes.error).toBeUndefined();

    const noteRaw = execFileSync(
      'git',
      ['notes', '--ref=refs/notes/ai-attribution', 'show', 'HEAD'],
      { cwd: dirA, encoding: 'utf8' },
    );
    const note = JSON.parse(noteRaw) as {
      files?: Record<string, unknown>;
    };
    expect(Object.keys(note.files ?? {})).toEqual(['a.txt']);
    expect(noteRaw).not.toContain('b.txt');

    expect(
      configA.getCommitAttributionService().getFileAttribution(fileA),
    ).toBeUndefined();
    expect(
      configA.getCommitAttributionService().getPromptsSinceLastCommit(),
    ).toBe(0);
    expect(
      configB.getCommitAttributionService().getFileAttribution(fileB),
    ).toBeDefined();
    expect(
      configB.getCommitAttributionService().getPromptsSinceLastCommit(),
    ).toBe(1);
  });

  it('isolates LlmClient resume restore and per-turn attribution snapshots across concurrent clients', async () => {
    const resumedFileA = path.join(dirA, 'resumed-a.ts');
    const fileB = path.join(dirB, 'live-b.ts');
    const seedA = new CommitAttributionService();
    seedA.recordEdit(resumedFileA, null, 'from resumed A');
    seedA.incrementPromptCount();
    seedA.incrementPromptCount();

    const configA = makeConfig('client-a', dirA);
    const configB = makeConfig('client-b', dirB);
    configB.getCommitAttributionService().recordEdit(fileB, null, 'from B');

    const snapshotsA: unknown[] = [];
    const snapshotsB: unknown[] = [];
    vi.spyOn(configA, 'getChatRecordingService').mockReturnValue({
      recordUserMessage: vi.fn(),
      recordAttributionSnapshot: (snap: unknown) => snapshotsA.push(snap),
    } as unknown as ChatRecordingService);
    vi.spyOn(configB, 'getChatRecordingService').mockReturnValue({
      recordUserMessage: vi.fn(),
      recordAttributionSnapshot: (snap: unknown) => snapshotsB.push(snap),
    } as unknown as ChatRecordingService);

    const makeFakeGenerator = (reply: string) =>
      ({
        generateContentStream: vi.fn(async () => {
          async function* stream(): AsyncGenerator<GenerateContentResponse> {
            yield {
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: reply }] },
                  finishReason: 'STOP',
                },
              ],
            } as unknown as GenerateContentResponse;
          }
          return stream();
        }),
        generateContent: vi.fn(),
        countTokens: vi.fn(async () => ({ totalTokens: 0 })),
        embedContent: vi.fn(),
      }) as unknown as ContentGenerator;

    vi.spyOn(configA, 'getContentGenerator').mockReturnValue(
      makeFakeGenerator('ok-a'),
    );
    vi.spyOn(configB, 'getContentGenerator').mockReturnValue(
      makeFakeGenerator('ok-b'),
    );

    const clientA = new LlmClient(configA);
    const clientB = new LlmClient(configB);
    clientA['chat'] = new LlmChat(configA);
    clientB['chat'] = new LlmChat(configB);

    const resumedConversation = {
      sessionId: 'client-a',
      projectHash: 'hash',
      startTime: new Date(0).toISOString(),
      lastUpdated: new Date(0).toISOString(),
      messages: [
        {
          uuid: 'snap-1',
          parentUuid: null,
          sessionId: 'client-a',
          timestamp: new Date(0).toISOString(),
          type: 'system',
          subtype: 'attribution_snapshot',
          cwd: dirA,
          version: '0.0.0',
          systemPayload: { snapshot: seedA.toSnapshot() },
        } as unknown as ChatRecord,
      ],
    };

    (
      clientA as unknown as {
        restoreAttributionFromSession(conv: typeof resumedConversation): void;
      }
    ).restoreAttributionFromSession(resumedConversation);

    const drain = async (client: LlmClient, promptId: string) => {
      const stream = client.sendMessageStream(
        [{ text: 'hello' }],
        abortSignal,
        promptId,
      );
      while (!(await stream.next()).done) {
        // drain
      }
    };

    await Promise.all([drain(clientA, 'p-a-1'), drain(clientB, 'p-b-1')]);

    const lastA = snapshotsA.at(-1) as {
      promptCount: number;
      fileStates: Record<string, unknown>;
    };
    const lastB = snapshotsB.at(-1) as {
      promptCount: number;
      fileStates: Record<string, unknown>;
    };

    expect(lastA.promptCount).toBe(3);
    expect(Object.keys(lastA.fileStates)).toEqual([resumedFileA]);
    expect(lastB.promptCount).toBe(1);
    expect(Object.keys(lastB.fileStates)).toEqual([fileB]);
  });

  it('tolerates partial Config mocks that omit getCommitAttributionService', async () => {
    const config = makeConfig('partial-mock', dirA);
    const partialConfig = Object.create(config) as Config;
    Object.defineProperty(partialConfig, 'getCommitAttributionService', {
      value: undefined,
      configurable: true,
    });
    const recordAttributionSnapshot = vi.fn();
    vi.spyOn(partialConfig, 'getChatRecordingService').mockReturnValue({
      recordUserMessage: vi.fn(),
      recordAttributionSnapshot,
    } as unknown as ChatRecordingService);
    const fakeGenerator = {
      generateContentStream: vi.fn(async () => {
        async function* stream(): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: { role: 'model', parts: [{ text: 'ok' }] },
                finishReason: 'STOP',
              },
            ],
          } as unknown as GenerateContentResponse;
        }
        return stream();
      }),
      generateContent: vi.fn(),
      countTokens: vi.fn(async () => ({ totalTokens: 0 })),
      embedContent: vi.fn(),
    } as unknown as ContentGenerator;
    vi.spyOn(partialConfig, 'getContentGenerator').mockReturnValue(
      fakeGenerator,
    );

    const filePath = path.join(dirA, 'partial.txt');
    const writeRes = await new WriteFileTool(partialConfig)
      .build({ file_path: filePath, content: 'hello\n' })
      .execute(abortSignal);
    expect(writeRes.error).toBeUndefined();

    const client = new LlmClient(partialConfig);
    client['chat'] = new LlmChat(partialConfig);
    const stream = client.sendMessageStream(
      [{ text: 'hi' }],
      abortSignal,
      'p-partial',
    );
    while (!(await stream.next()).done) {
      // drain
    }
    expect(recordAttributionSnapshot).not.toHaveBeenCalled();
  });
});
