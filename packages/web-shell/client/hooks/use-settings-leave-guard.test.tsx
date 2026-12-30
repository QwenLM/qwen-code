// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import {
  useSettingsLeaveGuard,
  type SettingsLeaveGuard,
} from './use-settings-leave-guard';
function mount(initialPanel: string | null) {
  let api!: ReturnType<typeof useSettingsLeaveGuard>;
  const root = createRoot(document.createElement('div'));
  function Probe({ panel }: { panel: string | null }) {
    api = useSettingsLeaveGuard(panel);
    return null;
  }
  act(() => root.render(<Probe panel={initialPanel} />));
  return {
    get api() {
      return api;
    },
    setPanel: (panel: string | null) =>
      act(() => root.render(<Probe panel={panel} />)),
    unmount: () => act(() => root.unmount()),
  };
}
describe('useSettingsLeaveGuard', () => {
  it('routes leaving actions through the guard and blocks nested re-entry', () => {
    const view = mount('settings');
    const guard = vi.fn<SettingsLeaveGuard>();
    view.api.registerCloseGuard(guard);
    const nested = vi.fn();
    const action = vi.fn(() => view.api.guardLeave(nested));
    const cancel = vi.fn();
    view.api.guardLeave(action, cancel);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(guard.mock.calls[0][1]).toBe(cancel);
    guard.mock.calls[0][0]();
    expect(action).toHaveBeenCalledOnce();
    expect(nested).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledTimes(1);
    view.unmount();
  });
  it('only guards panel changes that leave settings', () => {
    const view = mount('settings');
    const guard = vi.fn<SettingsLeaveGuard>();
    view.api.registerCloseGuard(guard);
    const leave = vi.fn();
    view.api.runPanelChange('sessions', leave);
    expect(leave).not.toHaveBeenCalled();
    expect(guard).toHaveBeenCalledOnce();
    guard.mock.calls[0][0]();
    expect(leave).toHaveBeenCalledOnce();
    const stay = vi.fn();
    view.api.runPanelChange('settings', stay);
    expect(stay).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledOnce();
    view.setPanel(null);
    const direct = vi.fn();
    view.api.runPanelChange('sessions', direct);
    expect(direct).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledOnce();
    view.unmount();
  });
  it('forwards the cancel action through runPanelChange', () => {
    const view = mount('settings');
    const guard = vi.fn<SettingsLeaveGuard>();
    view.api.registerCloseGuard(guard);
    const action = vi.fn();
    const cancel = vi.fn();
    view.api.runPanelChange('sessions', action, cancel);
    expect(guard).toHaveBeenCalledOnce();
    expect(guard.mock.calls[0][1]).toBe(cancel);
    guard.mock.calls[0][1]!();
    expect(cancel).toHaveBeenCalledOnce();
    expect(action).not.toHaveBeenCalled();
    view.unmount();
  });
  it('defers action results until the guard decision', async () => {
    const view = mount('settings');
    const guard = vi.fn<SettingsLeaveGuard>();
    view.api.registerCloseGuard(guard);
    const pending = view.api.runOrBlock(async () => 'created', false);
    expect(pending).toBeInstanceOf(Promise);
    expect(guard).toHaveBeenCalledOnce();
    await Promise.resolve();
    guard.mock.calls[0][1]?.();
    await expect(pending).resolves.toBe(false);
    const confirm = view.api.runOrBlock(async () => 'created', false);
    expect(guard).toHaveBeenCalledTimes(2);
    guard.mock.calls[1][0]();
    await expect(confirm).resolves.toBe('created');
    const unmountPending = view.api.runOrBlock(async () => 'late', false);
    expect(guard).toHaveBeenCalledTimes(3);
    view.api.registerCloseGuard(null);
    await expect(unmountPending).resolves.toBe(false);
    const failingGuard = vi.fn<SettingsLeaveGuard>();
    view.api.registerCloseGuard(failingGuard);
    const failing = view.api.runOrBlock(async () => {
      throw new Error('boom');
    }, false);
    failingGuard.mock.calls[0][0]();
    await expect(failing).rejects.toThrow('boom');
    const immediate = vi.fn<SettingsLeaveGuard>((run) => run());
    view.api.registerCloseGuard(immediate);
    await expect(view.api.runOrBlock(() => 'sync', false)).resolves.toBe(
      'sync',
    );
    view.api.registerCloseGuard(null);
    expect(view.api.runOrBlock(() => 'created', false)).toBe('created');
    view.unmount();
  });
});
