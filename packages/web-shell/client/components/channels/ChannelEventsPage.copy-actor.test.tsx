/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const {
  eventsState,
  channelsState,
  workspaceState,
  writeClipboardTextMock,
  warnClipboardWriteFailureMock,
} = vi.hoisted(() => ({
  eventsState: {
    current: {
      data: undefined as
        | {
            events: Array<Record<string, unknown>>;
            truncated: boolean;
          }
        | undefined,
      loading: false,
      error: undefined as Error | undefined,
      reload: vi.fn(),
    },
  },
  channelsState: {
    current: {} as Record<string, { config?: Record<string, unknown> }>,
  },
  workspaceState: {
    current: {
      workspaceCwd: '/workspace/demo',
      capabilities: {
        features: ['channel_management'] as string[],
        workspaces: undefined as
          | Array<{
              id: string;
              cwd: string;
              primary: boolean;
              trusted: boolean;
            }>
          | undefined,
      },
    },
  },
  writeClipboardTextMock: vi.fn<(text: string) => Promise<void>>(),
  warnClipboardWriteFailureMock: vi.fn<(error: unknown) => void>(),
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useChannelEvents: () => eventsState.current,
  useChannels: () => ({ channels: channelsState.current }),
  useWorkspace: () => workspaceState.current,
}));

vi.mock('../../utils/clipboard', () => ({
  writeClipboardText: (text: string) => writeClipboardTextMock(text),
  warnClipboardWriteFailure: (error: unknown) =>
    warnClipboardWriteFailureMock(error),
}));

const { ChannelEventsPage } = await import('./ChannelEventsPage');
const { I18nProvider, getTranslator, WEB_SHELL_LANGUAGES } = await import(
  '../../i18n'
);

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  eventsState.current = {
    data: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(),
  };
  channelsState.current = { wechat: {}, feishu: {} };
  workspaceState.current.capabilities.features = ['channel_management'];
  workspaceState.current.capabilities.workspaces = undefined;
  writeClipboardTextMock.mockReset().mockResolvedValue(undefined);
  warnClipboardWriteFailureMock.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function renderPage(language: 'en' | 'zh-CN' = 'en') {
  await act(async () => {
    root.render(
      <I18nProvider language={language}>
        <ChannelEventsPage onClose={vi.fn()} />
      </I18nProvider>,
    );
  });
}

function findCopyButton(
  scope: ParentNode,
  label = 'Copy sender ID',
): HTMLButtonElement | null {
  return scope.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
}

describe('ChannelEventsPage sender-denied copy action', () => {
  it('copies the raw event.actor without the @ prefix for sender_denied and group_sender_denied rows', async () => {
    vi.useFakeTimers();
    const wechatActor = 'o9cq800E2aaZMiyLqwqTdpOSfkqw@im.wechat';
    const groupActor = 'ou_group_member_42';
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'wechat',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'sender_denied',
          actor: wechatActor,
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'feishu',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'group_sender_denied',
          actor: groupActor,
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    expect(rows).toHaveLength(2);
    // Newest first: group_sender_denied, then sender_denied.
    expect(rows[0]?.textContent).toContain(`@${groupActor}`);
    expect(rows[1]?.textContent).toContain(`@${wechatActor}`);

    const groupCopyButton = findCopyButton(rows[0]!);
    const dmCopyButton = findCopyButton(rows[1]!);
    expect(groupCopyButton).not.toBeNull();
    expect(dmCopyButton).not.toBeNull();

    await act(async () => {
      dmCopyButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(writeClipboardTextMock).toHaveBeenCalledTimes(1);
    expect(writeClipboardTextMock).toHaveBeenCalledWith(wechatActor);
    expect(dmCopyButton!.getAttribute('aria-label')).toBe('Sender ID copied');
    expect(dmCopyButton!.getAttribute('data-copy-state')).toBe('copied');
    expect(groupCopyButton!.getAttribute('aria-label')).toBe('Copy sender ID');

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(dmCopyButton!.getAttribute('aria-label')).toBe('Copy sender ID');
    expect(dmCopyButton!.getAttribute('data-copy-state')).toBeNull();

    await act(async () => {
      groupCopyButton!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
    });

    expect(writeClipboardTextMock).toHaveBeenLastCalledWith(groupActor);
    expect(groupCopyButton!.getAttribute('aria-label')).toBe(
      'Sender ID copied',
    );
  });

  it('does not render a copy button when actor is missing/blank or reason is not sender-denied', async () => {
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'wechat',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'sender_denied',
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'feishu',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'group_sender_denied',
          actor: '   ',
        },
        {
          at: '2026-11-02T02:02:00.000Z',
          channel: 'wechat',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'reason_filter',
          actor: 'alice',
        },
        {
          at: '2026-11-02T02:03:00.000Z',
          channel: 'wechat',
          type: 'inbound',
          outcome: 'accepted',
          actor: 'bob',
        },
      ],
    };

    await renderPage();

    expect(container.querySelectorAll('li')).toHaveLength(4);
    expect(findCopyButton(container)).toBeNull();
  });

  it('shows a row-level fallback hint with the raw actor when clipboard write fails and clears it on retry', async () => {
    const wechatActor = 'o9cq800E2aaZMiyLqwqTdpOSfkqw@im.wechat';
    const otherActor = 'ou_other_sender';
    writeClipboardTextMock
      .mockRejectedValueOnce(new Error('Clipboard is not available'))
      .mockResolvedValueOnce(undefined);

    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'wechat',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'sender_denied',
          actor: wechatActor,
        },
        {
          at: '2026-11-02T02:01:00.000Z',
          channel: 'feishu',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'group_sender_denied',
          actor: otherActor,
        },
      ],
    };

    await renderPage();

    const rows = container.querySelectorAll('li');
    const targetRow = rows[1]!;
    const siblingRow = rows[0]!;
    const copyButton = findCopyButton(targetRow)!;

    await act(async () => {
      copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(warnClipboardWriteFailureMock).toHaveBeenCalledTimes(1);
    const status = targetRow.querySelector('[role="status"]');
    expect(status?.textContent).toContain('Failed to copy to the clipboard');
    expect(status?.querySelector('code')?.textContent).toBe(wechatActor);
    expect(siblingRow.querySelector('[role="status"]')).toBeNull();

    // Retrying once clipboard succeeds clears the fallback error.
    await act(async () => {
      copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(copyButton.getAttribute('aria-label')).toBe('Sender ID copied');
    expect(targetRow.textContent).not.toContain(
      'Failed to copy to the clipboard',
    );
  });

  it('renders Chinese copy labels and fallback hints, and defines both keys in all locales', async () => {
    writeClipboardTextMock.mockRejectedValueOnce(new Error('denied'));
    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'wechat',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'sender_denied',
          actor: 'o9cq800E2aaZMiyLqwqTdpOSfkqw@im.wechat',
        },
      ],
    };

    await renderPage('zh-CN');

    const copyButton = findCopyButton(container, '复制发信人 ID');
    expect(copyButton).not.toBeNull();

    await act(async () => {
      copyButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    const status = container.querySelector('li [role="status"]');
    expect(status?.textContent).toContain('复制到剪贴板失败');
    expect(status?.querySelector('code')?.textContent).toBe(
      'o9cq800E2aaZMiyLqwqTdpOSfkqw@im.wechat',
    );

    for (const lang of WEB_SHELL_LANGUAGES) {
      const translate = getTranslator(lang);
      expect(translate('channelEvents.copySenderId')).not.toBe(
        'channelEvents.copySenderId',
      );
      expect(translate('channelEvents.senderIdCopied')).not.toBe(
        'channelEvents.senderIdCopied',
      );
      expect(translate('copy.failedFallback')).not.toBe('copy.failedFallback');
    }
  });

  it('ignores late clipboard resolution after unmount without leaking timers', async () => {
    let resolveCopy!: () => void;
    writeClipboardTextMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCopy = resolve;
        }),
    );

    eventsState.current.data = {
      truncated: false,
      events: [
        {
          at: '2026-11-02T02:00:00.000Z',
          channel: 'wechat',
          type: 'inbound',
          outcome: 'skipped',
          reason: 'sender_denied',
          actor: 'o9cq800E2aaZMiyLqwqTdpOSfkqw@im.wechat',
        },
      ],
    };

    await renderPage();

    const copyButton = findCopyButton(container)!;
    await act(async () => {
      copyButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    act(() => root.unmount());

    await act(async () => {
      resolveCopy();
      await Promise.resolve();
    });

    expect(writeClipboardTextMock).toHaveBeenCalledWith(
      'o9cq800E2aaZMiyLqwqTdpOSfkqw@im.wechat',
    );
  });
});
