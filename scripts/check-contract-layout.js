/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Enforces deterministic 80-column lossless compaction + Prettier formatting
// for the public Managed Agent OpenAPI contract so Prettier's preservation of
// already-expanded short objects cannot silently erode headroom under GitHub's
// 1 MiB inline Contents API ceiling.

import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTRACT_DOCUMENT } from './contract-version-utils.js';

export const DEFAULT_PRINT_WIDTH = 80;
export const DEFAULT_TAB_WIDTH = 2;

function inlineJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(inlineJson).join(', ')}]`;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return '{}';
  return `{ ${entries.map(([key, item]) => `${JSON.stringify(key)}: ${inlineJson(item)}`).join(', ')} }`;
}

export function formatCompactOpenApiJson(
  value,
  { printWidth = DEFAULT_PRINT_WIDTH, tabWidth = DEFAULT_TAB_WIDTH } = {},
) {
  const indentUnit = ' '.repeat(tabWidth);

  function render(node, depth, keyPrefix, hasComma) {
    if (node === null || typeof node !== 'object') {
      return JSON.stringify(node);
    }
    const indent = indentUnit.repeat(depth);
    const comma = hasComma ? ',' : '';

    if (Array.isArray(node)) {
      if (node.length === 0) return '[]';
      const single = inlineJson(node);
      if (
        indent.length + keyPrefix.length + single.length + comma.length <=
        printWidth
      ) {
        return single;
      }
      const nextIndent = indentUnit.repeat(depth + 1);
      const items = node.map(
        (item, index) =>
          `${nextIndent}${render(item, depth + 1, '', index < node.length - 1)}`,
      );
      return `[\n${items.join(',\n')}\n${indent}]`;
    }

    const entries = Object.entries(node);
    if (entries.length === 0) return '{}';
    const single = inlineJson(node);
    if (
      indent.length + keyPrefix.length + single.length + comma.length <=
      printWidth
    ) {
      return single;
    }
    const nextIndent = indentUnit.repeat(depth + 1);
    const lines = entries.map(([key, item], index) => {
      const prefix = `${JSON.stringify(key)}: `;
      return `${nextIndent}${prefix}${render(item, depth + 1, prefix, index < entries.length - 1)}`;
    });
    return `{\n${lines.join(',\n')}\n${indent}}`;
  }

  return `${render(value, 0, '', false)}\n`;
}

function findFirstDiffLine(actual, expected) {
  const actualLines = actual.split('\n');
  const expectedLines = expected.split('\n');
  const limit = Math.max(actualLines.length, expectedLines.length);
  for (let index = 0; index < limit; index += 1) {
    if (actualLines[index] !== expectedLines[index]) {
      return {
        line: index + 1,
        actualLine: actualLines[index] ?? '<EOF>',
        expectedLine: expectedLines[index] ?? '<EOF>',
      };
    }
  }
  return null;
}

export async function formatContractDocument(
  rawText,
  { filePath = CONTRACT_DOCUMENT, prettier, prettierConfig } = {},
) {
  const parsed = JSON.parse(rawText);
  const prettierModule = prettier ?? (await import('prettier'));
  const resolved =
    prettierConfig ??
    (await prettierModule.resolveConfig(filePath, { useCache: false })) ??
    {};
  // The column budget is the contract's own, not a neighbour's: a Prettier
  // config dropped next to the document must not be able to shrink it and
  // hand back the headroom this guard exists to protect. Divergence is
  // reported instead of silently followed.
  const printWidth = resolved.printWidth ?? DEFAULT_PRINT_WIDTH;
  const tabWidth = resolved.tabWidth ?? DEFAULT_TAB_WIDTH;
  if (printWidth !== DEFAULT_PRINT_WIDTH || tabWidth !== DEFAULT_TAB_WIDTH) {
    throw new Error(
      `the contract is pinned to ${DEFAULT_PRINT_WIDTH} columns and a ` +
        `${DEFAULT_TAB_WIDTH}-space indent, but the Prettier config resolved ` +
        `for this path sets printWidth ${printWidth} and tabWidth ` +
        `${tabWidth}; change scripts/check-contract-layout.js deliberately ` +
        'instead of the config',
    );
  }

  const compact = formatCompactOpenApiJson(parsed, { printWidth, tabWidth });
  return prettierModule.format(compact, {
    ...resolved,
    printWidth,
    tabWidth,
    filepath: filePath,
    parser: 'json',
  });
}

export async function checkContractLayout(
  filePath = resolve(process.cwd(), CONTRACT_DOCUMENT),
  options = {},
) {
  let raw;
  let canonical;
  try {
    raw = readFileSync(filePath, 'utf8');
    canonical = await formatContractDocument(raw, {
      ...options,
      filePath,
    });
  } catch (error) {
    return {
      ok: false,
      filePath,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (raw === canonical) {
    const bytes = Buffer.byteLength(raw, 'utf8');
    return {
      ok: true,
      filePath,
      actualBytes: bytes,
      canonicalBytes: bytes,
      deltaBytes: 0,
    };
  }

  const actualBytes = Buffer.byteLength(raw, 'utf8');
  const canonicalBytes = Buffer.byteLength(canonical, 'utf8');
  return {
    ok: false,
    filePath,
    actualBytes,
    canonicalBytes,
    deltaBytes: actualBytes - canonicalBytes,
    diff: findFirstDiffLine(raw, canonical),
  };
}

export function formatContractLayoutError(result) {
  if (result.error) {
    return `OpenAPI layout check failed for ${result.filePath}: ${result.error}`;
  }
  const lines = [
    `OpenAPI 80-column layout drift detected in ${result.filePath}.`,
    `  actual:    ${result.actualBytes} bytes`,
    `  canonical: ${result.canonicalBytes} bytes (delta: ${result.deltaBytes >= 0 ? '+' : ''}${result.deltaBytes} bytes)`,
  ];
  if (result.diff) {
    lines.push(`  first diff at line ${result.diff.line}:`);
    lines.push(`    actual:    ${result.diff.actualLine}`);
    lines.push(`    canonical: ${result.diff.expectedLine}`);
  }
  if (result.deltaBytes === 0) {
    lines.push(
      '  byte counts match, so the difference is ordering (JSON integer-like keys enumerate first), a number literal (1e2 renders as 100), or inner whitespace.',
    );
  }
  lines.push(
    '  Collapse short <=80-column JSON objects/arrays and format with Prettier (see docs/design/managed-git-d78-openapi-headroom.md).',
  );
  return lines.join('\n');
}

function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const args = process.argv.slice(2);
  if (args.length > 1) {
    console.error('Usage: node scripts/check-contract-layout.js [filePath]');
    process.exit(2);
  }
  const target = resolve(process.cwd(), args[0] ?? CONTRACT_DOCUMENT);
  const result = await checkContractLayout(target);
  if (!result.ok) {
    console.error(formatContractLayoutError(result));
    process.exit(1);
  }
  console.log(
    `OpenAPI 80-column layout OK: ${target} (${result.actualBytes} bytes, 0-byte diff).`,
  );
}
