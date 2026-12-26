// @vitest-environment jsdom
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

  it('blocks return values while a guarded transition is pending', () => {
    const view = mount('settings');
    const guard = vi.fn<SettingsLeaveGuard>();
    view.api.registerCloseGuard(guard);
    expect(view.api.runOrBlock(() => 'created', false)).toBe(false);
    expect(guard).toHaveBeenCalledOnce();
    guard.mock.calls[0][0]();
    const immediate = vi.fn<SettingsLeaveGuard>((run) => run());
    view.api.registerCloseGuard(immediate);
    expect(view.api.runOrBlock(() => 'created', false)).toBe('created');
    view.api.registerCloseGuard(null);
    expect(view.api.runOrBlock(() => 'created', false)).toBe('created');
    view.unmount();
  });
});
