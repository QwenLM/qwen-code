/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Config } from './config.js';
import { Storage } from './storage.js';

describe('Config.relocateWorkingDirectory workflow migration', () => {
  let root: string;
  let sourceDir: string;
  let targetDir: string;
  let runtimeBaseDir: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'qwen-relocate-wf-'));
    sourceDir = realpathSync(
      mkdirSync(path.join(root, 'workspace-a'), { recursive: true })!,
    );
    targetDir = realpathSync(
      mkdirSync(path.join(root, 'workspace-b'), { recursive: true })!,
    );
    runtimeBaseDir = path.join(root, '.qwen');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('migrates settled session-owned workflow artifacts on directory relocation while skipping active runs', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440010';
    const config = Storage.runWithResolvedRuntimeBaseDir(
      runtimeBaseDir,
      () =>
        new Config({
          sessionId,
          targetDir: sourceDir,
          cwd: sourceDir,
          debugMode: false,
          model: 'test-model',
          chatRecording: false,
          bareMode: true,
        }),
    );

    const oldStorage = config.storage;
    const settledRunId = 'wf_aaaaaaaaaaaaaaaa';
    const activeRunId = 'wf_bbbbbbbbbbbbbbbb';
    const otherRunId = 'wf_cccccccccccccccc';

    const makeSnapshot = (
      runId: string,
      parentSessionId: string,
      scriptPath?: string,
    ) => ({
      runId,
      parentSessionId,
      meta: null,
      status: 'completed',
      script: 'export default async function () {}',
      ...(scriptPath ? { scriptPath } : {}),
      phases: [],
      agentsDispatched: 0,
      agentsCompleted: 0,
      tokensSpent: 0,
      tokenBudgetTotal: null,
      perPhaseTokens: [],
      recentLogs: [],
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_001_000,
    });

    const oldInline = oldStorage.getInlineWorkflowScriptPath(settledRunId);
    mkdirSync(path.dirname(oldInline), { recursive: true });
    writeFileSync(oldInline, 'export default async () => "settled";\n');
    mkdirSync(
      path.dirname(oldStorage.getWorkflowRunJournalPath(settledRunId)),
      {
        recursive: true,
      },
    );
    writeFileSync(
      oldStorage.getWorkflowRunJournalPath(settledRunId),
      '{"event":"done"}\n',
    );
    writeFileSync(
      oldStorage.getWorkflowRunSnapshotPath(settledRunId),
      JSON.stringify(makeSnapshot(settledRunId, sessionId, oldInline)),
    );
    writeFileSync(
      oldStorage.getWorkflowRunSnapshotPath(activeRunId),
      JSON.stringify(makeSnapshot(activeRunId, sessionId)),
    );
    writeFileSync(
      oldStorage.getWorkflowRunSnapshotPath(otherRunId),
      JSON.stringify(makeSnapshot(otherRunId, 'other-session')),
    );

    const activeController = config
      .getWorkflowRunRegistry()
      .reserveStart(activeRunId, () => new AbortController());
    expect(activeController).toBeDefined();

    await config.relocateWorkingDirectory(targetDir, targetDir, {
      skipProcessChdir: true,
    });

    const newStorage = new Storage(targetDir, runtimeBaseDir);
    const movedSnapshot = JSON.parse(
      readFileSync(newStorage.getWorkflowRunSnapshotPath(settledRunId), 'utf8'),
    ) as { parentSessionId?: string; scriptPath?: string };
    expect(movedSnapshot.parentSessionId).toBe(sessionId);
    expect(movedSnapshot.scriptPath).toBe(
      newStorage.getInlineWorkflowScriptPath(settledRunId),
    );
    expect(
      existsSync(newStorage.getInlineWorkflowScriptPath(settledRunId)),
    ).toBe(true);
    expect(existsSync(newStorage.getWorkflowRunJournalPath(settledRunId))).toBe(
      true,
    );
    expect(
      existsSync(oldStorage.getWorkflowRunSnapshotPath(settledRunId)),
    ).toBe(false);

    // Active and other-session runs remain in source storage
    expect(existsSync(oldStorage.getWorkflowRunSnapshotPath(activeRunId))).toBe(
      true,
    );
    expect(existsSync(newStorage.getWorkflowRunSnapshotPath(activeRunId))).toBe(
      false,
    );
    expect(existsSync(oldStorage.getWorkflowRunSnapshotPath(otherRunId))).toBe(
      true,
    );
    expect(existsSync(newStorage.getWorkflowRunSnapshotPath(otherRunId))).toBe(
      false,
    );
  });
});
