/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionActions } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  bindSecondaryContextUsageActions,
  restoreContextMessagesTab,
} from './context-messages-tabs';

const tab = {
  id: 'context-messages:sess',
  kind: 'context_messages' as const,
  title: 'Messages',
  sessionId: 'sess',
  closeWithPane: true,
};

describe('restoreContextMessagesTab', () => {
  it('rejects a tab without an owning session', () => {
    expect(
      restoreContextMessagesTab(
        { ...tab, sessionId: '' },
        'sess',
        {
          getContextUsageMessages: vi.fn(),
          getContextUsageItem: vi.fn(),
        } as unknown as DaemonSessionActions,
        {} as never,
      ),
    ).toBeUndefined();
  });

  it('drops the saved tab in managed mode even when readers are present', () => {
    expect(
      restoreContextMessagesTab(
        tab,
        'sess',
        {
          getContextUsageMessages: vi.fn(),
          getContextUsageItem: vi.fn(),
        } as unknown as DaemonSessionActions,
        {
          sessionContextUsageMessages: vi.fn(),
          sessionContextUsageItem: vi.fn(),
        },
        true,
      ),
    ).toBeUndefined();
  });

  it('rejects secondary restored item reads if messages inspection capability is later revoked', async () => {
    const client = {
      sessionContextUsageMessages: vi.fn().mockResolvedValue({ ok: 1 }),
      sessionContextUsageItem: vi.fn().mockResolvedValue({ ok: 2 }),
    };
    const actions: {
      getContextUsageMessages?: DaemonSessionActions['getContextUsageMessages'];
      getContextUsageItem?: DaemonSessionActions['getContextUsageItem'];
    } = {
      getContextUsageMessages: vi.fn(),
      getContextUsageItem: vi.fn(),
    };
    const restored = restoreContextMessagesTab(
      { ...tab, sessionId: 'pane-session' },
      'primary',
      actions as DaemonSessionActions,
      client,
    );
    expect(restored?.readItem).toBeTypeOf('function');
    actions.getContextUsageMessages = undefined;
    await expect(
      restored!.readItem!({ category: 'messages', itemKey: '0' }),
    ).rejects.toThrow('Context messages inspection is not supported');
    await expect(
      restored!.readMessages!({ offset: 0, limit: 50 }),
    ).rejects.toThrow('Context messages inspection is not supported');
    expect(client.sessionContextUsageItem).not.toHaveBeenCalled();
    expect(client.sessionContextUsageMessages).not.toHaveBeenCalled();
  });

  it('reuses the live session actions for the primary owner', () => {
    const readMessages = vi.fn();
    const readItem = vi.fn();
    const restored = restoreContextMessagesTab(
      tab,
      'sess',
      {
        getContextUsageMessages: readMessages,
        getContextUsageItem: readItem,
      } as unknown as DaemonSessionActions,
      {} as never,
    );
    expect(restored).toMatchObject({
      readMessages,
      readItem,
      closeWithPane: true,
    });
  });

  it('binds secondary-owner reads to the saved session and client', async () => {
    const primaryMessages = vi.fn();
    const primaryItem = vi.fn();
    const client = {
      sessionContextUsageMessages: vi.fn().mockResolvedValue({ ok: 1 }),
      sessionContextUsageItem: vi.fn().mockResolvedValue({ ok: 2 }),
    };
    const actions = {
      getContextUsageMessages: primaryMessages,
      getContextUsageItem: primaryItem,
    } as unknown as DaemonSessionActions;
    const restored = restoreContextMessagesTab(
      { ...tab, sessionId: 'pane-session' },
      'primary',
      actions,
      client,
    );
    expect(restored?.readMessages).toBeTypeOf('function');
    const opts = { offset: 0, limit: 50 } as const;
    await expect(restored!.readMessages!(opts)).resolves.toEqual({ ok: 1 });
    await expect(
      restored!.readItem!({ category: 'messages', itemKey: '0' }),
    ).resolves.toEqual({ ok: 2 });
    expect(client.sessionContextUsageMessages).toHaveBeenCalledWith(
      'pane-session',
      opts,
    );
    expect(client.sessionContextUsageItem).toHaveBeenCalledWith(
      'pane-session',
      { category: 'messages', itemKey: '0' },
    );
    expect(primaryMessages).not.toHaveBeenCalled();
    expect(primaryItem).not.toHaveBeenCalled();
  });

  it.each(['primary', 'pane-session'])(
    'drops the saved tab for %s if either reader is unavailable',
    (sessionId) => {
      for (const actions of [
        {},
        { getContextUsageMessages: vi.fn() },
        { getContextUsageItem: vi.fn() },
      ]) {
        expect(
          restoreContextMessagesTab(
            { ...tab, sessionId },
            'primary',
            actions as DaemonSessionActions,
            {} as never,
          ),
        ).toBeUndefined();
      }
    },
  );

  it('rebinds secondary context usage actions to the saved session', async () => {
    const primaryMessages = vi.fn();
    const primaryItem = vi.fn();
    const client = {
      sessionContextUsage: vi.fn().mockResolvedValue({ usage: 'pane' }),
      sessionContextUsageMessages: vi.fn().mockResolvedValue({ entries: [] }),
      sessionContextUsageItem: vi.fn().mockResolvedValue({ item: 'pane' }),
    };
    const actions = {
      getContextUsage: vi.fn().mockResolvedValue({ usage: 'primary' }),
      getContextUsageMessages: primaryMessages,
      getContextUsageItem: primaryItem,
    } as unknown as DaemonSessionActions;
    const bound = bindSecondaryContextUsageActions(
      actions,
      'pane-session',
      client,
    );
    await expect(bound.getContextUsage!({ detail: true })).resolves.toEqual({
      usage: 'pane',
    });
    await expect(
      bound.getContextUsageMessages!({ offset: 0, limit: 50 }),
    ).resolves.toEqual({ entries: [] });
    await expect(
      bound.getContextUsageItem!({ category: 'messages', itemKey: '0' }),
    ).resolves.toEqual({ item: 'pane' });
    expect(client.sessionContextUsage).toHaveBeenCalledWith('pane-session', {
      detail: true,
    });
    expect(client.sessionContextUsageMessages).toHaveBeenCalledWith(
      'pane-session',
      { offset: 0, limit: 50 },
    );
    expect(client.sessionContextUsageItem).toHaveBeenCalledWith(
      'pane-session',
      { category: 'messages', itemKey: '0' },
    );
    expect(primaryMessages).not.toHaveBeenCalled();
    expect(primaryItem).not.toHaveBeenCalled();
  });

  it('exposes secondary context inspection readers dynamically once capabilities negotiate', async () => {
    let negotiated = false;
    const client = {
      sessionContextUsage: vi.fn(),
      sessionContextUsageMessages: vi.fn().mockResolvedValue({ entries: [] }),
      sessionContextUsageItem: vi.fn().mockResolvedValue({ item: 'ok' }),
    };
    const actions = {
      getContextUsage: vi.fn(),
      get getContextUsageItem() {
        return negotiated ? vi.fn() : undefined;
      },
      get getContextUsageMessages() {
        return negotiated ? vi.fn() : undefined;
      },
    } as unknown as DaemonSessionActions;
    const bound = bindSecondaryContextUsageActions(
      actions,
      'pane-session',
      client,
    );
    expect(bound.getContextUsageItem).toBeUndefined();
    expect(bound.getContextUsageMessages).toBeUndefined();

    negotiated = true;
    expect(bound.getContextUsageItem).toBe(bound.getContextUsageItem);
    expect(bound.getContextUsageMessages).toBe(bound.getContextUsageMessages);
    await expect(
      bound.getContextUsageItem!({ category: 'systemPrompt' }),
    ).resolves.toEqual({ item: 'ok' });
    await expect(
      bound.getContextUsageMessages!({ offset: 0, limit: 50 }),
    ).resolves.toEqual({ entries: [] });
    expect(client.sessionContextUsageItem).toHaveBeenCalledWith(
      'pane-session',
      { category: 'systemPrompt' },
    );
    expect(client.sessionContextUsageMessages).toHaveBeenCalledWith(
      'pane-session',
      { offset: 0, limit: 50 },
    );
  });
});
