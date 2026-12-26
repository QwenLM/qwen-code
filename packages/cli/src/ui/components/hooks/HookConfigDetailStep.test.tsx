/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import {
  HookEventName,
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { HookConfigDetailStep } from './HookConfigDetailStep.js';
import type { HookEventDisplayInfo, HookConfigDisplayInfo } from './types.js';

vi.mock('@qwen-code/serve/support/i18n/index.js', () => ({
  t: vi.fn((key: string) => key),
}));

vi.mock('../../hooks/useTerminalSize.js', () => ({
  useTerminalSize: vi.fn(() => ({ columns: 100, rows: 24 })),
}));

const statusReads = vi.hoisted(() => ({ error: 0, warning: 0 }));
vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: {
      primary: 'white',
      secondary: 'gray',
      accent: 'cyan',
    },
    border: {
      default: 'gray',
    },
    status: {
      get error() {
        statusReads.error += 1;
        return 'red';
      },
      get warning() {
        statusReads.warning += 1;
        return 'yellow';
      },
    },
  },
}));

describe('HookConfigDetailStep', () => {
  const createMockHookEvent = (): HookEventDisplayInfo => ({
    event: HookEventName.Stop,
    shortDescription: 'Right before Qwen Code concludes its response',
    description: '',
    exitCodes: [
      { code: 0, description: 'stdout/stderr not shown' },
      {
        code: 2,
        description: 'show stderr to model and continue conversation',
      },
      { code: 'Other', description: 'show stderr to user only' },
    ],
    matcherGroups: [],
  });

  const createMockHookConfig = (
    source: HooksConfigSource = HooksConfigSource.User,
    sourceDisplay = 'User Settings',
    sourcePath?: string,
  ): HookConfigDisplayInfo => ({
    config: {
      type: HookType.Command,
      command: '/path/to/hook.sh',
    },
    source,
    sourceDisplay,
    sourcePath,
    enabled: true,
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['broken', 'warning'] as const)(
    'renders %s health, the disabled state and the toggle hint',
    (status) => {
      const hookConfig: HookConfigDisplayInfo = {
        ...createMockHookConfig(),
        health: { status, message: 'Diagnostic detail' },
        disabledByList: true,
      };
      statusReads.error = 0;
      statusReads.warning = 0;
      const { lastFrame } = render(
        <HookConfigDetailStep
          hookEvent={createMockHookEvent()}
          hookConfig={hookConfig}
        />,
      );
      expect(lastFrame()).toContain(`[${status}] Diagnostic detail`);
      expect(lastFrame()).toContain('disabled (hooks.disabled)');
      expect(lastFrame()).toContain('Press Space or d to toggle this hook.');
      // A recoverable warning must paint with the warning token, not the error
      // token; broken keeps the error token. The disabled Status row reads
      // warning in both arms, so an error read isolates the health line.
      expect(statusReads.warning).toBeGreaterThan(0);
      if (status === 'warning') {
        expect(statusReads.error).toBe(0);
      } else {
        expect(statusReads.error).toBeGreaterThan(0);
      }
    },
  );

  it('should render hook details title', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Hook details');
  });

  it('should render event name', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Event:');
    expect(lastFrame()).toContain(HookEventName.Stop);
  });

  it('should render hook type', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Type:');
    expect(lastFrame()).toContain('command');
  });

  it('should render source for User Settings', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(HooksConfigSource.User);

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Source:');
    expect(lastFrame()).toContain('User Settings');
  });

  it('should render source for Local Settings', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(HooksConfigSource.Project);

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Local Settings');
  });

  it('should render source for Extensions with path', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(
      HooksConfigSource.Extensions,
      'ralph-wiggum',
      '/Users/test/.qwen/extensions/ralph-wiggum',
    );

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Extensions');
    expect(lastFrame()).toContain('/Users/test/.qwen/extensions/ralph-wiggum');
  });

  it('should render Extension field for extensions', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(
      HooksConfigSource.Extensions,
      'ralph-wiggum',
    );

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Extension:');
    expect(lastFrame()).toContain('ralph-wiggum');
  });

  it('should not render Extension field for non-extensions', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig(HooksConfigSource.User);

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    const output = lastFrame();
    const extensionMatch = output?.match(/Extension:/g);
    expect(extensionMatch).toBeNull();
  });

  it('should render command', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Command:');
    expect(lastFrame()).toContain('/path/to/hook.sh');
  });

  it('should render hook name if present', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
        name: 'My Hook',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    };

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Name:');
    expect(lastFrame()).toContain('My Hook');
  });

  it('should render hook description if present', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
        description: 'A test hook',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    };

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Desc:');
    expect(lastFrame()).toContain('A test hook');
  });

  it('should render help text', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('To modify or remove this hook');
  });

  it('should render Esc hint', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig = createMockHookConfig();

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Esc to go back');
  });

  it('should render Matcher field for matcher-capable events', () => {
    const hookEvent = {
      ...createMockHookEvent(),
      event: HookEventName.PreToolUse,
    };
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      matcher: 'Bash',
      enabled: true,
    };

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Matcher:');
    expect(lastFrame()).toContain('Bash');
  });

  it('should render Matcher as * when matcher is missing for matcher-capable events', () => {
    const hookEvent = {
      ...createMockHookEvent(),
      event: HookEventName.PreToolUse,
    };
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      enabled: true,
    };

    const { lastFrame } = render(
      <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
    );

    expect(lastFrame()).toContain('Matcher:');
    expect(lastFrame()).toContain('*');
  });

  it('should not render Matcher field for non-matcher events', () => {
    const hookEvent = createMockHookEvent();
    const hookConfig: HookConfigDisplayInfo = {
      config: {
        type: HookType.Command,
        command: '/path/to/hook.sh',
      },
      source: HooksConfigSource.User,
      sourceDisplay: 'User Settings',
      matcher: '*',
      enabled: true,
    };

    const output =
      render(
        <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
      ).lastFrame() ?? '';

    expect(output).not.toContain('Matcher:');
  });

  it('should handle different event types', () => {
    const events = [
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.UserPromptSubmit,
      HookEventName.SessionStart,
    ];

    for (const event of events) {
      const hookEvent: HookEventDisplayInfo = {
        event,
        shortDescription: 'Test',
        description: '',
        exitCodes: [],
        matcherGroups: [],
      };
      const hookConfig = createMockHookConfig();

      const { lastFrame } = render(
        <HookConfigDetailStep hookEvent={hookEvent} hookConfig={hookConfig} />,
      );

      expect(lastFrame()).toContain(event);
    }
  });
});
