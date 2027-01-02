/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';
import {
  partitionDataSinkHeredocs,
  trimBashSpaces,
  type DataSinkHeredocPartition,
} from './heredoc-partition.js';
import {
  parseRules,
  parseRule,
  matchesRule,
  matchesCommandPattern,
  hasUnsupportedShellSyntax,
  hasAmbiguousMcpGrant,
  resolveToolName,
  splitCompoundCommand,
  SHELL_TOOL_NAMES,
  toolMatchesRuleToolName,
  warnDroppedPermissionRule,
} from './rule-parser.js';
import type { McpToolIdentity, PathMatchContext } from './rule-parser.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { extractShellOperationsAcrossCommand } from './shell-semantics.js';
import type { ShellOperation } from './shell-semantics.js';
import { isUnpromptedShellRead } from './shell-read-scope.js';
import {
  classifyShellCommandSafetyInDirectory,
  getShellReadContextChange,
  shellOutputPartsAfterDirectoryChanges,
  skipRedundantDirectoryChange,
} from '../utils/shellAstParser.js';
import {
  getShellConfiguration,
  hasNonPlainMonitorWrapper,
  normalizeMonitorCommand,
} from '../utils/shell-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  removeShellLineContinuations,
  shellCommandMayChangeCwd,
  staticShellCommand,
} from './shell-command-syntax.js';
import {
  findDangerousAllowRules,
  isDangerousAllowRule,
} from './dangerousRules.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolMode } from '../tools/code-mode.js';
import type {
  PermissionCheckContext,
  PermissionDecision,
  PermissionRule,
  PermissionRuleSet,
  RuleType,
  RuleWithSource,
  RuleScope,
} from './types.js';

const debugLogger = createDebugLogger('PERMISSIONS');

type ShellRuleContext = PermissionCheckContext & { cwdUnknown?: boolean };

// Only strip a validated literal data delimiter for syntax checks. Keep the
// original spelling for deny and ask rules and for the virtual operation pass.
function dataSinkCommand(segment: string): string {
  return segment.replace(/<<-?[ \t]*(['"])[a-zA-Z0-9_.-]+\1/, ' ');
}

// The virtual-op tracker owns cwd resolution. Bash rules only know that a
// directory-changing segment invalidates their initial invocation cwd.
function compoundContexts(
  ctx: ShellRuleContext,
  commands: string[],
): ShellRuleContext[] {
  let cwdUnknown = ctx.cwdUnknown ?? false;
  return commands.map((command) => {
    const next = { ...ctx, command, cwdUnknown };
    if (
      SHELL_TOOL_NAMES.has(ctx.toolName) &&
      getShellConfiguration().shell === 'bash'
    ) {
      cwdUnknown ||= shellCommandMayChangeCwd(command);
    }
    return next;
  });
}

/**
 * How a tool participates in the registry for this session.
 *
 * - `registered`: fully registered; its schema is sent in the eager model
 *   request.
 * - `deferred`: registered but hidden from the eager model request — the
 *   same treatment `shouldDefer` tools get. The tool stays listed in
 *   `/tools`, discoverable via ToolSearch, callable through ToolCall, and a call to it
 *   goes through the normal approval flow. This is what happens to
 *   built-in tools not named in an active `settings.tools.eager`
 *   allowlist: their schemas stay out of the eager request (#9827) without
 *   the tools silently disappearing from the session (#10075).
 * - `disabled`: not registered at all (whole-tool deny rule, or unlisted in
 *   the legacy `coreTools` allowlist).
 */
export type ToolRegistrationStatus = 'registered' | 'deferred' | 'disabled';

/**
 * Numeric priority for each PermissionDecision.
 * Higher number = more restrictive. Used to combine decisions by taking
 * the most restrictive result across base rules + virtual shell operations.
 */
const DECISION_PRIORITY: Readonly<Record<PermissionDecision, number>> = {
  deny: 3,
  ask: 2,
  default: 1,
  allow: 0,
};

const VIRTUAL_SHELL_OP_TOOL_SET: Readonly<
  Record<ShellOperation['virtualTool'], true>
> = {
  read_file: true,
  list_directory: true,
  edit: true,
  write_file: true,
  web_fetch: true,
  grep_search: true,
};

const VIRTUAL_SHELL_OP_TOOLS = Object.keys(
  VIRTUAL_SHELL_OP_TOOL_SET,
) as ReadonlyArray<ShellOperation['virtualTool']>;

const MAX_HEREDOC_PARTITION_CACHE_ENTRIES = 2;
const MAX_BODY_SPLIT_DEPTH = 16;

interface HeredocPartitionCacheEntry {
  command: string;
  partition: DataSinkHeredocPartition | null;
  outerVirtualOps?: ShellOperation[];
  bodyVirtualOps?: ShellOperation[];
  bodySegments?: string[];
  bodySplitTruncated?: boolean;
}

/**
 * Split a command for `Bash(...)` rule matching, recognising a trailing Bash
 * comment when it is safe to do so (#11815).
 *
 * The fast path needs one property, not string equality: a `#` recognised
 * here must still begin a comment in the text the shell executes. Equality is
 * unachievable — `ShellTool.execute()` splices attribution trailers into a
 * quoted `git commit -m` / `gh pr create --body` argument after this decision,
 * and `cmd`/PowerShell execution prepends an `applyUtf8Prefix()` encoding
 * prefix. The property survives the trailer splice only because both
 * rewriters trim a trailing unquoted comment first, so the splice lands ahead
 * of the `#`; a rewriter that spliced after it would insert a newline that
 * ends the comment and revives the tail.
 *
 * `monitor` is excluded because its scanned string is not an invocation at
 * all: `normalizePermissionContext()` substitutes the quote-stripped
 * `normalizeMonitorCommand().safetyCommand` reconstruction while monitor
 * spawns `spawnCommand`, so a `#` that the spawned shell sees inside the
 * wrapper's inner quotes would be scanned here as an unquoted comment start
 * and swallow a separator the spawned command really executes. Monitor
 * therefore keeps the conservative splitter, and stays covered by `Bash(...)`
 * rules through it.
 */
export function splitCommandForRules(
  command: string,
  toolName: string,
): string[] {
  if (getShellConfiguration().shell === 'bash') {
    command = removeShellLineContinuations(command);
  }
  if (
    toolName !== 'run_shell_command' ||
    getShellConfiguration().shell !== 'bash' ||
    command.includes('\n') ||
    command.includes('\r')
  ) {
    return splitCompoundCommand(command);
  }

  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\\' || ch === '$' || ch === '`' || ';&|(){}<>'.includes(ch)) {
      return splitCompoundCommand(command);
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (
      ch === '#' &&
      !inSingle &&
      !inDouble &&
      // Bash only treats ASCII space and tab as word boundaries here. A line
      // whose first non-whitespace character is `#` is deliberately not
      // collapsed — at index 0 or behind leading spaces/tabs, and regardless
      // of any later `#` in the comment text: the collapsed segment would
      // start with `#`, so no `Bash(...)` rule could match it any more and an
      // explicit user rule would silently stop applying. Testing the line
      // rather than this `#` is what makes a second word-start `#` on an
      // otherwise comment-only line split conservatively too.
      (command[i - 1] === ' ' || command[i - 1] === '\t') &&
      !command.trimStart().startsWith('#')
    ) {
      return [command];
    }
  }

  return splitCompoundCommand(command);
}

/**
 * Only comments between plain Bash monitor statements need no separate grant.
 * Keep all fragments for quoted, escaped, nested or redirected scripts. In
 * those cases a line boundary alone cannot prove that a # starts a comment.
 * Explicit deny and ask rules still see the original segments.
 */
export function hasInteriorMonitorComments(
  command: string,
  toolName: string,
): boolean {
  if (
    toolName !== 'monitor' ||
    getShellConfiguration().shell !== 'bash' ||
    !command.includes('#') ||
    !/^[\w \t./:@%+=,#\n-]+$/.test(command)
  )
    return false;
  // Keep leading and trailing fragments subject to the normal coverage check.
  const lines = command.trim().split('\n');
  return (
    lines.length > 2 &&
    !lines[0]!.startsWith('#') &&
    !lines.at(-1)!.trimStart().startsWith('#')
  );
}

/**
 * Minimal interface for the parts of Config used by PermissionManager.
 * Keeps the dependency explicit and avoids a circular import on the
 * full Config class.
 *
 * Each getter already returns a fully-merged list: persistent settings rules
 * plus any SDK / CLI params that have been folded in by the Config layer.
 * PermissionManager therefore only needs these three getters.
 */
export interface PermissionManagerConfig {
  getToolRegistry?(): Pick<ToolRegistry, 'getMcpToolIdentities'>;
  /** Returns `true` for rule-only evaluation without a shell execution policy. */
  getShellExecutionSandbox?(): unknown;
  getToolMode?(): ToolMode;
  /** Merged allow-rules (settings + coreTools + allowedTools). */
  getPermissionsAllow(): string[] | undefined;
  /** Merged ask-rules (settings only). */
  getPermissionsAsk(): string[] | undefined;
  /** Merged deny-rules (settings + excludeTools). */
  getPermissionsDeny(): string[] | undefined;
  /** Project root directory (for resolving path patterns). */
  getProjectRoot?(): string;
  /** Current working directory (for resolving path patterns). */
  getCwd?(): string;
  /**
   * Live folder trust. Read on every permission decision for the session
   * allow rules a project skill granted (`trustGated`): those apply only
   * while the folder is explicitly trusted. Absent denies repository grants.
   */
  isExplicitlyTrustedFolder?(): boolean;
  /**
   * Returns the current approval mode (plan/default/auto-edit/yolo).
   * Used by `getDefaultMode()` to determine the fallback when no rule matches.
   */
  getApprovalMode?(): string;
  /**
   * Returns the legacy coreTools allowlist.
   *
   * When non-empty, only the tools in this list will be considered enabled at
   * the registry level — all other tools will be excluded from registration.
   * This preserves the original `tools.core` whitelist semantic inside
   * PermissionManager, so `createToolRegistry` can use a single
   * `pm.isToolEnabled()` check without any legacy fallback.
   *
   * @deprecated Configure tool availability via `permissions.deny` rules
   *             (e.g. `"Bash"` to block all shell commands) instead.
   */
  getCoreTools?(): string[] | undefined;

  /**
   * Returns the tool names from `settings.tools.eager`, the dedicated
   * eager-schema allowlist.
   *
   * When this list is present, even if explicitly empty, eager-by-default
   * built-in tools NOT named in it are demoted to deferred. Tools already
   * deferred by default stay deferred even when named; `tools.visible`
   * promotes those tools at startup. `undefined` means no restriction.
   *
   * This is deliberately a separate key from `permissions.allow`, which is
   * pure auto-approval and never affects registration (#10075).
   */
  getEagerTools?(): readonly string[] | undefined;
}

/**
 * Manages tool and command permissions by evaluating a set of
 * prioritised rules against allow / ask / deny lists.
 *
 * Rule evaluation order (highest priority first):
 *   1. deny rules  → PermissionDecision.deny
 *   2. ask  rules  → PermissionDecision.ask
 *   3. allow rules → PermissionDecision.allow
 *   4. (no match)  → PermissionDecision.default
 *
 * Rules can come from three sources, checked in order within each type:
 *   - Session rules  (in-memory only, added during the current session)
 *   - Persistent rules (from settings files, passed via ConfigParameters)
 *
 * Legacy params (coreTools / allowedTools / excludeTools) are converted
 * to in-memory rules for backward compatibility with the SDK API.
 */
export class PermissionManager {
  /** Persistent rules loaded from settings (all scopes merged). */
  private persistentRules: PermissionRuleSet = {
    allow: [],
    ask: [],
    deny: [],
  };

  /** In-memory rules added for the current session only. */
  private sessionRules: PermissionRuleSet = {
    allow: [],
    ask: [],
    deny: [],
  };

  private readonly autoRuleOwners = new Set<object>();
  /**
   * Bounded 2-entry cache for pure data-sink heredoc partitioning and derived
   * body analyses shared across `hasRelevantRules`, `evaluate`,
   * `findMatchingDenyRule`, and `hasMatchingAskRule`.
   */
  private readonly heredocPartitionCache = new Map<
    string,
    HeredocPartitionCacheEntry
  >();

  /**
   * Allow rules temporarily removed while any AUTO owner is active.
   * Populated by `stripDangerousRulesForAutoMode` (called from
   * `Config.setApprovalMode` on AUTO entry) and drained by
   * `restoreDangerousRules` (after the last AUTO owner exits). `undefined` means
   * "no AUTO owner remains" — distinct from "no rules stripped".
   */
  private strippedAllowRules?: {
    persistent: PermissionRule[];
    session: PermissionRule[];
  };

  /**
   * Canonical tool names from the legacy `coreTools` allowlist.
   * When non-null, `isToolEnabled()` rejects any tool not in this set.
   * Populated during `initialize()` from `config.getCoreTools()`.
   */
  private coreToolsAllowList: Set<string> | null = null;

  /**
   * Canonical tool names from the `settings.tools.eager` allowlist, or
   * `null` when the setting is absent (the default — every tool keeps its
   * normal registration). An empty array is NOT null: it is an active
   * allowlist naming nothing, which defers every non-exempt tool.
   *
   * Matching goes through `toolMatchesRuleToolName`, the same helper the
   * permission rules use, so aliases (`ListFiles`) and meta-categories
   * (`Read` covers grep/glob/..., `Bash` covers `monitor`) behave exactly
   * as they do in a rule — one less thing for users to learn.
   *
   * Snapshotted once in `initialize()`. Membership decides only whether a
   * tool's schema rides in the EAGER model request; an omitted tool is
   * `deferred`, never `disabled`, so nothing loses capability (#9827,
   * #10075). Registry composition is a startup decision, consistent with
   * the "Requires restart" semantics of the other tool-availability
   * settings.
   *
   * Permission rules deliberately do NOT feed this set: `permissions.allow`
   * is pure auto-approval and cannot demote, hide, or remove a tool.
   */
  private eagerToolAllowList: string[] | null = null;

  /**
   * @param canRead Whether a shell command that no rule matches may read this
   * path without approval. By default it may read none.
   */
  constructor(
    private readonly config: PermissionManagerConfig,
    private readonly canRead: (filePath: string) => boolean = () => false,
  ) {}

  /**
   * Initialise from the config's permission parameters.
   * Must be called once before any rule lookups.
   *
   * The config getters already return fully-merged lists (settings + SDK params),
   * so we simply parse them into typed rules.
   */
  initialize(): void {
    this.persistentRules = {
      allow: parseRules(this.config.getPermissionsAllow() ?? []),
      ask: parseRules(this.config.getPermissionsAsk() ?? []),
      deny: parseRules(this.config.getPermissionsDeny() ?? []),
    };

    // Build the coreTools allowlist (legacy whitelist semantic).
    // Each entry may be a bare name ("Bash", "read_file") or include a specifier
    // ("Bash(ls -l)") – we normalise to canonical tool names and ignore specifiers
    // because the registry check is at the tool level, not the invocation level.
    const rawCoreTools = this.config.getCoreTools?.();
    if (rawCoreTools && rawCoreTools.length > 0) {
      this.coreToolsAllowList = new Set(
        rawCoreTools.map((t) => parseRule(t).toolName),
      );
    }

    // When the session starts in AUTO (via `tools.approvalMode: 'auto'` in
    // settings.json or `--approval-mode auto` on the CLI), the constructor
    // sets approvalMode before PermissionManager is wired up. Catch that
    // case here so AUTO-on-startup sessions get dangerous allow rules
    // stripped, same as sessions that switch to AUTO via Shift+Tab.
    if (this.config.getApprovalMode?.() === 'auto') {
      this.stripDangerousRulesForAutoMode();
    }

    // Snapshot the `settings.tools.eager` allowlist. Only an ARRAY
    // activates it: `undefined`, `null`, or any non-array value means no
    // restriction, while an explicitly empty array is an active allowlist
    // that names nothing and therefore defers every non-exempt tool.
    // `tools.core` differs: its empty list is treated as unset.
    //
    // Entries are parsed with the same rule parser the permission rules
    // use so alias forms (`ListFiles`) and stray specifiers
    // (`Bash(npm test)`) normalise to a canonical tool name; the eager
    // gate is tool-level, not invocation-level. Empty/whitespace-only and
    // malformed entries are dropped, which can leave an active allowlist
    // matching nothing — deferring more than intended is recoverable
    // (ToolSearch still reaches every tool), whereas silently ignoring a
    // configured list would resend exactly the schemas the user asked to
    // keep out (#9827). Dropped entries are warned on the console because
    // the debug log file is off in default runs.
    const rawEagerTools = this.config.getEagerTools?.();
    if (Array.isArray(rawEagerTools)) {
      const canonicalNames: string[] = [];
      const droppedEntries: string[] = [];
      for (const entry of rawEagerTools) {
        if (typeof entry !== 'string' || entry.trim() === '') {
          droppedEntries.push(JSON.stringify(entry));
          continue;
        }
        const rule = parseRule(entry);
        if (rule.invalid) {
          droppedEntries.push(JSON.stringify(entry));
          continue;
        }
        canonicalNames.push(rule.toolName);
      }
      if (droppedEntries.length > 0) {
        // eslint-disable-next-line no-console -- operator-facing breadcrumb; the debug log file is off in default runs, where this reshaping would otherwise be invisible
        console.warn(
          `tools.eager: ignoring ${droppedEntries.length} unusable entr${
            droppedEntries.length === 1 ? 'y' : 'ies'
          } (${droppedEntries.join(', ')}). ` +
            `The allowlist stays active with ${canonicalNames.length} entr${
              canonicalNames.length === 1 ? 'y' : 'ies'
            }, so every other non-exempt tool is deferred to tool_search.`,
        );
      }
      this.eagerToolAllowList = canonicalNames;
    } else {
      this.eagerToolAllowList = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Core evaluation
  // ---------------------------------------------------------------------------

  /**
   * Evaluate the permission decision for a given tool invocation context.
   *
   * @param ctx - The context containing the tool name and optional command.
   * @returns A PermissionDecision indicating how to handle this tool call.
   */
  async evaluate(ctx: PermissionCheckContext): Promise<PermissionDecision> {
    ctx = this.normalizePermissionContext(ctx);
    const { command, toolName } = ctx;

    const isShellTool = command !== undefined && SHELL_TOOL_NAMES.has(toolName);
    const pathCtx: PathMatchContext | undefined =
      isShellTool && this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: ctx.cwd ?? this.config.getCwd(),
          }
        : undefined;
    // Virtual-op extraction must stay anchored to `pathCtx?.cwd ?? process.cwd()`
    // (matching `evaluateSingle` and `matchesRule`) so relative path rules stay
    // aligned when `PermissionManagerConfig` omits `getProjectRoot`/`getCwd`.
    const cwdForOps = pathCtx?.cwd ?? process.cwd();
    const cwdForPartition =
      pathCtx?.cwd ?? ctx.cwd ?? this.config.getCwd?.() ?? process.cwd();
    const heredocEntry = isShellTool
      ? this.getHeredocPartitionEntry(
          command,
          toolName,
          cwdForPartition,
          cwdForOps,
        )
      : undefined;
    const partition = heredocEntry?.partition ?? null;

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Run the compound-aware extractor on the FULL original command before
    // splitting. This is the single source of truth for cd tracking and
    // recursive shell-wrapper unwrapping — without it, splitting first
    // would discard the cd context, so a rule like
    // `deny: ["Write(.qwen/settings.json)"]` would miss
    // `cd .qwen && bash -lc 'echo > settings.json'`.
    //
    // Virtual-op verdicts can only ESCALATE the overall decision; a
    // 'default' here means "shell semantics have no opinion" and we still
    // need to consult Bash rules below.
    let virtualDecision: PermissionDecision = 'default';
    if (isShellTool && this.hasVirtualOpRules()) {
      const ops =
        partition && heredocEntry
          ? this.getOuterVirtualOps(heredocEntry, cwdForOps)
          : extractShellOperationsAcrossCommand(command, cwdForOps);
      virtualDecision = this.evaluateShellVirtualOps(ops, pathCtx);
      // deny short-circuits — most restrictive verdict possible.
      if (virtualDecision === 'deny') return 'deny';
    }

    // ── Bash-rule pass: split compound commands and evaluate each
    // sub-command independently against Bash(...) patterns, returning the
    // most restrictive result. Priority: deny > ask > allow.
    let bashDecision: PermissionDecision;
    if (partition && heredocEntry) {
      // A restriction can name the original header, including its delimiter.
      for (const command of partition.outerCommands) {
        if (command !== dataSinkCommand(command)) {
          const matches = this.createRuleMatcher({ ...ctx, command }, pathCtx);
          if (
            [...this.sessionRules.deny, ...this.persistentRules.deny].some(
              (rule) => matches(rule, true),
            )
          )
            return 'deny';
          if (
            [...this.sessionRules.ask, ...this.persistentRules.ask].some(
              (rule) => matches(rule, true),
            )
          )
            virtualDecision = 'ask';
        }
      }
      if (partition.outerCommands.length > 1) {
        bashDecision = await this.evaluateCompoundCommand(
          { ...ctx, command: partition.outerWithoutBodies },
          partition.outerCommands.map(dataSinkCommand),
        );
      } else {
        bashDecision = this.evaluateSingle({
          ...ctx,
          command: dataSinkCommand(partition.outerCommands[0]!),
        });
        if (bashDecision === 'default') {
          bashDecision = await this.resolveDefaultPermission(
            ctx.shellReadCommand ?? partition.outerWithoutBodies,
            ctx.cwd ?? this.config.getCwd?.(),
          );
        }
      }

      // Prefix allow rules (e.g. `Bash(cat *)`) match only the outer header;
      // floor partitioned heredocs at `ask` unless a tool-wide allow rule
      // (`Bash` / `Bash(*)`) matches.
      if (
        bashDecision === 'allow' &&
        !this.hasMatchingToolWideAllowRule(toolName, ctx.mcpIdentity)
      ) {
        bashDecision = 'ask';
      }

      if (bashDecision !== 'deny') {
        const bodyDecision = this.evaluateHeredocBodiesRestrictive(
          ctx,
          heredocEntry,
          cwdForOps,
          pathCtx,
        );
        if (
          bodyDecision !== 'default' &&
          DECISION_PRIORITY[bodyDecision] > DECISION_PRIORITY[bashDecision]
        ) {
          bashDecision = bodyDecision;
        }
      }
    } else if (command !== undefined) {
      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        bashDecision = await this.evaluateCompoundCommand(ctx, subCommands);
      } else {
        bashDecision = this.evaluateSingle(ctx);
        // For shell commands, resolve 'default' to actual permission via AST
        // analysis so the caller always sees a concrete verdict.
        if (
          bashDecision === 'default' &&
          SHELL_TOOL_NAMES.has(toolName) &&
          command !== undefined
        ) {
          bashDecision = await this.resolveDefaultPermission(
            ctx.shellReadCommand ?? command,
            ctx.cwd ?? this.config.getCwd?.(),
          );
        }
      }
    } else {
      bashDecision = this.evaluateSingle(ctx);
    }

    // ── Merge: virtual-op verdict can ESCALATE the bash verdict (to ask /
    // deny) but a 'default' virtual result means "shell semantics have no
    // opinion" and must never override an explicit allow from a Bash
    // rule. (DECISION_PRIORITY.default > DECISION_PRIORITY.allow so the
    // guard is load-bearing.)
    if (
      virtualDecision !== 'default' &&
      DECISION_PRIORITY[virtualDecision] > DECISION_PRIORITY[bashDecision]
    ) {
      return virtualDecision;
    }
    return bashDecision;
  }

  private isMcpAllowAmbiguous(
    pattern: string,
    identity: McpToolIdentity | undefined,
  ): boolean {
    if (identity === undefined) return false;
    const registry = this.config.getToolRegistry?.();
    if (registry === undefined) return false;
    return hasAmbiguousMcpGrant(
      pattern,
      identity,
      registry.getMcpToolIdentities(),
    );
  }

  /**
   * Evaluate a single (non-compound) context against all rules.
   *
   * For shell commands (run_shell_command), the result is the most restrictive
   * of:
   *   1. The base decision from Bash / command-pattern rules.
   *   2. The decision derived from virtual file / network operations extracted
   *      via `extractShellOperationsAcrossCommand` — allows Read/Edit/Write/WebFetch rules
   *      to match equivalent shell commands (e.g. `cat` → Read, `curl` → WebFetch).
   */
  private evaluateSingle(ctx: ShellRuleContext): PermissionDecision {
    const { toolName, mcpIdentity, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const matches = this.createRuleMatcher(ctx, pathCtx);

    // Compute the base decision from explicit Bash/file/domain rules.
    // Using an IIFE to keep the priority-cascade logic clean.
    const baseDecision: PermissionDecision = (() => {
      // Restrictive rules follow canonical destinations; allow rules stay
      // lexical so a symlink cannot widen what the user explicitly allowed.
      // Priority 1: deny rules (session first, then persistent)
      for (const rule of [
        ...this.sessionRules.deny,
        ...this.persistentRules.deny,
      ]) {
        if (matches(rule, true)) return 'deny';
      }
      // Priority 2: ask rules
      for (const rule of [
        ...this.sessionRules.ask,
        ...this.persistentRules.ask,
      ]) {
        if (matches(rule, true)) return 'ask';
      }
      if (
        this.hasUncertainShellRedirect(ctx) ||
        this.hasUnmodeledRestrictedFileEffects(ctx)
      )
        return 'ask';
      // Priority 3: allow rules
      for (const rule of [
        ...this.activeSessionAllowRules(),
        ...this.persistentRules.allow,
      ]) {
        if (
          matches(rule) &&
          !this.isMcpAllowAmbiguous(rule.toolName, mcpIdentity)
        ) {
          return 'allow';
        }
      }
      return 'default';
    })();

    // `deny` is the most restrictive result — no further checks needed.
    if (baseDecision === 'deny') return 'deny';

    // For shell commands: evaluate virtual file/network operations extracted
    // from the command string against Read/Edit/Write/WebFetch/ListFiles rules.
    //
    // Virtual ops can only ESCALATE a decision (to 'ask' or 'deny').
    // A 'default' virtual result means "shell semantics have no opinion" — it
    // must never downgrade an explicit 'allow' decision from a Bash rule.
    // Example: `git status` has no file ops; an allow rule for `Bash(git *)`
    // should return 'allow', not be downgraded to 'default'.
    if (
      !ctx.cwdUnknown &&
      SHELL_TOOL_NAMES.has(toolName) &&
      command !== undefined &&
      this.hasVirtualOpRules()
    ) {
      const cwd = pathCtx?.cwd ?? process.cwd();
      // Use the compound-aware extractor here too so a single
      // `evaluateSingle` call on a segment like
      // `bash -lc 'echo > .qwen/settings.json'` still surfaces the inner
      // write to virtual-op rules. The cross-command cd-tracking pass at
      // the top of `evaluate()` handles `cd && wrapper` patterns —
      // per-segment unwrapping handles wrappers in isolation.
      const virtualDecision = this.evaluateShellVirtualOps(
        extractShellOperationsAcrossCommand(command, cwd),
        pathCtx,
      );
      if (
        virtualDecision !== 'default' &&
        DECISION_PRIORITY[virtualDecision] > DECISION_PRIORITY[baseDecision]
      ) {
        return virtualDecision;
      }
    }

    return baseDecision;
  }

  private hasUncertainShellRedirect(ctx: ShellRuleContext): boolean {
    const { command } = ctx;
    if (!command) return false;
    const actual = staticShellCommand(command);
    return [
      ...this.sessionRules.deny,
      ...this.persistentRules.deny,
      ...this.sessionRules.ask,
      ...this.persistentRules.ask,
    ].some((rule) => {
      if (
        rule.invalid ||
        !rule.specifier ||
        !toolMatchesRuleToolName(rule.toolName, ctx.toolName)
      )
        return false;
      const expected = staticShellCommand(rule.specifier, true);
      if (!expected?.redirects.length) return false;
      if (!actual) return /[<>]/.test(command);
      return (
        matchesCommandPattern(expected.words, actual.words) &&
        expected.redirects.some((redirect) =>
          actual.redirects.some(
            (candidate) =>
              (candidate.kind === redirect.kind ||
                candidate.kind === 'readwrite') &&
              // A parent component cannot be collapsed lexically across a
              // possible symlink. Keep a relevant restriction unresolved.
              (/(?:^|%002f)%002e%002e(?:%002f|$)/.test(candidate.target) ||
                /(?:^|%002f)%002e%002e(?:%002f|$)/.test(redirect.target) ||
                // The static view encodes a literal leading slash as %002f.
                (ctx.cwdUnknown &&
                  ((!redirect.target.startsWith('%002f') &&
                    !redirect.target.startsWith('*')) ||
                    !candidate.target.startsWith('%002f')))),
          ),
        )
      );
    });
  }

  private createRuleMatcher(
    ctx: ShellRuleContext,
    pathCtx: PathMatchContext | undefined,
  ): (rule: PermissionRule, restrictive?: boolean) => boolean {
    const {
      toolName,
      command,
      filePath,
      domain,
      specifier,
      toolParams,
      toolAliases,
      mcpIdentity,
    } = ctx;
    return (rule, restrictive = false) =>
      matchesRule(
        rule,
        toolName,
        command,
        filePath,
        domain,
        ctx.cwdUnknown ? undefined : pathCtx,
        specifier,
        toolParams,
        toolAliases,
        restrictive ? 'canonical' : 'lexical',
        mcpIdentity,
        restrictive,
      );
  }

  /**
   * Evaluate a list of virtual operations (derived from shell command analysis)
   * against all current rules.  Returns the most restrictive matching decision,
   * or `'default'` if no rule matches any operation.
   *
   * Each operation is evaluated as if it were a direct invocation of its
   * `virtualTool` (e.g. `read_file`, `web_fetch`, `edit`), so Read/Edit/etc.
   * rules are applied naturally.
   */
  private evaluateShellVirtualOps(
    ops: ShellOperation[],
    pathCtx: PathMatchContext | undefined,
  ): PermissionDecision {
    if (ops.length === 0) return 'default';

    let worst: PermissionDecision = 'default';

    for (const op of ops) {
      // Evaluate the virtual operation using the standard rule-matching path.
      // Since op.virtualTool ≠ 'run_shell_command', this will not recurse back
      // into the shell-semantics branch.
      let opDecision = this.evaluateSingle({
        toolName: op.virtualTool,
        cwd: pathCtx?.cwd,
        filePath: op.filePath,
        domain: op.domain,
      });

      if (
        op.cwdUnknown &&
        op.pathMayDependOnCwd &&
        DECISION_PRIORITY[opDecision] < DECISION_PRIORITY.ask &&
        this.hasDenyOrAskRuleForTool(op.virtualTool)
      ) {
        debugLogger.info(
          `PermissionManager: cwdUnknown escalation to 'ask' for virtualTool=${op.virtualTool} filePath=${op.filePath}`,
        );
        opDecision = 'ask';
      }

      if (DECISION_PRIORITY[opDecision] > DECISION_PRIORITY[worst]) {
        worst = opDecision;
        if (worst === 'deny') return 'deny'; // short-circuit
      }
    }

    return worst;
  }

  private hasDenyOrAskRuleForTool(toolName: string): boolean {
    return [
      ...this.sessionRules.ask,
      ...this.persistentRules.ask,
      ...this.sessionRules.deny,
      ...this.persistentRules.deny,
    ].some(
      (rule) =>
        !rule.invalid && toolMatchesRuleToolName(rule.toolName, toolName),
    );
  }

  private hasUnmodeledRestrictedFileEffects(ctx: ShellRuleContext): boolean {
    // An unmodelled shell can still touch files covered by an explicit rule.
    // Keep that restriction relevant even when no Bash allow matches; otherwise
    // callers can skip this manager and retain their default allow decision.
    return (
      SHELL_TOOL_NAMES.has(ctx.toolName) &&
      ctx.command !== undefined &&
      (this.hasDenyOrAskRuleForTool('read_file') ||
        this.hasDenyOrAskRuleForTool('write_file')) &&
      hasUnsupportedShellSyntax(ctx.command, 0, true)
    );
  }

  hasRestrictiveReadRules(): boolean {
    return (
      this.hasDenyOrAskRuleForTool(ToolNames.READ_FILE) ||
      this.hasDenyOrAskRuleForTool(ToolNames.LS)
    );
  }

  /**
   * Evaluate a compound command by splitting it into sub-commands,
   * evaluating each independently, and returning the most restrictive result.
   *
   * Restriction order: deny > ask > allow
   *
   * When a sub-command returns 'default' (no rule matches), it is resolved to
   * the actual default permission using AST analysis:
   *   - Read-only command (cd, ls, git status, etc.) → 'allow'
   *   - Otherwise (including command substitution) → 'ask'
   *
   * Example: with rules `allow: [git checkout *]`
   *   - "cd <cwd> && git checkout -b feature" → allow (rule), the cd is skipped
   *   - "cd /path && git checkout -b feature" → ask, the rule may mean this directory only
   *   - "rm /path && git checkout -b feature" → ask (rm) + allow (rule) → ask
   *   - "evil-cmd && git checkout" (deny: [evil-cmd]) → deny + allow → deny
   */
  private async evaluateCompoundCommand(
    ctx: PermissionCheckContext,
    subCommands: string[],
  ): Promise<PermissionDecision> {
    // Type for resolved decisions (excludes 'default' since it's resolved)
    type ResolvedDecision = 'allow' | 'ask' | 'deny';
    const PRIORITY: Record<ResolvedDecision, number> = {
      deny: 3,
      ask: 2,
      allow: 0,
    };

    const cwd = ctx.cwd ?? this.config.getCwd?.();
    if (
      cwd !== undefined &&
      ctx.command !== undefined &&
      ctx.shellReadCommand === undefined &&
      this.config.getShellExecutionSandbox?.() !== true
    ) {
      const firstDecision = this.evaluateSingle({
        ...ctx,
        command: subCommands[0],
      });
      const rest =
        firstDecision === 'default' || firstDecision === 'allow'
          ? await skipRedundantDirectoryChange(ctx.command, subCommands, cwd)
          : null;
      if (rest) {
        subCommands = rest.parts;
        ctx = { ...ctx, command: rest.command };
      }
    }

    let mostRestrictive: ResolvedDecision = 'allow';
    const contexts = compoundContexts(ctx, subCommands);
    const changesDirectory =
      contexts.some((context) => context.cwdUnknown) ||
      subCommands.some((command) => /^\s*(?:cd|pushd)(?:\s|$)/.test(command));
    const wholeReadCommand =
      ctx.shellReadCommand ??
      (ctx.command !== undefined &&
      (changesDirectory ||
        (await getShellReadContextChange(ctx.command)) === 'directory')
        ? ctx.command
        : undefined);
    let fullCommandDefaultDecision: 'allow' | 'ask' | undefined;
    const independentOutputs =
      wholeReadCommand !== undefined &&
      ctx.shellReadCommand === undefined &&
      getShellConfiguration().shell === 'bash'
        ? await shellOutputPartsAfterDirectoryChanges(
            wholeReadCommand,
            subCommands,
          )
        : undefined;

    const plainMonitor = hasInteriorMonitorComments(
      ctx.command ?? '',
      ctx.toolName,
    );
    for (const [index, subCtx] of contexts.entries()) {
      const subCmd = subCtx.command!;
      const rawDecision = this.evaluateSingle(subCtx);

      // Resolve 'default' to actual permission using AST analysis
      // (same logic as ShellToolInvocation.getDefaultPermission).
      // Memoize the full-command AST parse when the read check needs it, and
      // skip further AST calls once `mostRestrictive` is already `'ask'` since
      // `resolveDefaultPermission` can only ever return `'allow' | 'ask'`.
      let decision: ResolvedDecision;
      if (rawDecision === 'default') {
        if (mostRestrictive === 'ask') {
          decision = 'ask';
        } else if (plainMonitor && subCmd.startsWith('#')) {
          continue;
        } else if (
          index === 0 &&
          wholeReadCommand !== undefined &&
          ctx.shellReadCommand === undefined &&
          getShellConfiguration().shell === 'powershell' &&
          ctx.command?.startsWith(subCmd + ';') &&
          /^[\w ./-]+$/.test(subCmd)
        ) {
          // A later Set-Location cannot change where the first simple
          // statement ran. The read checker rejects compound PowerShell text.
          decision = await this.resolveDefaultPermission(
            subCmd,
            ctx.cwd ?? this.config.getCwd?.(),
          );
        } else if (
          wholeReadCommand !== undefined &&
          !independentOutputs?.has(index)
        ) {
          fullCommandDefaultDecision ??= await this.resolveDefaultPermission(
            wholeReadCommand,
            ctx.cwd ?? this.config.getCwd?.(),
          );
          decision = fullCommandDefaultDecision;
        } else {
          decision = await this.resolveDefaultPermission(
            subCmd,
            ctx.cwd ?? this.config.getCwd?.(),
          );
        }
      } else {
        decision = rawDecision as ResolvedDecision;
      }

      if (PRIORITY[decision] > PRIORITY[mostRestrictive]) {
        mostRestrictive = decision;
      }

      // Short-circuit: deny is the most restrictive possible
      if (mostRestrictive === 'deny') {
        return 'deny';
      }
    }

    return mostRestrictive;
  }

  private getHeredocPartitionEntry(
    command: string,
    toolName: string,
    cwdForPartition: string,
    cwdForOps: string,
  ): HeredocPartitionCacheEntry {
    if (
      toolName !== 'run_shell_command' ||
      !command.includes('<<') ||
      !command.includes('\n')
    ) {
      return { command, partition: null };
    }
    const shell = getShellConfiguration().shell;
    const envHome =
      process.env['HOME'] === undefined ? '\x01UNSET' : process.env['HOME'];
    const cacheKey = `${shell}\0${toolName}\0${os.homedir()}\0${envHome}\0${cwdForPartition}\0${cwdForOps}\0${command}`;
    const cached = this.heredocPartitionCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const partition = partitionDataSinkHeredocs(
      command,
      toolName,
      cwdForPartition,
    );
    if (partition === null) {
      return { command, partition: null };
    }
    const entry: HeredocPartitionCacheEntry = { command, partition };
    if (
      this.heredocPartitionCache.size >= MAX_HEREDOC_PARTITION_CACHE_ENTRIES
    ) {
      const oldestKey = this.heredocPartitionCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.heredocPartitionCache.delete(oldestKey);
      }
    }
    this.heredocPartitionCache.set(cacheKey, entry);
    return entry;
  }

  private getOuterVirtualOps(
    entry: HeredocPartitionCacheEntry,
    cwd: string,
  ): ShellOperation[] {
    if (entry.outerVirtualOps === undefined) {
      if (!entry.partition) {
        entry.outerVirtualOps = [];
      } else {
        // Union the full-command walk (fast ~0.2 ms via `stripHeredocBodies`,
        // preserving exact `origin/main` parity even when a body contains
        // whitespace-padded pseudo-delimiters) with `outerWithoutBodies` (which
        // tracks real Bash closure for trailing outer commands).
        const combined = [
          ...extractShellOperationsAcrossCommand(entry.command, cwd),
          ...extractShellOperationsAcrossCommand(
            entry.partition.outerWithoutBodies,
            cwd,
          ),
        ];
        const seen = new Set<string>();
        const deduped: ShellOperation[] = [];
        for (const op of combined) {
          const key = `${op.virtualTool}\0${op.filePath ?? ''}\0${op.domain ?? ''}\0${op.cwdUnknown ? '1' : '0'}\0${op.pathMayDependOnCwd ? '1' : '0'}`;
          if (!seen.has(key)) {
            seen.add(key);
            deduped.push(op);
          }
        }
        entry.outerVirtualOps = deduped;
      }
    }
    return entry.outerVirtualOps;
  }

  private getBodyVirtualOps(
    entry: HeredocPartitionCacheEntry,
    cwd: string,
  ): ShellOperation[] {
    if (entry.bodyVirtualOps === undefined) {
      // Extract per deduplicated body segment (mirroring `origin/main`'s
      // `evaluateSingle(subCmd)` path) so a leading `# <<X`, shift `1 << 8`,
      // nested heredoc, or failed `cd /nonexistent || true` never hides later
      // body operations, while benign lines like `# cd $DIR && echo hi > out`
      // stay split into independent segments.
      entry.bodyVirtualOps = this.getBodySegments(entry).flatMap((seg) =>
        extractShellOperationsAcrossCommand(seg, cwd),
      );
    }
    return entry.bodyVirtualOps;
  }

  private getBodySegments(entry: HeredocPartitionCacheEntry): string[] {
    if (entry.bodySegments === undefined) {
      if (!entry.partition) {
        entry.bodySegments = [];
      } else {
        const seen = new Set<string>();
        const segments: string[] = [];
        const queue: Array<{ text: string; depth: number }> = [];
        const enqueue = (raw: string, depth: number): void => {
          const trimmed = trimBashSpaces(raw);
          if (trimmed && !seen.has(trimmed)) {
            seen.add(trimmed);
            segments.push(trimmed);
            if (/[;&|\n]/.test(trimmed)) {
              queue.push({ text: trimmed, depth });
            }
          }
        };
        const addSplit = (text: string): void => {
          for (const seg of splitCompoundCommand(text)) {
            enqueue(seg, 1);
          }
        };
        for (const body of entry.partition.bodies) {
          addSplit(body);
        }
        // Always union the full-command split (and concatenated-bodies split
        // when multiple heredocs are present) so a quote opened inside any
        // heredoc body and closed in a later body or trailing outer `echo`
        // never hides restrictive `deny`/`ask` matches relative to `origin/main`.
        if (entry.partition.bodies.length > 1) {
          addSplit(entry.partition.bodies.join('\n'));
        }
        addSplit(entry.command);
        // Iterate `splitCompoundCommand` to its fixed point (bounded by
        // `MAX_BODY_SPLIT_DEPTH` for O(N) safety), mirroring `origin/main`'s
        // recursive per-segment descent for non-idempotent `((` arithmetic
        // depth leaks and dual-pass backslash re-splitting at depth >= 2.
        // If a crafted cycle still splits at the depth cap, record truncation
        // so restrictive checks fail closed to `'ask'` instead of `'allow'`.
        let cursor = 0;
        let truncated = false;
        while (cursor < queue.length) {
          const current = queue[cursor++]!;
          const sub = splitCompoundCommand(current.text);
          if (sub.length > 1) {
            if (current.depth >= MAX_BODY_SPLIT_DEPTH) {
              truncated = true;
              break;
            }
            for (const seg of sub) {
              enqueue(seg, current.depth + 1);
            }
          }
        }
        entry.bodySegments = segments;
        entry.bodySplitTruncated = truncated;
      }
    }
    return entry.bodySegments;
  }

  private hasVirtualOpRules(
    scope: 'all' | 'restrictive' | 'deny' | 'ask' = 'all',
  ): boolean {
    const ruleLists =
      scope === 'deny'
        ? [this.sessionRules.deny, this.persistentRules.deny]
        : scope === 'ask'
          ? [this.sessionRules.ask, this.persistentRules.ask]
          : scope === 'restrictive'
            ? [
                this.sessionRules.deny,
                this.persistentRules.deny,
                this.sessionRules.ask,
                this.persistentRules.ask,
              ]
            : [
                this.sessionRules.deny,
                this.persistentRules.deny,
                this.sessionRules.ask,
                this.persistentRules.ask,
                this.activeSessionAllowRules(),
                this.persistentRules.allow,
              ];
    for (const list of ruleLists) {
      for (const rule of list) {
        if (rule.invalid) continue;
        for (const vTool of VIRTUAL_SHELL_OP_TOOLS) {
          if (toolMatchesRuleToolName(rule.toolName, vTool)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private hasDirectRestrictiveRulesForTool(
    toolName: string,
    scope: 'restrictive' | 'deny' | 'ask' = 'restrictive',
  ): boolean {
    const ruleLists =
      scope === 'deny'
        ? [this.sessionRules.deny, this.persistentRules.deny]
        : scope === 'ask'
          ? [this.sessionRules.ask, this.persistentRules.ask]
          : [
              this.sessionRules.deny,
              this.persistentRules.deny,
              this.sessionRules.ask,
              this.persistentRules.ask,
            ];
    for (const list of ruleLists) {
      for (const rule of list) {
        if (!rule.invalid && toolMatchesRuleToolName(rule.toolName, toolName)) {
          return true;
        }
      }
    }
    return false;
  }

  private hasMatchingToolWideAllowRule(
    toolName: string,
    mcpIdentity: McpToolIdentity | undefined,
  ): boolean {
    for (const rule of [
      ...this.activeSessionAllowRules(),
      ...this.persistentRules.allow,
    ]) {
      if (rule.invalid) continue;
      if (!toolMatchesRuleToolName(rule.toolName, toolName)) continue;
      if (
        rule.specifier !== undefined &&
        rule.specifier !== '' &&
        rule.specifier !== '*' &&
        rule.specifier !== '**'
      ) {
        continue;
      }
      if (this.isMcpAllowAmbiguous(rule.toolName, mcpIdentity)) continue;
      return true;
    }
    return false;
  }

  /**
   * Evaluate restrictive-only (`deny` / `ask`) rules against partitioned
   * data-sink heredoc bodies. Allow rules are intentionally skipped so inert
   * file payloads never trigger allow-rule relevance while preserving exact
   * base deny/ask coverage (including single-segment wrapper `cwdUnknown`).
   */
  private evaluateHeredocBodiesRestrictive(
    ctx: PermissionCheckContext,
    entry: HeredocPartitionCacheEntry,
    cwd: string,
    pathCtx: PathMatchContext | undefined,
  ): PermissionDecision {
    let worst: PermissionDecision = 'default';
    const denyRules = [...this.sessionRules.deny, ...this.persistentRules.deny];
    const askRules = [...this.sessionRules.ask, ...this.persistentRules.ask];

    const hasDirectRestrictive = this.hasDirectRestrictiveRulesForTool(
      ctx.toolName,
      'restrictive',
    );
    const hasVirtualRestrictive = this.hasVirtualOpRules('restrictive');

    if (hasDirectRestrictive) {
      for (const seg of this.getBodySegments(entry)) {
        const matches = this.createRuleMatcher(
          { ...ctx, command: seg },
          pathCtx,
        );
        for (const rule of denyRules) {
          if (matches(rule, true)) return 'deny';
        }
        if (worst !== 'ask') {
          for (const rule of askRules) {
            if (matches(rule, true)) {
              worst = 'ask';
              break;
            }
          }
        }
      }
    }

    if (hasVirtualRestrictive) {
      for (const op of this.getBodyVirtualOps(entry, cwd)) {
        const matches = this.createRuleMatcher(
          {
            toolName: op.virtualTool,
            cwd: pathCtx?.cwd,
            filePath: op.filePath,
            domain: op.domain,
          },
          pathCtx,
        );
        for (const rule of denyRules) {
          if (matches(rule, true)) return 'deny';
        }
        if (worst !== 'ask') {
          if (
            op.cwdUnknown &&
            op.pathMayDependOnCwd &&
            this.hasDenyOrAskRuleForTool(op.virtualTool)
          ) {
            worst = 'ask';
            continue;
          }
          for (const rule of askRules) {
            if (matches(rule, true)) {
              worst = 'ask';
              break;
            }
          }
        }
      }
    }

    if (
      worst !== 'ask' &&
      entry.bodySplitTruncated &&
      (hasDirectRestrictive || hasVirtualRestrictive)
    ) {
      worst = 'ask';
    }

    return worst;
  }

  /**
   * Resolve 'default' permission to actual permission using AST analysis.
   * This mirrors the logic in ShellToolInvocation.getDefaultPermission().
   *
   * Command substitution ($(), ``, <(), >()) is NOT a hard deny here — it
   * falls through to 'ask' along with every other non-read-only command, so
   * the user (or YOLO mode) can decide. The user-facing warning is surfaced
   * by ShellToolInvocation.getConfirmationDetails so the confirmation prompt
   * still flags the substitution clearly. See issue #4093 for why a hard
   * deny here is wrong: it (a) cannot be overridden by YOLO mode and (b)
   * fires inconsistently based on whether the PermissionManager has
   * "relevant" rules for the surrounding compound command.
   *
   * @param command - The shell command to analyze.
   * @returns 'allow' for reads that need no approval, 'ask' otherwise.
   */
  private async resolveDefaultPermission(
    command: string,
    cwd?: string,
  ): Promise<'allow' | 'ask'> {
    if (this.config.getShellExecutionSandbox?.()) return 'ask';
    try {
      if (
        await isUnpromptedShellRead(
          command,
          cwd ?? process.cwd(),
          (filePath, context) =>
            (context !== 'leading-glob' || !this.hasRestrictiveReadRules()) &&
            this.canRead(filePath),
        )
      ) {
        return 'allow';
      }
    } catch (e) {
      // Mirror the equivalent logging in `ShellToolInvocation.getDefaultPermission`
      // (shell.ts) and `MonitorToolInvocation.getDefaultPermission` (monitor.ts).
      // Pre-#4386 we had a regex `detectCommandSubstitution` safety net here;
      // with that gone, the AST check is the sole gatekeeper, so a silent
      // catch makes parser regressions invisible.
      debugLogger.warn('AST read-only check failed, falling back to ask:', e);
    }

    return 'ask';
  }

  private normalizePermissionContext(
    ctx: PermissionCheckContext,
  ): PermissionCheckContext {
    if (ctx.toolName !== 'monitor' || ctx.command === undefined) {
      return ctx;
    }

    // Note on cwd: callers wired through `buildPermissionCheckContext`
    // already populate `ctx.cwd` from the monitor's `directory` parameter
    // (see permission-helpers.ts), and the spread below preserves it. That
    // is what makes relative-path rules — including those derived from
    // virtual shell ops in evaluateSingle() — resolve against the monitor's
    // working directory rather than the global config cwd. Direct callers
    // of `evaluate()` that bypass that helper must pass `cwd` themselves.
    const normalized = normalizeMonitorCommand(ctx.command);
    return {
      ...ctx,
      command: normalized.safetyCommand,
      ...(hasNonPlainMonitorWrapper(normalized)
        ? { shellReadCommand: normalized.spawnCommand }
        : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Registry-level helper
  // ---------------------------------------------------------------------------

  /**
   * Core tools that are subject to the coreTools allowlist check.
   *
   * Tools NOT in this set bypass the check. Two categories live outside:
   * - Dynamically discovered tools (MCP, Skill).
   * - Synthetic system tools that the framework injects when a feature is
   *   opted into and that have no meaning when missing — `agent`,
   *   `exit_plan_mode`, `ask_user_question`, `task_stop`, `send_message`,
   *   `structured_output` (registered only when `--json-schema` is set).
   *   Excluding `structured_output` from `--core-tools` would leave a
   *   `--json-schema` run with no terminal contract, so the synthetic
   *   tool stays available regardless of the allowlist (deny rules still
   *   apply).
   */
  private static readonly CORE_TOOLS = new Set([
    'read_file',
    'zoom_image',
    'write_file',
    'edit',
    'notebook_edit',
    'glob',
    'grep_search',
    'run_shell_command',
    'list_directory',
    'read_mcp_resource',
    'web_fetch',
    'web_search',
    'todo_write',
    'save_memory',
    'manage_memory',
    'search_memory',
    'lsp',
    'cron_create',
    'cron_list',
    'cron_delete',
    'loop_wakeup',
    'create_sub_session',
    'list_sub_sessions',
    'wait_sub_sessions',
    'monitor',
    'autofix_pr',
  ]);

  /**
   * Synthetic plan-mode lifecycle tools that must stay registered even under
   * an active `settings.tools.eager` allowlist. The plan-mode system
   * reminder instructs the model to present its plan by calling
   * `exit_plan_mode`, and `enter_plan_mode` / `ask_user_question` are the
   * sanctioned plan-flow entry and clarification tools; dropping their
   * schemas makes the plan flow impossible to complete (#9827). They belong
   * to the same exemption class as `structured_output` and the "synthetic
   * system tools" the CORE_TOOLS docstring names — deny rules still apply.
   */
  private static readonly PLAN_LIFECYCLE_TOOLS: ReadonlySet<string> = new Set([
    ToolNames.EXIT_PLAN_MODE,
    ToolNames.ENTER_PLAN_MODE,
    ToolNames.ASK_USER_QUESTION,
  ]);

  /**
   * Check if a tool is a core tool subject to the coreTools allowlist check.
   */
  private isCoreTool(toolName: string): boolean {
    return PermissionManager.CORE_TOOLS.has(toolName);
  }

  /**
   * Determine whether a tool is callable in this session.
   *
   * Returns `true` for `registered` AND `deferred` tools: a deferred tool
   * is still registered — it is merely hidden from the eager model request
   * and reachable via ToolSearch + ToolCall — so a call to it must flow
   * through the normal approval evaluation, not a permission error (#10075). Only
   * `disabled` tools (whole-tool deny rule, or unlisted in the legacy
   * `coreTools` allowlist) return `false`.
   *
   * Specifier-based deny rules such as `"Bash(rm -rf *)"` never disable the
   * tool — they only deny specific invocations at runtime. Likewise,
   * specifier-based allow rules such as `"Bash(npm test)"` cover the tool
   * for allowlist membership — the allowlist is tool-level, not
   * invocation-level.
   *
   * Non-core tools (MCP, Skill, Agent, etc.) skip the coreTools allowlist
   * check because they are dynamically discovered or essential for system
   * operation. The `settings.tools.eager` allowlist does apply to them
   * (except the exempt families, see {@link getToolRegistrationStatus}),
   * which is how e.g. `send_message` / `update_goal` schemas are kept out
   * of the eager model request (#9827) — but it only ever demotes them to
   * `deferred`, so this method still reports them enabled.
   */
  async isToolEnabled(
    toolName: string,
    toolAliases?: readonly string[],
    mcpIdentity?: { serverName: string; serverToolName: string },
  ): Promise<boolean> {
    return (
      (await this.getToolRegistrationStatus(
        toolName,
        toolAliases,
        mcpIdentity,
      )) !== 'disabled'
    );
  }

  /**
   * Whether a tool is excluded by the legacy `coreTools` allowlist
   * (`--core-tools` / `tools.core`). Unlike `settings.tools.eager` — which
   * demotes unlisted tools to `deferred` — the legacy coreTools knob keeps
   * its documented hard-disable semantic: an unlisted core tool is not
   * registered at all.
   */
  isToolDisabledByCoreToolsAllowList(toolName: string): boolean {
    const canonicalName = resolveToolName(toolName);
    return (
      this.isCoreTool(canonicalName) &&
      this.coreToolsAllowList !== null &&
      this.coreToolsAllowList.size > 0 &&
      !this.coreToolsAllowList.has(canonicalName)
    );
  }

  /**
   * Built-in/system tools that are exempt from the `settings.tools.eager`
   * allowlist — always `registered` (subject to deny rules). See
   * {@link getToolRegistrationStatus} for the per-family rationale.
   */
  private isExemptFromEagerAllowList(canonicalName: string): boolean {
    return (
      canonicalName === ToolNames.STRUCTURED_OUTPUT ||
      PermissionManager.PLAN_LIFECYCLE_TOOLS.has(canonicalName) ||
      canonicalName === ToolNames.ASK_USER_QUESTION_ASYNC ||
      canonicalName === ToolNames.WAIT_FOR_USER_INPUT ||
      canonicalName === ToolNames.TASK_STOP ||
      canonicalName === ToolNames.TOOL_CALL ||
      canonicalName === ToolNames.TOOL_SEARCH ||
      canonicalName.startsWith('mcp__') ||
      canonicalName.startsWith('computer_use__')
    );
  }

  /**
   * Determine how a tool participates in the registry for this session.
   *
   * While the `settings.tools.eager` allowlist is active (see
   * `isEagerToolAllowListActive`), a built-in tool not named in it is
   * `deferred`, NOT `disabled`: it stays registered — listed in `/tools`,
   * discoverable and callable through the ToolSearch + ToolCall bridge — but its schema is kept out
   * of the eager model request, which is the #9827 guarantee. Call-time
   * approval for such a tool falls back to the normal permission
   * evaluation (ask / approval-mode), so nothing loses capability
   * silently (#10075).
   *
   * Permission rules are NOT consulted here. `permissions.allow` is pure
   * auto-approval: it never demotes, hides, or removes a tool, which is
   * the #10075 decoupling. Restricting the eager tool surface is the job
   * of the dedicated `tools.eager` key.
   *
   * Exempt from the allowlist (always `registered` unless denied):
   * - MCP tools (`mcp__*`): dynamically discovered and filtered via the
   *   per-server `includeTools` / `excludeTools` and `tools.disabled`
   *   knobs instead — same bypass the legacy coreTools allowlist had.
   * - `structured_output`: the synthetic terminal contract for
   *   `--json-schema` runs; removing it leaves such runs with no way to
   *   finish (deny rules still apply to it).
   * - Plan-mode lifecycle tools (`exit_plan_mode` / `enter_plan_mode` /
   *   `ask_user_question`): the plan-mode system reminder tells the model
   *   to call `exit_plan_mode` to present a plan, so their schemas must
   *   reach the model for the sanctioned plan flow to complete (#9827).
   * - Foreground async questions: the host renders cards from direct calls.
   *   ToolSearch wrapping would obscure the question and its call ID.
   * - `task_stop`: registered tools advertise it to the model —
   *   `run_shell_command`'s schema says to use `task_stop` to stop a
   *   background command (and not to use broad process-name kills), and
   *   the background-promotion result instructs `task_stop({ task_id })`
   *   verbatim. Keep that direct call available from the first turn,
   *   even with an empty eager list, unless explicitly denied.
   * - Computer Use tools (`computer_use__*`): the generated cua-driver
   *   surface (35 tools, `computerUseEnabled` defaults to true) has no
   *   alias entry, meta-category, or wildcard rule form — the wire names
   *   churn on every cua-driver version bump (see tool-names.ts), so no
   *   concise allow rule can keep the family listed. Every member is
   *   `shouldDefer=true`, so the schemas never enter the eager model
   *   request anyway: gating them buys nothing for the schema-shrink
   *   goal and only strips capability, including ToolSearch
   *   discoverability. The legacy `tools.core` gate never dropped them
   *   either (non-core tools bypassed it) (#9827).
   * - `tool_search` and `tool_call`: the deferred-tool discovery and
   *   invocation surfaces. When either bridge is absent from the registry,
   *   client.ts
   *   (`resolveDeferredToolsForReminder`) eagerly force-reveals EVERY
   *   registered deferred tool — all `mcp__*` tools and the deferred
   *   `computer_use__*` family — into the eager model request, and
   *   `preloadDeferredToolsWithinBudget` early-returns without it, so
   *   gating either bridge under a narrow allowlist inverts the
   *   schema-shrink goal into maximal schema bloat for exactly the
   *   deferred families the exemptions above preserve for ToolSearch
   *   discoverability. The bridge tools are never `shouldDefer`, so their
   *   own schema cost is unchanged by keeping them listed. ToolSearch and
   *   ToolCall together make the deferred-not-disabled semantic usable
   *   (#10075).
   *
   * `disabled` is reserved for the hard gates: a whole-tool deny rule
   * (deny always wins over eager-allowlist membership), or the legacy
   * `coreTools` allowlist, whose documented semantic is hard exclusion
   * and which — unlike `tools.eager` — predates the deferred demotion and
   * is set deliberately (#9827).
   */
  async getToolRegistrationStatus(
    toolName: string,
    toolAliases?: readonly string[],
    mcpIdentity?: { serverName: string; serverToolName: string },
  ): Promise<ToolRegistrationStatus> {
    const canonicalName = resolveToolName(toolName);

    // Deny rules win over everything: a whole-tool deny removes the tool
    // from the session regardless of eager-allowlist membership.
    // evaluate({ toolName }) without a command will only match rules that
    // have no specifier, which is the correct registry-level check.
    // `toolAliases` carries the tool's advertised permissionAliases so a
    // deny written in a legacy MCP spelling still matches; without them the
    // registered name alone cannot recover an unsafe raw prefix (#10199).
    const decision = await this.evaluate({
      toolName: canonicalName,
      toolAliases,
      mcpIdentity,
    });
    if (decision === 'deny') {
      return 'disabled';
    }

    // The legacy coreTools allowlist keeps its hard-disable semantic.
    if (this.isToolDisabledByCoreToolsAllowList(canonicalName)) {
      return 'disabled';
    }

    if (
      this.eagerToolAllowList &&
      !this.isExemptFromEagerAllowList(canonicalName) &&
      !this.eagerToolAllowList.some((eagerName) =>
        toolMatchesRuleToolName(eagerName, canonicalName),
      )
    ) {
      return 'deferred';
    }

    // Review can enable workflow mid-session. Defer its Code Mode description
    // to keep the cached declaration stable unless an eager list was supplied.
    if (
      canonicalName === ToolNames.WORKFLOW &&
      this.config.getToolMode?.() === ToolMode.CodeModeOnly &&
      this.eagerToolAllowList === null
    ) {
      return 'deferred';
    }

    return 'registered';
  }

  /**
   * Whether the `settings.tools.eager` allowlist is active for this session.
   * See the `eagerToolAllowList` field for the activation contract
   * (snapshot at `initialize()`, restart-scoped).
   */
  isEagerToolAllowListActive(): boolean {
    return this.eagerToolAllowList !== null;
  }

  /**
   * Find the first deny rule that matches the given context.
   * Returns the raw rule string if found, or undefined if no deny rule matches.
   *
   * Useful for providing user-visible feedback about which rule caused a denial.
   */
  findMatchingDenyRule(ctx: ShellRuleContext): string | undefined {
    ctx = this.normalizePermissionContext(ctx);
    const {
      toolName,
      toolAliases,
      mcpIdentity,
      command,
      cwd,
      filePath,
      domain,
      specifier,
      toolParams,
    } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const denyRules = [...this.sessionRules.deny, ...this.persistentRules.deny];
    const isShellTool = SHELL_TOOL_NAMES.has(toolName) && command !== undefined;
    const cwdForOps = pathCtx?.cwd ?? process.cwd();
    const cwdForPartition =
      pathCtx?.cwd ?? cwd ?? this.config.getCwd?.() ?? process.cwd();
    const heredocEntry = isShellTool
      ? this.getHeredocPartitionEntry(
          command,
          toolName,
          cwdForPartition,
          cwdForOps,
        )
      : undefined;
    const partition = heredocEntry?.partition ?? null;

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Mirrors evaluate(): a shell command can be denied by a Read/Edit/Write/
    // WebFetch rule matching an operation extracted from the command, even
    // though the deny rule's toolName (e.g. `read_file`) never matches the
    // shell tool name. Without this pass the citation silently drops.
    if (!ctx.cwdUnknown && isShellTool && this.hasVirtualOpRules('deny')) {
      const ops =
        partition && heredocEntry
          ? this.getOuterVirtualOps(heredocEntry, cwdForOps)
          : extractShellOperationsAcrossCommand(command, cwdForOps);
      for (const op of ops) {
        const opMatchArgs = [
          op.virtualTool,
          undefined,
          op.filePath,
          op.domain,
          pathCtx,
          undefined,
        ] as const;
        for (const rule of denyRules) {
          if (
            matchesRule(rule, ...opMatchArgs, undefined, undefined, 'canonical')
          ) {
            return rule.raw;
          }
        }
      }
    }

    // ── Partitioned data-sink heredoc pass ───────────────────────────────
    if (partition && heredocEntry) {
      for (const outerCmd of partition.outerCommands) {
        const rule = this.findMatchingDenyRule({ ...ctx, command: outerCmd });
        if (rule) return rule;
      }
      if (this.hasDirectRestrictiveRulesForTool(toolName, 'deny')) {
        for (const seg of this.getBodySegments(heredocEntry)) {
          const matches = this.createRuleMatcher(
            { ...ctx, command: seg },
            pathCtx,
          );
          for (const rule of denyRules) {
            if (matches(rule, true)) return rule.raw;
          }
        }
      }
      if (this.hasVirtualOpRules('deny')) {
        for (const op of this.getBodyVirtualOps(heredocEntry, cwdForOps)) {
          const matches = this.createRuleMatcher(
            {
              toolName: op.virtualTool,
              cwd: pathCtx?.cwd,
              filePath: op.filePath,
              domain: op.domain,
            },
            pathCtx,
          );
          for (const rule of denyRules) {
            if (matches(rule, true)) return rule.raw;
          }
        }
      }
    } else if (isShellTool) {
      // ── Compound-command pass ──────────────────────────────────────────
      // Mirrors evaluate(): each segment is evaluated independently, so a deny
      // rule matching any segment is the deciding rule. Recurse per segment so
      // nested compounds and per-segment virtual ops are covered.
      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        for (const subCtx of compoundContexts(ctx, subCommands)) {
          const rule = this.findMatchingDenyRule(subCtx);
          if (rule) {
            return rule;
          }
        }
      }
    }

    // ── Single-context match ─────────────────────────────────────────────
    const matchArgs = [
      toolName,
      command,
      filePath,
      domain,
      ctx.cwdUnknown ? undefined : pathCtx,
      specifier,
      toolParams,
      toolAliases,
    ] as const;

    for (const rule of denyRules) {
      if (matchesRule(rule, ...matchArgs, 'canonical', mcpIdentity, true)) {
        return rule.raw;
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Shell command helper
  // ---------------------------------------------------------------------------

  /**
   * Determine the permission decision for a specific shell command string.
   *
   * This hardcodes `toolName: 'run_shell_command'`, so the Bash comment fast
   * path in `splitCommandForRules` applies to whatever string a caller passes,
   * not only to text the shell will literally execute. Three production
   * callers pass something other than the original command:
   * `checkCommandPermissions` (utils/shell-utils.ts) and
   * `ShellTool.getConfirmationDetails` (tools/shell.ts) pass
   * `splitCommands()` fragments, while
   * `packages/cli/src/services/prompt-processors/shellProcessor.ts` passes a
   * whole un-split `!{...}` injection.
   *
   * The one-physical-line guard in `splitCommandForRules` is load-bearing, not
   * unreachable, and must stay: `splitCommands` splits `\n`/`\r\n` only outside
   * quotes, backticks and substitutions, so a fragment can still contain one —
   * `splitCommands("git status # don't\nrm -rf /tmp/x")` returns a single
   * fragment. `checkCommandPermissions` additionally normalizes with
   * `trim().replace(/\s+/g, ' ')`, which folds a lone `\r`, `\v`, `\f`, NBSP or
   * U+2028 into a space — so on that path the `\r` disjunct is not what keeps
   * the result sound; its pre-split and `detectCommandSubstitution`'s hard
   * denial are (see #12089). A future caller that passes a reconstruction
   * which was NOT split that way — the `monitor` failure mode documented on
   * `splitCommandForRules` — would inherit the comment fast path with no
   * guard. Gate such a caller on the invocation instead of routing another
   * reconstruction through here.
   *
   * @param command - The shell command to evaluate.
   * @returns The PermissionDecision for this command.
   */
  async isCommandAllowed(
    command: string,
    cwd?: string,
    shellReadCommand?: string,
  ): Promise<PermissionDecision> {
    return this.evaluate({
      toolName: 'run_shell_command',
      command,
      cwd,
      shellReadCommand,
    });
  }

  /**
   * Returns true when `command` is partitioned as a pure quoted-delimiter
   * Bash data-sink heredoc (`cat`/`tee`). Reuses the bounded partition cache.
   */
  isPartitionedDataSinkHeredoc(command: string, cwd?: string): boolean {
    return this.partitionedDataSinkHeaders(command, cwd).length > 0;
  }

  partitionedDataSinkHeaders(command: string, cwd?: string): string[] {
    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;
    const cwdForOps = pathCtx?.cwd ?? process.cwd();
    const cwdForPartition =
      pathCtx?.cwd ?? cwd ?? this.config.getCwd?.() ?? process.cwd();
    return (
      this.getHeredocPartitionEntry(
        command,
        'run_shell_command',
        cwdForPartition,
        cwdForOps,
      ).partition?.outerCommands.filter(
        (segment) => dataSinkCommand(segment) !== segment,
      ) ?? []
    );
  }

  // ---------------------------------------------------------------------------
  // Relevance check
  // ---------------------------------------------------------------------------

  /**
   * Check whether any rule (allow, ask, or deny) in the current rule set
   * matches the given invocation context.
   *
   * This allows the scheduler to skip the full `evaluate()` call when no
   * rules are relevant, preserving the tool's `getDefaultPermission()` result
   * as-is.
   *
   * "Relevant" means at least one rule's toolName matches AND, if the rule
   * has a specifier, it also matches the context's command/filePath/domain.
   *
   * Examples for Shell executing `git clone xxx`:
   *   - "Bash"               → matches (tool-level rule, no specifier)
   *   - "Bash(git *)"        → matches (git sub-command wildcard)
   *   - "Bash(git clone *)"  → matches (exact sub-command wildcard)
   *   - "Bash(git add *)"    → no match (different sub-command)
   *   - "Edit"               → no match (different tool)
   *
   * @param ctx - Permission check context.
   * @returns true if at least one rule matches.
   */
  hasRelevantRules(ctx: ShellRuleContext): boolean {
    ctx = this.normalizePermissionContext(ctx);
    const { toolName, mcpIdentity, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const allowRules = [
      ...this.activeSessionAllowRules(),
      ...this.persistentRules.allow,
    ];
    const restrictiveRules = [
      ...this.sessionRules.ask,
      ...this.persistentRules.ask,
      ...this.sessionRules.deny,
      ...this.persistentRules.deny,
    ];

    const isShellTool = SHELL_TOOL_NAMES.has(toolName) && command !== undefined;
    const cwdForOps = pathCtx?.cwd ?? process.cwd();
    const cwdForPartition =
      pathCtx?.cwd ?? cwd ?? this.config.getCwd?.() ?? process.cwd();
    const heredocEntry = isShellTool
      ? this.getHeredocPartitionEntry(
          command,
          toolName,
          cwdForPartition,
          cwdForOps,
        )
      : undefined;
    const partition = heredocEntry?.partition ?? null;

    // Every partitioned data-sink heredoc either matches a tool-wide allow rule
    // or is floored at `ask` by `evaluate()`, so `evaluate()` is always
    // authoritative over L3's default (in particular, preventing L3's AST
    // read-only check from approving file writes nested under a heredoc node).
    if (partition && heredocEntry) {
      return true;
    }

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // Run before the splitCompound recursion so cd tracking and recursive
    // wrapper unwrapping see the FULL original command. Required so
    // rules like `Write(.qwen/settings.json)` are recognised as relevant
    // for `cd .qwen && bash -lc 'echo > settings.json'`.
    if (!ctx.cwdUnknown && isShellTool && this.hasVirtualOpRules()) {
      const ops = extractShellOperationsAcrossCommand(command, cwdForOps);
      if (
        ops.some((op) => {
          if (
            op.cwdUnknown &&
            op.pathMayDependOnCwd &&
            this.hasDenyOrAskRuleForTool(op.virtualTool)
          ) {
            return true;
          }

          const matches = this.createRuleMatcher(
            {
              toolName: op.virtualTool,
              filePath: op.filePath,
              domain: op.domain,
            },
            pathCtx,
          );
          return (
            restrictiveRules.some((rule) => matches(rule, true)) ||
            allowRules.some((rule) => matches(rule))
          );
        })
      ) {
        return true;
      }
    }

    if (isShellTool) {
      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        return compoundContexts(ctx, subCommands).some((subCtx) =>
          this.hasRelevantRules(subCtx),
        );
      }
    }

    const matches = this.createRuleMatcher(ctx, pathCtx);
    return (
      this.hasUncertainShellRedirect(ctx) ||
      this.hasUnmodeledRestrictedFileEffects(ctx) ||
      restrictiveRules.some((rule) => matches(rule, true)) ||
      allowRules.some(
        (rule) =>
          // A syntactically vetoed shell allow still requires evaluation.
          // Otherwise callers skip this manager and inherit their L3 allow.
          // Restrictive matching is used for relevance only, never approval.
          matches(rule, SHELL_TOOL_NAMES.has(toolName)) &&
          !this.isMcpAllowAmbiguous(rule.toolName, mcpIdentity),
      )
    );
  }

  /**
   * Returns true for an explicit `ask` or an unresolved redirect restriction.
   *
   * This is intentionally narrower than `evaluate(ctx) === 'ask'`. Shell
   * commands can resolve to `ask` simply because they are non-read-only and no
   * explicit allow/deny rule matched. That fallback should still allow users to
   * create new allow rules, so callers must only hide "Always allow" when a
   * restrictive rule prevents persistent approval.
   */
  hasMatchingAskRule(ctx: ShellRuleContext): boolean {
    ctx = this.normalizePermissionContext(ctx);
    const { toolName, command, cwd } = ctx;

    const pathCtx: PathMatchContext | undefined =
      this.config.getProjectRoot && this.config.getCwd
        ? {
            projectRoot: this.config.getProjectRoot(),
            cwd: cwd ?? this.config.getCwd(),
          }
        : undefined;

    const askRules = [...this.sessionRules.ask, ...this.persistentRules.ask];
    const isShellTool = SHELL_TOOL_NAMES.has(toolName) && command !== undefined;
    const cwdForOps = pathCtx?.cwd ?? process.cwd();
    const cwdForPartition =
      pathCtx?.cwd ?? cwd ?? this.config.getCwd?.() ?? process.cwd();
    const heredocEntry = isShellTool
      ? this.getHeredocPartitionEntry(
          command,
          toolName,
          cwdForPartition,
          cwdForOps,
        )
      : undefined;
    const partition = heredocEntry?.partition ?? null;

    // ── Cross-command virtual-op pass (shell tools only) ─────────────────
    // See `hasRelevantRules` for the rationale; same cd-tracking and
    // wrapper-unwrapping requirement applies to ask rules.
    if (
      !ctx.cwdUnknown &&
      isShellTool &&
      this.hasVirtualOpRules('restrictive')
    ) {
      const ops =
        partition && heredocEntry
          ? this.getOuterVirtualOps(heredocEntry, cwdForOps)
          : extractShellOperationsAcrossCommand(command, cwdForOps);
      if (
        ops.some((op) => {
          if (
            op.cwdUnknown &&
            op.pathMayDependOnCwd &&
            this.hasDenyOrAskRuleForTool(op.virtualTool)
          ) {
            return true;
          }

          const matches = this.createRuleMatcher(
            {
              toolName: op.virtualTool,
              filePath: op.filePath,
              domain: op.domain,
            },
            pathCtx,
          );
          return askRules.some((rule) => matches(rule, true));
        })
      ) {
        return true;
      }
    }

    if (partition && heredocEntry) {
      if (
        partition.outerCommands.some((outerCmd) =>
          this.hasMatchingAskRule({
            ...ctx,
            command: dataSinkCommand(outerCmd),
          }),
        )
      ) {
        return true;
      }
      if (this.hasDirectRestrictiveRulesForTool(toolName, 'ask')) {
        for (const seg of this.getBodySegments(heredocEntry)) {
          const matches = this.createRuleMatcher(
            { ...ctx, command: seg },
            pathCtx,
          );
          if (askRules.some((rule) => matches(rule, true))) {
            return true;
          }
        }
      }
      if (this.hasVirtualOpRules('ask')) {
        for (const op of this.getBodyVirtualOps(heredocEntry, cwdForOps)) {
          if (
            op.cwdUnknown &&
            op.pathMayDependOnCwd &&
            this.hasAskRuleForTool(op.virtualTool)
          ) {
            return true;
          }
          const matches = this.createRuleMatcher(
            {
              toolName: op.virtualTool,
              cwd: pathCtx?.cwd,
              filePath: op.filePath,
              domain: op.domain,
            },
            pathCtx,
          );
          if (askRules.some((rule) => matches(rule, true))) {
            return true;
          }
        }
      }
      // Mirror evaluate()'s two non-ask-rule `ask` sources so the confirmation
      // dialog hides "Always allow" when no command-scoped grant could ever
      // lift the prompt:
      // (1) body split truncation fail-safe under any restrictive (deny/ask) rule;
      // (2) the prefix-allow floor when a scoped allow matched an outer segment
      //     without a tool-wide allow rule.
      if (
        this.hasDirectRestrictiveRulesForTool(toolName, 'restrictive') ||
        this.hasVirtualOpRules('restrictive')
      ) {
        this.getBodySegments(heredocEntry);
        if (heredocEntry.bodySplitTruncated) {
          return true;
        }
      }
      if (
        !this.hasMatchingToolWideAllowRule(toolName, ctx.mcpIdentity) &&
        partition.outerCommands.some(
          (outerCmd) =>
            this.evaluateSingle({
              ...ctx,
              command: dataSinkCommand(outerCmd),
            }) === 'allow',
        )
      ) {
        return true;
      }
      return false;
    }

    if (isShellTool) {
      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        return compoundContexts(ctx, subCommands).some((subCtx) =>
          this.hasMatchingAskRule(subCtx),
        );
      }
    }

    const matches = this.createRuleMatcher(ctx, pathCtx);
    return (
      this.hasUncertainShellRedirect(ctx) ||
      this.hasUnmodeledRestrictedFileEffects(ctx) ||
      askRules.some((rule) => matches(rule, true))
    );
  }

  /**
   * Returns true when the invocation is matched by an explicit `allow` rule
   * (rather than falling through to a tool's default read-only permission).
   * In an allowed compound command, an unmatched segment must be read-only.
   *
   * Partitioned data-sink heredocs conservatively require a tool-wide allow
   * rule (`hasMatchingToolWideAllowRule`), matching `evaluate()`'s prefix-allow
   * floor so partial outer-segment allow rules do not skip AUTO review.
   */
  async hasMatchingAllowRule(ctx: PermissionCheckContext): Promise<boolean> {
    ctx = this.normalizePermissionContext(ctx);
    const { toolName, command, cwd } = ctx;
    const isShellTool = SHELL_TOOL_NAMES.has(toolName) && command !== undefined;

    if (isShellTool) {
      const pathCtx: PathMatchContext | undefined =
        this.config.getProjectRoot && this.config.getCwd
          ? {
              projectRoot: this.config.getProjectRoot(),
              cwd: cwd ?? this.config.getCwd(),
            }
          : undefined;
      const cwdForOps = pathCtx?.cwd ?? process.cwd();
      const cwdForPartition =
        pathCtx?.cwd ?? cwd ?? this.config.getCwd?.() ?? process.cwd();
      const heredocEntry = this.getHeredocPartitionEntry(
        command,
        toolName,
        cwdForPartition,
        cwdForOps,
      );
      if (heredocEntry.partition) {
        return this.hasMatchingToolWideAllowRule(toolName, ctx.mcpIdentity);
      }

      const subCommands = splitCommandForRules(command, toolName);
      if (subCommands.length > 1) {
        const decisions = subCommands.map((subCmd) =>
          this.evaluateSingle({ ...ctx, command: subCmd }),
        );
        if (!decisions.includes('allow')) return false;
        for (const [index, decision] of decisions.entries()) {
          if (decision === 'allow') continue;
          if (
            decision !== 'default' ||
            (await classifyShellCommandSafetyInDirectory(
              subCommands[index]!,
              cwdForPartition,
            )) !== 'read-only'
          ) {
            return false;
          }
        }
        return true;
      }
    }

    return this.evaluateSingle(ctx) === 'allow';
  }

  /** Includes parameter-scoped rules even before invocation arguments are known. */
  hasAskRuleForTool(toolName: string): boolean {
    return [...this.sessionRules.ask, ...this.persistentRules.ask].some(
      (rule) =>
        !rule.invalid && toolMatchesRuleToolName(rule.toolName, toolName),
    );
  }

  // ---------------------------------------------------------------------------
  // Session rule management
  // ---------------------------------------------------------------------------

  /**
   * The session allow rules in force right now: every rule the user granted,
   * plus the repository-granted (`trustGated`) ones only while the folder is
   * trusted. Trust is re-read on every call — `Config.isExplicitlyTrustedFolder()` is
   * live under an IDE connection — so a revocation mid-session suspends a
   * project skill's grants at the next decision, and a later grant of trust
   * restores them, the second side of the gate `applySideEffects` enforces
   * on the way in.
   */
  private activeSessionAllowRules(): PermissionRule[] {
    const trusted = this.config.isExplicitlyTrustedFolder?.() ?? false;
    return trusted
      ? this.sessionRules.allow
      : this.sessionRules.allow.filter((rule) => !rule.trustGated);
  }

  /**
   * Add a session-level allow rule (in-memory, cleared when the session ends).
   * Used when the user clicks "Always allow for this session".
   *
   * Purely an auto-approval grant: allow rules never affect registration, so
   * this can neither reveal nor hide a tool (#10075).
   *
   * @param raw - The raw rule string, e.g. "Bash(git status)".
   * @param options - `trustGated`: the grant came from repository-controlled
   *   configuration (a project skill's `allowedTools`) and applies only
   *   while the folder is trusted — see `PermissionRule.trustGated`.
   */
  addSessionAllowRule(raw: string, options?: { trustGated?: boolean }): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (options?.trustGated) rule.trustGated = true;
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed allow rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'allow');
        return;
      }
      // AUTO mode invariant: while dangerous allow rules are stripped,
      // any newly added allow rule that is itself dangerous must be
      // stashed alongside the strip rather than made active. Without
      // this, a user clicking "Always allow" on a fallback prompt for
      // a Bash invocation could persist `Bash` or `Bash(python *)` and
      // every subsequent AUTO call would bypass the classifier. See
      // dangerousRules.ts for the classifier-bypass criteria.
      if (this.strippedAllowRules && isDangerousAllowRule(rule)) {
        // Deduplicate on raw string — matches the persistent-stash branch
        // in addPersistentRule. A repeated "Always allow" choice for the
        // same rule must not pile copies into the session stash.
        const exists = this.strippedAllowRules.session.some(
          (r) => r.raw === rule.raw,
        );
        if (!exists) {
          this.strippedAllowRules.session.push(rule);
        }
        debugLogger.info(
          `Stashed newly added dangerous allow rule while in AUTO mode: ${rule.raw}`,
        );
        return;
      }
      // Deduplicate on raw string — mirrors addPersistentRule and the
      // dangerous-stash branch above. Reload cycles (e.g. /unskill +
      // re-invoke) re-run applySkillAllowedTools; without this guard the
      // skill's allowedTools list would accumulate on every cycle.
      // The kept entry's trust gating takes the WIDER of the two grants: a
      // user grant of the same raw outranks a repo grant, so an ungated
      // arrival clears the flag on the kept entry — otherwise the user's
      // grant would inherit the repo grant's suspension when folder trust
      // is revoked. A gated re-arrival (a skill reload) stays an
      // idempotent skip and never re-gates a rule the user holds.
      const existing = this.sessionRules.allow.find((r) => r.raw === rule.raw);
      if (existing) {
        if (!options?.trustGated) existing.trustGated = false;
        return;
      }
      this.sessionRules.allow.push(rule);
    }
  }

  /**
   * Add a session-level deny rule (in-memory, cleared when the session ends).
   */
  addSessionDenyRule(raw: string): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed deny rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'deny');
        return;
      }
      this.sessionRules.deny.push(rule);
    }
  }

  /**
   * Add a session-level ask rule (in-memory, cleared when the session ends).
   */
  addSessionAskRule(raw: string): void {
    if (raw && raw.trim()) {
      const rule = parseRule(raw);
      if (rule.invalid) {
        debugLogger.warn(
          `Ignoring malformed ask rule (unbalanced parentheses): ${rule.raw}`,
        );
        warnDroppedPermissionRule(rule.raw, 'ask');
        return;
      }
      this.sessionRules.ask.push(rule);
    }
  }

  // ---------------------------------------------------------------------------
  // Persistent rule management
  // ---------------------------------------------------------------------------

  /**
   * Add a single persistent rule to the specified type.
   * This modifies the in-memory rule set; the caller is responsible for
   * persisting the change to disk (e.g. by writing to settings.json).
   *
   * @param raw - The raw rule string, e.g. "Bash(git *)"
   * @param type - 'allow' | 'ask' | 'deny'
   * @returns The parsed rule that was added.
   */
  addPersistentRule(raw: string, type: RuleType): PermissionRule {
    const rule = parseRule(raw);
    if (rule.invalid) {
      debugLogger.warn(
        `Ignoring malformed ${type} rule (unbalanced parentheses): ${rule.raw}`,
      );
      warnDroppedPermissionRule(rule.raw, type);
      return rule;
    }
    // AUTO mode invariant: see addSessionAllowRule above. A dangerous
    // allow rule persisted while in AUTO must not become active until
    // the user exits AUTO — otherwise an "Always allow" choice on a
    // fallback prompt would bypass the classifier from that point on.
    // The settings.json write is still performed by the caller (this
    // method only manages the in-memory ruleset), so the rule reaches
    // disk and will activate normally on the next non-AUTO start.
    if (
      type === 'allow' &&
      this.strippedAllowRules &&
      isDangerousAllowRule(rule)
    ) {
      const exists = this.strippedAllowRules.persistent.some(
        (r) => r.raw === rule.raw,
      );
      if (!exists) {
        this.strippedAllowRules.persistent.push(rule);
      }
      debugLogger.info(
        `Stashed newly added dangerous persistent allow rule while in AUTO mode: ${rule.raw}`,
      );
      return rule;
    }
    // Deduplicate: skip if a rule with the same raw string already exists
    const exists = this.persistentRules[type].some((r) => r.raw === rule.raw);
    if (!exists) {
      this.persistentRules[type].push(rule);
    }
    return rule;
  }

  /**
   * Remove a persistent rule matching the given raw string from the
   * specified type.  Removes the first match only.
   *
   * @returns true if a rule was removed, false if no matching rule was found.
   */
  removePersistentRule(raw: string, type: RuleType): boolean {
    const rules = this.persistentRules[type];
    const idx = rules.findIndex((r) => r.raw === raw);
    if (idx !== -1) {
      rules.splice(idx, 1);
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Default mode
  // ---------------------------------------------------------------------------

  /**
   * Return the current default approval mode from config.
   * This is used by the UI layer when `evaluate()` returns 'default' to
   * determine the actual behavior (ask vs allow).
   */
  getDefaultMode(): string {
    return this.config.getApprovalMode?.() ?? 'default';
  }

  /**
   * Update the persistent deny rules (called after migrating settings).
   * Replaces the persistent deny rule set entirely.
   */
  updatePersistentRules(ruleSet: Partial<PermissionRuleSet>): void {
    if (ruleSet.allow !== undefined) {
      this.persistentRules.allow = ruleSet.allow;
    }
    if (ruleSet.ask !== undefined) {
      this.persistentRules.ask = ruleSet.ask;
    }
    if (ruleSet.deny !== undefined) {
      this.persistentRules.deny = ruleSet.deny;
    }
  }

  // ---------------------------------------------------------------------------
  // Listing rules (for /permissions UI)
  // ---------------------------------------------------------------------------

  /**
   * Return all active rules with their types and scopes, suitable for
   * display in the /permissions dialog.
   */
  listRules(): RuleWithSource[] {
    const result: RuleWithSource[] = [];

    const addRules = (
      rules: PermissionRule[],
      type: RuleType,
      scope: RuleScope,
    ) => {
      for (const rule of rules) {
        if (!rule.invalid) {
          result.push({ rule, type, scope });
        }
      }
    };

    addRules(this.sessionRules.deny, 'deny', 'session');
    addRules(this.persistentRules.deny, 'deny', 'user');
    addRules(this.sessionRules.ask, 'ask', 'session');
    addRules(this.persistentRules.ask, 'ask', 'user');
    addRules(this.activeSessionAllowRules(), 'allow', 'session');
    addRules(this.persistentRules.allow, 'allow', 'user');

    return result;
  }

  /**
   * Return a summary of active allow rules (raw strings), including
   * both session and persistent rules.  Used for telemetry.
   */
  getAllowRawStrings(): string[] {
    return [
      ...this.sessionRules.allow.map((r) => r.raw),
      ...this.persistentRules.allow.map((r) => r.raw),
    ];
  }

  // ---------------------------------------------------------------------------
  // AUTO mode dangerous-rule stash
  // ---------------------------------------------------------------------------

  /**
   * Remove any allow rules whose breadth would defeat the AUTO classifier
   * (see {@link findDangerousAllowRules}) and stash them for restore.
   * Idempotent per owner; the root uses this manager as its owner token.
   * Child owners keep rules stripped after the root leaves AUTO. Deny rules are
   * never stripped; users intend deny rules as hard blocks regardless of
   * mode.
   */
  stripDangerousRulesForAutoMode(owner: object = this): {
    persistent: PermissionRule[];
    session: PermissionRule[];
  } {
    this.autoRuleOwners.add(owner);
    if (this.strippedAllowRules) {
      return this.strippedAllowRules;
    }

    const persistentDangerous = findDangerousAllowRules(
      this.persistentRules.allow,
    );
    const sessionDangerous = findDangerousAllowRules(this.sessionRules.allow);

    if (persistentDangerous.length === 0 && sessionDangerous.length === 0) {
      this.strippedAllowRules = { persistent: [], session: [] };
      return this.strippedAllowRules;
    }

    const persistentDangerousSet = new Set(persistentDangerous);
    const sessionDangerousSet = new Set(sessionDangerous);

    this.persistentRules.allow = this.persistentRules.allow.filter(
      (r) => !persistentDangerousSet.has(r),
    );
    this.sessionRules.allow = this.sessionRules.allow.filter(
      (r) => !sessionDangerousSet.has(r),
    );

    this.strippedAllowRules = {
      persistent: persistentDangerous,
      session: sessionDangerous,
    };
    return this.strippedAllowRules;
  }

  /**
   * Reverse of {@link stripDangerousRulesForAutoMode}: re-attach previously
   * stripped allow rules to their original scope once the last owner releases.
   * Releasing the same owner twice is harmless.
   */
  restoreDangerousRules(owner: object = this): void {
    this.autoRuleOwners.delete(owner);
    if (this.autoRuleOwners.size > 0) return;
    if (!this.strippedAllowRules) return;
    if (this.strippedAllowRules.persistent.length > 0) {
      this.persistentRules.allow = [
        ...this.persistentRules.allow,
        ...this.strippedAllowRules.persistent,
      ];
    }
    if (this.strippedAllowRules.session.length > 0) {
      this.sessionRules.allow = [
        ...this.sessionRules.allow,
        ...this.strippedAllowRules.session,
      ];
    }
    this.strippedAllowRules = undefined;
  }

  /**
   * Drop every session allow rule, including any stashed by AUTO mode.
   * Called when the process swaps sessions: `PermissionManager` outlives the
   * swap, so a skill's `allowedTools` granted for one session would otherwise
   * keep auto-approving in the next.
   */
  clearSessionAllowRules(): void {
    this.sessionRules.allow = [];
    if (this.strippedAllowRules) {
      this.strippedAllowRules.session = [];
    }
  }

  /**
   * Return a snapshot of currently-stashed dangerous allow rules.
   * Used by the UI to surface a "the following rules are disabled in AUTO
   * mode" notice. Returns `undefined` when no AUTO owner holds the stash.
   */
  getStrippedDangerousRules():
    | {
        persistent: readonly PermissionRule[];
        session: readonly PermissionRule[];
      }
    | undefined {
    return this.strippedAllowRules;
  }
}
