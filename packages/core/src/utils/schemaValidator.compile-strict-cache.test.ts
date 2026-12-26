/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SchemaValidator } from './schemaValidator.js';

describe('SchemaValidator.compileStrict caching & $id isolation', () => {
  it('reuses cached Ajv compilers across calls (including schemas with a property named id) without leaking state', () => {
    const schemaWithIdProp = {
      type: 'object',
      properties: {
        id: { type: 'string' },
        count: { type: 'integer' },
      },
      required: ['id'],
    };
    const invalidSchema = {
      type: 'object',
      propertees: { id: { type: 'string' } },
    };
    const draft2020Schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { id: { type: 'string' } },
    };
    const patternOverlapSchema = {
      type: 'object',
      properties: { foo: { type: 'string' } },
      patternProperties: { '^f': { type: 'string' } },
    };

    expect(SchemaValidator.compileStrict(schemaWithIdProp)).toBeNull();
    expect(SchemaValidator.compileStrict(invalidSchema)).toContain(
      'unknown keyword',
    );
    expect(SchemaValidator.compileStrict(schemaWithIdProp)).toBeNull();
    expect(SchemaValidator.compileStrict(draft2020Schema)).toBeNull();
    expect(SchemaValidator.compileStrict(patternOverlapSchema)).not.toBeNull();
    expect(
      SchemaValidator.compileStrict(patternOverlapSchema, {
        allowMatchingProperties: true,
      }),
    ).toBeNull();
  });

  it('isolates schemas declaring a string $id (root or nested) so repeated compiles never collide', () => {
    const rootId = {
      $id: 'https://example.invalid/tool.json',
      type: 'object',
      properties: { a: { type: 'string' } },
    };
    const nestedId = {
      type: 'object',
      $defs: {
        sub: { $id: 'https://example.invalid/sub.json', type: 'string' },
      },
    };
    expect(SchemaValidator.compileStrict(rootId)).toBeNull();
    expect(SchemaValidator.compileStrict({ ...rootId })).toBeNull();
    expect(SchemaValidator.compileStrict(nestedId)).toBeNull();
    expect(SchemaValidator.compileStrict({ ...nestedId })).toBeNull();
  });
});
