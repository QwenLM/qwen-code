/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ManagedModelOption } from './managed-agent-provider';
import {
  carryManagedReasoningEffort,
  isManagedReasoningEffort,
  isManagedReasoningSelection,
  managedModelSupportsEffort,
  resolveManagedReasoningSelection,
  toManagedReasoningControls,
  toManagedReasoningPreview,
} from './managed-reasoning-controls';

const tieredDisableable: ManagedModelOption = {
  modelId: 'tiered-off',
  label: 'Tiered Off',
  reasoningEfforts: ['low', 'medium', 'high'],
  reasoning: {
    canDisable: true,
    toggleOnly: false,
    defaultEffort: 'medium',
  },
};

const tieredMandatory: ManagedModelOption = {
  modelId: 'tiered-on',
  label: 'Tiered Mandatory',
  reasoningEfforts: ['low', 'medium', 'high'],
  reasoning: {
    canDisable: false,
    toggleOnly: false,
    defaultEffort: 'high',
  },
};

const toggleDisableable: ManagedModelOption = {
  modelId: 'toggle-off',
  label: 'Toggle Off',
  reasoning: {
    canDisable: true,
    toggleOnly: true,
  },
};

const toggleMandatory: ManagedModelOption = {
  modelId: 'toggle-on',
  label: 'Toggle Mandatory',
  reasoning: {
    canDisable: false,
    toggleOnly: true,
  },
};

const legacyEffortsOnly: ManagedModelOption = {
  modelId: 'legacy-efforts',
  label: 'Legacy Efforts',
  reasoningEfforts: ['low', 'high'],
};

const plainModel: ManagedModelOption = {
  modelId: 'plain',
  label: 'Plain Model',
};

describe('managed-reasoning-controls', () => {
  it('validates reasoning effort and selection values', () => {
    expect(isManagedReasoningEffort('low')).toBe(true);
    expect(isManagedReasoningEffort('max')).toBe(true);
    expect(isManagedReasoningEffort('none')).toBe(false);
    expect(isManagedReasoningEffort('default')).toBe(false);
    expect(isManagedReasoningSelection('none')).toBe(true);
    expect(isManagedReasoningSelection('high')).toBe(true);
    expect(isManagedReasoningSelection('default')).toBe(false);
    expect(isManagedReasoningSelection(undefined)).toBe(false);
  });

  it('checks per-model effort support matching server catalog rules', () => {
    expect(managedModelSupportsEffort(tieredDisableable, 'none')).toBe(true);
    expect(managedModelSupportsEffort(tieredDisableable, 'high')).toBe(true);
    expect(managedModelSupportsEffort(tieredDisableable, 'max')).toBe(false);
    expect(managedModelSupportsEffort(tieredMandatory, 'none')).toBe(false);
    expect(managedModelSupportsEffort(tieredMandatory, 'medium')).toBe(true);
    expect(managedModelSupportsEffort(toggleDisableable, 'none')).toBe(true);
    expect(managedModelSupportsEffort(toggleDisableable, 'high')).toBe(false);
    expect(managedModelSupportsEffort(toggleMandatory, 'none')).toBe(false);
    expect(managedModelSupportsEffort(legacyEffortsOnly, 'none')).toBe(false);
    expect(managedModelSupportsEffort(legacyEffortsOnly, 'low')).toBe(true);
    expect(managedModelSupportsEffort(plainModel, 'none')).toBe(false);
    expect(managedModelSupportsEffort(plainModel, 'low')).toBe(false);
  });

  it('carries compatible reasoning effort across model switches and drops unsupported values', () => {
    expect(carryManagedReasoningEffort(tieredDisableable, 'none', true)).toBe(
      'none',
    );
    expect(carryManagedReasoningEffort(toggleDisableable, 'none', true)).toBe(
      'none',
    );
    expect(
      carryManagedReasoningEffort(tieredMandatory, 'none', true),
    ).toBeUndefined();
    expect(
      carryManagedReasoningEffort(legacyEffortsOnly, 'none', true),
    ).toBeUndefined();
    expect(
      carryManagedReasoningEffort(plainModel, 'none', true),
    ).toBeUndefined();
    expect(carryManagedReasoningEffort(tieredMandatory, 'high', true)).toBe(
      'high',
    );
    expect(
      carryManagedReasoningEffort(toggleDisableable, 'high', true),
    ).toBeUndefined();
    expect(
      carryManagedReasoningEffort(tieredDisableable, 'none', false),
    ).toBeUndefined();
  });

  it('maps tiered, toggle-only, mandatory, and legacy models to DaemonReasoningControls', () => {
    expect(
      toManagedReasoningControls(tieredDisableable, undefined, true),
    ).toEqual({
      enabled: true,
      effort: 'medium',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
    });
    expect(toManagedReasoningControls(tieredDisableable, 'none', true)).toEqual(
      {
        enabled: false,
        effort: 'medium',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
    );
    expect(toManagedReasoningControls(tieredDisableable, 'high', true)).toEqual(
      {
        enabled: true,
        effort: 'high',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
    );
    expect(
      toManagedReasoningControls(tieredMandatory, undefined, true),
    ).toEqual({
      enabled: true,
      effort: 'high',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      canDisable: false,
    });
    expect(
      toManagedReasoningControls(toggleDisableable, undefined, true),
    ).toEqual({
      enabled: true,
      effort: 'default',
      efforts: [],
    });
    expect(toManagedReasoningControls(toggleDisableable, 'none', true)).toEqual(
      {
        enabled: false,
        effort: 'default',
        efforts: [],
      },
    );
    expect(
      toManagedReasoningControls(toggleMandatory, undefined, true),
    ).toEqual({
      enabled: true,
      effort: 'default',
      efforts: [],
      canDisable: false,
    });
    expect(
      toManagedReasoningControls(legacyEffortsOnly, undefined, true),
    ).toEqual({
      enabled: true,
      effort: 'default',
      efforts: ['low', 'high'],
      canDisable: false,
    });
    expect(toManagedReasoningControls(legacyEffortsOnly, 'low', true)).toEqual({
      enabled: true,
      effort: 'low',
      efforts: ['low', 'high'],
      canDisable: false,
    });
    expect(toManagedReasoningControls(plainModel, undefined, true)).toBe(
      undefined,
    );
    expect(
      toManagedReasoningControls(tieredDisableable, 'none', false),
    ).toBeUndefined();
    expect(toManagedReasoningPreview(toggleDisableable, true)).toEqual({
      enabled: true,
      effort: 'default',
      efforts: [],
    });
    expect(toManagedReasoningPreview(plainModel, true)).toBeUndefined();
  });

  it('resolves UI ReasoningSelection to Managed API values', () => {
    expect(
      resolveManagedReasoningSelection(toggleDisableable, 'none', true),
    ).toEqual({ valid: true, reasoningEffort: 'none' });
    expect(
      resolveManagedReasoningSelection(toggleDisableable, 'default', true),
    ).toEqual({ valid: true, reasoningEffort: undefined });
    expect(
      resolveManagedReasoningSelection(toggleDisableable, 'high', true),
    ).toEqual({ valid: false });
    expect(
      resolveManagedReasoningSelection(tieredDisableable, 'none', true),
    ).toEqual({ valid: true, reasoningEffort: 'none' });
    expect(
      resolveManagedReasoningSelection(tieredDisableable, 'high', true),
    ).toEqual({ valid: true, reasoningEffort: 'high' });
    expect(
      resolveManagedReasoningSelection(tieredMandatory, 'none', true),
    ).toEqual({ valid: false });
    expect(
      resolveManagedReasoningSelection(legacyEffortsOnly, 'none', true),
    ).toEqual({ valid: false });
    expect(
      resolveManagedReasoningSelection(plainModel, 'default', true),
    ).toEqual({ valid: false });
    expect(
      resolveManagedReasoningSelection(tieredDisableable, 'high', false),
    ).toEqual({ valid: false });
  });
});
