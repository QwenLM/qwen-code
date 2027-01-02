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
import * as workspaceFileLinkReal from './workspace-file-link';
import * as workspaceFileLinkStub from './workspace-file-link.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './workspace-file-link.ts'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './workspace-file-link.transcript-stub.ts'),
);

describe('workspace-file-link transcript stub parity & wiring', () => {
  it('mirrors every runtime export of workspace-file-link and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(workspaceFileLinkStub).sort()).toEqual(
      Object.keys(workspaceFileLinkReal).sort(),
    );
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });

  it('keeps stubbed link helpers inert without pulling interactive hooks', () => {
    expect(workspaceFileLinkStub.WorkspaceFileLinkOpenerContext).toBeNull();
    expect(workspaceFileLinkStub.parseWorkspaceFileLink()).toBeNull();
    expect(workspaceFileLinkStub.resolveWorkspaceFileLinkCandidates()).toEqual(
      [],
    );
    expect(workspaceFileLinkStub.useWorkspaceFileLinkHandler()).toBeNull();
    expect(workspaceFileLinkStub.renderWorkspaceFileLink()).toBeNull();
    expect(workspaceFileLinkStub.useWorkspaceFileLinkOpener()).toBeNull();
  });
});
