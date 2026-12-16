// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  mockConnection,
  mockSessionActions,
  testState,
  renderApp,
  flush,
  deferred,
} from './test/app-fixture';

type Command = { name: string; argumentHint?: string; autoSubmit?: boolean };

function compressCommand(): Command | undefined {
  const commands = testState.latestChatEditorProps!.commands as unknown as
    | Command[]
    | undefined;
  return commands?.find((command) => command.name === 'compress');
}

describe('App context compression wiring', () => {
  it('advertises the /compress argument hint on the daemon path', async () => {
    mockConnection.commands = [{ name: 'compress', source: 'builtin-command' }];
    renderApp();
    await flush();
    expect(compressCommand()).toMatchObject({
      argumentHint: '[focus instructions]',
      autoSubmit: false,
    });
  });

  it('withholds the /compress hint and keeps auto-submit on a backend-compression host', async () => {
    mockConnection.commands = [
      { name: 'compress', source: 'builtin-command', autoSubmit: true },
    ];
    renderApp({
      backendCapabilities: {
        compressContext: vi.fn().mockResolvedValue({ outcome: 'compressed' }),
      },
    });
    await flush();
    expect(compressCommand()).toMatchObject({ autoSubmit: true });
    expect(compressCommand()?.argumentHint).toBeUndefined();
  });

  it('settles /compress-fast noop from the live transcript reader when the render snapshot lags', async () => {
    mockConnection.commands = [
      { name: 'compress', source: 'builtin-command' },
      { name: 'compress-fast', source: 'builtin-command' },
    ];
    const base = { id: 'base', kind: 'assistant', text: '' };
    const meta = { contextCompression: { phase: 'noop' } };
    testState.blocks = [base];
    renderApp();
    await flush();
    const controls = testState.latestChatEditorProps!.contextUsageControls!;
    const command = deferred<{ stopReason: 'end_turn' }>();
    mockSessionActions.sendPrompt.mockReturnValueOnce(command.promise);
    let pending!: Promise<unknown>;
    act(() => void (pending = controls.compress({ mode: 'fast' })));
    expect(mockSessionActions.sendPrompt).toHaveBeenCalledExactlyOnceWith(
      '/compress-fast',
      { suppressInputHistory: true },
    );
    testState.blocks = [
      ...testState.blocks,
      { id: 'r', kind: 'assistant', text: '', meta },
    ];
    act(() => command.resolve({ stopReason: 'end_turn' }));
    await act(async () => pending);
    expect(
      testState.latestChatEditorProps!.contextUsageControls?.result,
    ).toEqual({ kind: 'noop' });
    expect(mockSessionActions.getContextUsage).not.toHaveBeenCalled();
  });
});
