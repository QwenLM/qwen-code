// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AutofixPrFleetContextValue } from './AutofixPrContext';
import type {
  AutofixPrStartClient,
  FleetAuditTriggerResult,
} from './autofix-pr-start-client';
import {
  useAutofixPrFleet,
  type UseAutofixPrFleetOptions,
} from './use-autofix-pr-fleet';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

function mountHook(options: UseAutofixPrFleetOptions) {
  let latest!: AutofixPrFleetContextValue;
  function Harness({ opts }: { opts: UseAutofixPrFleetOptions }) {
    latest = useAutofixPrFleet(opts);
    return null;
  }
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<Harness opts={options} />);
  });
  return {
    get current() {
      return latest;
    },
    rerender(next: UseAutofixPrFleetOptions) {
      act(() => {
        root!.render(<Harness opts={next} />);
      });
    },
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('useAutofixPrFleet triggerAudit', () => {
  it('triggers audit, deduplicates in-flight PR keys, sets notice, and reloads fleet without falling back to primary cwd', async () => {
    let resolveTrigger!: (res: FleetAuditTriggerResult) => void;
    const triggerAudit = vi.fn(
      () =>
        new Promise<FleetAuditTriggerResult>((resolve) => {
          resolveTrigger = resolve;
        }),
    );
    const getFleet = vi.fn().mockResolvedValue({
      supported: true,
      snapshot: {
        paused: false,
        running: 0,
        maxConcurrent: 3,
        queued: 0,
        items: [],
      },
    });
    const startClient: AutofixPrStartClient = {
      startWatch: vi.fn().mockResolvedValue({ ok: true, queued: false }),
      getFleet,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
      triggerAudit,
    };

    const hook = mountHook({
      enabled: true,
      activeView: true,
      startClient,
      workspaces: [
        { id: 'ws-primary', cwd: '/repo/primary', primary: true },
        { id: 'ws-secondary', cwd: '/repo/secondary', trusted: true },
      ],
      fallbackPrimaryCwd: '/repo/primary',
      reloadWatches: vi.fn().mockResolvedValue(undefined),
      fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
      fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
    });
    await flush();

    expect(hook.current.fleetApiAvailable).toBe(true);
    expect(hook.current.auditMutationAvailable).toBe(true);

    // Fire twice for the same PR while in flight -> deduplicated to 1 call.
    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = hook.current.triggerAudit!({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceCwd: '/repo/secondary',
        force: true,
      });
      p2 = hook.current.triggerAudit!({
        sessionId: 'sess-42',
        prKey: 'github.com/acme/widgets#42',
        workspaceCwd: '/repo/secondary',
        force: true,
      });
    });

    expect(triggerAudit).toHaveBeenCalledTimes(1);
    expect(triggerAudit).toHaveBeenCalledWith({
      sessionId: 'sess-42',
      prKey: 'github.com/acme/widgets#42',
      workspaceId: 'ws-secondary',
      workspaceCwd: '/repo/secondary',
      force: true,
    });
    expect(
      hook.current.pendingAuditPrKeys?.has('github.com/acme/widgets#42'),
    ).toBe(true);

    await act(async () => {
      resolveTrigger({
        ok: true,
        supported: true,
        response: {
          ok: true,
          status: 'started',
          auditSessionId: 'audit-sess-42',
          prKey: 'github.com/acme/widgets#42',
        },
      });
      await Promise.all([p1, p2]);
    });
    await flush();

    expect(hook.current.pendingAuditPrKeys?.size).toBe(0);
    expect(hook.current.lastNotice).toEqual({
      kind: 'audit_triggered',
      status: 'started',
      prKey: 'github.com/acme/widgets#42',
    });
    expect(getFleet).toHaveBeenCalledTimes(2);
  });

  it.each([404, 405, 501])(
    'silently latches auditMutationAvailable=false on %i with no error notice and resets on client change',
    async (status) => {
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const triggerAudit = vi.fn().mockResolvedValue({
        ok: false,
        supported: false,
        status,
      });
      const client1: AutofixPrStartClient = {
        startWatch: vi.fn(),
        getFleet: vi.fn().mockResolvedValue({
          supported: true,
          snapshot: {
            paused: false,
            running: 0,
            maxConcurrent: 2,
            queued: 0,
            items: [],
          },
        }),
        pauseFleet: vi.fn(),
        resumeFleet: vi.fn(),
        triggerAudit,
      };

      const baseOpts: UseAutofixPrFleetOptions = {
        enabled: true,
        activeView: true,
        startClient: client1,
        reloadWatches: vi.fn().mockResolvedValue(undefined),
        fallbackStartInSession: vi.fn().mockResolvedValue(undefined),
        fallbackStartInNewSession: vi.fn().mockResolvedValue(undefined),
      };
      const hook = mountHook(baseOpts);
      await flush();

      await act(async () => {
        await hook.current.triggerAudit!({
          sessionId: 'sess-1',
          prKey: 'github.com/acme/widgets#1',
          workspaceId: 'ws-1',
        });
      });

      expect(hook.current.auditMutationAvailable).toBe(false);
      expect(hook.current.lastNotice).toBeNull();
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      // Subsequent call after latch is a no-op.
      await act(async () => {
        await hook.current.triggerAudit!({
          sessionId: 'sess-1',
          prKey: 'github.com/acme/widgets#1',
          workspaceId: 'ws-1',
        });
      });
      expect(triggerAudit).toHaveBeenCalledTimes(1);

      // Switching client resets auditMutationAvailable.
      const client2: AutofixPrStartClient = {
        ...client1,
        triggerAudit: vi.fn().mockResolvedValue({
          ok: false,
          supported: true,
          status: 403,
          code: 'workspace_untrusted',
          error: 'Target workspace is not trusted',
        }),
      };
      hook.rerender({ ...baseOpts, startClient: client2 });
      await flush();
      expect(hook.current.auditMutationAvailable).toBe(true);

      await act(async () => {
        await hook.current.triggerAudit!({
          sessionId: 'sess-1',
          prKey: 'github.com/acme/widgets#1',
          workspaceId: 'ws-untrusted',
        });
      });
      expect(hook.current.auditMutationAvailable).toBe(true);
      expect(hook.current.lastNotice).toEqual({
        kind: 'error',
        message: 'Target workspace is not trusted',
      });

      consoleErrorSpy.mockRestore();
    },
  );
});
