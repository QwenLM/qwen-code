/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type Check<T> = (value: unknown) => value is T;
export type Value<C> = C extends Check<infer T> ? T : never;
export type Fields = Record<string, Check<unknown>>;
export type Shape<F extends Fields> = {
  [K in keyof F as undefined extends Value<F[K]> ? never : K]: Value<F[K]>;
} & {
  [K in keyof F as undefined extends Value<F[K]> ? K : never]?: Value<F[K]>;
};

export function object<F extends Fields>(fields: F): Check<Shape<F>> {
  const entries = Object.entries(fields);
  return (v): v is Shape<F> =>
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    Object.keys(v).every((k) => Object.hasOwn(fields, k)) &&
    entries.every(([k, check]) => check((v as Record<string, unknown>)[k]));
}
export function optional<T>(check: Check<T>): Check<T | undefined> {
  return (v): v is T | undefined => v === undefined || check(v);
}
export function array<T>(check: Check<T>): Check<T[]> {
  return (v): v is T[] => Array.isArray(v) && v.every(check);
}
export function choice<T extends string>(...values: T[]): Check<T> {
  return (v): v is T => values.includes(v as T);
}
export function parse<T>(
  check: Check<T>,
  message = 'Invalid Inbox Agent response',
) {
  return (v: unknown): T => {
    if (!check(v)) throw new Error(message);
    return v;
  };
}
