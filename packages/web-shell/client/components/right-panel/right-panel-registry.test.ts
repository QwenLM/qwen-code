/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildPluginRightPanelTabId,
  getRightPanelTabSpec,
  isKeepAliveRightPanelTabKind,
  isPersistableRightPanelTabKind,
  isPluginRightPanelTabId,
  isWorkspaceScopedRightPanelTabKind,
  PLUGIN_RIGHT_PANEL_TAB_PREFIX,
  RIGHT_PANEL_TAB_SPECS,
  type BuiltinRightPanelTabKind,
} from './right-panel-registry';

describe('right-panel-registry', () => {
  it('declares matching kind metadata for every built-in tab spec', () => {
    for (const [key, spec] of Object.entries(RIGHT_PANEL_TAB_SPECS)) {
      expect(spec.kind).toBe(key);
      expect(getRightPanelTabSpec(spec.kind)).toBe(spec);
    }
  });

  it('tracks workspace-scoped, keep-alive, and ephemeral tab sets accurately', () => {
    const kinds = Object.keys(
      RIGHT_PANEL_TAB_SPECS,
    ) as BuiltinRightPanelTabKind[];

    expect(kinds.filter(isWorkspaceScopedRightPanelTabKind).sort()).toEqual([
      'artifact',
      'file',
      'pr',
      'review',
      'scheduled_task',
    ]);

    expect(kinds.filter(isKeepAliveRightPanelTabKind).sort()).toEqual([
      'files',
      'sub_sessions',
      'terminal',
      'web_preview',
    ]);

    expect(
      kinds.filter((kind) => !isPersistableRightPanelTabKind(kind)).sort(),
    ).toEqual(['session', 'source']);

    expect(getRightPanelTabSpec('session').hidesTabIcon).toBe(true);
    expect(getRightPanelTabSpec('artifact').usesArtifactIconChrome).toBe(true);
  });

  it('encodes and recognizes namespaced plugin right-panel tab ids', () => {
    const singletonId = buildPluginRightPanelTabId('metrics');
    expect(singletonId).toBe(`${PLUGIN_RIGHT_PANEL_TAB_PREFIX}metrics`);
    expect(isPluginRightPanelTabId(singletonId)).toBe(true);

    const instanceId = buildPluginRightPanelTabId(' metrics ', ' run-42 ');
    expect(instanceId).toBe(`${PLUGIN_RIGHT_PANEL_TAB_PREFIX}metrics:run-42`);
    expect(isPluginRightPanelTabId(instanceId)).toBe(true);

    expect(isPluginRightPanelTabId('files')).toBe(false);
    expect(isPluginRightPanelTabId('review')).toBe(false);
  });
});
