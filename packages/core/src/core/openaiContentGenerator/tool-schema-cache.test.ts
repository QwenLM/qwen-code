/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import v8 from 'node:v8';
import vm from 'node:vm';
import { ToolSchemaCache } from './tool-schema-cache.js';

async function collectGarbage(): Promise<void> {
  v8.setFlagsFromString('--expose_gc');
  const gc = vm.runInNewContext('gc') as () => void;
  for (let i = 0; i < 8; i++) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe('ToolSchemaCache', () => {
  it('reuses results for identical reference and structurally cloned schemas', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const schema = {
      type: 'object',
      properties: {
        path: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['path'],
    };
    const compute = vi.fn(() => structuredClone(schema));

    const first = cache.getOrCompute(schema, 'json:auto:0', compute);
    const second = cache.getOrCompute(schema, 'json:auto:0', compute);
    const third = cache.getOrCompute(
      structuredClone(schema),
      'json:auto:0',
      compute,
    );

    expect(compute).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(cache.size).toBe(1);
  });

  it('invalidates immediately when a cached input schema is mutated in place', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const schema: Record<string, unknown> = {
      type: 'object',
      properties: {
        a: { type: 'string', enum: ['x', 'y'] },
      },
      required: ['a'],
    };
    const compute = vi.fn(() => structuredClone(schema));

    const first = cache.getOrCompute(schema, 'm1', compute);
    expect(compute).toHaveBeenCalledTimes(1);

    // Nested array mutation
    (
      (schema['properties'] as Record<string, Record<string, unknown>>)['a']![
        'enum'
      ] as string[]
    ).push('z');
    const second = cache.getOrCompute(schema, 'm1', compute);
    expect(compute).toHaveBeenCalledTimes(2);
    expect(second).not.toBe(first);
    expect(second).toEqual(schema);

    // Top-level deletion
    delete schema['required'];
    const third = cache.getOrCompute(schema, 'm1', compute);
    expect(compute).toHaveBeenCalledTimes(3);
    expect(third).toEqual(schema);

    // Adding an undefined property must not collide with the pre-mutation snapshot
    schema['additionalProperties'] = undefined;
    const fourth = cache.getOrCompute(schema, 'm1', compute);
    expect(compute).toHaveBeenCalledTimes(4);
    expect('additionalProperties' in fourth).toBe(true);
  });

  it('distinguishes key order so wire JSON serialization stays byte-for-byte identical', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const firstOrder = {
      type: 'object',
      properties: { a: { type: 'string' } },
    };
    const secondOrder = {
      properties: { a: { type: 'string' } },
      type: 'object',
    };
    const computeA = vi.fn(() => ({ ...firstOrder }));
    const computeB = vi.fn(() => ({ ...secondOrder }));

    const outA = cache.getOrCompute(firstOrder, 'm1', computeA);
    const outB = cache.getOrCompute(secondOrder, 'm1', computeB);

    expect(computeA).toHaveBeenCalledTimes(1);
    expect(computeB).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(outA)).toBe(JSON.stringify(firstOrder));
    expect(JSON.stringify(outB)).toBe(JSON.stringify(secondOrder));
    expect(JSON.stringify(outA)).not.toBe(JSON.stringify(outB));
  });

  it('invalidates when keys on the same cached schema object are reordered in place', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const schema: Record<string, unknown> = {
      a: 1,
      b: 2,
      nested: { first: 'x', second: 'y' },
    };
    const compute = vi.fn(() => JSON.parse(JSON.stringify(schema)));

    const initial = cache.getOrCompute(schema, 'm1', compute);
    expect(JSON.stringify(initial)).toBe(
      '{"a":1,"b":2,"nested":{"first":"x","second":"y"}}',
    );
    expect(compute).toHaveBeenCalledTimes(1);

    // Reorder top-level keys on the same object reference
    const nested = schema['nested'];
    delete schema['a'];
    delete schema['b'];
    delete schema['nested'];
    schema['b'] = 2;
    schema['a'] = 1;
    schema['nested'] = nested;

    const afterTopReorder = cache.getOrCompute(schema, 'm1', compute);
    expect(compute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(afterTopReorder)).toBe(
      '{"b":2,"a":1,"nested":{"first":"x","second":"y"}}',
    );

    // Reorder keys on a nested object inside the same cached root reference
    const nestedRecord = schema['nested'] as Record<string, unknown>;
    delete nestedRecord['first'];
    delete nestedRecord['second'];
    nestedRecord['second'] = 'y';
    nestedRecord['first'] = 'x';

    const afterNestedReorder = cache.getOrCompute(schema, 'm1', compute);
    expect(compute).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(afterNestedReorder)).toBe(
      '{"b":2,"a":1,"nested":{"second":"y","first":"x"}}',
    );
  });

  it('isolates outputs across mode keys while sharing per-schema validation context', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const schema = { type: 'object', properties: { x: { type: 'string' } } };
    let validateCalls = 0;

    const run = (modeKey: string) =>
      cache.getOrCompute(schema, modeKey, (ctx) => {
        if (ctx.strictlyValid === undefined) {
          validateCalls += 1;
          ctx.strictlyValid = true;
        }
        return { mode: modeKey, valid: ctx.strictlyValid };
      });

    expect(run('json:auto:0')).toEqual({ mode: 'json:auto:0', valid: true });
    expect(run('json:auto:1')).toEqual({ mode: 'json:auto:1', valid: true });
    expect(run('json:openapi_30:0')).toEqual({
      mode: 'json:openapi_30:0',
      valid: true,
    });
    expect(run('json:auto:0')).toEqual({ mode: 'json:auto:0', valid: true });

    expect(validateCalls).toBe(1);
    expect(cache.size).toBe(1);
  });

  it('caches undefined outputs without recomputing', () => {
    const cache = new ToolSchemaCache<Record<string, unknown> | undefined>();
    const schema = {
      type: 'object',
      properties: {},
      additionalProperties: false,
    };
    const compute = vi.fn(() => undefined);

    expect(cache.getOrCompute(schema, 'json:auto:0', compute)).toBeUndefined();
    expect(cache.getOrCompute(schema, 'json:auto:0', compute)).toBeUndefined();
    expect(
      cache.getOrCompute(structuredClone(schema), 'json:auto:0', compute),
    ).toBeUndefined();
    expect(compute).toHaveBeenCalledTimes(1);
  });

  it('deep-freezes cached outputs without freezing caller input schemas', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const input = {
      type: 'object',
      properties: {
        nested: { type: 'string', enum: ['a', 'b'] },
      },
    };

    const output = cache.getOrCompute(input, 'm1', () =>
      structuredClone(input),
    );

    expect(Object.isFrozen(output)).toBe(true);
    expect(Object.isFrozen(output['properties'])).toBe(true);
    expect(
      Object.isFrozen(
        (output['properties'] as Record<string, Record<string, unknown>>)[
          'nested'
        ]!['enum'],
      ),
    ).toBe(true);

    // Downstream mutation throws in strict mode and cannot pollute the cache
    expect(() => {
      output['type'] = 'mutated';
    }).toThrow(TypeError);
    expect(() => {
      (
        (output['properties'] as Record<string, Record<string, unknown>>)[
          'nested'
        ]!['enum'] as string[]
      ).push('c');
    }).toThrow(TypeError);

    // Caller's input remains mutable
    expect(Object.isFrozen(input)).toBe(false);
    input.properties.nested.enum.push('c');
    expect(input.properties.nested.enum).toEqual(['a', 'b', 'c']);
  });

  it('deep-freezes secondary mode outputs added to an existing cache entry', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const input = {
      type: 'object',
      properties: { value: { type: 'string' } },
    };

    cache.getOrCompute(input, 'json:auto:0', () => structuredClone(input));
    const secondary = cache.getOrCompute(input, 'json:auto:1', () => ({
      ...structuredClone(input),
      additionalProperties: true,
    }));

    expect(Object.isFrozen(secondary)).toBe(true);
    expect(Object.isFrozen(secondary['properties'])).toBe(true);
    expect(() => {
      secondary['additionalProperties'] = false;
    }).toThrow(TypeError);
    expect(() => {
      (secondary['properties'] as Record<string, Record<string, unknown>>)[
        'value'
      ]!['type'] = 'number';
    }).toThrow(TypeError);

    const third = cache.getOrCompute(input, 'json:auto:1', () => ({
      unexpected: true,
    }));
    expect(third).toBe(secondary);
    expect(
      (third['properties'] as Record<string, Record<string, unknown>>)[
        'value'
      ]!['type'],
    ).toBe('string');
  });

  it('rejects non-exact JSON schemas before creating an entry so a later exact sibling cannot be poisoned', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();

    const hiddenId: Record<string, unknown> = {
      type: 'object',
      properties: { v: { type: 'string' } },
    };
    Object.defineProperty(hiddenId, '$id', {
      value: 'https://example.com/hidden-first',
      enumerable: false,
    });
    const exactSibling = {
      type: 'object',
      properties: { v: { type: 'string' } },
    };

    const hiddenCompute = vi.fn(() => ({ source: 'hidden' }));
    const exactCompute = vi.fn(() => ({ source: 'exact' }));

    expect(cache.getOrCompute(hiddenId, 'm1', hiddenCompute)).toEqual({
      source: 'hidden',
    });
    expect(cache.size).toBe(0);
    expect(cache.getOrCompute(exactSibling, 'm1', exactCompute)).toEqual({
      source: 'exact',
    });
    expect(hiddenCompute).toHaveBeenCalledTimes(1);
    expect(exactCompute).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
  });

  it('enforces bounded LRU eviction including WeakMap invalidation of evicted entries', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>({
      maxEntries: 2,
    });
    const s1 = { type: 'object', properties: { a: { type: 'string' } } };
    const s2 = { type: 'object', properties: { b: { type: 'string' } } };
    const s3 = { type: 'object', properties: { c: { type: 'string' } } };

    const c1 = vi.fn(() => ({ id: 1 }));
    const c2 = vi.fn(() => ({ id: 2 }));
    const c3 = vi.fn(() => ({ id: 3 }));

    cache.getOrCompute(s1, 'm', c1);
    cache.getOrCompute(s2, 'm', c2);
    // Touch s1 so s2 becomes the least-recently-used entry
    cache.getOrCompute(s1, 'm', c1);
    expect(c1).toHaveBeenCalledTimes(1);

    // Adding s3 evicts s2 (not s1)
    cache.getOrCompute(s3, 'm', c3);
    expect(cache.size).toBe(2);

    // s1 is still cached
    cache.getOrCompute(s1, 'm', c1);
    expect(c1).toHaveBeenCalledTimes(1);

    // s2 was evicted even though its object reference is still alive
    cache.getOrCompute(s2, 'm', c2);
    expect(c2).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(2);
  });

  it('allows evicted entries and outputs to be garbage-collected while input schemas stay alive', async () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>({
      maxEntries: 2,
    });
    const s1 = { type: 'object', properties: { a: { type: 'string' } } };
    const s2 = { type: 'object', properties: { b: { type: 'string' } } };
    const s3 = { type: 'object', properties: { c: { type: 'string' } } };

    const createEntries = () => ({
      first: new WeakRef(
        cache.getOrCompute(s1, 'm', () => ({
          payload: structuredClone(s1),
        })),
      ),
      second: new WeakRef(
        cache.getOrCompute(s2, 'm', () => ({
          payload: structuredClone(s2),
        })),
      ),
      third: new WeakRef(
        cache.getOrCompute(s3, 'm', () => ({
          payload: structuredClone(s3),
        })),
      ),
    });
    const refs = createEntries();

    expect(refs.first.deref()).toBeDefined();
    await collectGarbage();

    // s1 stayed strongly referenced, but its evicted entry must be collectible
    expect(refs.first.deref()).toBeUndefined();
    expect(refs.second.deref()).toBeDefined();
    expect(refs.third.deref()).toBeDefined();
    expect(s1.properties).toBeDefined();

    // s1 still recomputes cleanly after eviction
    expect(cache.getOrCompute(s1, 'm', () => ({ recomputed: true }))).toEqual({
      recomputed: true,
    });
  });

  it('safely bypasses caching for oversized, cyclic, and non-exact-JSON schemas', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>({
      maxSchemaChars: 64,
    });
    const base = { type: 'object' };
    const baseCompute = vi.fn(() => ({ base: true }));
    cache.getOrCompute(base, 'm', baseCompute);
    expect(cache.size).toBe(1);

    // Oversized schema
    const oversized = {
      type: 'object',
      description: 'x'.repeat(100),
    };
    const overCompute = vi.fn(() => ({ ok: true }));
    cache.getOrCompute(oversized, 'm', overCompute);
    cache.getOrCompute(oversized, 'm', overCompute);
    expect(overCompute).toHaveBeenCalledTimes(2);

    // Cyclic schema (fresh)
    const cyclic: Record<string, unknown> = { type: 'object' };
    cyclic['self'] = cyclic;
    const cyclicCompute = vi.fn(() => ({ cyclic: true }));
    expect(cache.getOrCompute(cyclic, 'm', cyclicCompute)).toEqual({
      cyclic: true,
    });
    expect(cache.getOrCompute(cyclic, 'm', cyclicCompute)).toEqual({
      cyclic: true,
    });
    expect(cyclicCompute).toHaveBeenCalledTimes(2);

    // Input mutated into a cycle AFTER being cached
    const laterCyclic: Record<string, unknown> = {
      type: 'object',
      properties: {},
    };
    const laterCompute = vi.fn(() => ({ step: 1 }));
    cache.getOrCompute(laterCyclic, 'm', laterCompute);
    expect(laterCompute).toHaveBeenCalledTimes(1);
    (laterCyclic['properties'] as Record<string, unknown>)['loop'] =
      laterCyclic;
    cache.getOrCompute(laterCyclic, 'm', laterCompute);
    expect(laterCompute).toHaveBeenCalledTimes(2);

    // Non-exact JSON cases that share JSON.stringify text with `base` or fail JSON exactness
    const withUndefined = { type: 'object', extra: undefined };
    const withNegZero = { type: 'object', min: -0 };
    const withNaN = { type: 'object', min: Number.NaN };
    const withBigInt = { type: 'object', big: 1n };
    const nullProto = Object.assign(
      Object.create(null) as Record<string, unknown>,
      {
        type: 'object',
      },
    );
    const withToJson = {
      type: 'object',
      toJSON: () => ({ type: 'object' }),
    };
    const withNonEnumerable: Record<string, unknown> = { type: 'object' };
    Object.defineProperty(withNonEnumerable, '$id', {
      value: 'https://example.com/hidden',
      enumerable: false,
    });
    const sparseArr: unknown[] = [];
    sparseArr[1] = 'x';
    const withSparse = { type: 'object', enum: sparseArr };
    const extraPropArr = ['x'] as unknown[] & { extra?: number };
    extraPropArr.extra = 1;
    const withExtraArrProp = { type: 'object', enum: extraPropArr };
    const withSymbolKey = {
      type: 'object',
      properties: { type: { type: 'string' } },
      [Symbol('meta')]: 'hidden',
    };
    const symbolArray: unknown[] = ['x'];
    (symbolArray as unknown as Record<symbol, string>)[Symbol('meta')] = 'x';
    const withSymbolArrayKey = { type: 'object', enum: symbolArray };
    const withSymbolEnumItem = {
      type: 'object',
      properties: {
        v: {
          enum: [{ id: 1, [Symbol.toPrimitive]: () => 'A' }],
        },
      },
    };
    const throwingGetter: Record<string, unknown> = { type: 'object' };
    Object.defineProperty(throwingGetter, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter exploded');
      },
    });

    for (const odd of [
      withUndefined,
      withNegZero,
      withNaN,
      withBigInt,
      nullProto,
      withToJson,
      withNonEnumerable,
      withSymbolKey,
      withSymbolArrayKey,
      withSymbolEnumItem,
      withSparse,
      withExtraArrProp,
      throwingGetter,
    ]) {
      const fn = vi.fn(() => ({ odd: true }));
      cache.getOrCompute(odd, 'm', fn);
      cache.getOrCompute(odd, 'm', fn);
      expect(fn).toHaveBeenCalledTimes(2);
    }

    // Original `base` entry was never overwritten or polluted
    expect(cache.getOrCompute(base, 'm', baseCompute)).toEqual({ base: true });
    expect(baseCompute).toHaveBeenCalledTimes(1);
  });

  it('does not insert a broken entry when compute throws', () => {
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const schema = { type: 'object', properties: { a: { type: 'string' } } };

    expect(() =>
      cache.getOrCompute(schema, 'm', () => {
        throw new Error('conversion failed');
      }),
    ).toThrow('conversion failed');

    expect(cache.size).toBe(0);
    const recovered = cache.getOrCompute(schema, 'm', () => ({ ok: true }));
    expect(recovered).toEqual({ ok: true });
    expect(cache.size).toBe(1);
  });

  it('bypasses cache when maxEntries is zero and clears cleanly', () => {
    const disabled = new ToolSchemaCache<Record<string, unknown>>({
      maxEntries: 0,
    });
    const schema = { type: 'object' };
    const fn = vi.fn(() => ({ ok: true }));
    disabled.getOrCompute(schema, 'm', fn);
    disabled.getOrCompute(schema, 'm', fn);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(disabled.size).toBe(0);

    const active = new ToolSchemaCache<Record<string, unknown>>();
    const fn2 = vi.fn(() => ({ ok: true }));
    active.getOrCompute(schema, 'm', fn2);
    expect(active.size).toBe(1);
    active.clear();
    expect(active.size).toBe(0);
    active.getOrCompute(schema, 'm', fn2);
    expect(fn2).toHaveBeenCalledTimes(2);
  });

  it('safely bypasses deeply nested schemas and non-finite cache limits', () => {
    let deep: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 70; i++) {
      deep = { next: deep };
    }
    const cache = new ToolSchemaCache<Record<string, unknown>>();
    const deepCompute = vi.fn(() => ({ deep: true }));
    expect(cache.getOrCompute(deep, 'm', deepCompute)).toEqual({ deep: true });
    expect(cache.getOrCompute(deep, 'm', deepCompute)).toEqual({ deep: true });
    expect(deepCompute).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(0);

    const nanChars = new ToolSchemaCache<Record<string, unknown>>({
      maxSchemaChars: Number.NaN,
    });
    const fn = vi.fn(() => ({ ok: true }));
    nanChars.getOrCompute({ type: 'object' }, 'm', fn);
    nanChars.getOrCompute({ type: 'object' }, 'm', fn);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(nanChars.size).toBe(0);
  });
});
