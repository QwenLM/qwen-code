// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { Message } from './adapters/types';
import { clickSubmit, flush, renderApp, testState } from './test/app-fixture';

describe('App /copy autofix wiring', () => {
  it('passes live responsiveness and the transcript settled-state lookup to /copy', async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    const leaked = [
      'Round summary.',
      '',
      '```json',
      JSON.stringify({
        verified: true,
        verification: 'ok',
        commits: [],
        items: [],
      }),
      '```',
    ].join('\n');
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: '/autofix-pr 42' },
      { id: 'a1', role: 'assistant', content: leaked, isStreaming: true },
    ];
    testState.blocks = [{ id: 'assistant', text: 'raw' }];
    testState.messages = messages;
    testState.streamingState = 'responding';
    testState.messageListIsMessageSettled = (messageId) =>
      messageId === 'a1' ? true : undefined;
    testState.prompt = '/copy';

    renderApp();
    await flush();

    expect(testState.latestMessageListProps?.isResponding).toBe(true);
    await clickSubmit(document.body);
    await vi.waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('Round summary.'),
    );
  });

  it('forwards live responsiveness when the transcript has no settled verdict', async () => {
    const writeText = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockResolvedValue();
    const leaked = [
      'Streaming summary.',
      '',
      '```json',
      JSON.stringify({
        verified: true,
        verification: 'ok',
        commits: [],
        items: [],
      }),
      '```',
    ].join('\n');
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: '/autofix-pr 42' },
      { id: 'a1', role: 'assistant', content: leaked, isStreaming: true },
    ];
    testState.blocks = [{ id: 'assistant', text: 'raw' }];
    testState.messages = messages;
    testState.streamingState = 'responding';
    testState.messageListIsMessageSettled = () => undefined;
    testState.prompt = '/copy';

    renderApp();
    await flush();

    expect(testState.latestMessageListProps?.isResponding).toBe(true);
    await clickSubmit(document.body);
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(leaked));
  });
});
