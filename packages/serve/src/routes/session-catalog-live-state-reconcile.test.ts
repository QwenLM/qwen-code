/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { createLiveStateCatalogReconciler } from './session-catalog.js';

const mocks = vi.hoisted(() => ({
  reconcile: vi.fn(),
}));

vi.mock('../server/session-list.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/session-list.js')>()),
  reconcileWorkspaceSessionListCache: mocks.reconcile,
}));

const scope = {
  runtimeBaseDir: '/runtime',
  workspaceCwd: '/workspace',
};
const targetScope = {
  sessionRuntimeBaseDir: scope.runtimeBaseDir,
  workspaceCwd: scope.workspaceCwd,
};

function makeSummary(
  sessionId: string,
  overrides: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary {
  return {
    sessionId,
    workspaceCwd: scope.workspaceCwd,
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    clientCount: 0,
    hasActivePrompt: false,
    ...overrides,
  };
}

function makeBridge(): AcpSessionBridge {
  return {} as AcpSessionBridge;
}

describe('createLiveStateCatalogReconciler', () => {
  beforeEach(() => {
    mocks.reconcile.mockClear();
  });

  it('reconciles both active and archived scopes on first exposure, even with no live sessions', () => {
    const target = { bridge: makeBridge(), ...targetScope };
    const prepare = createLiveStateCatalogReconciler();
    const commit = prepare(target, { generation: 'g1', revision: 0 }, [
      makeSummary('s1'),
      makeSummary('s2'),
    ]);
    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).toHaveBeenNthCalledWith(1, {
      ...scope,
      archiveStates: ['active'],
      sessionIds: ['s1', 's2'],
    });
    expect(mocks.reconcile).toHaveBeenNthCalledWith(2, {
      ...scope,
      archiveStates: ['archived'],
    });
    commit();

    mocks.reconcile.mockClear();
    const emptyTarget = { bridge: makeBridge(), ...targetScope };
    prepare(emptyTarget, { generation: 'g2', revision: 0 }, [])();
    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).toHaveBeenNthCalledWith(1, {
      ...scope,
      archiveStates: ['active'],
      sessionIds: [],
    });
    expect(mocks.reconcile).toHaveBeenNthCalledWith(2, {
      ...scope,
      archiveStates: ['archived'],
    });
  });

  it('reconciles both scopes when a revision bump occurs with no live summary change (persisted-only mutation)', () => {
    const target = { bridge: makeBridge(), ...targetScope };
    const prepare = createLiveStateCatalogReconciler();
    prepare(target, { generation: 'g1', revision: 0 }, [
      makeSummary('s1'),
      makeSummary('s2'),
    ])();
    mocks.reconcile.mockClear();

    // No revision change -> skip reconcile.
    prepare(target, { generation: 'g1', revision: 0 }, [
      makeSummary('s1'),
      makeSummary('s2'),
    ])();
    expect(mocks.reconcile).not.toHaveBeenCalled();

    // Explicit revision bump without any live summary change -> directory-level
    // reconcile for both active and archived scopes.
    prepare(target, { generation: 'g1', revision: 1 }, [
      makeSummary('s1'),
      makeSummary('s2'),
    ])();
    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).toHaveBeenNthCalledWith(1, {
      ...scope,
      archiveStates: ['active'],
      sessionIds: [],
    });
    expect(mocks.reconcile).toHaveBeenNthCalledWith(2, {
      ...scope,
      archiveStates: ['archived'],
    });
  });

  it('marks only the session whose persisted metadata transitioned and never archives', () => {
    const target = { bridge: makeBridge(), ...targetScope };
    const prepare = createLiveStateCatalogReconciler();
    prepare(target, { generation: 'g1', revision: 0 }, [
      makeSummary('s1'),
      makeSummary('s2'),
    ])();
    mocks.reconcile.mockClear();

    prepare(target, { generation: 'g1', revision: 1 }, [
      makeSummary('s1', { displayName: 'renamed' }),
      makeSummary('s2'),
    ])();

    expect(mocks.reconcile).toHaveBeenCalledTimes(1);
    expect(mocks.reconcile).toHaveBeenCalledWith({
      ...scope,
      archiveStates: ['active'],
      sessionIds: ['s1'],
    });
  });

  it('ignores purely live volatile fields at unchanged revision, yet still reconciles when revision also advances', () => {
    const target = { bridge: makeBridge(), ...targetScope };
    const prepare = createLiveStateCatalogReconciler();
    prepare(target, { generation: 'g1', revision: 0 }, [
      makeSummary('s1', { clientCount: 1, hasActivePrompt: false }),
    ])();
    mocks.reconcile.mockClear();

    // Production AcpSessionBridge does not advance catalogVersion.revision on
    // clientCount / hasActivePrompt transitions -> zero reconcile.
    prepare(target, { generation: 'g1', revision: 0 }, [
      makeSummary('s1', { clientCount: 2, hasActivePrompt: true }),
    ])();
    expect(mocks.reconcile).not.toHaveBeenCalled();

    // If a persisted-only mutation bumps revision in the same poll window as a
    // volatile transition, both scopes must still reconcile rather than being
    // masked by the volatile change.
    prepare(target, { generation: 'g1', revision: 1 }, [
      makeSummary('s1', { clientCount: 1, hasActivePrompt: false }),
    ])();
    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).toHaveBeenNthCalledWith(1, {
      ...scope,
      archiveStates: ['active'],
      sessionIds: [],
    });
    expect(mocks.reconcile).toHaveBeenNthCalledWith(2, {
      ...scope,
      archiveStates: ['archived'],
    });
  });

  it('reconciles archived only for removed membership and active for added/removed ids', () => {
    const target = { bridge: makeBridge(), ...targetScope };
    const prepare = createLiveStateCatalogReconciler();
    prepare(target, { generation: 'g1', revision: 0 }, [
      makeSummary('s1'),
      makeSummary('s2'),
    ])();
    mocks.reconcile.mockClear();

    prepare(target, { generation: 'g1', revision: 1 }, [
      makeSummary('s1'),
      makeSummary('s3'),
    ])();

    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).toHaveBeenNthCalledWith(1, {
      ...scope,
      archiveStates: ['active'],
      sessionIds: ['s3', 's2'],
    });
    expect(mocks.reconcile).toHaveBeenNthCalledWith(2, {
      ...scope,
      archiveStates: ['archived'],
      sessionIds: ['s2'],
    });
  });

  it('re-applies unreconciled changes when the commit callback is not invoked', () => {
    const target = { bridge: makeBridge(), ...targetScope };
    const prepare = createLiveStateCatalogReconciler();
    prepare(target, { generation: 'g1', revision: 0 }, [makeSummary('s1')])();
    mocks.reconcile.mockClear();

    const summary = makeSummary('s1', {
      updatedAt: '2026-06-01T00:05:00.000Z',
    });
    prepare(target, { generation: 'g1', revision: 1 }, [summary]);
    prepare(target, { generation: 'g1', revision: 1 }, [summary]);

    expect(mocks.reconcile).toHaveBeenCalledTimes(2);
    expect(mocks.reconcile).toHaveBeenNthCalledWith(1, {
      ...scope,
      archiveStates: ['active'],
      sessionIds: ['s1'],
    });
    expect(mocks.reconcile).toHaveBeenNthCalledWith(2, {
      ...scope,
      archiveStates: ['active'],
      sessionIds: ['s1'],
    });
  });
});
