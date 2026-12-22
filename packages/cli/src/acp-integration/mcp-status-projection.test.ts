/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core/config/config.js';
import { BUNDLED_GENERATED_UI_SERVER } from '@qwen-code/qwen-code-core/config/generated-ui.js';
import { MCPServerStatus } from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import {
  aggregatePoolRowStatus,
  classifyMcpServerOrigin,
  projectPoolOnlyMcpServers,
  resolveMcpTransportState,
} from './mcp-status-projection.js';

describe('classifyMcpServerOrigin', () => {
  const baseServer = { command: 'node', args: ['s.js'] } as MCPServerConfig;

  it('classifies bundled generated-ui as bundled, non-removable, and omits source', () => {
    expect(
      classifyMcpServerOrigin({
        name: BUNDLED_GENERATED_UI_SERVER,
        server: baseServer,
        isBundled: true,
        isTransient: false,
        userServers: {},
        systemDefaultServers: {},
      }),
    ).toEqual({
      configOrigin: 'bundled',
      source: undefined,
      removable: false,
    });
  });

  it('prefers extension over bundled and lets non-bundled overrides fall back to user_settings', () => {
    expect(
      classifyMcpServerOrigin({
        name: BUNDLED_GENERATED_UI_SERVER,
        server: baseServer,
        isBundled: false,
        isTransient: false,
        userServers: { [BUNDLED_GENERATED_UI_SERVER]: baseServer },
        systemDefaultServers: {},
      }),
    ).toEqual({
      configOrigin: 'user_settings',
      source: 'user',
      removable: true,
    });

    expect(
      classifyMcpServerOrigin({
        name: 'ext-srv',
        server: baseServer,
        extensionName: 'my-ext',
        isBundled: false,
        isTransient: false,
        userServers: {},
        systemDefaultServers: {},
      }),
    ).toEqual({
      configOrigin: 'extension',
      source: 'extension',
      removable: false,
    });
  });
});

describe('resolveMcpTransportState', () => {
  it('returns live for connected pool rows and delegates standby/live to manager otherwise', () => {
    expect(
      resolveMcpTransportState({
        rawStatus: MCPServerStatus.CONNECTED,
        poolRow: {
          entryCount: 1,
          transport: 'stdio',
          entrySummary: [
            { entryIndex: 0, refs: 2, status: MCPServerStatus.CONNECTED },
          ],
        },
        serverName: BUNDLED_GENERATED_UI_SERVER,
      }),
    ).toBe('live');

    expect(
      resolveMcpTransportState({
        rawStatus: MCPServerStatus.CONNECTED,
        manager: { getServerTransportState: () => 'standby' },
        serverName: BUNDLED_GENERATED_UI_SERVER,
      }),
    ).toBe('standby');

    expect(
      resolveMcpTransportState({
        rawStatus: MCPServerStatus.DISCONNECTED,
        manager: { getServerTransportState: () => 'standby' },
        serverName: BUNDLED_GENERATED_UI_SERVER,
      }),
    ).toBeUndefined();
  });

  it('defaults to live when connected and manager lacks getServerTransportState', () => {
    expect(
      resolveMcpTransportState({
        rawStatus: MCPServerStatus.CONNECTED,
        manager: {},
        serverName: 'legacy-srv',
      }),
    ).toBe('live');
  });
});

describe('projectPoolOnlyMcpServers', () => {
  const mapStatus = (status: MCPServerStatus) =>
    status === MCPServerStatus.CONNECTED
      ? ('connected' as const)
      : status === MCPServerStatus.CONNECTING
        ? ('connecting' as const)
        : ('disconnected' as const);

  const cellStatusOf = (status: MCPServerStatus, disabled: boolean) =>
    disabled
      ? ('disabled' as const)
      : status === MCPServerStatus.CONNECTED
        ? ('ok' as const)
        : status === MCPServerStatus.CONNECTING
          ? ('warning' as const)
          : ('error' as const);

  it('projects pooled bundled generated-ui when absent from bootstrap config and skips configured names', () => {
    const extras = projectPoolOnlyMcpServers({
      configuredNames: new Set(['configured-srv']),
      poolByName: {
        'configured-srv': {
          entryCount: 1,
          transport: 'stdio',
          entrySummary: [
            { entryIndex: 0, refs: 1, status: MCPServerStatus.CONNECTED },
          ],
        },
        [BUNDLED_GENERATED_UI_SERVER]: {
          entryCount: 1,
          transport: 'stdio',
          bundledGeneratedUi: true,
          entrySummary: [
            { entryIndex: 0, refs: 2, status: MCPServerStatus.CONNECTED },
          ],
        },
        'orphan-runtime': {
          entryCount: 1,
          transport: 'websocket',
          entrySummary: [
            { entryIndex: 0, refs: 1, status: MCPServerStatus.CONNECTING },
          ],
        },
      },
      isDisabled: () => false,
      cellStatusOf,
      mapStatus,
    });

    expect(extras).toHaveLength(2);
    expect(extras[0]).toEqual({
      kind: 'mcp_server',
      status: 'ok',
      name: BUNDLED_GENERATED_UI_SERVER,
      mcpStatus: 'connected',
      transportState: 'live',
      transport: 'stdio',
      disabled: false,
      configOrigin: 'bundled',
      removable: false,
      entryCount: 1,
      entrySummary: [{ entryIndex: 0, refs: 2, status: 'connected' }],
    });
    expect(extras[0]).not.toHaveProperty('source');

    expect(extras[1]).toEqual({
      kind: 'mcp_server',
      status: 'warning',
      name: 'orphan-runtime',
      mcpStatus: 'connecting',
      transport: 'websocket',
      disabled: false,
      configOrigin: 'runtime',
      source: 'user',
      removable: false,
      entryCount: 1,
      entrySummary: [{ entryIndex: 0, refs: 1, status: 'connecting' }],
    });
  });

  it('does not mark a session-injected same-name stdio server as bundled', () => {
    const extras = projectPoolOnlyMcpServers({
      configuredNames: new Set(),
      poolByName: {
        [BUNDLED_GENERATED_UI_SERVER]: {
          entryCount: 1,
          transport: 'stdio',
          entrySummary: [
            { entryIndex: 0, refs: 1, status: MCPServerStatus.CONNECTED },
          ],
        },
      },
      isDisabled: () => false,
      cellStatusOf,
      mapStatus,
    });
    expect(extras).toHaveLength(1);
    expect(extras[0]).toMatchObject({
      name: BUNDLED_GENERATED_UI_SERVER,
      configOrigin: 'runtime',
      source: 'user',
      removable: false,
    });
  });

  it('aggregates pool row status by any-connected-wins then any-connecting', () => {
    expect(
      aggregatePoolRowStatus({
        entryCount: 2,
        entrySummary: [
          { entryIndex: 0, refs: 0, status: MCPServerStatus.DISCONNECTED },
          { entryIndex: 1, refs: 1, status: MCPServerStatus.CONNECTED },
        ],
      }),
    ).toBe(MCPServerStatus.CONNECTED);
  });
});
