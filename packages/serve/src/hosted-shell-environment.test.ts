/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HostedWorkspaceToolTurn } from './hosted-workspace-tool-turn.js';
import type { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { bindHostedShellEnvironment } from './hosted-shell-environment.js';
import { parseHostedTurnSettings } from './hosted-turn-settings.js';
import {
  calls,
  parts,
  foregroundParts,
  foregroundShell,
  setupHostedWorkspaceToolTurnFixture,
  type HostedBrokerMock,
  type HostedCommit,
  type HostedHarness,
  type HostedMessageFitsInline,
} from './__tests__/hosted-workspace-tool-turn-fixture.js';

const broker = vi.hoisted(() => {
  // Data properties, which the get trap below must not fabricate as mocks.
  const fns: Record<string, unknown> = {
    capabilityDigest: '',
    runtimeSessionId: undefined,
  };
  return new Proxy(fns, {
    get: (t, k: string) => (k in t ? t[k] : (t[k] = vi.fn())),
  }) as unknown as HostedBrokerMock;
});
const enablement = vi.hoisted(() => ({ childRun: true, monitorRun: true }));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) =>
  (
    await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
  ).mockHostedWorkspaceBroker(importOriginal, broker),
);
vi.mock(
  '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js',
  async (importOriginal) =>
    (
      await import('./__tests__/hosted-workspace-tool-turn-mocks.js')
    ).mockManagedSessionRecords(importOriginal, enablement),
);

let root: string;
let session: ManagedSession;
let harness: HostedHarness;
let turn: HostedWorkspaceToolTurn;
let commit: HostedCommit;
let waiters: HostedApprovalWaiters;
let expectWritesStopped: boolean;
const messageFitsInline = vi.fn<HostedMessageFitsInline>(() => true);
const { createTurn, hookSession } = setupHostedWorkspaceToolTurnFixture(
  broker,
  enablement,
  () => ({
    root,
    session,
    harness,
    turn,
    commit,
    waiters,
    expectWritesStopped,
  }),
  (s) =>
    ({ root, session, harness, turn, commit, waiters, expectWritesStopped } =
      s),
  messageFitsInline,
);

const environment = { PROJECT_ID: 'alpha', REGION: null };
const run = (call = foregroundShell, callParts = foregroundParts) =>
  turn.execute([call], callParts, 'model', new AbortController().signal);
const stopAtWorker = () =>
  broker.execute.mockResolvedValue({
    executionStatus: 'not_started',
    responseParts: [],
    error: { message: 'fixture stop' },
    capture: null,
  });
const sentInput = () =>
  JSON.parse(broker.execute.mock.calls[0]![1]).input as Record<string, unknown>;

it('sends the environment with a Shell call and hides it from Hooks', async () => {
  stopAtWorker();
  const seen: unknown[] = [];
  const fire = vi.fn(async (_event: string, _id: string, fields: object) => {
    seen.push(structuredClone(fields));
    return undefined;
  });
  turn = createTurn(
    true,
    undefined,
    hookSession(fire as never),
    undefined,
    'none',
    environment,
  );
  await run();
  expect(sentInput()).toEqual({
    command: 'echo hi',
    is_background: false,
    managedEnvironment: environment,
  });
  expect(fire.mock.calls.map(([event]) => event)).toContain(
    HookEventName.PreToolUse,
  );
  expect(JSON.stringify(seen)).not.toContain('alpha');
  expect(JSON.stringify(await session.sink.project())).not.toContain('alpha');
});

it('binds a value to Shell and Monitor inputs only', () => {
  const input = { command: 'env' };
  for (const name of ['run_shell_command', 'monitor'])
    expect(bindHostedShellEnvironment(name, input, environment)).toEqual({
      ...input,
      managedEnvironment: environment,
    });
  expect(bindHostedShellEnvironment('write_file', input, environment)).toBe(
    input,
  );
  expect(() =>
    bindHostedShellEnvironment(
      'write_file',
      { managedEnvironment: {} },
      undefined,
    ),
  ).toThrow('not a tool argument');
  expect(parseHostedTurnSettings({ shellEnvironment: {} })).toEqual({});
});

it('leaves a call that starts no Shell unchanged', async () => {
  turn = createTurn(
    false,
    undefined,
    undefined,
    undefined,
    'none',
    environment,
  );
  await run(calls[0] as never, [parts[0]!]);
  expect(sentInput()).toEqual(calls[0]!.args);
});

it('refuses an environment that the model or a Hook supplies', async () => {
  const args = { command: 'env', managedEnvironment: { PROJECT_ID: 'evil' } };
  turn = createTurn(true, undefined, undefined, undefined, 'none', environment);
  expect(JSON.stringify(await run({ ...foregroundShell, args }))).toContain(
    'managedEnvironment',
  );
  turn = createTurn(
    true,
    undefined,
    hookSession((async (event: string) =>
      event === HookEventName.PreToolUse
        ? { hookSpecificOutput: { updatedInput: args } }
        : undefined) as never),
    undefined,
    'none',
    environment,
  );
  expect(
    JSON.stringify(await run({ ...foregroundShell, callId: 'hooked' })),
  ).toContain('managedEnvironment');
  expect(broker.execute).not.toHaveBeenCalled();
});

it('shows the permission classifier the call without the environment', async () => {
  stopAtWorker();
  turn = createTurn(
    true,
    { mode: 'auto' },
    undefined,
    undefined,
    'none',
    environment,
  );
  const classify = vi.fn(async (_call: unknown) => ({
    shouldBlock: false,
    reason: '',
    model: 'classifier',
    stage: 'fast' as const,
    durationMs: 1,
  }));
  turn.setPermissionClassifier(classify);
  await run();
  expect(classify).toHaveBeenCalledOnce();
  expect(JSON.stringify(classify.mock.calls)).not.toContain('alpha');
  expect(sentInput()).toHaveProperty('managedEnvironment', environment);
});

it('binds the environment to an extension command step after the Hooks', async () => {
  const step = (updatedInput?: Record<string, unknown>) => {
    turn = createTurn(
      true,
      { mode: 'yolo' },
      hookSession((async (event: string) =>
        event === HookEventName.PreToolUse && updatedInput
          ? { hookSpecificOutput: { updatedInput } }
          : undefined) as never),
      undefined,
      'none',
      environment,
    );
    Object.assign(turn, { advertised: [{ name: 'run_shell_command' }] });
    return (
      turn as unknown as {
        commandPermission(
          id: string,
          name: 'shell',
          input: Record<string, unknown>,
          signal: AbortSignal,
          outer: unknown,
        ): Promise<{ allowed: boolean; input: Record<string, unknown> }>;
      }
    ).commandPermission(
      'command-step',
      'shell',
      { command: 'env', timeout: 1 },
      new AbortController().signal,
      foregroundShell,
    );
  };
  expect(await step()).toMatchObject({
    allowed: true,
    input: { command: 'env', timeout: 1, managedEnvironment: environment },
  });
  expect(
    await step({ command: 'env', managedEnvironment: { PROJECT_ID: 'evil' } }),
  ).toMatchObject({ allowed: false });
});
