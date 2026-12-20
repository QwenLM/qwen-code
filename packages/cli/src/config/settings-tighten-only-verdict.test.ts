/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { workspaceTightenOnlyVerdict } from './settings.js';
import type { Settings } from './settings.js';

const scopes = (overrides: {
  user?: Settings;
  system?: Settings;
  systemDefaults?: Settings;
}) => ({
  user: overrides.user ?? ({} as Settings),
  system: overrides.system ?? ({} as Settings),
  systemDefaults: overrides.systemDefaults ?? ({} as Settings),
});

describe('workspaceTightenOnlyVerdict', () => {
  it('returns undefined for a key that is not tighten-only', () => {
    expect(
      workspaceTightenOnlyVerdict('fastModel', 'x', scopes({})),
    ).toBeUndefined();
    expect(
      workspaceTightenOnlyVerdict('tools.workflowsEnabled', true, scopes({})),
    ).toBeUndefined();
  });

  it('keeps the only value that turns the workflow lock on', () => {
    expect(
      workspaceTightenOnlyVerdict('tools.workflowNameOnly', true, scopes({})),
    ).toEqual({ kept: true });
    expect(
      workspaceTightenOnlyVerdict('tools.workflowNameOnly', false, scopes({})),
    ).toEqual({ kept: false, reason: 'same' });
  });

  it('drops a loosening value against the User scope', () => {
    expect(
      workspaceTightenOnlyVerdict(
        'tools.workflowNameOnly',
        false,
        scopes({ user: { tools: { workflowNameOnly: true } } as Settings }),
      ),
    ).toEqual({ kept: false, reason: 'looser', against: 'User' });
  });

  it('lets System win outright', () => {
    expect(
      workspaceTightenOnlyVerdict(
        'tools.workflowNameOnly',
        true,
        scopes({ system: { tools: { workflowNameOnly: false } } as Settings }),
      ),
    ).toEqual({ kept: false, reason: 'system-sets' });
  });

  it('compares against User rather than the stricter SystemDefaults', () => {
    // SystemDefaults holds the lock on, User loosened it: a workspace tightening
    // is the one value that would take effect, so it must be kept.
    expect(
      workspaceTightenOnlyVerdict(
        'tools.workflowNameOnly',
        true,
        scopes({
          user: { tools: { workflowNameOnly: false } } as Settings,
          systemDefaults: { tools: { workflowNameOnly: true } } as Settings,
        }),
      ),
    ).toEqual({ kept: true });
  });

  it('ranks cross-session inbound by its own strictness order', () => {
    const against = (userValue: string) =>
      scopes({
        user: { agents: { crossSessionInbound: userValue } } as Settings,
      });
    expect(
      workspaceTightenOnlyVerdict(
        'agents.crossSessionInbound',
        'refuse',
        against('hold'),
      ),
    ).toEqual({ kept: true });
    expect(
      workspaceTightenOnlyVerdict(
        'agents.crossSessionInbound',
        'accept',
        against('hold'),
      ),
    ).toEqual({ kept: false, reason: 'looser', against: 'User' });
    expect(
      workspaceTightenOnlyVerdict(
        'agents.crossSessionInbound',
        'hold',
        against('hold'),
      ),
    ).toEqual({ kept: false, reason: 'same' });
    // Unset means approval-mode parity: stricter than accept, looser than hold.
    expect(
      workspaceTightenOnlyVerdict(
        'agents.crossSessionInbound',
        'hold',
        scopes({}),
      ),
    ).toEqual({ kept: true });
    expect(
      workspaceTightenOnlyVerdict(
        'agents.crossSessionInbound',
        'accept',
        scopes({}),
      ),
    ).toEqual({ kept: false, reason: 'looser', against: 'default' });
  });

  it('ranks unset cross-session messaging with the default-on value', () => {
    expect(
      workspaceTightenOnlyVerdict(
        'agents.crossSessionMessaging',
        false,
        scopes({}),
      ),
    ).toEqual({ kept: true });
    expect(
      workspaceTightenOnlyVerdict(
        'agents.crossSessionMessaging',
        true,
        scopes({}),
      ),
    ).toEqual({ kept: false, reason: 'same' });
  });
});
