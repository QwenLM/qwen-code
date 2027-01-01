/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  canOfferOverviewStackRetarget,
  canSendOverviewStackRetargetToWorkspace,
  canUseWorkspaceMutation,
  isPrimaryWorkspace,
  isRegisteredTrustedWorkspace,
  type OverviewStackRetargetGate,
} from './retarget-eligibility';

function workspace(
  overrides: Partial<DaemonWorkspaceCapability> = {},
): DaemonWorkspaceCapability {
  return {
    id: 'ws',
    cwd: '/ws',
    primary: false,
    trusted: true,
    ...overrides,
  };
}

describe('overview retarget workspace eligibility', () => {
  it('accepts a trusted non-live primary or qualified secondary workspace', () => {
    expect(
      canSendOverviewStackRetargetToWorkspace({
        connectionWorkspaceCwd: '/primary',
        registeredWorkspaces: [
          workspace({ id: 'primary', cwd: '/primary', primary: true }),
        ],
        workspaceCatalogAdvertised: true,
        primaryCwd: '/primary',
        workspaceQualifiedRestCoreEnabled: false,
      }),
    ).toBe(true);
    expect(
      canSendOverviewStackRetargetToWorkspace({
        connectionWorkspaceCwd: '/secondary',
        registeredWorkspaces: [
          workspace({ id: 'secondary', cwd: '/secondary' }),
        ],
        workspaceCatalogAdvertised: true,
        primaryCwd: '/primary',
        workspaceQualifiedRestCoreEnabled: true,
      }),
    ).toBe(true);
  });

  it('accepts the legacy primary fallback only when the catalog is absent', () => {
    expect(
      canSendOverviewStackRetargetToWorkspace({
        connectionWorkspaceCwd: '/primary',
        registeredWorkspaces: undefined,
        workspaceCatalogAdvertised: false,
        primaryCwd: '/primary',
        workspaceQualifiedRestCoreEnabled: false,
      }),
    ).toBe(true);
    expect(
      canSendOverviewStackRetargetToWorkspace({
        connectionWorkspaceCwd: '/primary',
        registeredWorkspaces: [],
        workspaceCatalogAdvertised: true,
        primaryCwd: '/primary',
        workspaceQualifiedRestCoreEnabled: false,
      }),
    ).toBe(false);
    expect(
      canSendOverviewStackRetargetToWorkspace({
        connectionWorkspaceCwd: '/other',
        registeredWorkspaces: undefined,
        workspaceCatalogAdvertised: false,
        primaryCwd: '/primary',
        workspaceQualifiedRestCoreEnabled: false,
      }),
    ).toBe(false);
  });

  it.each([
    ['untrusted primary', { trusted: false, primary: true }],
    ['live workspace', { primary: true, kind: 'live' as const }],
    ['unqualified secondary', { primary: false }],
  ])('withholds %s', (_label, overrides) => {
    expect(
      canSendOverviewStackRetargetToWorkspace({
        connectionWorkspaceCwd: '/ws',
        registeredWorkspaces: [workspace(overrides)],
        workspaceCatalogAdvertised: true,
        primaryCwd: '/ws',
        workspaceQualifiedRestCoreEnabled: false,
      }),
    ).toBe(false);
  });

  it('withholds a mismatched locked overview workspace or missing connection cwd', () => {
    const base = {
      connectionWorkspaceCwd: '/ws',
      registeredWorkspaces: [workspace({ cwd: '/ws' })],
      workspaceCatalogAdvertised: true,
      primaryCwd: '/ws',
      workspaceQualifiedRestCoreEnabled: true,
    };
    expect(
      canSendOverviewStackRetargetToWorkspace({
        ...base,
        overviewWorkspaceCwd: '/other',
      }),
    ).toBe(false);
    expect(
      canSendOverviewStackRetargetToWorkspace({
        ...base,
        connectionWorkspaceCwd: undefined,
      }),
    ).toBe(false);
  });

  it('keeps shared card predicates aligned with the workspace gate', () => {
    const entries = [
      workspace({ id: 'primary', cwd: '/primary', primary: true }),
    ];
    expect(isPrimaryWorkspace(entries, true, '/primary', '/primary')).toBe(
      true,
    );
    expect(isRegisteredTrustedWorkspace(entries, '/primary')).toBe(true);
    expect(
      canUseWorkspaceMutation({
        registeredWorkspaces: entries,
        workspaceCatalogAdvertised: true,
        primaryCwd: '/primary',
        workspaceQualifiedRestCoreEnabled: false,
        workspaceCwd: '/primary',
      }),
    ).toBe(true);
  });
});

describe('overview retarget global gate', () => {
  const open: OverviewStackRetargetGate = {
    sendAvailable: true,
    managedMode: false,
    sessionWriteBlocked: false,
    sidebarSwitchingSession: false,
    missingSessionState: false,
    connectionStatus: 'connected',
    runtimeStopped: false,
    goalBlocked: false,
    lockedWorkspaceTrusted: true,
  };

  it('allows an open gate', () => {
    expect(canOfferOverviewStackRetarget(open)).toBe(true);
  });

  it.each<[string, Partial<OverviewStackRetargetGate>]>([
    ['send capability unavailable', { sendAvailable: false }],
    ['managed mode', { managedMode: true }],
    ['session write blocked', { sessionWriteBlocked: true }],
    ['sidebar switching session', { sidebarSwitchingSession: true }],
    ['missing session state', { missingSessionState: true }],
    ['disconnected status', { connectionStatus: 'disconnected' }],
    ['runtime stopped', { runtimeStopped: true }],
    ['goal gate blocked', { goalBlocked: true }],
    ['locked workspace untrusted', { lockedWorkspaceTrusted: false }],
  ])('blocks on %s', (_label, override) => {
    expect(canOfferOverviewStackRetarget({ ...open, ...override })).toBe(false);
  });
});
