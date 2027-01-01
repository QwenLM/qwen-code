// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { MutableRefObject } from 'react';
import {
  useSettingsPanelNavigation,
  type SettingsNavigationSyncController,
} from '../../hooks/use-settings-panel-navigation';

describe('useSettingsPanelNavigation focus deep links', () => {
  it('does not queue category, scope, focus or status changes when leaving is denied', () => {
    const setDaemonStatusTabRequest = vi.fn();
    const closeMobileDrawer = vi.fn();
    const { result } = renderHook(() =>
      useSettingsPanelNavigation({
        activePanel: 'event-inbox',
        initialConnectionsSettingsCategory: undefined,
        navigation: undefined,
        navigationRef: { current: undefined },
        openPanel: () => false,
        closeMobileDrawer,
        setDaemonStatusTabRequest,
      }),
    );
    act(() => result.current.handleOpenModelSettings());
    expect(result.current.settingsInitialCategory).toBeUndefined();
    act(() => result.current.handleOpenLocalControlSettings());
    expect(result.current.settingsInitialCategory).toBeUndefined();
    act(() => {
      result.current.handleOpenSettingTarget({
        category: 'General',
        scope: 'user',
        targetId: 'setting:model.reasoningEffort',
      });
      result.current.handleOpenDaemonStatus();
    });
    expect(result.current.settingsInitialCategory).toBeUndefined();
    expect(result.current.settingsInitialScope).toBeUndefined();
    expect(result.current.settingsFocusRequest).toBeUndefined();
    expect(setDaemonStatusTabRequest).not.toHaveBeenCalled();
    expect(closeMobileDrawer).not.toHaveBeenCalled();
  });

  it('preserves the last settings scope across a status round trip', () => {
    const openPanel = vi.fn(() => true);
    const closeMobileDrawer = vi.fn();
    const setDaemonStatusTabRequest = vi.fn();
    const navigationRef: MutableRefObject<
      SettingsNavigationSyncController | undefined
    > = { current: undefined };

    const { result, rerender } = renderHook(
      ({ activePanel }: { activePanel: string | null }) =>
        useSettingsPanelNavigation({
          activePanel,
          initialConnectionsSettingsCategory: undefined,
          navigation: undefined,
          navigationRef,
          openPanel,
          closeMobileDrawer,
          setDaemonStatusTabRequest,
        }),
      { initialProps: { activePanel: 'settings' as string | null } },
    );

    act(() => {
      result.current.handleSettingsNavigationChange({ scope: 'user' });
    });
    expect(result.current.settingsInitialScope).toBe('user');

    act(() => {
      result.current.handleOpenDaemonStatus();
    });
    rerender({ activePanel: 'status' });
    expect(result.current.settingsInitialScope).toBeUndefined();

    act(() => {
      result.current.handleOpenSettingTarget({
        category: 'General',
        targetId: 'setting:model.reasoningEffort',
      });
    });
    rerender({ activePanel: 'settings' });

    expect(openPanel).toHaveBeenLastCalledWith('settings', {
      category: 'General',
      scope: 'user',
    });
    expect(result.current.settingsInitialScope).toBe('user');
    expect(result.current.settingsInitialCategory).toBe('General');
    expect(result.current.settingsFocusRequest).toEqual({
      targetId: 'setting:model.reasoningEffort',
      nonce: 1,
    });
  });

  it('honors an explicit target scope over the preserved route scope', () => {
    const openPanel = vi.fn(() => true);
    const navigationRef: MutableRefObject<
      SettingsNavigationSyncController | undefined
    > = { current: undefined };

    const { result } = renderHook(() =>
      useSettingsPanelNavigation({
        activePanel: 'settings',
        initialConnectionsSettingsCategory: undefined,
        navigation: undefined,
        navigationRef,
        openPanel,
        closeMobileDrawer: vi.fn(),
        setDaemonStatusTabRequest: vi.fn(),
      }),
    );

    act(() => {
      result.current.handleSettingsNavigationChange({ scope: 'user' });
    });
    expect(result.current.settingsInitialScope).toBe('user');

    act(() => {
      result.current.handleOpenSettingTarget({
        category: 'Model',
        targetId: 'setting:serve.newSessionModel',
        scope: 'workspace',
      });
    });

    expect(openPanel).toHaveBeenLastCalledWith('settings', {
      category: 'Model',
      scope: 'workspace',
    });
    expect(result.current.settingsInitialScope).toBe('workspace');
  });
});
