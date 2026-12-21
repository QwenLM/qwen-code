/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Map that fires `onChange` only when its entry count changes. Suitable for
 * collections whose summary projection depends solely on `.size` (e.g.
 * `clientIds`, `mcpAppCalls`, `deferredRestoreAskUserQuestionPrompts`,
 * `SessionArtifactStore.artifacts`).
 */
export class CountTrackedMap<K, V> extends Map<K, V> {
  constructor(private readonly onChange: () => void) {
    super();
  }

  override set(key: K, value: V): this {
    const had = this.has(key);
    super.set(key, value);
    if (!had) this.onChange();
    return this;
  }

  override delete(key: K): boolean {
    const deleted = super.delete(key);
    if (deleted) this.onChange();
    return deleted;
  }

  override clear(): void {
    if (this.size === 0) return;
    super.clear();
    this.onChange();
  }
}

/**
 * Map that fires `onChange` whenever membership changes or a key's stored
 * value changes by `Object.is`.
 */
export class NotifyingMap<K, V> extends Map<K, V> {
  constructor(private readonly onChange: () => void) {
    super();
  }

  override set(key: K, value: V): this {
    const had = this.has(key);
    const prev = this.get(key);
    super.set(key, value);
    if (!had || !Object.is(prev, value)) this.onChange();
    return this;
  }

  override delete(key: K): boolean {
    const deleted = super.delete(key);
    if (deleted) this.onChange();
    return deleted;
  }

  override clear(): void {
    if (this.size === 0) return;
    super.clear();
    this.onChange();
  }
}

/**
 * Set that fires `onChange` whenever membership changes.
 */
export class NotifyingSet<T> extends Set<T> {
  constructor(private readonly onChange: () => void) {
    super();
  }

  override add(value: T): this {
    const had = this.has(value);
    super.add(value);
    if (!had) this.onChange();
    return this;
  }

  override delete(value: T): boolean {
    const deleted = super.delete(value);
    if (deleted) this.onChange();
    return deleted;
  }

  override clear(): void {
    if (this.size === 0) return;
    super.clear();
    this.onChange();
  }
}

/**
 * Wraps `target` in a lightweight write-tracking Proxy that fires `onChange`
 * whenever any property in `trackedKeys` is added, deleted, or assigned a
 * different value (`!Object.is`). Reads pass straight through without a `get`
 * trap.
 */
export function trackObjectProperties<T extends object>(
  target: T,
  trackedKeys: ReadonlySet<PropertyKey>,
  onChange: () => void,
): T {
  return new Proxy(target, {
    set(obj, prop, value) {
      const had = Reflect.has(obj, prop);
      const prev = Reflect.get(obj, prop, obj);
      const ok = Reflect.set(obj, prop, value, obj);
      if (ok && trackedKeys.has(prop) && (!had || !Object.is(prev, value))) {
        onChange();
      }
      return ok;
    },
    deleteProperty(obj, prop) {
      const had = Reflect.has(obj, prop);
      const ok = Reflect.deleteProperty(obj, prop);
      if (ok && had && trackedKeys.has(prop)) {
        onChange();
      }
      return ok;
    },
  });
}
