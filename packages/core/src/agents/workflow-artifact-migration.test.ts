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
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../config/storage.js';
import type { WorkflowCheckpoint } from './workflow-checkpoint.js';
import type { WorkflowSnapshot } from './workflow-snapshot.js';
import { migrateSessionWorkflowArtifacts } from './workflow-artifact-migration.js';

const SESSION_A = '550e8400-e29b-41d4-a716-446655440000';
const SESSION_B = '550e8400-e29b-41d4-a716-446655440001';

function makeSnapshot(
  runId: string,
  overrides: Partial<WorkflowSnapshot> = {},
): WorkflowSnapshot {
  return {
    runId,
    meta: null,
    status: 'completed',
    script: 'export default async function () { return "ok"; }',
    phases: [],
    agentsDispatched: 0,
    agentsCompleted: 0,
    tokensSpent: 0,
    tokenBudgetTotal: null,
    perPhaseTokens: [],
    recentLogs: [],
    startTime: 1_700_000_000_000,
    endTime: 1_700_000_001_000,
    ...overrides,
  };
}

function makeCheckpoint(
  runId: string,
  sessionId: string,
  overrides: Partial<WorkflowCheckpoint> = {},
): WorkflowCheckpoint {
  return {
    v: 1,
    runId,
    sessionId,
    pid: 999_999_999,
    hostname: os.hostname(),
    startTime: 1_700_000_000_000,
    script: 'export default async function () {}',
    meta: null,
    description: runId,
    tokenBudgetTotal: null,
    ...overrides,
  };
}

describe('migrateSessionWorkflowArtifacts', () => {
  let root: string;
  let sourceStorage: Storage;
  let targetStorage: Storage;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'qwen-wf-migrate-'));
    const sourceProject = path.join(root, 'project-a');
    const targetProject = path.join(root, 'project-b');
    const runtimeBase = path.join(root, '.qwen');
    mkdirSync(sourceProject, { recursive: true });
    mkdirSync(targetProject, { recursive: true });
    sourceStorage = new Storage(sourceProject, runtimeBase);
    targetStorage = new Storage(targetProject, runtimeBase);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeSnapshotFile(storage: Storage, snapshot: WorkflowSnapshot) {
    const filePath = storage.getWorkflowRunSnapshotPath(snapshot.runId);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
    return filePath;
  }

  function writeJournalFile(storage: Storage, runId: string, content = '{}\n') {
    const filePath = storage.getWorkflowRunJournalPath(runId);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, { mode: 0o600 });
    return filePath;
  }

  function writeInlineScript(storage: Storage, runId: string, script: string) {
    const filePath = storage.getInlineWorkflowScriptPath(runId);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, script, { mode: 0o600 });
    return filePath;
  }

  function writeCheckpointFile(
    storage: Storage,
    checkpoint: WorkflowCheckpoint,
  ) {
    const dir = path.dirname(
      storage.getWorkflowRunJournalPath(checkpoint.runId),
    );
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'checkpoint.json');
    writeFileSync(filePath, JSON.stringify(checkpoint), { mode: 0o600 });
    return filePath;
  }

  it('moves owned settled snapshots, journals, and inline scripts while leaving other/legacy runs intact', async () => {
    const ownedInlineId = 'wf_00000000000000a1';
    const ownedSavedId = 'wf_00000000000000a2';
    const foreignId = 'wf_00000000000000b1';
    const legacyId = 'wf_00000000000000c1';

    const sourceInlinePath = writeInlineScript(
      sourceStorage,
      ownedInlineId,
      'export default async () => 1;\n',
    );
    writeJournalFile(sourceStorage, ownedInlineId, '{"k":"a1"}\n');
    writeSnapshotFile(
      sourceStorage,
      makeSnapshot(ownedInlineId, {
        parentSessionId: SESSION_A,
        scriptPath: sourceInlinePath,
      }),
    );

    const savedScriptPath = '/repo/.qwen/workflows/deploy.js';
    writeJournalFile(sourceStorage, ownedSavedId, '{"k":"a2"}\n');
    writeSnapshotFile(
      sourceStorage,
      makeSnapshot(ownedSavedId, {
        parentSessionId: SESSION_A,
        scriptPath: savedScriptPath,
      }),
    );

    writeJournalFile(sourceStorage, foreignId, '{"k":"b1"}\n');
    writeSnapshotFile(
      sourceStorage,
      makeSnapshot(foreignId, { parentSessionId: SESSION_B }),
    );
    writeSnapshotFile(sourceStorage, makeSnapshot(legacyId));

    await migrateSessionWorkflowArtifacts(sourceStorage, targetStorage, [
      SESSION_A,
    ]);

    // Owned inline run moved with rewritten scriptPath
    expect(
      existsSync(sourceStorage.getWorkflowRunSnapshotPath(ownedInlineId)),
    ).toBe(false);
    expect(
      existsSync(sourceStorage.getWorkflowRunJournalPath(ownedInlineId)),
    ).toBe(false);
    expect(existsSync(sourceInlinePath)).toBe(false);

    const movedInlineSnapshot = JSON.parse(
      readFileSync(
        targetStorage.getWorkflowRunSnapshotPath(ownedInlineId),
        'utf8',
      ),
    ) as WorkflowSnapshot;
    const expectedTargetInline =
      targetStorage.getInlineWorkflowScriptPath(ownedInlineId);
    expect(movedInlineSnapshot.parentSessionId).toBe(SESSION_A);
    expect(movedInlineSnapshot.scriptPath).toBe(expectedTargetInline);
    expect(readFileSync(expectedTargetInline, 'utf8')).toBe(
      'export default async () => 1;\n',
    );
    expect(
      readFileSync(
        targetStorage.getWorkflowRunJournalPath(ownedInlineId),
        'utf8',
      ),
    ).toBe('{"k":"a1"}\n');

    // Owned saved-path run moved with original scriptPath preserved
    const movedSavedSnapshot = JSON.parse(
      readFileSync(
        targetStorage.getWorkflowRunSnapshotPath(ownedSavedId),
        'utf8',
      ),
    ) as WorkflowSnapshot;
    expect(movedSavedSnapshot.scriptPath).toBe(savedScriptPath);
    expect(
      existsSync(sourceStorage.getWorkflowRunSnapshotPath(ownedSavedId)),
    ).toBe(false);

    // Foreign and legacy runs untouched
    expect(
      existsSync(sourceStorage.getWorkflowRunSnapshotPath(foreignId)),
    ).toBe(true);
    expect(
      existsSync(targetStorage.getWorkflowRunSnapshotPath(foreignId)),
    ).toBe(false);
    expect(existsSync(sourceStorage.getWorkflowRunSnapshotPath(legacyId))).toBe(
      true,
    );
    expect(existsSync(targetStorage.getWorkflowRunSnapshotPath(legacyId))).toBe(
      false,
    );
  });

  it('migrates dead-process unclaimed checkpoints but skips active, live-pid, and foreign-host runs', async () => {
    const deadRunId = 'wf_00000000000000d1';
    const livePidRunId = 'wf_00000000000000d2';
    const foreignHostRunId = 'wf_00000000000000d3';
    const activeSetRunId = 'wf_00000000000000d4';

    const deadInline = writeInlineScript(
      sourceStorage,
      deadRunId,
      'export default async () => "dead";\n',
    );
    writeJournalFile(sourceStorage, deadRunId, '{"dead":1}\n');
    writeCheckpointFile(
      sourceStorage,
      makeCheckpoint(deadRunId, SESSION_A, {
        pid: 424_242,
        scriptPath: deadInline,
      }),
    );

    writeJournalFile(sourceStorage, livePidRunId, '{"live":1}\n');
    writeCheckpointFile(
      sourceStorage,
      makeCheckpoint(livePidRunId, SESSION_A, { pid: 555_555 }),
    );

    writeJournalFile(sourceStorage, foreignHostRunId, '{"remote":1}\n');
    writeCheckpointFile(
      sourceStorage,
      makeCheckpoint(foreignHostRunId, SESSION_A, {
        pid: 424_242,
        hostname: 'other-host.invalid',
      }),
    );

    writeSnapshotFile(
      sourceStorage,
      makeSnapshot(activeSetRunId, { parentSessionId: SESSION_A }),
    );

    await migrateSessionWorkflowArtifacts(
      sourceStorage,
      targetStorage,
      [SESSION_A],
      {
        activeRunIds: new Set([activeSetRunId]),
        isProcessRunning: (pid) => pid === 555_555,
      },
    );

    // Dead checkpoint moved and inline scriptPath rewritten
    expect(existsSync(sourceStorage.getWorkflowRunJournalPath(deadRunId))).toBe(
      false,
    );
    expect(existsSync(targetStorage.getWorkflowRunJournalPath(deadRunId))).toBe(
      true,
    );
    const movedCheckpoint = JSON.parse(
      readFileSync(
        path.join(
          path.dirname(targetStorage.getWorkflowRunJournalPath(deadRunId)),
          'checkpoint.json',
        ),
        'utf8',
      ),
    ) as WorkflowCheckpoint;
    expect(movedCheckpoint.scriptPath).toBe(
      targetStorage.getInlineWorkflowScriptPath(deadRunId),
    );

    // Live pid, foreign host, and activeRunIds untouched
    expect(
      existsSync(sourceStorage.getWorkflowRunJournalPath(livePidRunId)),
    ).toBe(true);
    expect(
      existsSync(targetStorage.getWorkflowRunJournalPath(livePidRunId)),
    ).toBe(false);
    expect(
      existsSync(sourceStorage.getWorkflowRunJournalPath(foreignHostRunId)),
    ).toBe(true);
    expect(
      existsSync(targetStorage.getWorkflowRunJournalPath(foreignHostRunId)),
    ).toBe(false);
    expect(
      existsSync(sourceStorage.getWorkflowRunSnapshotPath(activeSetRunId)),
    ).toBe(true);
    expect(
      existsSync(targetStorage.getWorkflowRunSnapshotPath(activeSetRunId)),
    ).toBe(false);
  });

  it('rewrites a moved checkpoint scriptPath when an older snapshot also owns the run', async () => {
    // A resume reuses the runId with a later startTime, so a settled snapshot
    // from the first attempt coexists with a dead checkpoint from the second,
    // and claimOne copies that checkpoint's scriptPath into the snapshot it
    // writes. Both moved files must therefore name the target inline script.
    const runId = 'wf_00000000000000f1';
    const sourceInline = writeInlineScript(
      sourceStorage,
      runId,
      'export default async () => "resumed";\n',
    );
    writeJournalFile(sourceStorage, runId, '{"attempt":2}\n');
    writeSnapshotFile(
      sourceStorage,
      makeSnapshot(runId, {
        parentSessionId: SESSION_A,
        scriptPath: sourceInline,
      }),
    );
    writeCheckpointFile(
      sourceStorage,
      makeCheckpoint(runId, SESSION_A, {
        pid: 424_242,
        scriptPath: sourceInline,
        startTime: 1_700_000_005_000,
      }),
    );

    await migrateSessionWorkflowArtifacts(
      sourceStorage,
      targetStorage,
      [SESSION_A],
      { isProcessRunning: () => false },
    );

    const targetInline = targetStorage.getInlineWorkflowScriptPath(runId);
    expect(existsSync(sourceInline)).toBe(false);
    expect(existsSync(sourceStorage.getWorkflowRunJournalPath(runId))).toBe(
      false,
    );
    expect(
      (
        JSON.parse(
          readFileSync(targetStorage.getWorkflowRunSnapshotPath(runId), 'utf8'),
        ) as WorkflowSnapshot
      ).scriptPath,
    ).toBe(targetInline);
    const movedCheckpoint = JSON.parse(
      readFileSync(
        path.join(
          path.dirname(targetStorage.getWorkflowRunJournalPath(runId)),
          'checkpoint.json',
        ),
        'utf8',
      ),
    ) as WorkflowCheckpoint;
    expect(movedCheckpoint.startTime).toBe(1_700_000_005_000);
    expect(movedCheckpoint.scriptPath).toBe(targetInline);
  });

  it('refuses to overwrite an existing destination snapshot and refuses symlinked workflow roots', async () => {
    const runId = 'wf_00000000000000e1';
    writeSnapshotFile(
      sourceStorage,
      makeSnapshot(runId, { parentSessionId: SESSION_A, description: 'src' }),
    );
    writeSnapshotFile(
      targetStorage,
      makeSnapshot(runId, { parentSessionId: SESSION_B, description: 'dst' }),
    );

    const warnings: string[] = [];
    await migrateSessionWorkflowArtifacts(
      sourceStorage,
      targetStorage,
      [SESSION_A],
      { warn: (m) => warnings.push(m) },
    );

    expect(
      (
        JSON.parse(
          readFileSync(sourceStorage.getWorkflowRunSnapshotPath(runId), 'utf8'),
        ) as WorkflowSnapshot
      ).description,
    ).toBe('src');
    expect(
      (
        JSON.parse(
          readFileSync(targetStorage.getWorkflowRunSnapshotPath(runId), 'utf8'),
        ) as WorkflowSnapshot
      ).description,
    ).toBe('dst');
    expect(warnings.some((w) => w.includes('destination already exists'))).toBe(
      true,
    );

    // Symlinked target workflows dir
    const symlinkProject = path.join(root, 'project-symlink');
    mkdirSync(symlinkProject, { recursive: true });
    const symlinkStorage = new Storage(
      symlinkProject,
      path.join(root, '.qwen'),
    );
    const outsideDir = path.join(root, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(path.dirname(symlinkStorage.getWorkflowRunsDir()), {
      recursive: true,
    });
    symlinkSync(outsideDir, symlinkStorage.getWorkflowRunsDir());

    const symlinkWarnings: string[] = [];
    await migrateSessionWorkflowArtifacts(
      sourceStorage,
      symlinkStorage,
      [SESSION_A],
      { warn: (m) => symlinkWarnings.push(m) },
    );
    expect(existsSync(sourceStorage.getWorkflowRunSnapshotPath(runId))).toBe(
      true,
    );
    expect(existsSync(path.join(outsideDir, `${runId}.json`))).toBe(false);
    expect(
      symlinkWarnings.some((w) =>
        w.includes('target runs dir is not a directory'),
      ),
    ).toBe(true);
  });

  it('no-ops without creating target workflows dir when source has no owned runs', async () => {
    await migrateSessionWorkflowArtifacts(sourceStorage, targetStorage, [
      SESSION_A,
    ]);
    expect(existsSync(targetStorage.getWorkflowRunsDir())).toBe(false);
  });
});
