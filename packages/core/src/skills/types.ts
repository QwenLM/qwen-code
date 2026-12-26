/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { parse as parseYaml } from 'yaml';
import type { HookDefinition, HookEventName } from '../hooks/types.js';

/**
 * Represents the storage level for a skill configuration.
 * - 'project': Stored in `.qwen/skills/` within the project directory
 * - 'user': Stored in `~/.qwen/skills/` in the user's home directory
 * - 'extension': Provided by an installed extension
 * - 'bundled': Built-in skills shipped with qwen-code
 */
export type SkillLevel = 'project' | 'user' | 'extension' | 'bundled';

/**
 * Hooks configuration for a skill.
 * Maps hook event names to hook definitions.
 */
export type SkillHooksSettings = Partial<
  Record<HookEventName, HookDefinition[]>
>;

/**
 * Core configuration for a skill as stored in SKILL.md files.
 * Each skill directory contains a SKILL.md file with YAML frontmatter
 * containing metadata, followed by markdown content describing the skill.
 */
export interface SkillConfig {
  /** Unique name identifier for the skill */
  name: string;

  /** Human-readable description of what this skill provides */
  description: string;

  /**
   * Optional list of tools to auto-approve while this skill is active.
   *
   * Each entry is a permission rule string in the same syntax as
   * `settings.json` `permissions.allow` — e.g. `Bash(git *)`, `Edit`, `Read`,
   * `mcp__server__tool`. When the skill is invoked (via the model Skill-tool or
   * a user `/<skill>` slash command), each entry is added as a session-scoped
   * allow rule, so matching tool calls are auto-approved instead of prompting.
   *
   * This is an additive grant only: it never hides or restricts the tools the
   * model can see, and since #10075 `permissions.allow` no longer affects
   * registration at all. A tool the `settings.tools.eager` allowlist omits
   * stays deferred regardless of this grant. With the direct-mode bridge
   * available, the model uses `tool_search` then `tool_call`. Code mode
   * discovers deferred tools through `ALL_TOOLS` inside `exec`. To send a
   * tool's schema upfront, add an eager-by-default tool to `tools.eager`
   * or a deferred-by-default tool to `tools.visible`, then restart (#9827).
   * Malformed entries are ignored. See `applySkillAllowedTools`.
   */
  allowedTools?: string[];

  /**
   * Optional list of MCP server names this skill depends on. Checked at
   * activation: servers missing from the registered MCP config are named
   * in the activation output with how to add them, so a missing dependency
   * surfaces before the first tool call fails (#17317).
   */
  mcpServers?: string[];

  /**
   * Hooks to register when this skill is invoked.
   * Hooks are registered as session-scoped hooks that persist
   * for the duration of the session.
   */
  hooks?: SkillHooksSettings;
  /**
   * Optional model override for this skill's execution.
   * Uses the same selector syntax as subagent model selectors:
   * `fast`, bare model ID (e.g., `qwen-coder-plus`),
   * `authType:modelId` for cross-provider, or omitted/`inherit`
   * to use the session model.
   */
  model?: string;

  /**
   * Storage level - determines where the configuration file is stored
   */
  level: SkillLevel;

  /**
   * Absolute path to the skill directory containing SKILL.md
   */
  filePath: string;

  /**
   * Absolute path to the skill root directory (directory containing SKILL.md).
   * Used to set QWEN_SKILL_ROOT environment variable for skill hooks.
   */
  skillRoot?: string;

  /**
   * The markdown body content from SKILL.md (after the frontmatter)
   */
  body: string;

  /**
   * For extension-level skills: the canonical name of the providing extension
   */
  extensionName?: string;

  /** Discovery parser used for an Agent Plugins v1 Skill. */
  extensionSkillFormat?: 'agent-plugins-v1';

  /**
   * For extension-level skills: the localized display name of the providing
   * extension. Presentation only; never use this field as an identity.
   */
  extensionDisplayName?: string;

  /**
   * The name exactly as written in this skill's SKILL.md frontmatter. For an
   * extension skill, `name` is the registry identity
   * (`<extensionName>:<authoredName>`) and this is the authored part.
   *
   * Absent wherever there is only one spelling: every non-extension skill, and
   * the manifest's own rows (`extension.skills[]`), which are never qualified.
   * Registration sets it on every extension registry row, so for those rows the
   * two spellings never coincide.
   *
   * Never recovered by splitting `name`: `SKILL_NAME_PATTERN` admits `:`, so
   * an author may write `rust:chat` inside `rust`, and that skill's authored
   * name is `rust:chat`, not `chat`.
   */
  authoredName?: string;

  /**
   * Argument hint shown after the slash command name in completion menus.
   * Parsed from the `argument-hint` frontmatter field in SKILL.md.
   */
  argumentHint?: string;

  /**
   * Describes when to invoke this skill — shown to the model in the SkillTool
   * description so it can decide whether to use it. Parsed from the
   * `when_to_use` frontmatter field in SKILL.md.
   */
  whenToUse?: string;

  /**
   * When true, the skill is hidden from the model's SkillTool listing and
   * cannot be invoked by the model. Only the user can trigger it via
   * `/<skill-name>`. Parsed from the `disable-model-invocation` frontmatter
   * field in SKILL.md.
   */
  disableModelInvocation?: boolean;

  /**
   * Whether users can invoke this skill directly via `/<skill-name>`.
   * Defaults to true. Parsed from the `user-invocable` frontmatter field in
   * SKILL.md.
   */
  userInvocable?: boolean;

  /**
   * Optional glob patterns that gate when this skill is offered to the model.
   * When present and non-empty, the skill is a "conditional skill": it stays
   * out of the SkillTool listing until a tool invocation touches a file path
   * matching one of these patterns, at which point the skill is activated for
   * the rest of the session. Patterns are resolved relative to the project
   * root and matched via picomatch. Parsed from the `paths` frontmatter field.
   */
  paths?: string[];

  /**
   * Optional display priority for this skill. Higher values sort first in
   * the skill listing. Parsed from the `priority` frontmatter field in
   * SKILL.md. When omitted, treated as 0; ties fall back to alphabetical order.
   */
  priority?: number;
}

/**
 * Runtime configuration for a skill when it's being actively used.
 * Extends SkillConfig with additional runtime-specific fields.
 */
export type SkillRuntimeConfig = SkillConfig;

/**
 * Parse the `model` field from skill frontmatter.
 * Returns `undefined` for omitted, empty, or "inherit" values.
 */
export function parseModelField(
  frontmatter: Record<string, unknown>,
): string | undefined {
  const raw = frontmatter['model'];
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw new Error('"model" must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'inherit') {
    return undefined;
  }
  return trimmed;
}

/**
 * Parse the `user-invocable` field from skill frontmatter.
 * Returns `undefined` when omitted or set to an invalid value, preserving the
 * command-layer default that skills are user-invocable unless explicitly
 * disabled.
 */
export function parseUserInvocableField(
  frontmatter: Record<string, unknown>,
): boolean | undefined {
  const raw = frontmatter['user-invocable'];
  if (raw === undefined) {
    return undefined;
  }
  if (raw === true || raw === 'true') {
    return true;
  }
  if (raw === false || raw === 'false') {
    return false;
  }
  return undefined;
}

/**
 * Parse the `paths` field from skill frontmatter into normalized glob
 * patterns. Returns `undefined` when the field is omitted, explicitly
 * `null` (YAML `paths:` with no value), an empty array, or contains only
 * blank entries — those cases all mean "no path gating, treat as
 * unconditional". Throws only when `paths` is present with a clearly
 * wrong shape (e.g. a scalar string or an object).
 */
export function parsePathsField(
  frontmatter: Record<string, unknown>,
): string[] | undefined {
  const raw = frontmatter['paths'];
  // YAML `paths:` with no value parses to `null`. Accept it the same way
  // we accept omission, matching the leniency of `argumentHint` and
  // `whenToUse`. Without this branch the whole skill is dropped via a
  // parse error rather than gracefully falling back to unconditional.
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error('"paths" must be an array of glob patterns');
  }
  const cleaned = raw.map((p) => String(p).trim()).filter((p) => p.length > 0);
  // Surface obvious silent-failures at parse time. Without these the
  // skill loads fine but its globs never match anything: the activation
  // registry resolves candidates against the project root, normalizes
  // backslashes to forward slashes, and rejects anything outside the
  // project. An author who writes `paths: ['/etc/passwd']`,
  // `['../*.ts']`, `['./../*.ts']`, `['src/../../**']`, or the
  // Windows-shaped `['C:\\repo\\src\\**']` would otherwise see the
  // skill in `/skills` and never understand why it never activates
  // from the model side. Use a normalize-then-segment-walk check so
  // every form of "absolute" or "escapes-root" gets caught at parse:
  //
  //   1. Normalize backslashes to forward slashes (so Windows-style
  //      `..\foo` collapses to `../foo` for analysis).
  //   2. Reject anything starting with `/` (POSIX absolute) or
  //      matching `^[A-Za-z]:` (Windows drive letter).
  //   3. Reject any path segment equal to `..` (catches `../`,
  //      `./../`, `src/../../**`, etc.). Segment-based — substring
  //      checks would false-positive on things like `..bar` (a real
  //      filename starting with two dots).
  for (const pattern of cleaned) {
    const normalized = pattern.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(
        `"paths" entry "${pattern}" looks absolute; patterns are project-root-relative — drop the leading slash / drive letter`,
      );
    }
    const segments = normalized.split('/');
    if (segments.some((seg) => seg === '..')) {
      throw new Error(
        `"paths" entry "${pattern}" contains a ".." segment that escapes the project root; patterns must stay within the project`,
      );
    }
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Allowed-character set for skill names. Names flow into multiple
 * trust-relevant sinks: the `<available_skills>` description (consumed by
 * the model), the `<system-reminder>` emitted on path activation, the
 * SkillTool schema's enum, and various UI listings. Rejecting structurally
 * unsafe characters at parse time is more reliable than escaping at every
 * sink.
 *
 * Charset uses Unicode property classes so non-ASCII names (CJK, Cyrillic,
 * accented Latin, etc.) keep working — the original `[a-zA-Z0-9_:.-]+`
 * silently dropped any such skill on upgrade, which is a real
 * backwards-compat regression for the project's CJK userbase. The
 * structurally unsafe characters (`<>/\"'\n\r\t`, whitespace) are still
 * out, which is the actual injection vector this guards against.
 */
export const SKILL_NAME_PATTERN = /^[\p{L}\p{N}_:.-]+$/u;

/**
 * Parse the `allowedTools` field from skill frontmatter.
 * Returns `undefined` when the field is omitted. Throws when the field is
 * present but not an array.
 */
export function parseAllowedToolsField(
  frontmatter: Record<string, unknown>,
): string[] | undefined {
  const raw = frontmatter['allowedTools'];
  if (raw == null) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new Error('"allowedTools" must be an array');
  }
  return raw.map(String);
}

/**
 * Parses the optional `mcp` frontmatter field: MCP server names this skill
 * depends on. Accepts a list of names or a single string (#17317). A list is
 * taken as written, so a comma inside an element stays part of that name. A
 * string is the documented comma-separated shorthand (`mcp: "github, notion"`)
 * or, on one bracketed line, a list the simple parser used as a fallback
 * hands over as written; padding never becomes part of a name (#17323 F4,
 * R14-1). From that fallback a mapping, a block scalar's header, an anchor, a
 * tag, an alias and a value it could not read arrive as text as well, so a
 * string is the shorthand only when every element of it that is not empty is
 * a name (#17323 R23-1). Anything else, a malformed list included, is ignored
 * so it never breaks skill loading.
 */
export function parseMcpServersField(
  frontmatter: Record<string, unknown>,
): string[] | undefined {
  const raw = frontmatter['mcp'];
  const names = (values: unknown[]): string[] =>
    values
      .flatMap((value) => (typeof value === 'string' ? [value.trim()] : []))
      .filter((name) => name.length > 0);
  const parsed = Array.isArray(raw)
    ? names(raw)
    : typeof raw === 'string'
      ? names(parseMcpList(raw))
      : undefined;
  return parsed && parsed.length > 0 ? parsed : undefined;
}

/**
 * A name in the comma-separated shorthand of a string `mcp:` field: the
 * characters `isValidServerName` accepts for a server registered at runtime —
 * ASCII letters, digits, `_` and `-`. That rule lives in the serve package, which
 * depends on this one, so it is written out here. A server named otherwise in
 * the settings is declared in a list, where an element is taken as written.
 */
const SHORTHAND_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * A string `mcp:` value as a list: a bracketed one is a flow list, parsed as
 * YAML; any other is the comma-separated shorthand, and only when every
 * element that is not empty is a name. Dropped one by one, a clean-looking
 * element between two broken ones would still name a server — `jira` out of
 * `{a, jira, b}`, a flow mapping the fallback kept as text.
 */
function parseMcpList(value: string): unknown[] {
  if (value.trim().startsWith('[')) {
    try {
      const list: unknown = parseYaml(value, { schema: 'core' });
      if (Array.isArray(list)) {
        return list;
      }
    } catch {
      // A bracketed value that is not a list is malformed; no names follow.
    }
    return [];
  }
  const elements = value.split(',').map((element) => element.trim());
  return elements.every(
    (element) => element === '' || SHORTHAND_NAME.test(element),
  )
    ? elements
    : [];
}

/**
 * Validate that a skill `name` is safe to embed into prompts and reminders
 * verbatim. Throws with a descriptive message if not — the surrounding
 * parser converts this into a `parseErrors` entry and skips the skill,
 * matching the existing "missing field" / "wrong type" error behavior.
 */
export function validateSkillName(name: string): void {
  if (!SKILL_NAME_PATTERN.test(name)) {
    throw new Error(
      `"name" must match ${SKILL_NAME_PATTERN} (letters, digits, _, :, ., -); got "${name}"`,
    );
  }
}

/**
 * The registry identity of an extension skill: the extension's name, `:`, and
 * the authored name.
 *
 * Built only by concatenation from the manifest that owns the skill, never
 * parsed back apart — `SKILL_NAME_PATTERN` admits `:`, so an author may write
 * `rust:chat` inside `rust` and that skill's authored name is `rust:chat`,
 * not `chat`. The authored spelling is carried alongside as
 * `SkillConfig.authoredName`.
 */
export function qualifySkillName(
  extensionName: string,
  authoredName: string,
): string {
  return `${extensionName}:${authoredName}`;
}

/**
 * Every spelling a restriction must match to keep biting after an extension
 * skill gained its prefix. A restriction is an entry that can only remove
 * capability: `skills.disabled`, `skills.defaultDisabled`,
 * `slashCommands.disabled`.
 *
 * Deny-by-default: a pre-existing `skills.disabled: ['pdf']` still blocks
 * `rust:pdf`. A rename that silently un-blocked it would be a capability grant
 * delivered by an unrelated code change.
 *
 * Grants are the opposite case and are deliberately not covered here:
 * `skills.enabled` matches the registry identity only, so a legacy bare entry
 * opens nothing.
 *
 * The returned spellings are normalized the way every settings list is
 * (`trim().toLowerCase()`), so they are for matching only and must not be
 * reused for display. Order is canonical identity first, authored second.
 */
export function skillRestrictionNames(skill: {
  name: string;
  authoredName?: string;
}): string[] {
  const { name, authoredName } = skill;
  const canonical = name.trim().toLowerCase();
  const authored = authoredName?.trim().toLowerCase();
  return authored && authored !== canonical
    ? [canonical, authored]
    : [canonical];
}

/**
 * The authored spelling of a skill name — what the manifest and the workspace
 * extension-skill store key on — for every lookup that reads those views
 * instead of the registry identity.
 *
 * `authoredName` is absent whenever the two spellings are the same, so the
 * fallback is `name`. The fallback is the whole rule and is deliberately not
 * written out per call site: a site that forgets it stops matching the
 * manifest, and for `isInactiveExtensionSkill` the miss reads as "this skill
 * is not inactive", which is a fail-open.
 */
export function authoredSkillName(skill: {
  name: string;
  authoredName?: string;
}): string {
  return skill.authoredName ?? skill.name;
}

/**
 * Result of a validation operation on a skill configuration.
 */
export interface SkillValidationResult {
  /** Whether the configuration is valid */
  isValid: boolean;

  /** Array of error messages if validation failed */
  errors: string[];

  /** Array of warning messages (non-blocking issues) */
  warnings: string[];
}

/**
 * Options for listing skills.
 */
export interface ListSkillsOptions {
  /** Filter by storage level */
  level?: SkillLevel;

  /** Force refresh from disk, bypassing cache. Defaults to false. */
  force?: boolean;
}

/**
 * Error thrown when a skill operation fails.
 */
export class SkillError extends Error {
  constructor(
    message: string,
    readonly code: SkillErrorCode,
    readonly skillName?: string,
  ) {
    super(message);
    this.name = 'SkillError';
  }
}

/**
 * Error codes for skill operations.
 */
export const SkillErrorCode = {
  NOT_FOUND: 'NOT_FOUND',
  INVALID_CONFIG: 'INVALID_CONFIG',
  INVALID_NAME: 'INVALID_NAME',
  FILE_ERROR: 'FILE_ERROR',
  PARSE_ERROR: 'PARSE_ERROR',
} as const;

export type SkillErrorCode =
  (typeof SkillErrorCode)[keyof typeof SkillErrorCode];
