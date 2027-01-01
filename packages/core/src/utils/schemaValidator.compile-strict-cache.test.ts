/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import AjvPkg from 'ajv';
import { describe, expect, it, vi } from 'vitest';
import { SchemaValidator } from './schemaValidator.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const AjvCtor = (AjvPkg as any).default || AjvPkg;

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
    const removeSpy = vi.spyOn(AjvCtor.prototype, 'removeSchema');
    try {
      expect(SchemaValidator.compileStrict(schemaWithIdProp)).toBeNull();
      expect(removeSpy).toHaveBeenCalledTimes(1);
    } finally {
      removeSpy.mockRestore();
    }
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
    const removeSpy = vi.spyOn(AjvCtor.prototype, 'removeSchema');
    try {
      expect(SchemaValidator.compileStrict(rootId)).toBeNull();
      expect(SchemaValidator.compileStrict({ ...rootId })).toBeNull();
      expect(SchemaValidator.compileStrict(nestedId)).toBeNull();
      expect(SchemaValidator.compileStrict({ ...nestedId })).toBeNull();
      expect(removeSpy).not.toHaveBeenCalled();
    } finally {
      removeSpy.mockRestore();
    }
  });

  it('never throws when a schema declares a non-string $id or id key', () => {
    for (const invalid of [
      { $id: 1, type: 'object' },
      { id: 1, type: 'object' },
      { type: 'object', properties: { bad: { $id: 42, type: 'string' } } },
    ]) {
      let result: string | null | undefined;
      expect(() => {
        result = SchemaValidator.compileStrict(invalid);
      }).not.toThrow();
      expect(typeof result).toBe('string');
      expect((result as string).length).toBeGreaterThan(0);
    }
  });
});
