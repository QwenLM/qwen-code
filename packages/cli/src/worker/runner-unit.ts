/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { isPathWithinRoots } from './personal-worker-policy.js';

const systemdEscapes: Record<string, string> = {
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  s: ' ',
  t: '\t',
  v: '\v',
  '\\': '\\',
  '"': '"',
  "'": "'",
};

// Read systemd command arguments without invoking a shell. Hex and octal
// escapes encode bytes, so decode UTF-8 only after assembling the whole word.
export function systemdArguments(
  command: string,
  onUnclosedQuote: () => never,
): string[] {
  const args: string[] = [];
  let quote: string | undefined;
  let word: Buffer[] = [];
  // systemd delimits words with ASCII space, tab, LF and CR only.
  const tokens =
    /\\(?:x[\da-fA-F]{2}|[0-7]{3}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|.)|["']|[ \t\n\r]+|[^ \t\n\r"'\\]+/gs;
  for (const [token] of (command + ' ').matchAll(tokens)) {
    if (!quote && /^[ \t\n\r]/.test(token)) {
      if (word.length) {
        args.push(Buffer.concat(word).toString());
        word = [];
      }
    } else if (token === quote) {
      quote = undefined;
    } else if (!quote && (token === '"' || token === "'")) {
      quote = token;
      word.push(Buffer.alloc(0));
    } else if (token.startsWith('\\x') && token.length === 4) {
      word.push(Buffer.from(token.slice(2), 'hex'));
    } else if (/^\\[0-7]{3}$/.test(token)) {
      word.push(Buffer.from([Number.parseInt(token.slice(1), 8)]));
    } else if (/^\\[uU]/.test(token) && token.length > 2) {
      const code = Number.parseInt(token.slice(2), 16);
      word.push(
        Buffer.from(code <= 0x10ffff ? String.fromCodePoint(code) : token),
      );
    } else if (token.startsWith('\\')) {
      word.push(Buffer.from(systemdEscapes[token[1]] ?? token));
    } else {
      word.push(Buffer.from(token));
    }
  }
  if (quote) onUnclosedQuote();
  return args;
}

export function* serviceDirectives(lines: readonly string[]) {
  let inService = false;
  for (const line of lines) {
    if (line.trimStart().startsWith('[')) {
      inService = line.trim() === '[Service]';
      continue;
    }
    if (!inService) continue;
    yield line;
  }
}

// A service may read the pairing through a different path than the host.
// Keep every possible literal host path, including earlier assignments
// superseded by an override. Do not block an unrelated pairing by default.
export function mappedPairingPaths(
  lines: readonly string[],
  pairing: string,
  ambiguous: () => never,
) {
  const paths = [];
  for (const line of serviceDirectives(lines)) {
    const directive =
      /^\s*(BindPaths|BindReadOnlyPaths|RootDirectory)\s*=(.*)$/s.exec(line);
    if (!directive) continue;
    const root = directive[1] === 'RootDirectory';
    const words = systemdArguments(directive[2], ambiguous);
    if (root && words.length > 1) ambiguous();
    for (const word of words) {
      if (word.replaceAll('%%', '').includes('%')) ambiguous();
      const literal = word.replaceAll('%%', '%');
      // Bind directives accept multiple [-]source[:destination[:options]] words.
      const [source, destination = source] = root
        ? [literal, '/']
        : literal.replace(/^-/, '').split(':');
      if (!path.isAbsolute(source) || !path.isAbsolute(destination))
        ambiguous();
      if (isPathWithinRoots(pairing, [destination])) {
        paths.push(path.join(source, path.relative(destination, pairing)));
      }
    }
  }
  return paths;
}
