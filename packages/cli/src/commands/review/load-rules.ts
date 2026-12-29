/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review load-rules`: read project-specific code-review rules from
// the **base branch** of a PR and emit a combined Markdown file.
//
// Rules are loaded from the base branch (not the PR branch) so a malicious
// PR cannot inject `.qwen/review-rules.md` or nested `AGENTS.md` content that
// bypasses scrutiny. Sources, in order:
//
//   1. `.qwen/review-rules.md`
//   2. `.github/copilot-instructions.md` (preferred)
//      OR `copilot-instructions.md` (fallback — only one is loaded)
//   3. `AGENTS.md` — only the `## Code Review` section
//   4. `QWEN.md`   — only the `## Code Review` section
//   5. When `--plan` or `--path` is given, nested `<dir>/AGENTS.md` and
//      `<dir>/QWEN.md` (`## Code Review` section only) in ancestor directories
//      of the reviewed files, ordered shallow-to-deep.
//
// Missing files are skipped silently. If no rules are found, the script
// writes an empty file (or omits the file when `--out` is not given) and
// reports "no rules found" so the caller can skip the rule-injection step.

import type { CommandModule } from 'yargs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import { gitProbe } from './lib/git.js';
import { CONTROL, inertText } from './lib/inert-text.js';

interface LoadRulesArgs {
  base_ref: string;
  out: string;
  plan?: string;
  path?: string | string[];
}

export interface LoadCombinedOptions {
  /** Repo-relative file paths whose ancestor dirs are scanned for nested rules. */
  paths?: readonly string[];
  /** Override the ancestor-directory scan cap (exposed for testing). */
  maxNestedDirs?: number;
}

export interface LoadCombinedResult {
  combined: string;
  loaded: string[];
  unread: string[];
  /** True when at least one git probe was refused because of the launch dir. */
  launchDirRefused: boolean;
  /** Count of deep ancestor dirs skipped past the nested-scan cap, if any. */
  truncatedDirs: number;
}

export const MAX_NESTED_RULE_DIRS = 500;
const LS_TREE_BATCH_SIZE = 200;
// Keep each `git ls-tree` command line well below Windows' 32,767-char ceiling.
const LS_TREE_MAX_BATCH_CHARS = 16_000;
const NESTED_RULE_HEADER_RE =
  /^### From (.+)\/(?:AGENTS|QWEN)\.md \(applies to `\1\/\*\*`\)$/;

function fenceAfter(line: string, fence: string): string {
  if (fence) {
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    return close?.[1].startsWith(fence) ? '' : fence;
  }
  // CommonMark §4.5: backtick fence info strings cannot contain backticks.
  const open = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
  return open?.[1] ?? open?.[2] ?? '';
}

function closeSourceFence(section: string): string {
  // EOF implicitly closes a fence. Make that explicit before joining files.
  let fence = '';
  for (const line of section.split(/\r?\n/)) fence = fenceAfter(line, fence);
  return fence ? `${section}\n${fence}` : section;
}

export function extractCodeReviewSection(content: string): string | null {
  // Find `## Code Review` heading and return everything up to the next
  // top-level `## ` heading, or end of file. Done with line-based scanning
  // rather than a regex with `\Z` (which JS doesn't support). Fenced code
  // blocks are skipped so a `## ` line inside an example never truncates the
  // section (or starts it on a documentation sample).
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  let end = lines.length;
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    fence = fenceAfter(line, fence);
    if (fence) continue;
    if (start < 0) {
      if (/^## Code Review\s*$/i.test(line)) start = i;
    } else if (/^## /.test(line)) {
      end = i;
      break;
    }
  }
  if (start < 0) return null;
  return lines.slice(start, end).join('\n').trim();
}

/**
 * Unique non-root ancestor directories of valid repo-relative POSIX file paths,
 * sorted shallow-to-deep and then lexicographically. Unsafe paths (absolute,
 * traversal, control chars, backslashes, empty segments) are rejected.
 */
export function nestedAncestorDirs(paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const raw of paths) {
    if (
      typeof raw !== 'string' ||
      raw.length === 0 ||
      raw.startsWith('/') ||
      CONTROL.test(raw) ||
      raw.includes('\\')
    ) {
      continue;
    }
    const segments = raw.split('/');
    if (segments.length < 2) continue;
    if (segments.some((s) => s === '' || s === '.' || s === '..')) continue;
    let prefix = segments[0];
    dirs.add(prefix);
    for (let i = 1; i < segments.length - 1; i++) {
      prefix = `${prefix}/${segments[i]}`;
      dirs.add(prefix);
    }
  }
  return [...dirs].sort((a, b) => {
    const depthDiff = a.split('/').length - b.split('/').length;
    if (depthDiff !== 0) return depthDiff;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

function splitRuleSections(rules: string): string[] {
  const lines = rules.replace(/\r\n/g, '\n').split('\n');
  const sections: string[] = [];
  let start = 0;
  let fence = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    fence = fenceAfter(line, fence);
    if (fence) continue;
    if (
      i >= 1 &&
      i + 2 < lines.length &&
      line === '---' &&
      lines[i - 1] === '' &&
      lines[i + 1] === '' &&
      NESTED_RULE_HEADER_RE.test(lines[i + 2])
    ) {
      sections.push(lines.slice(start, i - 1).join('\n'));
      start = i + 2;
    }
  }
  sections.push(lines.slice(start).join('\n'));
  return sections;
}

/**
 * Narrow a combined rules string to a specific territory of repo-relative file
 * paths. Root sections and hand-written custom rules (no `(applies to ...)`
 * header) are always retained; nested directory sections are retained only when
 * at least one path in `paths` lives beneath their directory.
 */
export function scopeRulesForPaths(
  rules: string,
  paths: readonly string[],
): string {
  if (!rules.trim() || paths.length === 0) return rules;
  const sections = splitRuleSections(rules);
  let dropped = false;
  const kept: string[] = [];
  for (const section of sections) {
    const firstLine = section.trimStart().split('\n', 1)[0] ?? '';
    const match = NESTED_RULE_HEADER_RE.exec(firstLine);
    if (!match) {
      kept.push(section);
      continue;
    }
    const dirPrefix = `${match[1]}/`;
    if (paths.some((p) => p.startsWith(dirPrefix))) {
      kept.push(section);
    } else {
      dropped = true;
    }
  }
  return dropped ? kept.join('\n\n---\n\n') : rules;
}

interface RulePlan {
  files?: unknown;
  chunks?: unknown;
}

interface RuleScope {
  file?: string;
  chunk?: number;
}

export function pathsForPlan(report: RulePlan, scope?: RuleScope): string[] {
  if (scope?.file) return [scope.file];
  let files = report.files;
  if (typeof scope?.chunk === 'number') {
    const chunks = Array.isArray(report.chunks) ? report.chunks : [];
    files = chunks.find((c) => c?.id === scope.chunk)?.files;
  }
  return (Array.isArray(files) ? files : [])
    .map((f) => f?.path)
    .filter((p): p is string => typeof p === 'string');
}

export function scopeRulesForPlan(
  rules: string | undefined,
  report: RulePlan,
  scope?: RuleScope,
): string | undefined {
  if (!rules?.trim()) return rules;
  const paths = pathsForPlan(report, scope);
  // Match only the owned destinations. An old name can itself be the
  // destination of an unrelated rename in a different chunk.
  const owned = new Set(paths);
  for (const f of Array.isArray(report.files) ? report.files : []) {
    if (owned.has(f?.path) && typeof f.renameFrom === 'string') {
      paths.push(f.renameFrom);
    }
  }
  return scopeRulesForPaths(rules, paths);
}

function batchCandidates(candidates: readonly string[]): string[][] {
  const batches: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const candidate of candidates) {
    const added = candidate.length + 1;
    if (
      current.length > 0 &&
      (current.length >= LS_TREE_BATCH_SIZE ||
        chars + added > LS_TREE_MAX_BATCH_CHARS)
    ) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push(candidate);
    chars += added;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function probeExistingBlobs(
  baseRef: string,
  candidates: readonly string[],
  unread: string[],
  baseRefProven: boolean,
): { existing: Set<string>; launchDirRefused: boolean } {
  const existing = new Set<string>();
  let launchDirRefused = false;
  let completedBatches = 0;
  let batchIndex = 0;
  for (const batch of batchCandidates(candidates)) {
    batchIndex += 1;
    // `--literal-pathspecs` disables globbing and `:(magic)` so PR paths like
    // `src/app/[id]/page.tsx` stay literal; `--full-tree` keeps lookup relative
    // to the repo root even when invoked from a subdirectory.
    const { out, status, refusal } = gitProbe(
      '--literal-pathspecs',
      'ls-tree',
      '-z',
      '--full-tree',
      '--end-of-options',
      baseRef,
      '--',
      ...batch,
    );
    if (status === null) {
      if (refusal !== null) {
        launchDirRefused = true;
        unread.push('nested AGENTS.md/QWEN.md');
      } else {
        unread.push(
          `nested AGENTS.md/QWEN.md (batch ${batchIndex} ls-tree failed to run)`,
        );
      }
      break;
    }
    if (status !== 0) {
      // A bad/absent base ref fails batch 1 with no prior root hits and is
      // reported as "no rules found"; once baseRef is proven valid (either by
      // an earlier batch or by loaded root rules), a failed batch would
      // otherwise leave a non-empty rules file with silently missing nested rules.
      if (completedBatches > 0 || baseRefProven) {
        unread.push(
          `nested AGENTS.md/QWEN.md (partial scan: batch ${batchIndex} ls-tree exited ${status})`,
        );
      }
      break;
    }
    completedBatches += 1;
    if (!out) continue;
    for (const entry of out.split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const [mode, type] = entry.slice(0, tab).split(' ');
      const filePath = entry.slice(tab + 1);
      if (type === 'blob' && mode !== '120000' && filePath) {
        existing.add(filePath);
      }
    }
  }
  return { existing, launchDirRefused };
}

export function loadCombined(
  baseRef: string,
  opts: LoadCombinedOptions = {},
): LoadCombinedResult {
  const sections: string[] = [];
  const loaded: string[] = [];
  // A source git could not be ASKED about is not an absent source. `status ===
  // null` is `gitProbe`'s "the command could not be run at all" — a launch
  // directory this process must not resolve through, a spawn failure, a timeout
  // — while git answers a path absent at the ref with 128. Collapsing the two
  // wrote an empty rules file and printed "No review rules found", which
  // `agent-prompt --roster` stapled into every agent brief: the whole fan-out
  // ran with none of the project's `## Code Review` rules and nothing in the
  // run said why. `comment-status` gives its own untrusted-worktree degradation
  // a distinct warning for exactly this reason.
  const unread: string[] = [];
  let launchDirRefused = false;
  const showFile = (path: string, knownBlob = false): string | null => {
    const { out, status, refusal } = gitProbe(
      'show',
      '--end-of-options',
      `${baseRef}:${path}`,
    );
    if (status === null || (knownBlob && status !== 0)) {
      unread.push(path);
      if (refusal !== null) launchDirRefused = true;
    }
    return out;
  };

  // 1. Qwen-native rules.
  const qwenRules = showFile('.qwen/review-rules.md');
  if (qwenRules) {
    sections.push(`### From .qwen/review-rules.md\n\n${qwenRules.trim()}`);
    loaded.push('.qwen/review-rules.md');
  }

  // 2. Copilot-compatible rules: prefer .github/copilot-instructions.md;
  //    only fall back to root-level copilot-instructions.md if the
  //    preferred one doesn't exist on the base branch.
  const copilotPreferred = showFile('.github/copilot-instructions.md');
  if (copilotPreferred) {
    sections.push(
      `### From .github/copilot-instructions.md\n\n${copilotPreferred.trim()}`,
    );
    loaded.push('.github/copilot-instructions.md');
  } else {
    const copilotFallback = showFile('copilot-instructions.md');
    if (copilotFallback) {
      sections.push(
        `### From copilot-instructions.md\n\n${copilotFallback.trim()}`,
      );
      loaded.push('copilot-instructions.md');
    }
  }

  // 3. AGENTS.md — extract Code Review section only.
  const agentsMd = showFile('AGENTS.md');
  if (agentsMd) {
    const section = extractCodeReviewSection(agentsMd);
    if (section) {
      sections.push(`### From AGENTS.md\n\n${section}`);
      loaded.push('AGENTS.md');
    }
  }

  // 4. QWEN.md — extract Code Review section only.
  const qwenMd = showFile('QWEN.md');
  if (qwenMd) {
    const section = extractCodeReviewSection(qwenMd);
    if (section) {
      sections.push(`### From QWEN.md\n\n${section}`);
      loaded.push('QWEN.md');
    }
  }

  // 5. Nested AGENTS.md / QWEN.md in ancestor directories of reviewed paths.
  let truncatedDirs = 0;
  if (opts.paths && opts.paths.length > 0) {
    const cap = opts.maxNestedDirs ?? MAX_NESTED_RULE_DIRS;
    const allDirs = nestedAncestorDirs(opts.paths);
    const dirs = allDirs.length > cap ? allDirs.slice(0, cap) : allDirs;
    truncatedDirs = allDirs.length - dirs.length;
    if (dirs.length > 0) {
      const candidates: Array<{ dir: string; path: string }> = [];
      for (const dir of dirs) {
        candidates.push({ dir, path: `${dir}/AGENTS.md` });
        candidates.push({ dir, path: `${dir}/QWEN.md` });
      }
      const { existing, launchDirRefused: probeRefused } = probeExistingBlobs(
        baseRef,
        candidates.map((c) => c.path),
        unread,
        loaded.length > 0,
      );
      if (probeRefused) launchDirRefused = true;
      for (const { dir, path } of candidates) {
        if (!existing.has(path)) continue;
        const content = showFile(path, true);
        if (!content) continue;
        const section = extractCodeReviewSection(content);
        if (section) {
          sections.push(
            `### From ${path} (applies to \`${dir}/**\`)\n\n${section}`,
          );
          loaded.push(path);
        }
      }
    }
  }

  return {
    combined: sections.map(closeSourceFence).join('\n\n---\n\n'),
    loaded,
    unread,
    launchDirRefused,
    truncatedDirs,
  };
}

function readPlanPaths(planPath: string): string[] {
  const label = `plan ${inertText(planPath)}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `load-rules: cannot read ${label}: ${inertText((err as Error).message)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`load-rules: ${label} is not a JSON object.`);
  }
  const files = (parsed as RulePlan).files;
  if (files === undefined) {
    throw new Error(`load-rules: ${label} has no \`files\` field.`);
  }
  if (!Array.isArray(files)) {
    throw new Error(`load-rules: ${label} has a non-array \`files\` field.`);
  }
  const paths: string[] = [];
  for (const [i, entry] of files.entries()) {
    for (const key of ['path', 'renameFrom'] as const) {
      const value = entry?.[key];
      if (key === 'renameFrom' && value === undefined) continue;
      if (typeof value !== 'string' || !value) {
        throw new Error(
          `load-rules: ${label} has an invalid files[${i}].${key}.`,
        );
      }
      paths.push(value);
    }
  }
  return paths;
}

async function runLoadRules(args: LoadRulesArgs): Promise<void> {
  const { base_ref: baseRef, out } = args;
  const targetPaths = args.plan === undefined ? [] : readPlanPaths(args.plan);
  if (args.path !== undefined) {
    const rawPaths = Array.isArray(args.path) ? args.path : [args.path];
    for (const p of rawPaths) {
      if (typeof p === 'string') {
        targetPaths.push(p.replace(/^(?:\.\/)+/, ''));
      }
    }
  }
  const { combined, loaded, unread, launchDirRefused, truncatedDirs } =
    loadCombined(baseRef, {
      paths: targetPaths,
    });

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, combined, 'utf8');

  if (truncatedDirs > 0) {
    writeStdoutLine(
      `warning: skipped ${truncatedDirs} deep ancestor director${truncatedDirs === 1 ? 'y' : 'ies'} ` +
        `past the ${MAX_NESTED_RULE_DIRS}-directory cap when scanning for nested AGENTS.md/QWEN.md rules.`,
    );
  }
  if (unread.length > 0) {
    const remedy = launchDirRefused
      ? ' Run the review from a checkout outside the review temp dir.'
      : '';
    writeStdoutLine(
      `warning: could not read ${unread.length} rule source(s) from ${baseRef} — ` +
        `${unread.join(', ')}. ${out} is INCOMPLETE rather than empty by ` +
        `choice, so every agent brief built from it is missing them.${remedy}`,
    );
  }
  if (loaded.length === 0) {
    writeStdoutLine(
      unread.length === 0
        ? `No review rules found on ${baseRef}; wrote empty file to ${out}`
        : `No review rules could be read on ${baseRef}; wrote an incomplete file to ${out}`,
    );
  } else {
    writeStdoutLine(
      `Loaded ${loaded.length} rule source(s) from ${baseRef} → ${out}: ${loaded.join(', ')}`,
    );
  }
}

export const loadRulesCommand: CommandModule = {
  command: 'load-rules <base_ref>',
  describe:
    'Read project review rules from the base branch (.qwen/review-rules.md, .github/copilot-instructions.md, root and nested AGENTS.md / QWEN.md) and write a combined Markdown file',
  builder: (yargs) =>
    yargs
      .positional('base_ref', {
        type: 'string',
        demandOption: true,
        describe:
          'Base ref to read rules from — typically the PR base branch (e.g. "origin/main"). Loading from the base branch (not the PR branch) prevents a malicious PR from injecting bypass rules.',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe:
          'Output Markdown path (will be overwritten — empty if no rules found)',
      })
      .option('plan', {
        type: 'string',
        describe:
          'Optional review plan JSON path (from fetch-pr / capture-local / plan-diff). Also loads ## Code Review sections from nested AGENTS.md / QWEN.md in ancestor directories of reviewed files.',
      })
      .option('path', {
        type: 'string',
        array: true,
        describe:
          'Optional repo-relative file path(s) to discover nested AGENTS.md / QWEN.md rules for (useful for planless single-file reviews). Repeatable.',
      }),
  handler: async (argv) => {
    await runLoadRules(argv as unknown as LoadRulesArgs);
  },
};
