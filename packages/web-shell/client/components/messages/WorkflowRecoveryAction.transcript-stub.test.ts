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
import * as recoveryReal from './WorkflowRecoveryAction';
import * as recoveryStub from './WorkflowRecoveryAction.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './WorkflowRecoveryAction.tsx'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './WorkflowRecoveryAction.transcript-stub.ts'),
);

describe('WorkflowRecoveryAction transcript stub parity & wiring', () => {
  it('mirrors every runtime export of WorkflowRecoveryAction and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(recoveryStub).sort()).toEqual(
      Object.keys(recoveryReal).sort(),
    );
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });

  it('renders null without pulling interactive dialog code', () => {
    expect(recoveryStub.WorkflowRecoveryAction()).toBeNull();
  });
});
