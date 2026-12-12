/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ManagedMcpRecipe {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  timeout?: number;
  discoveryTimeoutMs?: number;
  description?: string;
  includeTools?: string[];
  url?: string;
  httpUrl?: string;
  headers?: Record<string, string>;
  type?: 'stdio' | 'sse' | 'http';
  trust?: boolean;
}

export const MANAGED_MCP_MIN_DISCOVERY_TIMEOUT_MS = 100;
export const MANAGED_MCP_MAX_DISCOVERY_TIMEOUT_MS = 300_000;
export const MANAGED_MCP_MAX_DESCRIPTION_BYTES = 4096;

export class ManagedMcpRecipeError extends Error {
  constructor() {
    super('Invalid Managed MCP recipe.');
    this.name = 'ManagedMcpRecipeError';
  }
}

const fields = new Set([
  'command',
  'args',
  'env',
  'timeout',
  'discoveryTimeoutMs',
  'description',
  'includeTools',
  'url',
  'httpUrl',
  'headers',
  'type',
  'trust',
]);

function text(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

export function isManagedMcpToolList(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((name) => text(name) && name.length > 0)
  );
}

function strings(value: unknown): value is Record<string, string> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([key, item]) => text(key) && key.length > 0 && text(item),
    )
  );
}

export function parseManagedMcpRecipe(
  value: unknown,
  options: { allowPlaceholders?: boolean } = {},
): ManagedMcpRecipe {
  const invalid = (): never => {
    throw new ManagedMcpRecipeError();
  };
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const recipe = value as Record<string, unknown>;
  if (
    Object.keys(recipe).some((key) => !fields.has(key)) ||
    (recipe['includeTools'] !== undefined &&
      !isManagedMcpToolList(recipe['includeTools'])) ||
    (recipe['timeout'] !== undefined &&
      (!Number.isSafeInteger(recipe['timeout']) ||
        Number(recipe['timeout']) < 1 ||
        Number(recipe['timeout']) > 600_000)) ||
    (recipe['discoveryTimeoutMs'] !== undefined &&
      (!Number.isSafeInteger(recipe['discoveryTimeoutMs']) ||
        Number(recipe['discoveryTimeoutMs']) <
          MANAGED_MCP_MIN_DISCOVERY_TIMEOUT_MS ||
        Number(recipe['discoveryTimeoutMs']) >
          MANAGED_MCP_MAX_DISCOVERY_TIMEOUT_MS)) ||
    (recipe['description'] !== undefined &&
      (!text(recipe['description']) ||
        Buffer.byteLength(recipe['description'], 'utf8') >
          MANAGED_MCP_MAX_DESCRIPTION_BYTES)) ||
    (recipe['type'] !== undefined &&
      (typeof recipe['type'] !== 'string' ||
        !['stdio', 'sse', 'http'].includes(recipe['type']))) ||
    (recipe['trust'] !== undefined && typeof recipe['trust'] !== 'boolean')
  )
    invalid();
  if (recipe['command'] !== undefined) {
    if (
      !text(recipe['command']) ||
      !recipe['command'].trim() ||
      recipe['url'] !== undefined ||
      recipe['httpUrl'] !== undefined ||
      recipe['headers'] !== undefined ||
      (recipe['type'] !== undefined && recipe['type'] !== 'stdio') ||
      (recipe['args'] !== undefined &&
        (!Array.isArray(recipe['args']) || !recipe['args'].every(text))) ||
      (recipe['env'] !== undefined && !strings(recipe['env']))
    )
      invalid();
  } else {
    const url = recipe['httpUrl'] ?? recipe['url'];
    if (
      !text(url) ||
      !url.trim() ||
      (recipe['url'] !== undefined && recipe['httpUrl'] !== undefined) ||
      recipe['args'] !== undefined ||
      recipe['env'] !== undefined ||
      recipe['type'] === 'stdio' ||
      (recipe['headers'] !== undefined && !strings(recipe['headers']))
    )
      invalid();
    if (!(options.allowPlaceholders && /\$\{[^}]+\}/u.test(url as string))) {
      try {
        const parsed = new URL(url as string);
        if (
          !['http:', 'https:'].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password ||
          parsed.hash
        )
          invalid();
      } catch {
        invalid();
      }
    }
    if (
      recipe['headers'] !== undefined &&
      Object.entries(recipe['headers'] as Record<string, string>).some(
        ([key, item]) =>
          !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(key) || /[\r\n]/u.test(item),
      )
    )
      invalid();
  }
  return structuredClone(recipe) as ManagedMcpRecipe;
}
