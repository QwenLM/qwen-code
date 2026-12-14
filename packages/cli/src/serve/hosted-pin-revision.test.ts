/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseHostedMcpServers } from './hosted-mcp-session.js';
import { parseHostedHookPin } from './hosted-hook-session.js';
import {
  HostedMcpInvalidCommandError,
  requireWritableHostedMcpCommand,
} from './hosted-mcp-settings.js';

describe('Hosted MCP pin revision bounds', () => {
  const pin = {
    serverId: 'demo',
    serverRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  it('accepts only the shared counter ceiling and refuses the value above it', () => {
    const ceiling = { ...pin, serverRevision: Number.MAX_SAFE_INTEGER - 1 };
    expect(parseHostedMcpServers([ceiling])).toEqual([ceiling]);
    expect(() =>
      parseHostedMcpServers([
        { ...pin, serverRevision: Number.MAX_SAFE_INTEGER },
      ]),
    ).toThrow();
  });

  it('keeps the write ceiling after the replay identity check', () => {
    const command = {
      operationId: '11111111-1111-4111-8111-111111111111',
      actorKey: 'c'.repeat(64),
      action: 'add' as const,
      serverId: pin.serverId,
      expectedRevision: 0,
      server: { ...pin, serverRevision: Number.MAX_SAFE_INTEGER - 1 },
    };
    expect(() => requireWritableHostedMcpCommand(command)).not.toThrow();
    expect(() =>
      requireWritableHostedMcpCommand({
        ...command,
        server: { ...pin, serverRevision: Number.MAX_SAFE_INTEGER },
      }),
    ).toThrow(HostedMcpInvalidCommandError);
  });

  it('still reads a stored pin admitted under the wider ceiling', () => {
    // A Session persisted before the ceiling tightened keeps its pin on the
    // stored read; refusing it here would wedge the Session behind a load that
    // cannot succeed while attach, its delete precondition, stays unreachable.
    const legacy = { ...pin, serverRevision: Number.MAX_SAFE_INTEGER };
    expect(parseHostedMcpServers([legacy], true)).toEqual([legacy]);
  });
});

describe('Hosted hook pin revision bounds', () => {
  const pin = {
    catalogId: 'deployment',
    catalogRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  it('admits the hook catalog revision up to the shared counter ceiling', () => {
    expect(
      parseHostedHookPin({
        ...pin,
        catalogRevision: Number.MAX_SAFE_INTEGER - 1,
      }),
    ).toMatchObject({ catalogRevision: Number.MAX_SAFE_INTEGER - 1 });
    // The twin of the MCP pin: the shared AgentDefinitionExtensions bound admits
    // at most 2^53-2, so admitting 2^53-1 here only defers the refusal to
    // Session admission with an opaque 409.
    expect(() =>
      parseHostedHookPin({ ...pin, catalogRevision: Number.MAX_SAFE_INTEGER }),
    ).toThrow();
  });

  it('still reads a stored hook pin admitted under the wider ceiling', () => {
    const legacy = { ...pin, catalogRevision: Number.MAX_SAFE_INTEGER };
    expect(parseHostedHookPin(legacy, true)).toEqual(legacy);
  });
});
