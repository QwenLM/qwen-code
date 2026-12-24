/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { handleSessionApprovalMode } from './session-approval-mode.js';

const ID = '11111111-1111-4111-8111-11111111111a';

function setup(options: { trusted?: boolean; mode?: string } = {}) {
  let plan = false;
  const host = {
    isLive: (id: string) => id === ID,
    config: () => ({
      getPermissionMode: () => (options.mode ?? 'default') as 'default',
      isPlanMode: () => plan,
      isTrustedFolder: () => options.trusted ?? true,
    }),
    setPermissionMode: vi.fn(async () => {}),
    enterPlanMode: vi.fn(async () => {
      plan = true;
    }),
  };
  return {
    host,
    set: (params: Record<string, unknown>) =>
      handleSessionApprovalMode({ sessionId: ID, ...params }, host),
  };
}

describe('session approval mode', () => {
  it.each([
    ['default', 'default'],
    ['auto-edit', 'acceptEdits'],
    ['auto', 'auto'],
    ['yolo', 'bypassPermissions'],
  ])('passes %s to the kernel as %s', async (mode, wire) => {
    const { host, set } = setup();
    await set({ mode, sessionId: ID.toUpperCase() });
    expect(host.setPermissionMode).toHaveBeenCalledWith(ID, wire, false);
    expect(host.enterPlanMode).not.toHaveBeenCalled();
  });

  it('enters plan before it raises the execution mode', async () => {
    const { host, set } = setup();
    host.setPermissionMode.mockRejectedValue(new Error('yolo is disabled'));
    await expect(set({ mode: 'yolo', planMode: true })).rejects.toMatchObject({
      code: -32602,
      message: expect.stringContaining('yolo is disabled'),
    });
    expect(host.enterPlanMode).toHaveBeenCalledOnce();
  });

  it('names the trust gate for the daemon', async () => {
    const { host, set } = setup({ trusted: false });
    host.setPermissionMode.mockRejectedValue(new Error('untrusted folder'));
    await expect(set({ mode: 'yolo' })).rejects.toMatchObject({
      code: -32003,
      data: { errorKind: 'trust_gate' },
    });
  });

  it('reports a mode the daemon has no name for as default', async () => {
    const { set } = setup({ mode: 'dontAsk' });
    expect(await set({ mode: 'default' })).toMatchObject({
      previous: 'default',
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
    const { host, set } = setup();
    await expect(set({ mode: 'default', ...params })).rejects.toMatchObject({
      code: -32602,
    });
    expect(host.setPermissionMode).not.toHaveBeenCalled();
    expect(host.enterPlanMode).not.toHaveBeenCalled();
  });
});
