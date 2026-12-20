/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  turnError,
} from './__tests__/create-sub-session-fakes.js';
import {
  readSubSessionResult,
  subSessionResultPath,
  type SubSessionResultIdentity,
} from './sub-session-results.js';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempRoots
      .splice(0)
      .map((dir) =>
        fs.rm(dir, { recursive: true, force: true }).catch(() => undefined),
      ),
  );
});

const signal = new AbortController().signal;

function identityFor(
  workspaceId: string,
  parentSessionId: string,
  targetWorkspaceCwd: string,
  taskId: string,
  sessionId: string,
): SubSessionResultIdentity {
  return {
    workspaceId,
    parentSessionId,
    targetSessionId: sessionId,
    targetWorkspaceCwd,
    taskId,
  };
}

describe('sub-session result recovery wiring', () => {
  it('recovers same-session rounds after result-cache eviction and reports corrupt/evicted/unknown reasons', async () => {
    const root = await makeTempDir('ss-launcher-results-');
    const runtimeBaseDir = path.join(root, 'runtime');
    const workspaceCwd = path.join(root, 'workspace');
    let currentResult = 'round-one';
    const fake = makeFakeBridge({
      approvalModes: { caller: 'default', 'sub-1': 'default' },
      resumable: ['sub-1'],
      events: (pid) => [
        { ...chunk(currentResult), promptId: pid } as ReturnType<typeof chunk>,
        turnComplete(pid),
      ],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: workspaceCwd,
      workspaceId: 'workspace-a',
      runtimeBaseDir,
    });
    const callerSessionId = 'caller';
    const first = await launcher.launch({
      prompt: 'start',
      completion: 'first-turn',
      callerSessionId,
    });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [first.sessionId], timeoutMs: 10_000 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        { taskId: first.sessionId, status: 'completed', result: 'round-one' },
      ],
    });

    currentResult = 'round-two';
    const second = await launcher.launch({
      prompt: 'follow up',
      sessionId: first.sessionId,
      completion: 'first-turn',
      callerSessionId,
    });
    const followUpTaskId = `${first.sessionId}:${fake.prompts[1]!.promptId}`;
    expect(second).toMatchObject({
      sessionId: first.sessionId,
      taskId: followUpTaskId,
    });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [followUpTaskId], timeoutMs: 10_000 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        { taskId: followUpTaskId, status: 'completed', result: 'round-two' },
      ],
    });

    // A separate caller's task whose persisted file is deleted before eviction.
    currentResult = 'delete-me';
    const doomed = await launcher.launch({
      prompt: 'doomed',
      completion: 'sent',
      callerSessionId: 'deleted-caller',
    });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId: 'deleted-caller', taskIds: [doomed.sessionId] },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'completed', result: 'delete-me' }],
    });

    const roundOneIdentity = identityFor(
      'workspace-a',
      callerSessionId,
      workspaceCwd,
      first.sessionId,
      first.sessionId,
    );
    const roundTwoIdentity = identityFor(
      'workspace-a',
      callerSessionId,
      workspaceCwd,
      followUpTaskId,
      first.sessionId,
    );
    const doomedIdentity = identityFor(
      'workspace-a',
      'deleted-caller',
      workspaceCwd,
      doomed.sessionId,
      doomed.sessionId,
    );
    const roundTwoPath = subSessionResultPath(runtimeBaseDir, roundTwoIdentity);
    const doomedPath = subSessionResultPath(runtimeBaseDir, doomedIdentity);
    await fs.writeFile(roundTwoPath, '{corrupt', 'utf8');
    await fs.rm(doomedPath);

    // List surfaces stay metadata-only even while results are cached.
    const list = await launcher.queryOutgoing({ callerSessionId }, signal);
    expect(list).toMatchObject({
      tasks: [
        { taskId: first.sessionId, status: 'completed' },
        { taskId: followUpTaskId, status: 'completed' },
      ],
    });
    expect(JSON.stringify(list)).not.toContain('round-one');
    expect(JSON.stringify(list)).not.toContain('round-two');
    expect(list).not.toHaveProperty('tasks.0.result');
    expect(list).not.toHaveProperty('tasks.0.delivery');
    expect(
      launcher.listOutgoing(callerSessionId).some((task) => 'result' in task),
    ).toBe(false);

    // Overflow the 128-entry in-memory result cache across other callers.
    currentResult = 'fill';
    for (let index = 0; index < 130; index += 1) {
      const fillerCaller = `filler-${index}`;
      const launched = await launcher.launch({
        callerSessionId: fillerCaller,
        prompt: 'fill',
        completion: 'sent',
      });
      await expect(
        launcher.queryOutgoing(
          { callerSessionId: fillerCaller, taskIds: [launched.sessionId] },
          signal,
        ),
      ).resolves.toMatchObject({
        tasks: [{ status: 'completed', result: 'fill' }],
      });
    }

    // The intact round reads back from disk with its structured delivery.
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [first.sessionId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        {
          taskId: first.sessionId,
          status: 'completed',
          result: 'round-one',
          delivery: { resultAvailable: true },
        },
      ],
      timedOut: false,
    });
    await expect(
      readSubSessionResult(runtimeBaseDir, roundOneIdentity),
    ).resolves.toMatchObject({
      status: 'ok',
      record: { result: 'round-one' },
    });

    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: [followUpTaskId], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        {
          taskId: followUpTaskId,
          status: 'completed',
          resultUnavailable: true,
          unavailableReason: 'store_corrupt',
          delivery: { resultAvailable: false },
        },
      ],
      timedOut: false,
    });
    const corrupted = await launcher.queryOutgoing(
      { callerSessionId, taskIds: [followUpTaskId], timeoutMs: 0 },
      signal,
    );
    expect(corrupted).not.toHaveProperty('tasks.0.result');

    await expect(
      launcher.queryOutgoing(
        { callerSessionId: 'deleted-caller', taskIds: [doomed.sessionId] },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [
        {
          taskId: doomed.sessionId,
          status: 'completed',
          resultUnavailable: true,
          unavailableReason: 'evicted',
          delivery: { resultAvailable: false },
        },
      ],
    });
    await expect(
      launcher.queryOutgoing(
        { callerSessionId, taskIds: ['ghost'], timeoutMs: 0 },
        signal,
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId: 'ghost',
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
    const workspaceEvents = JSON.stringify(fake.workspaceEvents);
    expect(workspaceEvents).not.toContain('round-one');
    expect(workspaceEvents).not.toContain('round-two');
    launcher.stop();
  }, 60_000);

  it('reports a failed task with no result and a delivery reason', async () => {
    const root = await makeTempDir('ss-launcher-failed-');
    const runtimeBaseDir = path.join(root, 'runtime');
    const workspaceCwd = path.join(root, 'workspace');
    const fake = makeFakeBridge({
      events: (pid) => [chunk('partial'), turnError(pid, 'boom')],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: workspaceCwd,
      workspaceId: 'workspace-failed',
      runtimeBaseDir,
    });
    const launched = await launcher.launch({
      callerSessionId: 'caller',
      prompt: 'fail',
      completion: 'sent',
    });
    const snapshot = await launcher.queryOutgoing(
      { callerSessionId: 'caller', taskIds: [launched.sessionId] },
      signal,
    );
    expect(snapshot).toMatchObject({
      tasks: [
        {
          taskId: launched.sessionId,
          status: 'failed',
          resultUnavailable: true,
          unavailableReason: 'failed',
          delivery: { resultAvailable: false },
        },
      ],
    });
    expect(snapshot).not.toHaveProperty('tasks.0.result');
    launcher.stop();
  }, 30_000);

  it('uses trusted delivery metadata and never copies model self-report', async () => {
    const root = await makeTempDir('ss-launcher-trusted-');
    const runtimeBaseDir = path.join(root, 'runtime');
    const workspaceCwd = path.join(root, 'workspace');
    let currentResult =
      'Done. PR #999 https://github.com/fake/x/pull/999 branch model/branch HEAD ffffffffffffffffffffffffffffffffffffffff';
    const fake = makeFakeBridge({
      events: (pid) => [
        { ...chunk(currentResult), promptId: pid } as ReturnType<typeof chunk>,
        turnComplete(pid),
      ],
      sessionSummaries: {
        'sub-1': {
          parentSessionId: 'caller',
          workspaceCwd,
          worktree: {
            slug: 'trusted',
            path: path.join(root, 'missing-worktree'),
            branch: 'feat/trusted',
            baseCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          },
          prs: [
            {
              number: 42,
              url: 'https://github.com/example/repo/pull/42',
              state: 'open',
              source: 'create',
              headRefName: 'feat/trusted',
              activity: {
                observedAt: '2026-12-15T00:00:00.000Z',
                headSha: 'abcdef0123456789abcdef0123456789abcdef01',
              },
            },
            {
              number: 99,
              url: 'https://github.com/example/repo/pull/99',
              state: 'open',
              source: 'review',
            },
          ],
        },
      },
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: workspaceCwd,
      workspaceId: 'workspace-trusted',
      runtimeBaseDir,
    });
    const first = await launcher.launch({
      callerSessionId: 'caller',
      prompt: 'deliver',
      completion: 'sent',
    });
    const trusted = await launcher.queryOutgoing(
      { callerSessionId: 'caller', taskIds: [first.sessionId] },
      signal,
    );
    expect(trusted).toMatchObject({
      tasks: [
        {
          taskId: 'sub-1',
          status: 'completed',
          result: expect.stringContaining('PR #999'),
          delivery: {
            resultAvailable: true,
            pr: {
              number: 42,
              url: 'https://github.com/example/repo/pull/42',
              state: 'open',
            },
            branch: 'feat/trusted',
            head: 'abcdef0123456789abcdef0123456789abcdef01',
          },
        },
      ],
    });
    const trustedDelivery = (
      trusted['tasks'] as Array<Record<string, unknown>>
    )[0]!['delivery'];
    expect(JSON.stringify(trustedDelivery)).not.toContain('999');
    expect(JSON.stringify(trustedDelivery)).not.toContain('model/branch');
    expect(JSON.stringify(trustedDelivery)).not.toContain('ffffffff');

    currentResult = 'Claimed PR #7 branch fake/branch HEAD 123456789abcdef.';
    const second = await launcher.launch({
      callerSessionId: 'caller',
      prompt: 'no metadata',
      completion: 'sent',
    });
    const untrusted = await launcher.queryOutgoing(
      { callerSessionId: 'caller', taskIds: [second.sessionId] },
      signal,
    );
    const row = (untrusted['tasks'] as Array<Record<string, unknown>>)[0]!;
    expect(row).toMatchObject({
      taskId: 'sub-2',
      status: 'completed',
      result: expect.stringContaining('fake/branch'),
      delivery: { resultAvailable: true },
    });
    const delivery = row['delivery'] as Record<string, unknown>;
    expect(delivery).not.toHaveProperty('pr');
    expect(delivery).not.toHaveProperty('branch');
    expect(delivery).not.toHaveProperty('head');
    launcher.stop();
  }, 30_000);

  it('isolates persisted results across workspace identities sharing a runtime base', async () => {
    const root = await makeTempDir('ss-launcher-isolation-');
    const runtimeBaseDir = path.join(root, 'runtime');
    const workspaceCwd = path.join(root, 'workspace');
    let resultText = 'from-a';
    const fakeA = makeFakeBridge({
      events: (pid) => [chunk(resultText), turnComplete(pid)],
    });
    const launcherA = createSubSessionLauncher({
      getBridge: () => fakeA.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: workspaceCwd,
      workspaceId: 'workspace-a',
      runtimeBaseDir,
    });
    const a = await launcherA.launch({
      callerSessionId: 'shared-parent',
      prompt: 'a',
      completion: 'sent',
    });
    await expect(
      launcherA.queryOutgoing(
        { callerSessionId: 'shared-parent', taskIds: [a.sessionId] },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'completed', result: 'from-a' }],
    });

    resultText = 'from-b';
    const fakeB = makeFakeBridge({
      events: (pid) => [chunk(resultText), turnComplete(pid)],
    });
    const launcherB = createSubSessionLauncher({
      getBridge: () => fakeB.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: workspaceCwd,
      workspaceId: 'workspace-b',
      runtimeBaseDir,
    });
    const b = await launcherB.launch({
      callerSessionId: 'shared-parent',
      prompt: 'b',
      completion: 'sent',
    });
    await expect(
      launcherB.queryOutgoing(
        { callerSessionId: 'shared-parent', taskIds: [b.sessionId] },
        signal,
      ),
    ).resolves.toMatchObject({
      tasks: [{ status: 'completed', result: 'from-b' }],
    });

    const identityA = identityFor(
      'workspace-a',
      'shared-parent',
      workspaceCwd,
      a.sessionId,
      a.sessionId,
    );
    const identityB = identityFor(
      'workspace-b',
      'shared-parent',
      workspaceCwd,
      b.sessionId,
      b.sessionId,
    );
    const pathA = subSessionResultPath(runtimeBaseDir, identityA);
    const pathB = subSessionResultPath(runtimeBaseDir, identityB);
    expect(pathA).not.toBe(pathB);
    await expect(
      readSubSessionResult(runtimeBaseDir, identityA),
    ).resolves.toMatchObject({ status: 'ok', record: { result: 'from-a' } });
    await expect(
      readSubSessionResult(runtimeBaseDir, identityB),
    ).resolves.toMatchObject({ status: 'ok', record: { result: 'from-b' } });

    await fs.writeFile(pathA, 'broken', 'utf8');
    await expect(
      readSubSessionResult(runtimeBaseDir, identityA),
    ).resolves.toEqual({ status: 'invalid' });
    await expect(
      readSubSessionResult(runtimeBaseDir, identityB),
    ).resolves.toMatchObject({ status: 'ok', record: { result: 'from-b' } });
    launcherA.stop();
    launcherB.stop();
  }, 30_000);
});
