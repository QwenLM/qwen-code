/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ToolSearch — discovery tool for reviewing deferred tool schemas on demand.
 *
 * Only a curated set of core tools are included in the initial
 * function-declaration list sent to the model; tools marked `shouldDefer=true`
 * (MCP tools, low-frequency built-ins) are hidden to keep the system prompt
 * small. The model uses this tool to look up those hidden tools by keyword or
 * exact name, which returns their full schemas for use with the ToolCall
 * bridge without changing the active function-declaration list.
 *
 * Two query modes:
 *   - `select:Name1,Name2` — exact lookup by tool name
 *   - free-text keywords — fuzzy match with scoring across name, description,
 *     and optional `searchHint`. MCP tools get a slight score boost since
 *     they are always deferred and thus always benefit from surfacing.
 */

import type {
  AnyDeclarativeTool,
  ToolInvocation,
  ToolResult,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import {
  canonicalToolName,
  resolveRegisteredToolName,
  ToolNames,
  ToolDisplayNames,
} from './tool-names.js';
import type { Config } from '../config/config.js';
import type { ToolRegistry } from './tool-registry.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { escapeJsonTagCharacters } from '../utils/formatters.js';
import { extractSelectBody, stripMatchingQuotes } from './select-query.js';
import {
  getExcludedToolUnavailableMessage,
  getLeaderOnlyToolUnavailableMessage,
  getSubagentPlanToolUnavailableMessage,
  isLeaderOnlyToolUnavailableInSubagent,
  isPlanLifecycleToolUnavailableInSubagent,
  isSubagentLikeExecutionContext,
  isToolExcludedForCurrentContext,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import { isMediaPolicyToolHiddenFromModel } from '../omni/policy/model-access.js';
import { describeTurnedOffTools } from './turned-off-tools.js';
const debugLogger = createDebugLogger('TOOL_SEARCH');

export interface ToolSearchParams {
  query: string;
  max_results?: number;
}

const DEFAULT_MAX_RESULTS = 5;
const HARD_MAX_RESULTS = 20;

// Scoring weights mirror the Claude Code spec: MCP tools are weighted slightly
// higher because they are always deferred and discovery is the only way the
// model can reach them.
const SCORE_NAME_EXACT_BUILTIN = 10;
const SCORE_NAME_SUBSTR_BUILTIN = 5;
const SCORE_HINT_BUILTIN = 4;
const SCORE_DESC_BUILTIN = 2;
const SCORE_NAME_EXACT_MCP = 12;
const SCORE_NAME_SUBSTR_MCP = 6;
const SCORE_ACTION_ALIAS_BUILTIN = 6;

const TOOL_SEARCH_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'are',
  'at',
  'be',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'how',
  'i',
  'in',
  'is',
  'it',
  'me',
  'my',
  'of',
  'on',
  'or',
  'please',
  'should',
  'that',
  'the',
  'these',
  'this',
  'those',
  'to',
  'was',
  'were',
  'what',
  'which',
  'with',
  'would',
  'you',
]);

// The group makes split() keep the runs.
const CJK_RUN =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]+)/u;
// A limit, because each part is looked up in every tool. Memory recall has the same.
const MAX_CJK_PARTS = 64;

const ACTION_TERM_ALIASES = new Map<string, string[]>([
  ['cancel', ['cancel', 'delete', 'remove', 'stop', 'clear']],
  ['clear', ['clear', 'delete', 'remove', 'cancel', 'stop']],
  ['delete', ['delete', 'remove', 'cancel', 'stop', 'clear']],
  ['remove', ['remove', 'delete', 'cancel', 'stop', 'clear']],
  ['stop', ['stop', 'cancel', 'delete', 'remove', 'clear']],
]);

interface ScoredTool {
  tool: AnyDeclarativeTool;
  score: number;
}

export function hasDeferredToolBridge(
  toolNames: Iterable<string | undefined>,
): boolean {
  let hasSearch = false;
  let hasCall = false;
  for (const name of toolNames) {
    if (name === ToolNames.TOOL_SEARCH) hasSearch = true;
    if (name === ToolNames.TOOL_CALL) hasCall = true;
    if (hasSearch && hasCall) return true;
  }
  return false;
}

export function isDeferredToolBridgeAvailable(registry: ToolRegistry): boolean {
  return hasDeferredToolBridge(registry.getAllToolNames());
}

/**
 * Whether model-facing prose may offer the Direct-mode route (`tool_search`,
 * then `tool_call`): the bridge is registered and the session is not
 * CodeModeOnly, where discovery happens inside exec.
 */
export function isDirectToolBridgeAvailable(registry: ToolRegistry): boolean {
  return (
    !registry.isCodeModeOnly?.() && isDeferredToolBridgeAvailable(registry)
  );
}

const toolSearchDescription = `Review deferred tool declarations by exact name (select:A,B), keywords, or +required plus keywords (require the term in the name). max_results caps results. The <functions> block lists names, descriptions, and parameter schemas. After review, invoke hidden tools via tool_call with the exact name and schema-shaped arguments. Call declared tools directly. Search leaves the active tool list unchanged. A tool-set refresh may re-declare tools called directly in live history.`;

class ToolSearchInvocation extends BaseToolInvocation<
  ToolSearchParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ToolSearchParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return this.params.query;
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    const query = (this.params.query ?? '').trim();
    if (!query) {
      return {
        llmContent:
          'Error: query is empty. Use `select:ToolName` or free-text keywords.',
        returnDisplay: 'Empty query',
        error: { message: 'Empty query' },
      };
    }

    const maxResults = clamp(
      this.params.max_results ?? DEFAULT_MAX_RESULTS,
      1,
      HARD_MAX_RESULTS,
    );

    // Mode 1: exact lookup via `select:Name1,Name2`. Dedupe so the same tool
    // isn't returned multiple times when the model writes the same name twice.
    // Cap at maxResults — without a cap, `select:a,b,c,...` would return
    // an unbounded number of full schemas (token bloat). When truncation
    // happens, surface the dropped names in the result so the model knows
    // to re-issue another ToolSearch for them instead of silently
    // assuming they were reviewed.
    const selector = extractSelectBody(query);
    if (selector !== null) {
      const knownNames = this.config.getToolRegistry().getAllToolNames();
      const seen = new Set<string>();
      const names: string[] = [];
      const truncated: string[] = [];
      for (const raw of selector.split(',')) {
        // The deferred-tools startup reminder renders names as JSON string
        // literals ("cron_list"), so models often paste them back
        // verbatim with surrounding quotes. Strip a single layer of
        // matching `"…"` or `'…'` so `select:"foo"` and `select:foo`
        // resolve to the same tool. Without this the lookup would search
        // for a tool literally named `"foo"` (with quotes) and miss.
        const stripped = stripMatchingQuotes(raw.trim());
        if (!stripped) continue;
        // Key on the RESOLVED tool, not the raw lowercase spelling: two names
        // differing only by case can be two genuinely different tools, and
        // collapsing them would silently drop one from every report list. A
        // name that resolves to nothing keys on the requested spelling, so two
        // unresolvable spellings of one alias (`task`/`agent`) are both
        // reported instead of collapsing into one.
        const aliased = canonicalToolName(stripped);
        const resolved = resolveRegisteredToolName(aliased, knownNames);
        const key = Array.isArray(resolved)
          ? `ambiguous\u0000${resolved.join('\u0000')}`
          : (resolved ?? `unresolved\u0000${stripped.toLowerCase()}`);
        if (seen.has(key)) continue;
        seen.add(key);
        if (names.length >= maxResults) {
          truncated.push(stripped);
          continue;
        }
        names.push(stripped);
      }
      return this.returnSchemas(names, truncated);
    }

    // Mode 2: keyword search. Require-word prefix with "+" boosts mandatory
    // terms; any tool missing a required term is excluded before scoring.
    const terms = tokenize(query);
    const requiredTerms = terms
      .filter((t) => t.startsWith('+'))
      .map((t) => t.slice(1))
      .filter((t) => t.length > 0);
    const searchTerms = terms
      .map((t) => (t.startsWith('+') ? t.slice(1) : t))
      .filter((t) => t.length > 0);

    if (searchTerms.length === 0) {
      return {
        llmContent:
          'Error: no search terms extracted from query. Use `select:ToolName` or include keywords.',
        returnDisplay: 'No search terms',
        error: { message: 'No search terms' },
      };
    }

    if (!isDeferredToolBridgeAvailable(this.config.getToolRegistry())) {
      const message =
        'The deferred-tool bridge is unavailable in this session, so hidden tool schemas cannot be reviewed or invoked.';
      return {
        llmContent: `Error: ${message}`,
        returnDisplay: 'Deferred-tool bridge unavailable',
        error: { message },
      };
    }

    const candidates = this.collectCandidates();
    const scored: ScoredTool[] = [];
    for (const tool of candidates) {
      if (!candidateMatchesRequired(tool, requiredTerms)) continue;
      const score = scoreTool(tool, searchTerms);
      if (score > 0) scored.push({ tool, score });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.tool.name.localeCompare(b.tool.name);
    });

    const matches = scored.slice(0, maxResults).map((s) => s.tool.name);
    if (matches.length === 0) {
      const turnedOff = await this.config
        .getToolRegistry()
        .findTurnedOffTools?.(searchTerms);
      return {
        llmContent: `No tools found matching '${escapeJsonTagCharacters(query)}'. ${turnedOff ? describeTurnedOffTools(turnedOff) : 'Try broader keywords or use `select:ToolName`.'}`,
        returnDisplay: `No matches for '${query}'`,
      };
    }
    return this.returnSchemas(matches, [], searchTerms);
  }

  /**
   * Candidates for keyword search: only deferred tools that are currently
   * hidden. Eager core, preloaded, and explicitly visible tools
   * are in the model's tool-declaration list already, so surfacing them here
   * would be noise.
   *
   * `select:<name>` mode is unrestricted — the model may legitimately
   * want to re-inspect the schema of a visible tool — and handles its
   * own lookup via {@link returnSchemas}.
   */
  private collectCandidates(): AnyDeclarativeTool[] {
    const registry = this.config.getToolRegistry();
    // Mirror the invocation side (resolveDeferredToolCall): a subagent or
    // teammate must not even be SHOWN the schema of a tool the exclusion set
    // forbids it to invoke. Without this filter `select:`/keyword search
    // advertises the full schema of control-plane tools (team_delete,
    // workflow, send_message, ...) into exactly the context the set exists to
    // keep clean, and the follow-up tool_call is denied anyway — a wasted
    // round plus a schema leak (round-5 review, R5-1). The predicate is
    // context-gated: it returns false for the leader, whose re-inspection of
    // visible/hidden tools stays unrestricted.
    const maxSubagentDepth = this.config.getMaxSubagentDepth();
    return registry.getAllTools().filter(
      (t) =>
        registry.isDeferredAndHidden(t.name) &&
        registry.isToolDeclared(t.name) &&
        // Context-gated: the leader's discovery stays unrestricted (the
        // predicate itself is ungated so prepareTools can fail closed).
        !(
          isSubagentLikeExecutionContext() &&
          isToolExcludedForCurrentContext(t.name, maxSubagentDepth)
        ) &&
        // Media-policy tools without modelAccess.enabled must never be
        // surfaced to the model — not even via keyword discovery.
        !isMediaPolicyToolHiddenFromModel(this.config, t),
    );
  }

  private async returnSchemas(
    names: string[],
    truncated: string[] = [],
    searchTerms: readonly string[] = [],
  ): Promise<ToolResult> {
    if (names.length === 0) {
      return {
        llmContent: 'Error: no tool names provided.',
        returnDisplay: 'No tool names',
        error: { message: 'No tool names' },
      };
    }

    const registry = this.config.getToolRegistry();
    const reviewed: AnyDeclarativeTool[] = [];
    let missing: string[] = [];
    const blocked: string[] = [];
    const bridgeUnavailable: string[] = [];
    const bridgeAvailable = isDeferredToolBridgeAvailable(registry);

    // Resolve across all known names (instance names + factory names) with
    // the rule tool_call applies, so the schema reviewed here is the tool
    // that call invokes. Preserve the user-supplied casing in the error list
    // so the response matches what the model asked for.
    const knownNames = registry.getAllToolNames();
    const ambiguous: Array<{ requested: string; candidates: string[] }> = [];

    for (const requested of names) {
      // Canonicalize the legacy alias first, exactly as tool_call does, so the
      // two halves answer identically for `replace`/`task`/`search_file_content`:
      // without it `select:replace` reports "Not found" while `tool_call{replace}`
      // resolves and invokes `edit`, and the invocation then takes the
      // never-reviewed pass-through. `resolveBuiltinToolName` is deliberately not
      // used: it also maps display names, which tool_call does not, so discovery
      // would become broader than invocation instead of identical.
      const canonical = resolveRegisteredToolName(
        canonicalToolName(requested),
        knownNames,
      );
      if (Array.isArray(canonical)) {
        ambiguous.push({ requested, candidates: canonical });
        continue;
      }
      if (!canonical) {
        missing.push(requested);
        continue;
      }
      if (!registry.isToolDeclared(canonical)) {
        const tool = registry.getTool(canonical);
        if (tool && isMediaPolicyToolHiddenFromModel(this.config, tool)) {
          blocked.push(canonical);
        } else {
          missing.push(requested);
        }
        continue;
      }
      if (
        isPlanLifecycleToolUnavailableInSubagent(canonical) ||
        isLeaderOnlyToolUnavailableInSubagent(canonical) ||
        // Same mirror as collectCandidates: `select:` must not hand a
        // subagent/teammate the schema of an exclusion-set tool. Order
        // matters — plan-lifecycle/leader-only keep their specific messages.
        // Context-gated here (the predicate itself is ungated so
        // prepareTools can fail closed); the plan/leader-only checks above
        // gate internally.
        (isSubagentLikeExecutionContext() &&
          isToolExcludedForCurrentContext(
            canonical,
            this.config.getMaxSubagentDepth(),
          ))
      ) {
        blocked.push(canonical);
        continue;
      }
      // Treat ensureTool throws the same as a null return: log the factory
      // failure, report this entry as missing, and keep reviewing the rest of
      // the batch.
      let tool: AnyDeclarativeTool | undefined;
      try {
        tool = await registry.ensureTool(canonical);
      } catch (err) {
        // Surface to stderr in production: debugLogger.warn is a no-op
        // unless DEBUG is set, so without a stderr write, factory
        // failures (network, missing module, etc.) would be invisible
        // to operators running headless and the agent would just see
        // a "missing" entry with no diagnosis. Use process.stderr.write
        // directly; the package-level eslint config bans console.* in
        // core src and there's no shared logger that surfaces in prod.
        debugLogger.warn(`ensureTool failed for ${canonical}:`, err);
        process.stderr.write(
          `[ToolSearch] ensureTool failed for "${canonical}": ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
      }
      if (!tool) {
        missing.push(requested);
        continue;
      }
      // Hidden media-policy tools cannot be reviewed by exact-name lookup
      // either: modelAccess.enabled is the only switch that exposes them.
      if (isMediaPolicyToolHiddenFromModel(this.config, tool)) {
        blocked.push(canonical);
        continue;
      }
      // A visible tool remains safe to re-inspect and can be called directly.
      // Hidden deferred tools require both discovery and invocation halves of
      // the bridge; withholding their schemas keeps discovery consistent with
      // the reminder/preload/invocation gates when tool_call is disabled.
      if (registry.isDeferredAndHidden(tool.name) && !bridgeAvailable) {
        bridgeUnavailable.push(tool.name);
        continue;
      }
      reviewed.push(tool);
    }

    const turnedOff = await registry.findTurnedOffTools?.([
      ...missing,
      ...searchTerms,
    ]);
    if (turnedOff) {
      missing = missing.filter((name) => !turnedOff.matchedNames.has(name));
    }

    // Record every tool this returned, not only the currently hidden ones: a
    // tool revealed here can be hidden again later (session restore, preload
    // budget), and gating the record on the reveal state at review time made
    // tool_call's comparison depend on state the model neither controls nor
    // observes (#11321).
    for (const tool of reviewed) {
      registry.recordReviewedDeclaration(tool);
    }

    // Escape tag boundary characters in the JSON-stringified schema so any
    // `</function>`
    // (or `</functions>`) substring inside a tool's description / enum
    // / examples can't prematurely close the pseudo-XML wrapper. The
    // JSON unicode escapes decode back to their original characters when the
    // model interprets the JSON, but as raw text inside the wrapper they are
    // no longer tag delimiters.
    const schemaBlocks = reviewed.map((tool) => {
      const declaration = {
        ...tool.schema,
        ...(tool instanceof DiscoveredMCPTool
          ? { serverName: tool.serverName }
          : {}),
      };
      return `<function>${escapeJsonTagCharacters(JSON.stringify(declaration))}</function>`;
    });
    let llmContent = '';
    if (schemaBlocks.length > 0) {
      llmContent += `<functions>\n${schemaBlocks.join('\n')}\n</functions>`;
    }
    if (missing.length > 0) {
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}Not found: ${escapeJsonTagCharacters(missing.join(', '))}`;
    }
    if (turnedOff) {
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}${describeTurnedOffTools(turnedOff)}`;
    }
    if (ambiguous.length > 0) {
      const header = llmContent ? '\n\n' : '';
      // Mirror the twin refusal on the invocation half (tool-call.ts): quote
      // the rejected spelling so the response still echoes what the model
      // asked for, but keep the actionable slot holding names that actually
      // resolve. Presenting the rejected spelling AS "the exact name" invited a
      // byte-identical re-issue of the same select:, which loop detection
      // counts as a duplicate call and can end the turn as a loop.
      const entries = ambiguous.map(
        ({ requested, candidates }) =>
          `"${escapeJsonTagCharacters(requested)}" matches more than one registered tool by case. Re-run tool_search with one exact name, e.g. ${candidates
            .map((name) => `select:${name}`)
            .join(' or ')}.`,
      );
      llmContent += `${header}Ambiguous — ${entries.join('\n')}`;
    }
    let blockedErrorMessage: string | undefined;
    if (blocked.length > 0) {
      const blockedMessages = blocked.map((name) => {
        if (isLeaderOnlyToolUnavailableInSubagent(name)) {
          return getLeaderOnlyToolUnavailableMessage(name);
        }
        if (isPlanLifecycleToolUnavailableInSubagent(name)) {
          return getSubagentPlanToolUnavailableMessage(name);
        }
        const tool = registry.getTool(name);
        if (tool && isMediaPolicyToolHiddenFromModel(this.config, tool)) {
          return `Tool "${name}" is a media policy tool and is not available to the model.`;
        }
        return getExcludedToolUnavailableMessage(name);
      });
      blockedErrorMessage = blockedMessages.join('\n');
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}Unavailable: ${blockedErrorMessage}`;
    }
    let bridgeUnavailableErrorMessage: string | undefined;
    if (bridgeUnavailable.length > 0) {
      bridgeUnavailableErrorMessage = `The deferred-tool bridge is incomplete in this session; hidden schemas were not returned for: ${bridgeUnavailable.join(', ')}`;
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}Unavailable: ${bridgeUnavailableErrorMessage}`;
    }
    if (truncated.length > 0) {
      // Surface the dropped names so the model knows it must re-issue
      // another ToolSearch for them — without this, the model would
      // assume every requested name was reviewed and later receive an
      // "unknown tool" API error.
      const header = llmContent ? '\n\n' : '';
      llmContent += `${header}Truncated by max_results — request these in a follow-up call: ${escapeJsonTagCharacters(truncated.join(', '))}`;
    }

    const displayParts: string[] = [];
    if (reviewed.length > 0)
      displayParts.push(`Reviewed ${reviewed.length} tool(s)`);
    if (missing.length > 0) displayParts.push(`${missing.length} missing`);
    if (turnedOff)
      displayParts.push(`${turnedOff.requested.length} turned off`);
    if (ambiguous.length > 0)
      displayParts.push(`${ambiguous.length} ambiguous`);
    if (blocked.length > 0) displayParts.push(`${blocked.length} unavailable`);
    if (bridgeUnavailable.length > 0)
      displayParts.push(`${bridgeUnavailable.length} bridge unavailable`);
    if (truncated.length > 0)
      displayParts.push(`${truncated.length} truncated`);
    const returnDisplay = displayParts.join(', ') || 'No tools reviewed';

    const result: ToolResult = { llmContent, returnDisplay };
    if (reviewed.length === 0) {
      const errorMessage = [blockedErrorMessage, bridgeUnavailableErrorMessage]
        .filter((message): message is string => message !== undefined)
        .join('\n');
      if (errorMessage) result.error = { message: errorMessage };
    }
    return result;
  }
}

export class ToolSearchTool extends BaseDeclarativeTool<
  ToolSearchParams,
  ToolResult
> {
  static readonly Name = ToolNames.TOOL_SEARCH;

  override get maxOutputChars(): number {
    // The bridge requires complete schema blocks; max_results bounds their count.
    return Number.POSITIVE_INFINITY;
  }

  constructor(private readonly config: Config) {
    super(
      ToolSearchTool.Name,
      ToolDisplayNames.TOOL_SEARCH,
      toolSearchDescription,
      Kind.Other,
      {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description:
              'Query to find deferred tools. Use "select:<tool_name>" for direct selection, or keywords to search.',
            // Reject empty queries at validation time so the model
            // doesn't waste a tool call to discover the runtime error
            // (`Error: query is empty`). The runtime guard stays as a
            // safety net for whitespace-only inputs that pass minLength.
            minLength: 1,
          },
          max_results: {
            type: 'integer',
            description: 'Maximum number of results to return (default: 5)',
            minimum: 1,
            maximum: HARD_MAX_RESULTS,
            default: DEFAULT_MAX_RESULTS,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown
      false, // canUpdateOutput
      false, // shouldDefer — this tool itself must always be visible
      true, // alwaysLoad — core discovery tool, never hidden
      'tool search discover find schema',
    );
  }

  protected createInvocation(
    params: ToolSearchParams,
  ): ToolInvocation<ToolSearchParams, ToolResult> {
    return new ToolSearchInvocation(this.config, params);
  }
}

// ---------- pure helpers (exported for tests) ----------

export function tokenize(query: string): string[] {
  const terms = query
    .toLowerCase()
    .split(/\s+/g)
    .map(normalizeSearchTerm)
    .filter((t): t is string => t !== null);
  const parts = terms.flatMap(splitCjk);
  // A long query loses its middle, as in memory recall.
  parts.splice(MAX_CJK_PARTS / 2, parts.length - MAX_CJK_PARTS);
  return [...terms, ...parts];
}

/**
 * Chinese and Japanese put no spaces between words, and Korean glues particles
 * to them, so every pair of characters stands in for a word: `查询天气` adds
 * `查询`, `询天` and `天气`. The whole term stays for `+term` and exact matches.
 */
function splitCjk(term: string): string[] {
  const text = term.replace(/^\+/, '');
  if (!CJK_RUN.test(text)) return [];
  return text
    .split(CJK_RUN)
    .flatMap((part) => {
      if (!CJK_RUN.test(part)) {
        // Signs at the edges belong to the sentence, except in `c++` and `c#`.
        const word = part
          .replace(/^[^\p{L}\p{N}]+/u, '')
          .replace(/(?<=[\p{L}\p{N}]{2})[^\p{L}\p{N}]+$/u, '');
        return normalizeSearchTerm(word) ?? [];
      }
      const chars = Array.from(part);
      return chars.slice(1).map((char, i) => chars[i] + char);
    })
    .filter((part) => part !== text);
}

function normalizeSearchTerm(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const required = trimmed.startsWith('+');
  const body = required ? trimmed.slice(1) : trimmed;
  const normalized = body.replace(
    /^[^\p{L}\p{N}_.+#-]+|[^\p{L}\p{N}_.+#-]+$/gu,
    '',
  );
  const isShort = normalized.length < 2 && !CJK_RUN.test(normalized);
  if (isShort || TOOL_SEARCH_STOP_WORDS.has(normalized)) {
    return null;
  }
  return required ? `+${normalized}` : normalized;
}

function clamp(n: number, lo: number, hi: number): number {
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, Math.floor(n)));
}

function candidateMatchesRequired(
  tool: AnyDeclarativeTool,
  requiredTerms: string[],
): boolean {
  if (requiredTerms.length === 0) return true;
  const nameLower = tool.name.toLowerCase();
  return requiredTerms.every((t) =>
    getSearchTermVariants(t).some((variant) => nameLower.includes(variant)),
  );
}

/**
 * Score a tool against the search terms. Returns 0 if no signal matched; the
 * caller filters by `> 0`.
 */
export function scoreTool(tool: AnyDeclarativeTool, terms: string[]): number {
  const isMcp = tool instanceof DiscoveredMCPTool;
  const nameLower = tool.name.toLowerCase();
  const descLower = (tool.description ?? '').toLowerCase();
  const hintParts = tokenize(tool.searchHint ?? '');

  let total = 0;
  for (const term of terms) {
    if (term.length === 0) continue;
    const variants = getSearchTermVariants(term);
    let nameScore = 0;
    for (const variant of variants) {
      if (
        nameLower === variant ||
        nameLower.endsWith('_' + variant) ||
        nameLower.endsWith('.' + variant)
      ) {
        nameScore = Math.max(
          nameScore,
          isMcp ? SCORE_NAME_EXACT_MCP : SCORE_NAME_EXACT_BUILTIN,
        );
      } else if (nameLower.includes(variant)) {
        nameScore = Math.max(
          nameScore,
          isMcp ? SCORE_NAME_SUBSTR_MCP : SCORE_NAME_SUBSTR_BUILTIN,
        );
      }
    }
    total += nameScore;
    // Hint matches are per-word, mirroring Claude's "word boundary" rule.
    if (hintParts.some((p) => variants.includes(p))) {
      total += SCORE_HINT_BUILTIN;
    }
    if (variants.some((variant) => descLower.includes(variant))) {
      total += SCORE_DESC_BUILTIN;
    }
    if (
      ACTION_TERM_ALIASES.has(term) &&
      variants
        .filter((variant) => variant !== term)
        .some(
          (variant) =>
            nameLower.includes(variant) || hintParts.some((p) => p === variant),
        )
    ) {
      total += SCORE_ACTION_ALIAS_BUILTIN;
    }
  }
  return total;
}

function getSearchTermVariants(term: string): string[] {
  return ACTION_TERM_ALIASES.get(term) ?? [term];
}
