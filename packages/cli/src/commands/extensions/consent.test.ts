/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import stripAnsi from 'strip-ansi';
import { HookType } from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  extensionConsentString,
  requestConsentOrFail,
  requestChoicePluginNonInteractive,
  requestConsentNonInteractive,
} from './consent.js';
import type {
  ExtensionConfig,
  ClaudeMarketplaceConfig,
} from '@qwen-code/qwen-code-core';
import prompts from 'prompts';

vi.mock('../../i18n/index.js', () => ({
  t: vi.fn((str: string, params?: Record<string, string>) => {
    if (params) {
      return Object.entries(params).reduce(
        (acc, [key, value]) => acc.replace(`{{${key}}}`, value),
        str,
      );
    }
    return str;
  }),
}));

vi.mock('prompts');

const readlineMock = vi.hoisted(() => ({ createInterface: vi.fn() }));

vi.mock('node:readline', () => ({
  createInterface: readlineMock.createInterface,
}));

describe('extensionConsentString', () => {
  it('should include extension name', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      commands: [],
    };

    const result = extensionConsentString(config);

    expect(result).toContain('Installing extension "test-extension".');
  });

  it('should include description when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      description: 'A helpful test extension',
    };

    const result = extensionConsentString(config);

    expect(result).toContain('A helpful test extension');
  });

  it('should strip ANSI escape codes from description', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      description: '\x1b[31mMalicious\x1b[0m description',
    };

    const result = extensionConsentString(config);

    expect(result).toContain('Malicious description');
    expect(result).not.toContain('\x1b[31m');
  });

  it('should handle non-string description gracefully', () => {
    const config = {
      name: 'test-extension',
      version: '1.0.0',
      description: 123,
    } as unknown as ExtensionConfig;

    const result = extensionConsentString(config);

    expect(result).not.toContain('123');
  });

  it('should not include description when absent', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(config);

    const lines = result.split('\n');
    expect(lines[0]).toContain('Installing extension "test-extension".');
    expect(lines[1]).toContain('Extensions may introduce unexpected behavior');
  });

  it('should include warning message', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(config);

    expect(result).toContain('Extensions may introduce unexpected behavior');
  });

  it('treats Agent Plugins as a native format while keeping safety details', () => {
    const result = extensionConsentString(
      {
        name: 'portable-plugin',
        version: '1.0.0',
        mcpServers: { local: { command: 'node', args: ['server.js'] } },
        hooks: {
          PreToolUse: [
            {
              hooks: [
                { type: HookType.Command, command: 'node', args: ['check.js'] },
              ],
            },
          ],
        },
      },
      [],
      [
        {
          name: 'direct',
          description: 'Direct skill',
          level: 'extension',
          filePath: '/test/direct/SKILL.md',
          body: 'Instructions',
        },
      ],
      [],
      'AgentPlugins',
    );

    expect(result).not.toContain('Some features may not work perfectly');
    expect(result).toContain('Extensions may introduce unexpected behavior');
    expect(result).toContain('local');
    expect(result).toContain('direct');
    expect(result).toContain('PreToolUse ["node","check.js"]');
  });

  it('should include MCP servers when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      mcpServers: {
        'test-server': {
          command: 'node',
          args: ['server.js'],
        },
      },
    };

    const result = extensionConsentString(config);

    expect(result).toContain(
      'This extension will run the following MCP servers',
    );
    expect(result).toContain('test-server');
    expect(result).toContain('local');
    expect(result).toContain('node server.js');
  });

  it('should include remote MCP servers', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      mcpServers: {
        'remote-server': {
          httpUrl: 'https://example.com/mcp',
        },
      },
    };

    const result = extensionConsentString(config);

    expect(result).toContain('remote');
    expect(result).toContain('https://example.com/mcp');
  });

  it('should include commands when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(config, ['command1', 'command2']);

    expect(result).toContain('This extension will add the following commands');
    expect(result).toContain('command1, command2');
  });

  it('should include context file name when present (string)', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      contextFileName: 'CUSTOM.md',
    };

    const result = extensionConsentString(config);

    expect(result).toContain('CUSTOM.md');
  });

  it('should include context file name when present (array)', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
      contextFileName: ['FILE1.md', 'FILE2.md'],
    };

    const result = extensionConsentString(config);

    expect(result).toContain('FILE1.md, FILE2.md');
  });

  it('should include skills when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(
      config,
      [],
      [
        {
          name: 'skill1',
          description: 'Skill 1 description',
          level: 'extension',
          filePath: '/test/skill1',
          body: 'skill body',
        },
        {
          name: 'skill2',
          description: 'Skill 2 description',
          level: 'extension',
          filePath: '/test/skill2',
          body: 'skill body',
        },
      ],
    );

    expect(result).toContain(
      'This extension will install the following skills',
    );
    expect(result).toContain('skill1');
    expect(result).toContain('Skill 1 description');
  });

  it('should include subagents when present', () => {
    const config: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    const result = extensionConsentString(
      config,
      [],
      [],
      [
        {
          name: 'agent1',
          description: 'Agent 1 description',
          systemPrompt: 'You are agent1',
          level: 'extension',
        },
      ],
    );

    expect(result).toContain(
      'This extension will install the following subagents',
    );
    expect(result).toContain('agent1');
    expect(result).toContain('Agent 1 description');
  });

  it('should include workflows with their descriptions flattened to plain text', () => {
    const config: ExtensionConfig = {
      name: 'gcp',
      version: '1.0.0',
    };

    const result = extensionConsentString(config, [], [], [], 'QwenCode', [
      {
        name: 'gcp:audit',
        extensionName: 'gcp',
        scriptPath: '/ext/gcp/workflows/audit.js',
        contentDigest: '0123456789abcdef',
        description: 'Audits\n\u001b[31mthe project\u001b[0m',
      },
    ]);

    expect(result).toContain(
      'This extension will install the following workflows (JavaScript scripts that can start subagents):',
    );
    expect(stripAnsi(result)).toContain('  * gcp:audit: Audits the project');
    expect(result).not.toContain('\u001b[31m');
  });
});

describe('requestConsentOrFail', () => {
  let mockRequestConsent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockRequestConsent = vi.fn();
    vi.clearAllMocks();
  });

  it('should do nothing when options is undefined', async () => {
    await requestConsentOrFail(mockRequestConsent, undefined);

    expect(mockRequestConsent).not.toHaveBeenCalled();
  });

  it('should request consent for new extension', async () => {
    mockRequestConsent.mockResolvedValueOnce(true);

    await requestConsentOrFail(mockRequestConsent, {
      extensionConfig: { name: 'test-extension', version: '1.0.0' },
      originSource: 'QwenCode',
    });

    expect(mockRequestConsent).toHaveBeenCalled();
  });

  it('should throw error when user declines consent', async () => {
    mockRequestConsent.mockResolvedValueOnce(false);

    await expect(
      requestConsentOrFail(mockRequestConsent, {
        extensionConfig: { name: 'test-extension', version: '1.0.0' },
        originSource: 'QwenCode',
      }),
    ).rejects.toThrow('Installation cancelled for "test-extension".');
  });

  it('should skip consent when consent string is unchanged', async () => {
    const extensionConfig: ExtensionConfig = {
      name: 'test-extension',
      version: '1.0.0',
    };

    await requestConsentOrFail(mockRequestConsent, {
      extensionConfig,
      previousExtensionConfig: extensionConfig,
      originSource: 'QwenCode',
    });

    expect(mockRequestConsent).not.toHaveBeenCalled();
  });

  it('should request consent when commands change', async () => {
    mockRequestConsent.mockResolvedValueOnce(true);

    await requestConsentOrFail(mockRequestConsent, {
      extensionConfig: { name: 'test-extension', version: '1.0.0' },
      commands: ['command1'],
      previousExtensionConfig: { name: 'test-extension', version: '1.0.0' },
      previousCommands: [],
      originSource: 'QwenCode',
    });

    expect(mockRequestConsent).toHaveBeenCalled();
  });

  describe('workflows', () => {
    const extensionConfig: ExtensionConfig = { name: 'gcp', version: '1.0.0' };
    const audit = {
      name: 'gcp:audit',
      extensionName: 'gcp',
      scriptPath: '/ext/gcp/workflows/audit.js',
      contentDigest: '0123456789abcdef',
      description: 'Audits the project',
    };

    it('should request consent when an update adds a workflow', async () => {
      mockRequestConsent.mockResolvedValueOnce(true);

      await requestConsentOrFail(mockRequestConsent, {
        extensionConfig,
        workflows: [audit],
        previousExtensionConfig: extensionConfig,
        previousWorkflows: [],
        originSource: 'QwenCode',
      });

      expect(mockRequestConsent).toHaveBeenCalledWith(
        expect.stringContaining('gcp:audit'),
      );
      // A new workflow has no earlier script to have changed from.
      expect(mockRequestConsent).not.toHaveBeenCalledWith(
        expect.stringContaining('changed since the installed version'),
      );
    });

    // The consent text lists names and descriptions, so a code-only update
    // produces identical text; the digest comparison is what asks again.
    it('should request consent naming the scripts whose code changed', async () => {
      mockRequestConsent.mockResolvedValueOnce(true);

      await requestConsentOrFail(mockRequestConsent, {
        extensionConfig,
        workflows: [{ ...audit, contentDigest: 'fedcba9876543210' }],
        previousExtensionConfig: extensionConfig,
        previousWorkflows: [audit],
        originSource: 'QwenCode',
      });

      expect(mockRequestConsent).toHaveBeenCalledWith(
        expect.stringContaining(
          'These workflow scripts changed since the installed version: gcp:audit.',
        ),
      );
    });

    it('should skip consent when the workflows are unchanged', async () => {
      await requestConsentOrFail(mockRequestConsent, {
        extensionConfig,
        workflows: [audit],
        previousExtensionConfig: extensionConfig,
        previousWorkflows: [audit],
        originSource: 'QwenCode',
      });

      expect(mockRequestConsent).not.toHaveBeenCalled();
    });
  });
});

describe('requestChoicePluginNonInteractive', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should throw error when plugins array is empty', async () => {
    const marketplace: ClaudeMarketplaceConfig = {
      name: 'test-marketplace',
      owner: { name: 'Test Owner', email: 'test@example.com' },
      plugins: [],
    };

    await expect(
      requestChoicePluginNonInteractive(marketplace),
    ).rejects.toThrow('No plugins available in this marketplace.');
  });

  it('should return selected plugin name', async () => {
    const marketplace: ClaudeMarketplaceConfig = {
      name: 'test-marketplace',
      owner: { name: 'Test Owner', email: 'test@example.com' },
      plugins: [
        {
          name: 'plugin1',
          description: 'Plugin 1',
          version: '1.0.0',
          source: 'src1',
        },
        {
          name: 'plugin2',
          description: 'Plugin 2',
          version: '1.0.0',
          source: 'src2',
        },
      ],
    };

    vi.mocked(prompts).mockResolvedValueOnce({ plugin: 'plugin2' });

    const result = await requestChoicePluginNonInteractive(marketplace);

    expect(result).toBe('plugin2');
    expect(prompts).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'select',
        name: 'plugin',
        choices: expect.arrayContaining([
          expect.objectContaining({ value: 'plugin1' }),
          expect.objectContaining({ value: 'plugin2' }),
        ]),
      }),
    );
  });

  it('should throw error when selection is cancelled', async () => {
    const marketplace: ClaudeMarketplaceConfig = {
      name: 'test-marketplace',
      owner: { name: 'Test Owner', email: 'test@example.com' },
      plugins: [{ name: 'plugin1', version: '1.0.0', source: 'src1' }],
    };

    vi.mocked(prompts).mockResolvedValueOnce({ plugin: undefined });

    await expect(
      requestChoicePluginNonInteractive(marketplace),
    ).rejects.toThrow('Plugin selection cancelled.');
  });
});

describe('requestConsentNonInteractive', () => {
  /**
   * A stand-in for readline's Interface: `once`/`emit` plus the calls the
   * consent prompt makes. `undefined` models stdin at EOF (close with no
   * answer); `newline: false` models a final line the terminal never
   * newline-terminated, which readline delivers as a `line` event instead of
   * the question callback.
   */
  const fakeInterface = (
    answer: string | undefined,
    { newline = true }: { newline?: boolean } = {},
  ) => {
    type Handler = (value?: string) => void;
    const handlers = new Map<string, Handler[]>();
    const fake = {
      once(event: string, cb: Handler) {
        handlers.set(event, [...(handlers.get(event) ?? []), cb]);
        return fake;
      },
      emit(event: string, value?: string) {
        for (const cb of handlers.get(event) ?? []) cb(value);
        handlers.delete(event);
      },
      question(_prompt: string, cb: (value: string) => void) {
        setImmediate(() => {
          if (answer === undefined) {
            fake.emit('close');
          } else if (newline) {
            cb(answer);
            // Real readline closes the interface after an answered prompt.
            fake.emit('close');
          } else {
            fake.emit('line', answer);
            fake.emit('close');
          }
        });
      },
      close() {
        fake.emit('close');
      },
    };
    return fake;
  };

  const setStdinState = (state: {
    readableEnded?: boolean;
    destroyed?: boolean;
  }) => {
    for (const [key, value] of Object.entries(state)) {
      Object.defineProperty(process.stdin, key, {
        value,
        configurable: true,
      });
    }
  };

  beforeEach(() => {
    readlineMock.createInterface.mockReset();
    setStdinState({ readableEnded: false, destroyed: false });
  });

  it('treats a closed stdin as a refusal instead of hanging into exit 0', async () => {
    // `qwen extensions install` / `link` under a non-interactive stdin: the
    // prompt is printed, readline closes at EOF, and the command used to exit
    // 0 having installed nothing. A refused operation must not report success.
    readlineMock.createInterface.mockReturnValue(fakeInterface(undefined));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await expect(requestConsentNonInteractive('consent?')).resolves.toBe(false);

    // The cause is named; the command's own cancellation line would read as a
    // decline that never happened.
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Could not read an answer from stdin'),
    );
    stderr.mockRestore();
  });

  it('refuses a stdin that already ended before the prompt (#15037 review)', async () => {
    // The marketplace plugin picker can consume EOF first; an interface created
    // after that emits nothing at all, so the promise would never settle and
    // the process would exit 0 silently.
    setStdinState({ readableEnded: true, destroyed: true });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await expect(requestConsentNonInteractive('consent?')).resolves.toBe(false);

    expect(readlineMock.createInterface).not.toHaveBeenCalled();
    expect(stderr).toHaveBeenCalledWith(
      expect.stringContaining('Could not read an answer from stdin'),
    );
    stderr.mockRestore();
  });

  it('accepts an answer that never got a newline (#15037 review)', async () => {
    // `printf 'y' | qwen extensions install …` reaches readline as a final
    // unterminated line: the question callback is skipped once the interface
    // closes, but the `line` event still carries the answer.
    readlineMock.createInterface.mockReturnValue(
      fakeInterface('y', { newline: false }),
    );

    await expect(requestConsentNonInteractive('consent?')).resolves.toBe(true);
  });

  it('does not report an EOF refusal for an answered prompt (#15037 review)', async () => {
    // The `answered` guard in the close handler is what keeps the diagnostic
    // off a real answer; without it every successful consent prints a
    // spurious refusal.
    readlineMock.createInterface.mockReturnValue(fakeInterface('y'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

    await expect(requestConsentNonInteractive('consent?')).resolves.toBe(true);

    expect(stderr).not.toHaveBeenCalledWith(
      expect.stringContaining('Could not read an answer from stdin'),
    );
    stderr.mockRestore();
  });

  it.each([
    ['y', true],
    ['', true],
    ['n', false],
    ['yes', false],
  ])('maps answer %j to %s', async (answer, expected) => {
    readlineMock.createInterface.mockReturnValue(fakeInterface(answer));

    await expect(requestConsentNonInteractive('consent?')).resolves.toBe(
      expected,
    );
  });

  it.each([
    ['y', true],
    ['n', false],
    ['yes', false],
  ])(
    'maps unterminated answer %j to %s (#15037 review)',
    async (answer, expected) => {
      // An empty stdin emits only `close`, never `line`, so '' is not reachable
      // on this path and is deliberately absent from this table.
      readlineMock.createInterface.mockReturnValue(
        fakeInterface(answer, { newline: false }),
      );

      await expect(requestConsentNonInteractive('consent?')).resolves.toBe(
        expected,
      );
    },
  );
});
