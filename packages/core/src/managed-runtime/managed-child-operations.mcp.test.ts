/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  admitsPublicChildMcpTool,
  parsePublicChildExtensionAgent,
} from './managed-child-operations.js';
import { ref } from './managed-child-operations.test-helper.js';
import { ManagedSessionRecordError } from './managed-session-records.js';

describe('managed workflow child operations (#13803)', () => {
  describe('admitsPublicChildMcpTool', () => {
    it('matches both qualified serverId and package-local server names and enforces denials across both', () => {
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__review:demo__echo'],
          [],
          'review',
        ),
      ).toBe(true);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__demo__echo'],
          [],
          'review',
        ),
      ).toBe(true);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__review:demo__echo'],
          ['mcp__review:demo__*'],
          'review',
        ),
      ).toBe(false);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__review:demo__echo'],
          ['mcp__demo__echo'],
          'review',
        ),
      ).toBe(false);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__demo__echo'],
          ['mcp__review:demo'],
          'review',
        ),
      ).toBe(false);
    });

    it('treats flattened and dotted server spellings as one deny form', () => {
      expect(
        admitsPublicChildMcpTool(
          'files',
          'read',
          ['mcp__suite:files__read'],
          ['mcp__suite_files__*'],
          'suite',
        ),
      ).toBe(false);
      expect(
        admitsPublicChildMcpTool(
          'files',
          'read',
          ['mcp__suite:files__read'],
          ['mcp__suite.files__*'],
          'suite',
        ),
      ).toBe(false);
    });

    it('denies every MCP tool for the mcp__* and mcp__*__* spellings', () => {
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__demo__echo'],
          ['mcp__*__*'],
        ),
      ).toBe(false);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__review:demo__echo'],
          ['mcp__*'],
          'review',
        ),
      ).toBe(false);
    });
  });
});

describe('parsePublicChildExtensionAgent', () => {
  const validGrant = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    serverName: 'files',
    configurationId: 'suite:files-1',
    operationName: 'read',
    definitionDigest: 'a'.repeat(64),
    inputSchemaDigest: 'b'.repeat(64),
    catalogRef: ref('managed-mcp-catalog', 'catalog-1'),
    ...overrides,
  });

  const validDescriptor = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    configRevision: 1,
    bundleRef: ref('managed-extension-config-bundle', 'bundle-1'),
    pin: {
      extensionId: 'suite',
      packageRevision: 1,
      packageDigest: 'd'.repeat(64),
    },
    contributionsRef: ref('managed-extension-contributions', 'contrib-1'),
    agentName: 'reader',
    toolNames: ['read_file'],
    ...overrides,
  });

  const omitGrantKey = (key: string): Record<string, unknown> => {
    const copy = validGrant();
    delete copy[key];
    return copy;
  };

  it('accepts a valid descriptor baseline, distinct grant pairs, and the 256-grant boundary', () => {
    const withoutGrants = parsePublicChildExtensionAgent(validDescriptor());
    expect(withoutGrants.mcpGrants).toBeUndefined();
    expect(Object.isFrozen(withoutGrants)).toBe(true);

    const grants = [
      validGrant({
        configurationId: 'c'.repeat(160),
        serverName: `${'s'.repeat(125)}_v1`,
        operationName: 'o'.repeat(128),
      }),
      validGrant({ serverName: 'files', operationName: 'read' }),
      validGrant({ serverName: 'files', operationName: 'list' }),
      validGrant({ serverName: 'search_v1', operationName: 'read' }),
    ];
    const withGrants = parsePublicChildExtensionAgent(
      validDescriptor({ mcpGrants: grants }),
    );
    expect(withGrants.mcpGrants).toEqual(grants);
    expect(Object.isFrozen(withGrants.mcpGrants)).toBe(true);
    expect(Object.isFrozen(withGrants.mcpGrants?.[0])).toBe(true);

    const maxGrants = Array.from({ length: 256 }, (_, index) =>
      validGrant({ operationName: `op_${index}` }),
    );
    const atLimit = parsePublicChildExtensionAgent(
      validDescriptor({ mcpGrants: maxGrants }),
    );
    expect(atLimit.mcpGrants).toHaveLength(256);
  });

  it.each<[string, unknown, string | RegExp]>([
    ['empty array', [], 'Invalid extension MCP grants.'],
    ['non-array string', 'not-an-array', 'Invalid extension MCP grants.'],
    ['null mcpGrants', null, 'Invalid extension MCP grants.'],
    [
      'explicit undefined mcpGrants',
      undefined,
      'Invalid extension MCP grants.',
    ],
    [
      'more than 256 grants',
      Array.from({ length: 257 }, (_, index) =>
        validGrant({ operationName: `op_${index}` }),
      ),
      'Invalid extension MCP grants.',
    ],
    ['null grant entry', [null], 'Invalid extension MCP grant.'],
    [
      'primitive grant entry',
      ['not-an-object'],
      'Invalid extension MCP grant.',
    ],
    ['array grant entry', [[]], 'Invalid extension MCP grant.'],
    [
      'extra key on grant',
      [{ ...validGrant(), unexpected: true }],
      'Invalid extension MCP grant.',
    ],
    [
      'missing configurationId key',
      [omitGrantKey('configurationId')],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string configurationId',
      [validGrant({ configurationId: 42 })],
      'Invalid extension MCP grant.',
    ],
    [
      'empty configurationId',
      [validGrant({ configurationId: '' })],
      'Invalid extension MCP grant.',
    ],
    [
      'illegal character in configurationId',
      [validGrant({ configurationId: 'suite/files' })],
      'Invalid extension MCP grant.',
    ],
    [
      'configurationId exceeding 160 characters',
      [validGrant({ configurationId: 'c'.repeat(161) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string serverName',
      [validGrant({ serverName: 42 })],
      'Invalid extension MCP grant.',
    ],
    [
      'empty serverName',
      [validGrant({ serverName: '' })],
      'Invalid extension MCP grant.',
    ],
    [
      'illegal character in serverName',
      [validGrant({ serverName: 'suite:files' })],
      'Invalid extension MCP grant.',
    ],
    [
      'serverName exceeding 128 characters',
      [validGrant({ serverName: 's'.repeat(129) })],
      'Invalid extension MCP grant.',
    ],
    [
      'serverName containing double underscore',
      [validGrant({ serverName: 'files__v2' })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string operationName',
      [validGrant({ operationName: 42 })],
      'Invalid extension MCP grant.',
    ],
    [
      'empty operationName',
      [validGrant({ operationName: '' })],
      'Invalid extension MCP grant.',
    ],
    [
      'illegal character in operationName',
      [validGrant({ operationName: 'read:file' })],
      'Invalid extension MCP grant.',
    ],
    [
      'operationName exceeding 128 characters',
      [validGrant({ operationName: 'o'.repeat(129) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string definitionDigest',
      [validGrant({ definitionDigest: ['a'.repeat(64)] })],
      'Invalid extension MCP grant.',
    ],
    [
      'short definitionDigest',
      [validGrant({ definitionDigest: 'a'.repeat(63) })],
      'Invalid extension MCP grant.',
    ],
    [
      'uppercase definitionDigest',
      [validGrant({ definitionDigest: 'A'.repeat(64) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-hex definitionDigest',
      [validGrant({ definitionDigest: 'g'.repeat(64) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string inputSchemaDigest',
      [validGrant({ inputSchemaDigest: ['b'.repeat(64)] })],
      'Invalid extension MCP grant.',
    ],
    [
      'short inputSchemaDigest',
      [validGrant({ inputSchemaDigest: 'b'.repeat(63) })],
      'Invalid extension MCP grant.',
    ],
    [
      'uppercase inputSchemaDigest',
      [validGrant({ inputSchemaDigest: 'B'.repeat(64) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-hex inputSchemaDigest',
      [validGrant({ inputSchemaDigest: 'z'.repeat(64) })],
      'Invalid extension MCP grant.',
    ],
    [
      'malformed catalogRef',
      [validGrant({ catalogRef: {} })],
      /parent MCP catalog/,
    ],
    [
      'duplicate serverName and operationName pair',
      [
        validGrant({
          configurationId: 'suite:files-1',
          definitionDigest: 'a'.repeat(64),
          inputSchemaDigest: 'b'.repeat(64),
          catalogRef: ref('managed-mcp-catalog', 'catalog-1'),
        }),
        validGrant({
          configurationId: 'suite:files-2',
          definitionDigest: 'e'.repeat(64),
          inputSchemaDigest: 'f'.repeat(64),
          catalogRef: ref('managed-mcp-catalog', 'catalog-2'),
        }),
      ],
      'Invalid extension MCP catalog binding.',
    ],
    [
      'wrong catalogRef kind',
      [validGrant({ catalogRef: ref('managed-input', 'catalog-1') })],
      'Invalid extension MCP catalog binding.',
    ],
    [
      'wrong catalogRef schemaVersion',
      [
        validGrant({
          catalogRef: {
            ...ref('managed-mcp-catalog', 'catalog-1'),
            schemaVersion: 2,
          },
        }),
      ],
      'Invalid extension MCP catalog binding.',
    ],
  ])('rejects invalid mcpGrants: %s', (_label, mcpGrants, expectedMessage) => {
    let thrown: unknown;
    try {
      parsePublicChildExtensionAgent(validDescriptor({ mcpGrants }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ManagedSessionRecordError);
    if (typeof expectedMessage === 'string') {
      expect((thrown as Error).message).toBe(expectedMessage);
    } else {
      expect((thrown as Error).message).toMatch(expectedMessage);
    }
  });
});
