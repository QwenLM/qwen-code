// @vitest-environment jsdom
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  messageListScrollToMessage,
  renderApp,
  flush,
} from './test/app-fixture';
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';

describe('UsageHistory fullscreen turn jump', () => {
  it('closes the fullscreen artifact panel before scrolling on the next frame', async () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((cb) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    try {
      mockWorkspace.capabilities = {
        ...mockWorkspace.capabilities,
        workspaceCwd: '/tmp/project',
        features: ['session_stats'],
      } as typeof mockWorkspace.capabilities;
      mockConnection.status = 'connected';
      mockConnection.sessionId = 'session-1';
      mockConnection.workspaceCwd = '/tmp/project';
      testState.blocks = [
        {
          id: 'blk-user-1',
          kind: 'user',
          promptId: 'prompt-jump-1',
          text: 'Jump target turn',
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
          clientReceivedAt: 1_700_000_000_000,
        },
      ];
      testState.messages = [
        {
          id: 'msg-user-1',
          role: 'user',
          content: 'Jump target turn',
          timestamp: 1_700_000_000_000,
          sourceBlockIds: ['blk-user-1'],
        },
      ];
      window.localStorage.setItem(
        'qwen-code-web-shell-right-panel-state',
        JSON.stringify({
          '/tmp/project\0session-1': {
            open: true,
            activeTabId: 'token-usage:session-1',
            tabs: [
              {
                id: 'token-usage:session-1',
                kind: 'token_usage',
                title: 'Usage & Time',
                sessionId: 'session-1',
              },
            ],
          },
        }),
      );
      const statsPayload = {
        v: 1 as const,
        sessionId: 'session-1',
        workspaceCwd: '/tmp/project',
        sessionStartTimeMs: 1_700_000_000_000,
        durationMs: 1000,
        promptCount: 1,
        models: {
          'qwen-plus': {
            api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 400 },
            tokens: {
              prompt: 100,
              candidates: 50,
              total: 150,
              cached: 40,
              thoughts: 0,
            },
          },
        },
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
        },
        usageHistory: {
          truncated: false,
          minutes: [
            {
              startMs: 1_700_000_000_000,
              requests: 1,
              errors: 0,
              durationMs: 400,
              cacheInput: 100,
              cached: 40,
              contextTokens: 100,
              retry: 0,
              compression: 0,
              modelChange: 0,
            },
          ],
          turns: [
            {
              turnId: 'session-1########1',
              daemonPromptId: 'prompt-jump-1',
              startMs: 1_700_000_000_000,
              requests: 1,
              errors: 0,
              tools: 0,
              slowestMs: 400,
            },
          ],
        },
      };
      mockSessionActions.getStats.mockResolvedValue(statsPayload);
      mockWorkspace.client.sessionStats.mockResolvedValue(statsPayload);

      const { container } = renderApp();
      await flush();
      await flush();

      await act(async () => {
        document
          .querySelector<HTMLButtonElement>('button[aria-label="Fullscreen"]')
          ?.click();
        await Promise.resolve();
      });
      await flush();

      const contextShell = container.querySelector('[class*="contextShell"]');
      expect(contextShell?.className).toContain('chatViewHidden');

      const historyDetails = document.querySelector<HTMLDetailsElement>(
        '[data-testid="token-usage-history"]',
      );
      expect(historyDetails).not.toBeNull();
      await act(async () => {
        historyDetails!.open = true;
        historyDetails!.dispatchEvent(new Event('toggle'));
        await Promise.resolve();
      });
      await flush();

      const jumpButton = document.querySelector<HTMLButtonElement>(
        'button[title="Go to turn"]',
      );
      expect(jumpButton).not.toBeNull();
      messageListScrollToMessage.mockClear();

      const observedHiddenOnScroll: boolean[] = [];
      messageListScrollToMessage.mockImplementation(() => {
        observedHiddenOnScroll.push(
          Boolean(contextShell?.className.includes('chatViewHidden')),
        );
        return true;
      });

      await act(async () => {
        jumpButton!.click();
        await Promise.resolve();
      });
      await flush();

      // Panel closed and chat is visible before the deferred scroll fires.
      expect(contextShell?.className).not.toContain('chatViewHidden');
      expect(messageListScrollToMessage).not.toHaveBeenCalled();

      await act(async () => {
        while (rafCallbacks.length) rafCallbacks.shift()!(16);
      });

      expect(messageListScrollToMessage).toHaveBeenCalledTimes(1);
      expect(observedHiddenOnScroll).toEqual([false]);
    } finally {
      rafSpy.mockRestore();
    }
  });
});
