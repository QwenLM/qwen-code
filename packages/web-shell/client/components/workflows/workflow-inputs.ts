/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

interface Field {
  name: string;
  type: 'string' | 'number' | 'boolean';
  required?: boolean;
  default?: string | number | boolean;
}

function validNumber(value: number): boolean {
  return (
    Number.isFinite(value) &&
    (!Number.isInteger(value) || Number.isSafeInteger(value))
  );
}

export function readFields(inputs: unknown): Field[] | null {
  if (inputs === undefined) return [];
  if (!Array.isArray(inputs)) return null;
  const names = new Set<string>();
  for (const input of inputs) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return null;
    const { name, type, required, default: value } = input as Partial<Field>;
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      names.has(name) ||
      (type !== 'string' && type !== 'number' && type !== 'boolean') ||
      (required !== undefined && typeof required !== 'boolean') ||
      (value !== undefined && typeof value !== type) ||
      (typeof value === 'number' && !validNumber(value))
    )
      return null;
    names.add(name);
  }
  return inputs;
}

function validJson(value: unknown, depth: number): boolean {
  if (depth < 0) return false;
  if (typeof value === 'number') return validNumber(value);
  return (
    !value ||
    typeof value !== 'object' ||
    Object.values(value).every((item) => validJson(item, depth - 1))
  );
}

export function workflowArgs(
  fields: Field[],
  values: string[],
  maxDepth: number,
):
  | { args: unknown }
  | { error: 'json' | 'required' | 'number'; field?: string } {
  if (!fields.length) {
    const text = values[0]?.trim();
    if (!text) return { args: undefined };
    try {
      const args: unknown = JSON.parse(text);
      if (validJson(args, maxDepth)) return { args };
    } catch {
      return { error: 'json' };
    }
    return { error: 'json' };
  }
  const entries: Array<[string, string | number | boolean]> = [];
  for (const [index, field] of fields.entries()) {
    const text = values[index];
    if (!text.trim() && field.required)
      return { error: 'required', field: field.name };
    if (!text && field.default !== '') continue;
    if (field.type === 'number') {
      if (!text.trim() || !validNumber(Number(text)))
        return { error: 'number', field: field.name };
      entries.push([field.name, Number(text)]);
    } else
      entries.push([
        field.name,
        field.type === 'boolean' ? text === 'true' : text,
      ]);
  }
  return { args: Object.fromEntries(entries) };
}
