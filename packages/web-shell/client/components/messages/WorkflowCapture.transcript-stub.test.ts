// @vitest-environment node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { resolve } from 'node:path';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_STUBS } from '../../../vite.lib.config';
import * as workflowCaptureReal from './WorkflowCapture';
import * as workflowCaptureStub from './WorkflowCapture.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './WorkflowCapture.tsx'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './WorkflowCapture.transcript-stub.ts'),
);

describe('WorkflowCapture transcript stub parity & wiring', () => {
  it('mirrors every runtime export of WorkflowCapture and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(workflowCaptureStub).sort()).toEqual(
      Object.keys(workflowCaptureReal).sort(),
    );
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });

  it('keeps stubbed capture helpers inert', () => {
    expect(workflowCaptureStub.canCaptureWorkflow()).toBe(false);
    expect(workflowCaptureStub.WorkflowCapture()).toBeNull();
  });
});
