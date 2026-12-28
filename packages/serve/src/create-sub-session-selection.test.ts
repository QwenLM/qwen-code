/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  confirmRequestedReasoningEffortApplied,
  requireLinkedRequestedReasoningEffort,
  withRequestedSubSessionSelection,
} from './create-sub-session-selection.js';

describe('withRequestedSubSessionSelection', () => {
  const resolved = {
    modelServiceId: 'parent(openai)',
    reasoningEffort: 'high' as const,
  };

  it('passes an explicit model without wrapping it in startupConfig', () => {
    expect(
      withRequestedSubSessionSelection(resolved, 'model-x', undefined),
    ).toEqual({ modelServiceId: 'model-x' });
  });

  it('keeps inherited startupConfig when the tool omits model and effort', () => {
    expect(
      withRequestedSubSessionSelection(resolved, undefined, undefined),
    ).toEqual({ startupConfig: resolved });
  });

  it('returns nothing when there is no resolved or requested selection', () => {
    expect(
      withRequestedSubSessionSelection(undefined, undefined, undefined),
    ).toEqual({});
  });

  it('applies explicit effort on the inherited model', () => {
    expect(
      withRequestedSubSessionSelection(resolved, undefined, 'low'),
    ).toEqual({
      startupConfig: {
        modelServiceId: 'parent(openai)',
        reasoningEffort: 'low',
      },
    });
  });

  it('applies model and effort together via startupConfig', () => {
    expect(
      withRequestedSubSessionSelection(resolved, 'model-x', 'none'),
    ).toEqual({
      startupConfig: {
        modelServiceId: 'model-x',
        reasoningEffort: 'none',
      },
    });
  });

  it('refuses effort when no model can be resolved', () => {
    expect(() =>
      withRequestedSubSessionSelection(undefined, undefined, 'high'),
    ).toThrow(/reasoningEffort requires a model/i);
  });
});

describe('confirmRequestedReasoningEffortApplied', () => {
  it('accepts a matching applied effort', () => {
    expect(() =>
      confirmRequestedReasoningEffortApplied(
        'low',
        { modelServiceId: 'm', reasoningEffort: 'low' },
        'low',
      ),
    ).not.toThrow();
  });

  it('refuses when the child applied a different effort', () => {
    expect(() =>
      confirmRequestedReasoningEffortApplied(
        'low',
        { modelServiceId: 'm', reasoningEffort: 'low' },
        'high',
      ),
    ).toThrow(/did not confirm the requested reasoning effort/);
  });
});

describe('requireLinkedRequestedReasoningEffort', () => {
  it('allows effort when the target advertises support', () => {
    expect(() =>
      requireLinkedRequestedReasoningEffort('devbox', 'low', true),
    ).not.toThrow();
  });

  it('refuses effort when the target daemon is too old', () => {
    expect(() =>
      requireLinkedRequestedReasoningEffort('devbox', 'low', undefined),
    ).toThrow(/does not support per-launch reasoning effort/);
  });
});
