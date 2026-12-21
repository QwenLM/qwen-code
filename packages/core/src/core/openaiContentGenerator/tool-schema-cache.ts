/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ToolSchemaCacheOptions {
  maxEntries?: number;
  maxSchemaChars?: number;
}

export interface CachedSchemaContext {
  strictlyValid?: boolean;
}

const DEFAULT_MAX_ENTRIES = 512;
const DEFAULT_MAX_SCHEMA_CHARS = 16 * 1024;
const MAX_SNAPSHOT_DEPTH = 64;

interface CompiledObjectSnapshot {
  readonly keys: readonly string[];
  readonly values: readonly CompiledSnapshot[];
}

type CompiledSnapshot =
  | string
  | number
  | boolean
  | null
  | readonly CompiledSnapshot[]
  | CompiledObjectSnapshot;

function isArraySnapshot(
  node: CompiledSnapshot,
): node is readonly CompiledSnapshot[] {
  return Array.isArray(node);
}

interface SchemaCacheEntry<T> {
  readonly json: string;
  readonly snapshot: CompiledSnapshot;
  readonly context: CachedSchemaContext;
  readonly outputs: Map<string, { readonly value: T }>;
  evicted: boolean;
}

function compileSnapshot(
  value: unknown,
  depth = 0,
): CompiledSnapshot | undefined {
  if (depth > MAX_SNAPSHOT_DEPTH) {
    return undefined;
  }
  if (value === null || typeof value !== 'object') {
    return value as string | number | boolean | null;
  }
  if (Array.isArray(value)) {
    const items: CompiledSnapshot[] = [];
    for (let i = 0; i < value.length; i++) {
      const compiled = compileSnapshot(value[i], depth + 1);
      if (compiled === undefined) {
        return undefined;
      }
      items.push(compiled);
    }
    return items;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const values: CompiledSnapshot[] = [];
  for (let i = 0; i < keys.length; i++) {
    const compiled = compileSnapshot(record[keys[i]!], depth + 1);
    if (compiled === undefined) {
      return undefined;
    }
    values.push(compiled);
  }
  return { keys, values };
}

/**
 * Verifies that `input` is an exact, plain-JSON match (same prototypes,
 * key order, enumerable-only own string keys with no Symbol keys, and values)
 * of the cycle-free `node` snapshot. Because `node` is strictly finite and
 * acyclic, this always terminates even if `input` was mutated into a cycle
 * after caching.
 */
function matchesSnapshot(node: CompiledSnapshot, input: unknown): boolean {
  if (typeof node !== 'object' || node === null) {
    return node === input && (input !== 0 || !Object.is(input, -0));
  }
  if (typeof input !== 'object' || input === null) {
    return false;
  }
  if (isArraySnapshot(node)) {
    if (
      !Array.isArray(input) ||
      Object.getPrototypeOf(input) !== Array.prototype
    ) {
      return false;
    }
    const len = node.length;
    if (
      input.length !== len ||
      Object.keys(input).length !== len ||
      Object.getOwnPropertyNames(input).length !== len + 1 ||
      Object.getOwnPropertySymbols(input).length !== 0
    ) {
      return false;
    }
    for (let i = 0; i < len; i++) {
      if (!(i in input) || !matchesSnapshot(node[i], input[i])) {
        return false;
      }
    }
    return true;
  }
  if (
    Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Object.prototype
  ) {
    return false;
  }
  const { keys, values } = node;
  const len = keys.length;
  const inKeys = Object.keys(input);
  if (
    inKeys.length !== len ||
    Object.getOwnPropertyNames(input).length !== len ||
    Object.getOwnPropertySymbols(input).length !== 0
  ) {
    return false;
  }
  const record = input as Record<string, unknown>;
  for (let i = 0; i < len; i++) {
    const key = keys[i];
    if (inKeys[i] !== key || !matchesSnapshot(values[i], record[key])) {
      return false;
    }
  }
  return true;
}

function safeMatchesSnapshot(node: CompiledSnapshot, input: unknown): boolean {
  try {
    return matchesSnapshot(node, input);
  } catch {
    return false;
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value;
  }
  // Freeze before recursing so an unexpected cyclic output still terminates.
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      deepFreeze(value[i]);
    }
  } else {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      deepFreeze(record[key]);
    }
  }
  return value;
}

/**
 * Bounded LRU cache for converted tool-parameter JSON Schemas.
 *
 * Content-addressed by exact JSON representation (independent of tool name)
 * with a WeakMap fast path for stable object references. Every hit validates
 * against a detached snapshot so in-place schema edits invalidate immediately,
 * and cached outputs are deeply frozen so downstream callers cannot pollute
 * cached entries without paying a per-turn deep clone.
 */
export class ToolSchemaCache<T> {
  private readonly maxEntries: number;
  private readonly maxSchemaChars: number;
  private readonly byJson = new Map<string, SchemaCacheEntry<T>>();
  private byObject = new WeakMap<object, WeakRef<SchemaCacheEntry<T>>>();

  constructor(options: ToolSchemaCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxSchemaChars = options.maxSchemaChars ?? DEFAULT_MAX_SCHEMA_CHARS;
  }

  get size(): number {
    return this.byJson.size;
  }

  clear(): void {
    for (const entry of this.byJson.values()) {
      entry.evicted = true;
    }
    this.byJson.clear();
    this.byObject = new WeakMap();
  }

  getOrCompute(
    schema: Record<string, unknown>,
    modeKey: string,
    compute: (context: CachedSchemaContext) => T,
  ): T {
    if (!(this.maxEntries > 0)) {
      return compute({});
    }

    const byRef = this.byObject.get(schema);
    if (byRef !== undefined) {
      const entry = byRef.deref();
      if (
        entry !== undefined &&
        !entry.evicted &&
        safeMatchesSnapshot(entry.snapshot, schema)
      ) {
        this.touch(entry);
        return this.getOrComputeMode(entry, modeKey, compute);
      }
      this.byObject.delete(schema);
    }

    let json: string | undefined;
    try {
      json = JSON.stringify(schema);
    } catch {
      return compute({});
    }
    if (json === undefined || !(json.length <= this.maxSchemaChars)) {
      return compute({});
    }

    const existing = this.byJson.get(json);
    if (existing !== undefined) {
      if (!safeMatchesSnapshot(existing.snapshot, schema)) {
        return compute({});
      }
      this.touch(existing);
      this.byObject.set(schema, new WeakRef(existing));
      return this.getOrComputeMode(existing, modeKey, compute);
    }

    let snapshot: CompiledSnapshot | undefined;
    try {
      snapshot = compileSnapshot(JSON.parse(json));
    } catch {
      return compute({});
    }
    if (snapshot === undefined || !safeMatchesSnapshot(snapshot, schema)) {
      return compute({});
    }

    const context: CachedSchemaContext = {};
    const value = deepFreeze(compute(context));
    const entry: SchemaCacheEntry<T> = {
      json,
      snapshot,
      context,
      outputs: new Map([[modeKey, { value }]]),
      evicted: false,
    };

    const replaced = this.byJson.get(json);
    if (replaced !== undefined) {
      replaced.evicted = true;
      this.byJson.delete(json);
    }

    while (this.byJson.size >= this.maxEntries) {
      const oldestKey = this.byJson.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.byJson.get(oldestKey);
      if (oldest) {
        oldest.evicted = true;
      }
      this.byJson.delete(oldestKey);
    }

    this.byJson.set(json, entry);
    this.byObject.set(schema, new WeakRef(entry));
    return value;
  }

  private getOrComputeMode(
    entry: SchemaCacheEntry<T>,
    modeKey: string,
    compute: (context: CachedSchemaContext) => T,
  ): T {
    const cached = entry.outputs.get(modeKey);
    if (cached !== undefined) {
      return cached.value;
    }
    const value = deepFreeze(compute(entry.context));
    entry.outputs.set(modeKey, { value });
    return value;
  }

  private touch(entry: SchemaCacheEntry<T>): void {
    this.byJson.delete(entry.json);
    this.byJson.set(entry.json, entry);
  }
}
