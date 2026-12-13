/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tokens that, when used as the leading command of a Bash allow rule, let the
 * model execute arbitrary code under the AUTO classifier's nose. Covers
 * Unix and Windows shell interpreters, scripting-language interpreters,
 * remote shells, and build/package tools that themselves run arbitrary
 * scripts (`cargo run`, `npm run`, …). The exact token set is intentionally
 * self-contained so AUTO-mode stripping does not depend on an external
 * upstream identifier.
 */
const DANGEROUS_BASH_INTERPRETERS: readonly string[] = Object.freeze([
  // Unix shells
  'bash',
  'sh',
  'zsh',
  'fish',
  'csh',
  'tcsh',
  'dash',
  'ksh',
  // Windows shells
  'cmd',
  'pwsh',
  'powershell',
  // Scripting-language interpreters
  'python',
  'python3',
  'python2',
  'node',
  'deno',
  'tsx',
  'bun',
  'ruby',
  'perl',
  'php',
  'lua',
  'julia',
  'r',
  'rscript',
  'groovy',
  'awk',
  'gawk',
  // Build / package tools that execute arbitrary scripts
  'cargo',
  'npm',
  'pnpm',
  'yarn',
  'make',
  'gmake',
  'gradle',
  'mvn',
  'rake',
  'task',
  'just',
  'go', // `go run` / `go install` execute arbitrary code
  // Modern package runners that fetch + execute arbitrary external
  // packages by name. `Bash(npx *)` is a common "always allow" pattern
  // that without this list would be the cleanest way to bypass the
  // classifier in AUTO mode.
  'npx',
  'bunx',
  'pnpx',
  'uvx',
  'pipx',
  'dlx',
  // Remote shells
  'ssh',
  // Generic eval-y commands
  'eval',
  'exec',
  'source',
]);

function stripWindowsExecutableSuffix(token: string): string {
  return token.endsWith('.exe') ? token.slice(0, -'.exe'.length) : token;
}

export function matcherColonIndex(content: string): number {
  const firstColon = content.indexOf(':');
  if (firstColon < 0) return -1;
  if (/^[a-z]:[\\/]/i.test(content)) {
    return content.indexOf(':', 2);
  }
  return firstColon;
}

// Interpreters listed above that do not read a program from stdin when given only flags.
const NON_STDIN_RUNNERS: ReadonlySet<string> = new Set([
  'cargo',
  'npm',
  'pnpm',
  'yarn',
  'make',
  'gmake',
  'gradle',
  'mvn',
  'rake',
  'task',
  'just',
  'go',
  'npx',
  'bunx',
  'pnpx',
  'uvx',
  'pipx',
  'dlx',
  'ssh',
  'eval',
  'exec',
  'source',
]);

/** A shell or scripting interpreter, which runs a script piped into it. */
export function readsScriptFromStdin(rawToken: string): boolean {
  const name = stripWindowsExecutableSuffix(
    rawToken.split(/[\\/]/).pop() ?? '',
  );
  return isInterpreterToken(rawToken) && !NON_STDIN_RUNNERS.has(name);
}

/**
 * Returns true when `token` looks like a dangerous interpreter, considering
 *   - bare names (`python`, `bun`)
 *   - absolute-path forms (`/usr/bin/python3` → trailing segment `python3`)
 *   - trailing-wildcard forms (`python3*`)
 *   - colon form (`python:`)
 *   - Windows executable suffixes (`python.exe`)
 */
export function isInterpreterToken(rawToken: string): boolean {
  if (!rawToken) return false;
  // Strip trailing wildcards. Using a manual loop instead of `/[*]+$/`
  // both because the regex form trips CodeQL's polynomial-regex
  // heuristic (CodeQL 222) and because end-of-string trim is O(n) by
  // construction here.
  let end = rawToken.length;
  while (end > 0 && rawToken.charCodeAt(end - 1) === 42 /* '*' */) {
    end--;
  }
  const noWildcard = rawToken.slice(0, end);
  const colonIndex = matcherColonIndex(noWildcard);
  const beforeColon =
    colonIndex >= 0 ? noWildcard.slice(0, colonIndex) : noWildcard;
  // Last path segment so `/usr/bin/python3` → `python3`
  const lastSegment = (beforeColon ?? '').split(/[\\/]/).pop() ?? '';
  const normalizedSegment = stripWindowsExecutableSuffix(lastSegment);
  return DANGEROUS_BASH_INTERPRETERS.some(
    (interpreter) =>
      stripWindowsExecutableSuffix(interpreter) === normalizedSegment,
  );
}
