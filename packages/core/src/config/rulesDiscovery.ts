/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// Path-based context rule injection.
//
// Discovers .qwen/rules/ files (recursively) with optional YAML frontmatter.
// Rules declare applicable file paths via glob patterns in `paths:`.
//
// - Rules WITHOUT `paths:` always load at session start (baseline rules).
// - Rules WITH `paths:` are deferred and injected on-demand when the model
//   reads or edits a matching file (turn-level lazy loading).
// - HTML comments are stripped to save tokens.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import picomatch from 'picomatch';
import { parse as parseYaml } from '../utils/yaml-parser.js';
import { normalizeContent, stripHtmlComments } from '../utils/textUtils.js';
import { QWEN_DIR } from '../utils/paths.js';
import { Storage } from './storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { resolveSymlinkAwareRelativePaths } from '../utils/projectPath.js';
import { escapeSystemReminderTags } from '../utils/xml.js';

const logger = createDebugLogger('RULES_DISCOVERY');

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface RuleFile {
  filePath: string;
  description?: string;
  paths?: string[];
  content: string;
  /**
   * How the rule is labelled in the prompt. Set for rules that live outside
   * the project, where a path relative to the project root would be a stack of
   * `../` segments: an extension's rule is shown as `<extension>:rules/<file>`
   * so the model — and anyone reading a transcript — can tell whose rule it is.
   */
  displayPath?: string;
}

/** An active extension's rules directory, as `loadRules` reads it. */
export interface ExtensionRuleSource {
  /** Extension name, used to label the rules it contributes. */
  name: string;
  /** Absolute path of the extension's `rules/` directory. */
  dir: string;
}

export interface LoadRulesResponse {
  /** Formatted baseline rules (no `paths:`) for the system prompt. */
  content: string;
  /** Number of baseline rules injected at session start. */
  ruleCount: number;
  /** Conditional rules (with `paths:`) for turn-level lazy injection. */
  conditionalRules: RuleFile[];
  /**
   * Extension rules that were dropped for having no `paths:`, by display path.
   * An extension's rule is conditional-only: a baseline one would be resident
   * on every request, which is the cost this mechanism exists to avoid
   * (#12030). Surfaced so the author is told rather than left guessing.
   */
  ignoredExtensionRules: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Parsing
// ─────────────────────────────────────────────────────────────────────────────

const FRONTMATTER_REGEX = /^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/;

/**
 * Parse a rule file's YAML frontmatter and body content.
 * Returns null if the file has no usable content after processing.
 */
export function parseRuleFile(
  rawContent: string,
  filePath: string,
): RuleFile | null {
  const normalized = normalizeContent(rawContent);
  const match = normalized.match(FRONTMATTER_REGEX);

  let body: string;
  let paths: string[] | undefined;
  let description: string | undefined;

  if (match) {
    const [, frontmatterYaml, rawBody] = match;
    try {
      const frontmatter = parseYaml(frontmatterYaml);

      const pathsRaw = frontmatter['paths'];
      if (Array.isArray(pathsRaw)) {
        paths = pathsRaw.map(String).filter(Boolean);
        if (paths.length === 0) paths = undefined;
      } else if (typeof pathsRaw === 'string' && pathsRaw) {
        paths = [pathsRaw];
      }

      if (frontmatter['description'] != null) {
        description = String(frontmatter['description']);
      }
    } catch (error) {
      logger.warn(`Failed to parse frontmatter in ${filePath}: ${error}`);
    }
    body = rawBody;
  } else {
    body = normalized;
  }

  const content = stripHtmlComments(body).trim();
  if (!content) return null;

  return { filePath, description, paths, content };
}

// ─────────────────────────────────────────────────────────────────────────────
// Directory scanning (recursive)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Recursively collect all .md file paths under a directory.
 * Returns sorted absolute paths for deterministic ordering.
 */
async function collectMdFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectMdFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * Discover and load rule files from a single `.qwen/rules/` directory.
 * Scans recursively; files are sorted alphabetically for deterministic ordering.
 *
 * @param excludes - Glob patterns to skip (matched against absolute paths).
 */
async function loadRulesFromDir(
  rulesDir: string,
  excludes: string[],
): Promise<RuleFile[]> {
  const allPaths = await collectMdFiles(rulesDir);
  if (allPaths.length === 0) return [];

  // Sort for deterministic ordering. Use Array.sort() default (UTF-16 code
  // point comparison) rather than localeCompare — locale-dependent sorting
  // can produce different orders on machines with different locales.
  allPaths.sort();

  // Compile exclude matchers once
  const excludeMatchers =
    excludes.length > 0 ? excludes.map((p) => picomatch(p, { dot: true })) : [];

  const ruleFiles: RuleFile[] = [];

  for (const filePath of allPaths) {
    // Gap 2: check excludes
    if (excludeMatchers.some((m) => m(filePath))) {
      logger.debug(`Excluding rule by setting: ${filePath}`);
      continue;
    }

    try {
      const rawContent = await fs.readFile(filePath, 'utf-8');
      const rule = parseRuleFile(rawContent, filePath);
      if (rule) {
        ruleFiles.push(rule);
      }
    } catch (error) {
      logger.warn(`Failed to load rule file ${filePath}: ${error}`);
    }
  }

  return ruleFiles;
}

// ─────────────────────────────────────────────────────────────────────────────
// Formatting
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Format loaded rules into a single string with source markers,
 * consistent with the `--- Context from: ... ---` format used for QWEN.md.
 */
export function formatRules(rules: RuleFile[], projectRoot: string): string {
  return rules
    .map((rule) => {
      const rawDisplayPath =
        rule.displayPath ??
        (path.isAbsolute(rule.filePath)
          ? path.relative(projectRoot, rule.filePath)
          : rule.filePath);
      // Normalize to forward slashes for cross-platform consistency in the
      // system prompt. Glob patterns in `paths:` use forward slashes, so
      // display paths should match — otherwise Windows shows `.qwen\rules\foo.md`
      // and Linux shows `.qwen/rules/foo.md`, which is confusing in diffs/tests.
      const displayPath = rawDisplayPath.replace(/\\/g, '/');
      return (
        `--- Rule from: ${displayPath} ---\n` +
        `${rule.content}\n` +
        `--- End of Rule from: ${displayPath} ---`
      );
    })
    .join('\n\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// ConditionalRulesRegistry (Gap 3: turn-level lazy loading)
// ─────────────────────────────────────────────────────────────────────────────

interface CompiledRule {
  rule: RuleFile;
  matches: (relativePath: string) => boolean;
}

/** Whether a project-relative path matches one of the rule's `paths:`. */
export function compileRulePaths(
  rule: RuleFile,
): (relativePath: string) => boolean {
  const matchers = (rule.paths ?? []).map((p) => picomatch(p, { dot: true }));
  return (relativePath) => matchers.some((m) => m(relativePath));
}

/**
 * Registry that holds conditional rules and injects them on-demand when
 * the model accesses a file matching a rule's `paths:` patterns.
 *
 * Each rule is injected at most once per context. Patterns are pre-compiled
 * with picomatch for efficient repeated matching.
 */
export class ConditionalRulesRegistry {
  private readonly compiledRules: CompiledRule[];
  private readonly injected = new Set<string>();
  private readonly projectRoot: string;
  private readonly matchRoot: string;

  constructor(
    ...args:
      | [rules: RuleFile[], projectRoot: string]
      | [source: ConditionalRulesRegistry, matchRoot?: string]
  ) {
    if (!Array.isArray(args[0])) {
      // A linked worktree changes matching, but the source labels still
      // describe the trusted rules loaded by the parent.
      this.projectRoot = args[0].projectRoot;
      this.matchRoot = args[1] ?? args[0].matchRoot;
      this.compiledRules = args[0].compiledRules;
      return;
    }
    const [rules, projectRoot] = args;
    this.projectRoot = projectRoot!;
    this.matchRoot = this.projectRoot;
    this.compiledRules = rules.map((rule) => ({
      rule,
      matches: compileRulePaths(rule),
    }));
    logger.debug(
      `ConditionalRulesRegistry created with ${rules.length} rule(s)`,
    );
  }

  /** Seed only rules whose current source and content survived in this agent's history. */
  restoreReminders(reminders: readonly string[]): void {
    for (const { rule } of this.compiledRules) {
      const block = escapeSystemReminderTags(
        formatRules([rule], this.projectRoot),
      );
      if (reminders.some((reminder) => reminder.includes(block))) {
        this.injected.add(rule.filePath);
      }
    }
  }

  /**
   * Check if a file path matches any conditional rules that haven't been
   * injected yet. Matched rules are marked as consumed and their formatted
   * content is returned for injection into the conversation context.
   *
   * @param filePath - Absolute path of the file being accessed.
   * @returns Formatted rule content, or undefined if no new rules match.
   */
  async matchAndConsume(
    filePath: string,
    onClaim?: (release: () => void) => void,
  ): Promise<string | undefined> {
    if (this.compiledRules.length === 0) return undefined;

    // Resolve symlinks and check both original and realpath-resolved paths
    const relativePaths = await resolveSymlinkAwareRelativePaths(
      filePath,
      this.matchRoot,
    );
    if (relativePaths.length === 0) {
      return undefined;
    }

    const newMatches = this.compiledRules.filter(
      ({ rule, matches }) =>
        !this.injected.has(rule.filePath) && relativePaths.some(matches),
    );

    if (newMatches.length === 0) return undefined;

    for (const { rule } of newMatches) {
      this.injected.add(rule.filePath);
      logger.debug(`Injecting conditional rule: ${rule.filePath}`);
    }

    onClaim?.(() => {
      for (const { rule } of newMatches) this.injected.delete(rule.filePath);
    });

    return formatRules(
      newMatches.map((m) => m.rule),
      this.projectRoot,
    );
  }

  get totalCount(): number {
    return this.compiledRules.length;
  }

  get injectedCount(): number {
    return this.injected.size;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Load rules from both global (`~/.qwen/rules/`) and project-level
 * (`.qwen/rules/`) directories.
 *
 * Baseline rules (no `paths:`) are returned in `content` for immediate
 * injection into the system prompt. Conditional rules (with `paths:`) are
 * returned separately in `conditionalRules` for turn-level lazy loading.
 *
 * @param projectRoot - Absolute path to the project root (git root or CWD).
 * @param folderTrust - Whether the project folder is trusted.
 * @param excludes - Glob patterns to skip (matched against absolute paths).
 */
export async function loadRules(
  projectRoot: string,
  folderTrust: boolean,
  excludes: string[] = [],
  extensionRuleSources: readonly ExtensionRuleSource[] = [],
): Promise<LoadRulesResponse> {
  logger.debug(`Loading rules for project: ${projectRoot}`);

  const allRules: RuleFile[] = [];

  // 1. Global rules: <QWEN_HOME or ~/.qwen>/rules/
  const globalRulesDir = path.join(Storage.getGlobalQwenDir(), 'rules');
  const globalRules = await loadRulesFromDir(globalRulesDir, excludes);
  allRules.push(...globalRules);
  logger.debug(`Loaded ${globalRules.length} global rule(s)`);

  // 2. Project-level rules: <projectRoot>/.qwen/rules/  (trusted only)
  //    Skip if it resolves to the same directory as global rules.
  if (folderTrust) {
    const projectRulesDir = path.join(projectRoot, QWEN_DIR, 'rules');
    if (path.resolve(projectRulesDir) !== path.resolve(globalRulesDir)) {
      const projectRules = await loadRulesFromDir(projectRulesDir, excludes);
      allRules.push(...projectRules);
      logger.debug(`Loaded ${projectRules.length} project rule(s)`);
    } else {
      logger.debug(
        'Project rules dir same as global — skipping to avoid duplicates',
      );
    }
  }

  // 3. Active extensions' rules: <extensionPath>/rules/ — conditional only.
  //
  //    An extension's `contextFileName` is concatenated into every request of
  //    every session it is active in, with no relevance gating: nine of them
  //    measured 9,989 tokens, 65% of one session's always-on context (#12030).
  //    Rules are the cheaper path, but only while they stay conditional — a
  //    baseline extension rule would recreate exactly that residency inside
  //    the new mechanism, so it is dropped and reported rather than loaded.
  //
  //    Not gated on `folderTrust`: an extension is installed by an explicit
  //    act of the user and already contributes MCP servers, commands, skills
  //    and an ungated context file, so requiring project trust for the one
  //    mechanism that is strictly cheaper and narrower than the context file
  //    would push authors back to the expensive path.
  const ignoredExtensionRules: string[] = [];
  for (const source of extensionRuleSources) {
    const extensionRules = await loadRulesFromDir(source.dir, excludes);
    for (const rule of extensionRules) {
      const displayPath = `${source.name}:rules/${path
        .relative(source.dir, rule.filePath)
        .replace(/\\/g, '/')}`;
      if (!rule.paths || rule.paths.length === 0) {
        ignoredExtensionRules.push(displayPath);
        continue;
      }
      allRules.push({ ...rule, displayPath });
    }
    logger.debug(
      `Loaded ${extensionRules.length} rule(s) from extension ${source.name}`,
    );
  }
  if (ignoredExtensionRules.length > 0) {
    logger.debug(
      `Ignored ${ignoredExtensionRules.length} extension rule(s) with no paths:`,
    );
  }

  // Split into baseline (no paths) and conditional (has paths)
  const baselineRules: RuleFile[] = [];
  const conditionalRules: RuleFile[] = [];
  for (const rule of allRules) {
    if (rule.paths) {
      conditionalRules.push(rule);
    } else {
      baselineRules.push(rule);
    }
  }

  logger.debug(
    `Split: ${baselineRules.length} baseline, ${conditionalRules.length} conditional`,
  );

  const content =
    baselineRules.length > 0 ? formatRules(baselineRules, projectRoot) : '';

  return {
    content,
    ruleCount: baselineRules.length,
    conditionalRules,
    ignoredExtensionRules,
  };
}
