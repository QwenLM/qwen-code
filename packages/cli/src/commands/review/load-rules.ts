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
const NESTED_RULE_HEADER_RE = /^### From .+ \(applies to `(.+)\/\*\*`\)$/;
// CommonMark §4.5: a backtick fence info string cannot contain backticks, so
// an inline code span like ```` ```foo``` ```` at line start is not a fence.
const FENCE_OPEN_RE = /^[ ]{0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;

export function extractCodeReviewSection(content: string): string | null {
  // Find `## Code Review` heading and return everything up to the next
  // top-level `## ` heading, or end of file. Done with line-based scanning
  // rather than a regex with `\Z` (which JS doesn't support). Fenced code
  // blocks are skipped so a `## ` line inside an example never truncates the
  // section (or starts it on a documentation sample).
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  let start = -1;
  let end = lines.length;
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceChar !== null) {
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open) {
      const marker = open[1] ?? open[2];
      fenceChar = marker[0] as '`' | '~';
      fenceLen = marker.length;
      continue;
    }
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
      /[\0\r\n\\]/.test(raw)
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
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fenceChar !== null) {
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const open = FENCE_OPEN_RE.exec(line);
    if (open) {
      const marker = open[1] ?? open[2];
      fenceChar = marker[0] as '`' | '~';
      fenceLen = marker.length;
      continue;
    }
    if (
      i >= 1 &&
      i + 2 < lines.length &&
      line === '---' &&
      lines[i - 1] === '' &&
      lines[i + 1] === '' &&
      /^### From /.test(lines[i + 2])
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

/**
 * Narrow combined project rules to the paths owned by a specific agent launch
 * (one file for invariant agents, one chunk for territory/chunk auditors, or
 * all files in the plan for whole-diff finders). Includes `renameFrom` so
 * files moved out of a governed module keep that module's rules.
 */
export function scopeRulesForPlan(
  rules: string | undefined,
  report: {
    files?: unknown;
    chunks?: unknown;
  },
  scope?: { file?: string; chunk?: number },
): string | undefined {
  if (!rules || !rules.trim()) return rules;
  const files = (
    Array.isArray(report.files) ? report.files : []
  ) as ReadonlyArray<{ path?: unknown; renameFrom?: unknown }>;
  let paths: string[];
  if (scope?.file) {
    const out = new Set<string>([scope.file]);
    for (const f of files) {
      if (f?.path === scope.file && typeof f.renameFrom === 'string') {
        out.add(f.renameFrom);
      }
    }
    paths = [...out];
  } else if (typeof scope?.chunk === 'number') {
    const chunks = (
      Array.isArray(report.chunks) ? report.chunks : []
    ) as ReadonlyArray<{ id?: unknown; files?: unknown }>;
    const chunk = chunks.find((c) => c?.id === scope.chunk);
    const chunkFiles = (
      Array.isArray(chunk?.files) ? chunk.files : []
    ) as ReadonlyArray<{ path?: unknown }>;
    const chunkFilePaths = chunkFiles
      .map((f) => f?.path)
      .filter((p): p is string => typeof p === 'string');
    if (chunkFilePaths.length === 0) return rules;
    const out = new Set<string>(chunkFilePaths);
    for (const f of files) {
      if (
        typeof f?.path === 'string' &&
        out.has(f.path) &&
        typeof f.renameFrom === 'string'
      ) {
        out.add(f.renameFrom);
      }
    }
    paths = [...out];
  } else {
    paths = [];
    for (const f of files) {
      if (typeof f?.path === 'string') paths.push(f.path);
      if (typeof f?.renameFrom === 'string') paths.push(f.renameFrom);
    }
    if (paths.length === 0) return rules;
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
  const showFile = (path: string): string | null => {
    const { out, status, refusal } = gitProbe(
      'show',
      '--end-of-options',
      `${baseRef}:${path}`,
    );
    if (status === null) {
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
        const content = showFile(path);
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
    combined: sections.join('\n\n---\n\n'),
    loaded,
    unread,
    launchDirRefused,
    truncatedDirs,
  };
}

function readPlanPaths(planPath: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `load-rules: cannot read plan ${planPath}: ${(err as Error).message}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`load-rules: plan ${planPath} is not a JSON object.`);
  }
  const files = (parsed as { files?: unknown }).files;
  if (files === undefined) {
    throw new Error(`load-rules: plan ${planPath} has no \`files\` field.`);
  }
  if (!Array.isArray(files)) {
    throw new Error(
      `load-rules: plan ${planPath} has a non-array \`files\` field.`,
    );
  }
  const paths: string[] = [];
  for (const entry of files) {
    if (!entry || typeof entry !== 'object') continue;
    const f = entry as { path?: unknown; renameFrom?: unknown };
    if (typeof f.path === 'string') paths.push(f.path);
    if (typeof f.renameFrom === 'string') paths.push(f.renameFrom);
  }
  return paths;
}

async function runLoadRules(args: LoadRulesArgs): Promise<void> {
  const { base_ref: baseRef, out } = args;
  const targetPaths: string[] = [];
  if (args.plan !== undefined) {
    targetPaths.push(...readPlanPaths(args.plan));
  }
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
