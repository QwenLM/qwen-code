/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildSessionModesData,
  handleSessionApprovalMode,
  isDaemonApprovalMode,
} from './session-approval-mode.js';

const ID = '11111111-1111-4111-8111-11111111111a';

function setup(options: { mode?: string; planEnabled?: boolean } = {}) {
  let mode = options.mode ?? 'default';
  let plan = false;
  const setPermissionMode = vi.fn((next: string) => {
    mode = next;
  });
  const host = {
    isLive: (id: string) => id === ID,
    config: () => ({
      getPermissionMode: () => mode as 'default',
      isPlanMode: () => plan,
      isPlanEnabled: () => options.planEnabled ?? true,
      setPermissionMode,
    }),
    // Like the kernel, `dontAsk` blocks plan.
    setPlanMode: vi.fn(async (_id: string, active: boolean) => {
      if (active && mode === 'dontAsk') throw new Error('plan is blocked');
      plan = active;
    }),
  };
  return {
    host,
    setPermissionMode,
    state: () => ({ mode, plan }),
    set: (params: Record<string, unknown>) =>
      handleSessionApprovalMode({ sessionId: ID, ...params }, host),
  };
}

describe('session approval mode', () => {
  it.each([
    ['default', 'default'],
    ['auto-edit', 'acceptEdits'],
    ['auto', 'auto'],
    ['yolo', 'yolo'],
  ])('sets %s as the kernel mode %s', async (mode, kernel) => {
    const { set, state } = setup();
    expect(await set({ mode, sessionId: ID.toUpperCase() })).toEqual({
      previous: 'default',
      current: mode,
    });
    expect(state()).toEqual({ mode: kernel, plan: false });
  });

  it('enters plan with an execution mode and leaves it again', async () => {
    const { set } = setup();
    expect(await set({ mode: 'plan' })).toEqual({
      previous: 'default',
      current: 'plan',
      planExecutionMode: 'default',
    });
    expect(await set({ mode: 'default' })).toEqual({
      previous: 'plan',
      current: 'default',
    });
    expect(await set({ mode: 'yolo', planMode: true })).toEqual({
      previous: 'default',
      current: 'plan',
      planExecutionMode: 'yolo',
    });
    expect(await set({ mode: 'auto-edit' })).toEqual({
      previous: 'plan',
      current: 'auto-edit',
    });
  });

  it('changes nothing when the kernel refuses the execution mode', async () => {
    const { set, state, setPermissionMode } = setup();
    setPermissionMode.mockImplementation(() => {
      throw new Error('yolo is disabled');
    });
    await expect(set({ mode: 'yolo', planMode: true })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('yolo is disabled'),
    });
    expect(state()).toEqual({ mode: 'default', plan: false });
  });

  it('changes nothing when plan is disabled', async () => {
    const { set, state } = setup({ planEnabled: false });
    await expect(set({ mode: 'yolo', planMode: true })).rejects.toMatchObject({
      code: -32602,
    });
    expect(state()).toEqual({ mode: 'default', plan: false });
  });

  it('leaves dontAsk, which blocks plan, before it enters plan', async () => {
    const { set } = setup({ mode: 'dontAsk' });
    expect(await set({ mode: 'default', planMode: true })).toEqual({
      previous: 'default',
      current: 'plan',
      planExecutionMode: 'default',
    });
  });

  it('names the trust gate only when trust is the reason', async () => {
    const { set, setPermissionMode } = setup();
    setPermissionMode.mockImplementation(() => {
      throw new Error(
        'Cannot enable privileged permission modes in an untrusted folder.',
      );
    });
    await expect(set({ mode: 'yolo' })).rejects.toMatchObject({
      code: -32003,
      data: { errorKind: 'trust_gate' },
    });
  });

  it.each([
    [{ sessionId: '' }],
    [{ mode: undefined }],
    [{ mode: 'acceptEdits' }],
    [{ mode: 'yolo', planMode: 'yes' }],
    [{ mode: 'plan', planMode: true }],
    [{ sessionId: '22222222-2222-4222-8222-222222222222' }],
  ])('rejects %j without changing anything', async (params) => {
    const { host, set, setPermissionMode } = setup();
    await expect(set({ mode: 'default', ...params })).rejects.toMatchObject({
      code: -32602,
    });
    expect(setPermissionMode).not.toHaveBeenCalled();
    expect(host.setPlanMode).not.toHaveBeenCalled();
  });

  it('accepts every mode ID advertised by buildSessionModesData', async () => {
    const advertised = buildSessionModesData({
      getPermissionMode: () => 'default',
      isPlanMode: () => false,
    }).availableModes;

    expect(advertised.find((m) => m.id === 'auto')?.description).toBe(
      'LLM classifier auto-approves safe actions, blocks risky ones',
    );
    expect(advertised.find((m) => m.id === 'yolo')?.description).toBe(
      'Automatically approve all tools',
    );
    expect(isDaemonApprovalMode('acceptEdits')).toBe(false);
    expect(isDaemonApprovalMode('dontAsk')).toBe(false);

    for (const entry of advertised) {
      expect(isDaemonApprovalMode(entry.id)).toBe(true);
      const { set } = setup();
      const result = await set({ mode: entry.id });
      expect(result['current']).toBe(entry.id);
    }
  });
});
