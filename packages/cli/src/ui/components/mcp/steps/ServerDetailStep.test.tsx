/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MCPServerStatus,
  recordMCPServerLastError,
  removeMCPServerStatus,
} from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { setLanguageAsync } from '../../../../i18n/index.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { ServerDetailStep } from './ServerDetailStep.js';
import type { MCPServerDisplayInfo } from '../types.js';

vi.mock('../../../hooks/useKeypress.js');

const server = (
  overrides: Partial<MCPServerDisplayInfo> = {},
): MCPServerDisplayInfo => ({
  name: 'demo',
  status: MCPServerStatus.CONNECTED,
  source: 'user',
  config: {},
  toolCount: 0,
  promptCount: 0,
  resourceCount: 0,
  isDisabled: false,
  ...overrides,
});

describe('ServerDetailStep — View resources action gating', () => {
  beforeEach(() => {
    vi.mocked(useKeypress).mockImplementation(() => {});
  });

  it('shows "View resources" when a handler is wired and the server has resources', () => {
    const { lastFrame } = render(
      <ServerDetailStep
        server={server({ resourceCount: 2 })}
        onViewTools={vi.fn()}
        onViewResources={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).toContain('View resources');
  });

  // Regression: ServerDetailStep is shared with the extensions manager
  // (McpServerActionsView). A caller that doesn't pass onViewResources must NOT
  // get a dead action that does nothing when selected.
  it('hides "View resources" when no handler is wired, even with resources', () => {
    const { lastFrame } = render(
      <ServerDetailStep
        server={server({ resourceCount: 2 })}
        onViewTools={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).not.toContain('View resources');
  });

  it('hides "View resources" when the server has no resources', () => {
    const { lastFrame } = render(
      <ServerDetailStep
        server={server({ resourceCount: 0 })}
        onViewTools={vi.fn()}
        onViewResources={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).not.toContain('View resources');
  });

  it('hides "View resources" when the server is disabled', () => {
    const { lastFrame } = render(
      <ServerDetailStep
        server={server({ resourceCount: 2, isDisabled: true })}
        onViewTools={vi.fn()}
        onViewResources={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(lastFrame()).not.toContain('View resources');
  });
});

describe('ServerDetailStep — last error diagnostics', () => {
  const registeredServers: string[] = [];

  beforeEach(() => {
    vi.mocked(useKeypress).mockImplementation(() => {});
  });

  afterEach(async () => {
    while (registeredServers.length > 0) {
      removeMCPServerStatus(registeredServers.pop()!);
    }
    await setLanguageAsync('en');
  });

  it('displays sanitized last error from registry when disconnected and not gated/disabled/auth-blocked', () => {
    const name = 'crashed-stdio-detail';
    registeredServers.push(name);
    recordMCPServerLastError(
      name,
      'MCP error -32000: Connection closed\nstderr:\n' +
        '\u001b[31mFatal: missing API_KEY\u001b[0m\n' +
        '\u001b]0;evil-title\u0007Check .env\u0007',
    );

    const { lastFrame } = render(
      <ServerDetailStep
        server={server({
          name,
          status: MCPServerStatus.DISCONNECTED,
        })}
        onViewTools={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Error:');
    expect(frame).toContain('MCP error -32000: Connection closed');
    expect(frame).toContain('Fatal: missing API_KEY');
    expect(frame).toContain('Check .env');
    expect(frame).not.toContain('evil-title');
    expect(frame).not.toContain('\u0007');
  });

  it('hides last error when server is connected, disabled, awaiting approval, or requires auth', () => {
    const cases: Array<[string, Partial<MCPServerDisplayInfo>]> = [
      [
        'connected',
        { status: MCPServerStatus.CONNECTED, errorMessage: 'stale error' },
      ],
      [
        'connecting',
        { status: MCPServerStatus.CONNECTING, errorMessage: 'stale error' },
      ],
      [
        'disabled',
        {
          status: MCPServerStatus.DISCONNECTED,
          isDisabled: true,
          errorMessage: 'disabled error',
        },
      ],
      [
        'pending approval',
        {
          status: MCPServerStatus.DISCONNECTED,
          approvalState: 'pending',
          errorMessage: 'pending error',
        },
      ],
      [
        'rejected approval',
        {
          status: MCPServerStatus.DISCONNECTED,
          approvalState: 'rejected',
          errorMessage: 'rejected error',
        },
      ],
      [
        'requires auth',
        {
          status: MCPServerStatus.DISCONNECTED,
          requiresAuth: true,
          errorMessage: '401 unauthorized',
        },
      ],
    ];

    for (const [_label, overrides] of cases) {
      const { lastFrame } = render(
        <ServerDetailStep
          server={server(overrides)}
          onViewTools={vi.fn()}
          onBack={vi.fn()}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).not.toContain('Error:');
      if (overrides.errorMessage) {
        expect(frame).not.toContain(overrides.errorMessage);
      }
    }
  });

  it('renders the localized Error label in zh locale', async () => {
    await setLanguageAsync('zh');

    const { lastFrame } = render(
      <ServerDetailStep
        server={server({
          name: 'zh-failed',
          status: MCPServerStatus.DISCONNECTED,
          errorMessage: 'spawn ENOENT',
        })}
        onViewTools={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('错误：');
    expect(frame).toContain('spawn ENOENT');
  });

  it('bounds oversized multiline errors while preserving leading error and final stderr line', () => {
    const oversized = [
      'MCP error -32000: Connection closed',
      'stderr:',
      ...Array.from(
        { length: 12 },
        (_, i) => `frame-${i + 1}: ` + 'x'.repeat(80),
      ),
      'ImportError: missing native binding',
    ].join('\n');

    const { lastFrame } = render(
      <ServerDetailStep
        server={server({
          name: 'oversized-err',
          status: MCPServerStatus.DISCONNECTED,
          errorMessage: oversized,
        })}
        onViewTools={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Error:');
    expect(frame).toContain('MCP error -32000: Connection closed');
    expect(frame).toContain('ImportError: missing native binding');
    expect(frame).not.toContain('frame-1:');
  });
});
