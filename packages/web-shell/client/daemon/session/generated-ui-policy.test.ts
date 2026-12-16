/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import { isGeneratedUiPolicyEvent } from './generated-ui-policy.js';

describe('isGeneratedUiPolicyEvent', () => {
  it.each([
    'workspace.tool.toggled',
    'workspace.mcp.server_changed',
    'workspace.mcp.server_restarted',
    'workspace.extensions.changed',
  ])('treats %s as a policy change', (type) => {
    expect(isGeneratedUiPolicyEvent({ type })).toBe(true);
  });

  it.each([
    'settings_reloaded',
    'mcp',
    'mcp.servers',
    'mcpServers',
    'mcpServers.foo',
    'tools',
    'tools.disabled',
  ])('treats settings key %s as a policy change', (key) => {
    expect(
      isGeneratedUiPolicyEvent({ type: 'workspace.settings.changed', key }),
    ).toBe(true);
  });

  it('does not treat a session-scoped approval-mode change as a policy change', () => {
    expect(
      isGeneratedUiPolicyEvent({
        type: 'workspace.settings.changed',
        key: 'tools.approvalMode',
      }),
    ).toBe(false);
  });

  it.each(['ui.theme', 'experimental.sessionWorkflow', undefined])(
    'ignores non-policy settings key %s',
    (key) => {
      expect(
        isGeneratedUiPolicyEvent({ type: 'workspace.settings.changed', key }),
      ).toBe(false);
    },
  );

  it('ignores unrelated event types even when they carry a policy key', () => {
    expect(
      isGeneratedUiPolicyEvent({ type: 'turn_complete', key: 'tools' }),
    ).toBe(false);
  });
});
