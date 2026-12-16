// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  mockConnection,
  testState,
  renderApp,
  flush,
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
});
