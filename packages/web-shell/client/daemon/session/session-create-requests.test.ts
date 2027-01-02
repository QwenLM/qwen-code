/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildCreateSessionOverrides,
  buildDetachedSessionCreateRequest,
  buildStandaloneCreateOverrides,
} from './session-create-requests';

describe('session-create-requests', () => {
  it('forwards modelServiceId and planMode and omits undefined overrides', () => {
    expect(
      buildCreateSessionOverrides({
        modelServiceId: 'qwen4-max',
        approvalMode: 'yolo',
        planMode: true,
        sourceType: 'default',
        persistReasoningPreference: true,
      }),
    ).toEqual({
      modelServiceId: 'qwen4-max',
      approvalMode: 'yolo',
      planMode: true,
      sourceType: 'default',
      persistReasoningPreference: true,
    });
    expect(buildCreateSessionOverrides()).toEqual({});
    expect(buildCreateSessionOverrides({ planMode: false })).toEqual({
      planMode: false,
    });
  });

  it('forwards folded displayName and titleSource and omits them when undefined', () => {
    expect(
      buildCreateSessionOverrides({
        displayName: 'Fix mobile header',
        titleSource: 'auto',
      }),
    ).toEqual({
      displayName: 'Fix mobile header',
      titleSource: 'auto',
    });
    expect(
      buildCreateSessionOverrides({
        displayName: 'Carried title',
        titleSource: 'manual',
      }),
    ).toEqual({
      displayName: 'Carried title',
      titleSource: 'manual',
    });
    expect(buildCreateSessionOverrides({ titleSource: 'auto' })).toEqual({
      titleSource: 'auto',
    });
    expect(buildCreateSessionOverrides()).toEqual({});
  });

  it('narrows standalone overrides to the subset the endpoint accepts', () => {
    expect(
      buildStandaloneCreateOverrides({
        modelServiceId: 'qwen4-max',
        approvalMode: 'yolo',
        startupConfig: { modelServiceId: 'qwen4-max' },
      }),
    ).toEqual({
      modelServiceId: 'qwen4-max',
      approvalMode: 'yolo',
      startupConfig: { modelServiceId: 'qwen4-max' },
    });
    expect(buildStandaloneCreateOverrides()).toEqual({});
  });

  it('drops workspace-only keys the exact-body standalone endpoint would reject', () => {
    // Callers hand this the full create-options object, so the runtime value
    // carries more keys than the declared parameter type admits.
    const fullCreateOptions = {
      modelServiceId: 'qwen4-max',
      approvalMode: 'yolo' as const,
      sourceType: 'default',
      planMode: true,
      persistReasoningPreference: true,
      displayName: 'x',
      titleSource: 'auto' as const,
      worktree: { slug: 'wt' },
      branch: { name: 'feature' },
    };
    expect(buildStandaloneCreateOverrides(fullCreateOptions)).toEqual({
      modelServiceId: 'qwen4-max',
      approvalMode: 'yolo',
    });
  });

  it('pins thread scope and workspace on the detached create request', () => {
    expect(
      buildDetachedSessionCreateRequest({ sourceType: 'default' }, '/work/a', {
        planMode: true,
        approvalMode: 'yolo',
      }),
    ).toEqual({
      sourceType: 'default',
      sessionScope: 'thread',
      workspaceCwd: '/work/a',
      planMode: true,
      approvalMode: 'yolo',
    });
  });
});
