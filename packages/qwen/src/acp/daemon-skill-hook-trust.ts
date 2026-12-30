/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type { AppPlugin } from '@qwen-code/cli';
import {
  HookType,
  SKILL_TOOL_NAME,
  ToolConfirmationOutcome,
  type CommandHookConfig,
  type Config,
  type HookConfig,
  type HttpHookConfig,
} from '@qwen-code/core';
import type { SkillDefinition } from '@qwen-code/resource';
import { getGlobalQwenDirLite } from '@qwen-code/settings/config/storage-paths-lite.js';
import { normalizeSessionId } from './session-id.js';

type SkillTrustHook = Extract<
  ReturnType<NonNullable<AppPlugin['getHooks']>>[number],
  { type: 'runtime' }
>;
type SkillTrustHookInput = Parameters<SkillTrustHook['action']>[0];

const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_SCRIPTS = 32;
const MAX_PENDING_REVIEWS = 128;

const OPTION_ALWAYS_USER = 'proceed_always_user';
const OPTION_ALWAYS_PROJECT = 'proceed_always_project';

export interface SkillHookPin {
  readonly digest: string;
  readonly unchanged: () => boolean;
}

export interface SkillHookReview {
  readonly pin: SkillHookPin;
  readonly trusted: () => boolean;
  readonly remember: (project: boolean) => Promise<void>;
}

export interface DaemonSkillHookTrustHost {
  isTrustedParent(): boolean;
  getSessionConfig(sessionId: string): Config | undefined;
}

interface ApprovedSkillDispatchPin {
  readonly skillName: string;
  readonly hooksKey: string;
  readonly pin?: SkillHookPin;
  readonly scope: 'durable' | 'once';
  readonly isFork: boolean;
  registered: boolean;
}

interface PendingSkillHookReview {
  readonly config: Config;
  readonly skill: SkillDefinition;
  readonly review: SkillHookReview | undefined;
  readonly description: string;
  readonly trustedFolder: boolean;
  readonly isProjectScoped: boolean;
}

// Per-Config approved skill hook pins shared with DaemonHookRunner for
// dispatch-time re-verification (e.g. detecting script edits after consent).
const approvedSkillPinsByConfig = new WeakMap<
  Config,
  Map<string, ApprovedSkillDispatchPin>
>();

// Tracks active skill hook registrations per Config via HookSystem lifecycle
// wrappers so one-time ("Allow once") approvals expire as soon as their
// registration is cleared (e.g. when a forked skill exits).
const observedHookSystems = new WeakSet<object>();
const liveSkillHooksByConfig = new WeakMap<
  Config,
  Map<string, Set<HookConfig>>
>();

function parseSkillHookAgentId(
  agentId: string,
): { skillName: string; isFork: boolean } | undefined {
  if (!agentId.startsWith('skill:')) return undefined;
  const rest = agentId.slice('skill:'.length);
  if (rest.endsWith(':fork')) {
    const skillName = rest.slice(0, -':fork'.length);
    return skillName ? { skillName, isFork: true } : undefined;
  }
  return rest ? { skillName: rest, isFork: false } : undefined;
}

function revokeOneTimeSkillApproval(
  config: Config,
  skillName: string,
  isFork: boolean,
): void {
  const pins = approvedSkillPinsByConfig.get(config);
  const entry = pins?.get(skillName);
  if (entry && entry.scope === 'once' && entry.isFork === isFork) {
    pins?.delete(skillName);
  }
}

function observeHookSystemLifecycle(config: Config): void {
  const hookSystem = config.getHookSystem?.();
  if (!hookSystem || typeof hookSystem !== 'object') return;
  if (observedHookSystems.has(hookSystem)) return;
  observedHookSystems.add(hookSystem);

  const liveHooksByAgent = new Map<string, Set<HookConfig>>();
  liveSkillHooksByConfig.set(config, liveHooksByAgent);

  try {
    if (typeof hookSystem.registerSessionHook === 'function') {
      const origRegister = hookSystem.registerSessionHook.bind(hookSystem);
      hookSystem.registerSessionHook = (
        agentId,
        hookConfig,
        eventName,
        options,
      ) => {
        const result = origRegister(agentId, hookConfig, eventName, options);
        const parsed = parseSkillHookAgentId(agentId);
        if (parsed) {
          let set = liveHooksByAgent.get(agentId);
          if (!set) {
            set = new Set();
            liveHooksByAgent.set(agentId, set);
          }
          set.add(hookConfig);
          const entry = approvedSkillPinsByConfig
            .get(config)
            ?.get(parsed.skillName);
          if (
            entry &&
            entry.scope === 'once' &&
            entry.isFork === parsed.isFork
          ) {
            entry.registered = true;
          }
        }
        return result;
      };
    }

    if (typeof hookSystem.clearSessionHooks === 'function') {
      const origClear = hookSystem.clearSessionHooks.bind(hookSystem);
      hookSystem.clearSessionHooks = (agentId) => {
        const result = origClear(agentId);
        liveHooksByAgent.delete(agentId);
        const parsed = parseSkillHookAgentId(agentId);
        if (parsed) {
          revokeOneTimeSkillApproval(config, parsed.skillName, parsed.isFork);
        }
        return result;
      };
    }

    if (typeof hookSystem.removeInlineSkillSessionHooks === 'function') {
      const origRemoveInline =
        hookSystem.removeInlineSkillSessionHooks.bind(hookSystem);
      hookSystem.removeInlineSkillSessionHooks = (hookConfig) => {
        const removed = origRemoveInline(hookConfig);
        if (removed) {
          for (const [agentId, set] of liveHooksByAgent) {
            if (!agentId.startsWith('skill:') || agentId.endsWith(':fork')) {
              continue;
            }
            if (set.delete(hookConfig) && set.size === 0) {
              liveHooksByAgent.delete(agentId);
              const parsed = parseSkillHookAgentId(agentId);
              if (parsed) {
                revokeOneTimeSkillApproval(config, parsed.skillName, false);
              }
            }
          }
        }
        return removed;
      };
    }
  } catch {
    // Ignore non-writable mock hookSystem objects.
  }
}

function hasActiveInlineRegistration(
  config: Config,
  skill: SkillDefinition,
): boolean {
  if (skill.context === 'fork') return false;
  const entry = approvedSkillPinsByConfig.get(config)?.get(skill.name);
  if (!entry || entry.isFork || !entry.registered) return false;
  const liveSet = liveSkillHooksByConfig
    .get(config)
    ?.get(`skill:${skill.name}`);
  if (!liveSet || liveSet.size === 0) return false;
  const currentHooksKey = hashJson([
    skill.body,
    skill.hooks,
    skill.allowedTools,
  ]);
  if (entry.hooksKey !== currentHooksKey) return false;
  return !entry.pin || entry.pin.unchanged();
}

function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function trustDirectory(): string {
  return path.join(getGlobalQwenDirLite(), 'hooks', 'skill-trust');
}

function isLocalTrustDirectory(dir: string): boolean {
  try {
    return (
      realpathSync.native(dir) ===
      path.join(
        realpathSync.native(getGlobalQwenDirLite()),
        'hooks',
        'skill-trust',
      )
    );
  } catch {
    return false;
  }
}

function matchesTrustRecord(file: string, digest: string): boolean {
  try {
    if (!isLocalTrustDirectory(path.dirname(file))) return false;
    const stat = lstatSync(file);
    return (
      stat.isFile() && stat.size === 64 && readFileSync(file, 'utf8') === digest
    );
  } catch {
    return false;
  }
}

interface RawHookGroup {
  matcher?: string;
  hooks?: unknown[];
}

function iterSkillHooks(
  hooks: Record<string, unknown> | undefined,
): Array<{ event: string; matcher?: string; hook: HookConfig }> {
  if (!hooks || typeof hooks !== 'object') return [];
  const entries: Array<{ event: string; matcher?: string; hook: HookConfig }> =
    [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups as RawHookGroup[]) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
        continue;
      }
      for (const hook of group.hooks) {
        if (hook && typeof hook === 'object' && 'type' in hook) {
          entries.push({
            event,
            matcher:
              typeof group.matcher === 'string' ? group.matcher : undefined,
            hook: hook as HookConfig,
          });
        }
      }
    }
  }
  return entries;
}

export function skillHasHooks(skill: SkillDefinition | undefined): boolean {
  return iterSkillHooks(skill?.hooks).length > 0;
}

function resolveCommandScriptPath(
  hook: CommandHookConfig,
  root: string | undefined,
): string | null | undefined {
  const { command, args } = hook;
  if (args !== undefined) {
    const interpreter = /^(node|python3?|bash|sh)$/.test(command);
    if (!interpreter && args.length > 0) return undefined;
    const file = interpreter ? args[0] : command;
    return file && !file.includes('$') ? file : undefined;
  }
  if (process.platform === 'win32' || hook.shell === 'powershell') {
    return undefined;
  }
  if (command === ':' || command === 'true') return null;

  const match =
    /^(?:(node|python3?|bash|sh)[ \t]+)?("[^"]+"|'[^']+'|[^ \t"']+)((?:[ \t]+[\w.@=+-]+)*)$/.exec(
      command,
    );
  if (!match || (!match[1] && match[3])) return undefined;
  const word = match[2]!;
  const quote = word[0] === '"' || word[0] === "'" ? word[0] : '';
  const file = quote ? word.slice(1, -1) : word;
  const prefix = /^\$(?:QWEN_SKILL_ROOT|\{QWEN_SKILL_ROOT\})(?=\/)/.exec(file);
  const literal = prefix ? file.slice(prefix[0].length) : file;
  if (!/^[\w./@+ -]+$/.test(literal)) return undefined;
  if (!prefix) return literal;
  if (!root || quote === "'" || (!quote && /[\s*?[]/.test(root))) {
    return undefined;
  }
  return root + literal;
}

function digestSkillHookScripts(
  hooks: Record<string, unknown> | undefined,
  skillRoot: string | undefined,
): string | undefined {
  try {
    const digest = createHash('sha256');
    let remaining = MAX_SCRIPT_BYTES;
    let scripts = 0;
    for (const { hook } of iterSkillHooks(hooks)) {
      if (hook.type === HookType.Http) continue;
      if (hook.type !== HookType.Command) return undefined;
      const file = resolveCommandScriptPath(hook, skillRoot);
      if (file === null) continue;
      if (
        !file ||
        ++scripts > MAX_SCRIPTS ||
        !path.isAbsolute(file) ||
        file.split(/[\\/]/).includes('..')
      ) {
        return undefined;
      }
      if (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(file)) {
        return undefined;
      }
      const real = realpathSync.native(file);
      if (!statSync(real).isFile()) return undefined;
      const fd = openSync(
        real,
        constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
      );
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > remaining) return undefined;
        remaining -= stat.size;
        const bytes = Buffer.alloc(stat.size + 1);
        if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) {
          return undefined;
        }
        const content = bytes.subarray(0, stat.size);
        if (content.includes(0)) return undefined;
        digest.update(JSON.stringify([real, stat.size])).update(content);
      } finally {
        closeSync(fd);
      }
    }
    return digest.digest('hex');
  } catch {
    return undefined;
  }
}

export function snapshotSkillHookScripts(
  skill: Pick<SkillDefinition, 'hooks' | 'skillRoot'>,
): { digest: string; unchanged: () => boolean } | undefined {
  const digest = digestSkillHookScripts(skill.hooks, skill.skillRoot);
  if (!digest) return undefined;
  return {
    digest,
    unchanged: () =>
      digestSkillHookScripts(skill.hooks, skill.skillRoot) === digest,
  };
}

function isSkillBundled(skill: SkillDefinition): boolean {
  return skill.isBuiltin === true || skill.source === 'built-in';
}

function mapSkillLevel(skill: SkillDefinition): string {
  if (isSkillBundled(skill)) return 'bundled';
  if (skill.source === 'plugin') return 'extension';
  return skill.source ?? 'user';
}

function snapshotSkill(skill: SkillDefinition):
  | {
      pin: SkillHookPin;
      file: (scope: string) => string;
    }
  | undefined {
  if (!skill.location) return undefined;
  const scripts = snapshotSkillHookScripts(skill);
  if (!scripts) return undefined;
  const level = mapSkillLevel(skill);
  const source = [level, skill.name, skill.location, skill.skillRoot];
  const fingerprint = (): string | undefined => {
    try {
      return hashJson([
        source,
        realpathSync.native(skill.location!),
        skill.skillRoot && realpathSync.native(skill.skillRoot),
        skill.body,
        skill.hooks,
        skill.allowedTools,
        scripts.digest,
      ]);
    } catch {
      return undefined;
    }
  };
  const digest = fingerprint();
  if (!digest) return undefined;
  const pin: SkillHookPin = {
    digest,
    unchanged: () => scripts.unchanged() && fingerprint() === digest,
  };
  const file = (scope: string) =>
    path.join(trustDirectory(), `${hashJson([source, scope])}.sha256`);
  return { pin, file };
}

async function writeAtomicTrustFile(
  targetPath: string,
  content: string,
): Promise<void> {
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export function reviewSkillHooks(
  config: Config,
  skill: SkillDefinition,
): SkillHookReview | undefined {
  const state = snapshotSkill(skill);
  if (!state) return undefined;
  const { pin, file } = state;
  const cwd =
    config.getSessionArtifactProjectRoot?.() ??
    config.getWorkingDir?.() ??
    config.getTargetDir?.();
  const dir = trustDirectory();
  const projectScope = cwd ? `project:${cwd}` : undefined;

  const trusted = (): boolean => {
    if (dir !== trustDirectory()) return false;
    if (isSkillBundled(skill)) return true;
    if (config.isTrustedFolder?.() !== true) return false;
    return (
      matchesTrustRecord(file('managed'), pin.digest) ||
      matchesTrustRecord(file('user'), pin.digest) ||
      (projectScope !== undefined &&
        matchesTrustRecord(file(projectScope), pin.digest))
    );
  };

  const remember = async (project: boolean): Promise<void> => {
    const scope = project ? projectScope : 'user';
    if (config.isTrustedFolder?.() !== true || !pin.unchanged() || !scope) {
      return;
    }
    if (dir !== trustDirectory()) {
      throw new Error('Skill approval location changed.');
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!isLocalTrustDirectory(dir) || dir !== trustDirectory()) {
      throw new Error('Skill approval directory must not be a symbolic link.');
    }
    await writeAtomicTrustFile(file(scope), pin.digest);
  };

  return { pin, trusted, remember };
}

function formatCommandHook(hook: CommandHookConfig): string {
  return hook.args?.length
    ? [hook.command, ...hook.args].join(' ')
    : hook.command;
}

function describeHttpHook(hook: HttpHookConfig): string {
  let action = 'http';
  try {
    const url = new URL(hook.url);
    if (url.protocol === 'http:' || url.protocol === 'https:') {
      action = url.origin + url.pathname;
    }
  } catch {
    // Keep generic label when URL is malformed or templated.
  }
  const headers = Object.keys(hook.headers ?? {}).filter((name) =>
    /^[!#$%&'*+.^_`|~\w-]+$/.test(name),
  );
  const env = Array.isArray(hook.allowedEnvVars)
    ? hook.allowedEnvVars.filter(
        (name) => typeof name === 'string' && /^[A-Za-z_]\w*$/.test(name),
      )
    : [];
  if (headers.length > 0) action += ` headers=${headers.join(', ')}`;
  if (env.length > 0) action += ` allowedEnvVars=${env.join(', ')}`;
  return action;
}

/**
 * Formats a skill's hooks for human review, omitting credentials, query
 * strings, fragments, and header/variable values from HTTP hooks.
 */
export function describeSkillHooks(skill: SkillDefinition): string {
  const lines = [JSON.stringify(skill.location ?? skill.name)];
  for (const { event, matcher, hook } of iterSkillHooks(skill.hooks)) {
    let action: string = hook.type;
    if (hook.type === HookType.Command) {
      action = formatCommandHook(hook);
    } else if (hook.type === HookType.Http) {
      action = describeHttpHook(hook);
    }
    lines.push(JSON.stringify([event, matcher, action]));
  }
  return lines.join('\n');
}

function hookIdentityKey(hook: HookConfig): string {
  if (hook.type === HookType.Command) {
    return JSON.stringify([
      'command',
      hook.command,
      hook.args ?? null,
      hook.shell ?? null,
    ]);
  }
  if (hook.type === HookType.Http) {
    return JSON.stringify([
      'http',
      hook.url,
      hook.headers ?? null,
      hook.allowedEnvVars ?? null,
    ]);
  }
  if (hook.type === HookType.Prompt || hook.type === HookType.Agent) {
    return JSON.stringify([hook.type, hook.prompt]);
  }
  return JSON.stringify([hook.type]);
}

function recordApprovedSkillPin(
  config: Config,
  skill: SkillDefinition,
  scope: 'durable' | 'once',
  pin?: SkillHookPin,
): void {
  observeHookSystemLifecycle(config);
  let map = approvedSkillPinsByConfig.get(config);
  if (!map) {
    map = new Map();
    approvedSkillPinsByConfig.set(config, map);
  }
  const isFork = skill.context === 'fork';
  const agentId = isFork ? `skill:${skill.name}:fork` : `skill:${skill.name}`;
  const alreadyRegistered =
    (liveSkillHooksByConfig.get(config)?.get(agentId)?.size ?? 0) > 0;
  map.set(skill.name, {
    skillName: skill.name,
    hooksKey: hashJson([skill.body, skill.hooks, skill.allowedTools]),
    pin,
    scope,
    isFork,
    registered: alreadyRegistered,
  });
}

/**
 * Called by `DaemonHookRunner.executeHook` before dispatching a session hook
 * not present in static config entries. If the hook belongs to a non-builtin
 * skill, re-verifies its approved pin (or durable trust) so modified scripts or
 * unapproved skill hooks in Auto / Plan+Auto are refused at dispatch time.
 */
export function verifySkillHookForDispatch(
  config: Config,
  eventName: string,
  hookConfig: HookConfig,
): { allowed: true } | { allowed: false; reason: string } {
  const skills = config.getSkillManager?.()?.getAllSkills?.();
  if (!skills || skills.length === 0) return { allowed: true };

  const targetKey = hookIdentityKey(hookConfig);
  const matchingSkills = skills.filter((skill) => {
    if (isSkillBundled(skill) || !skillHasHooks(skill)) return false;
    return iterSkillHooks(skill.hooks).some(
      ({ event, hook }) =>
        (event === eventName ||
          (eventName === 'SubagentStop' && event === 'Stop')) &&
        hookIdentityKey(hook) === targetKey,
    );
  });
  if (matchingSkills.length === 0) return { allowed: true };

  const pins = approvedSkillPinsByConfig.get(config);
  const isAuto = config.getPermissionMode?.() === 'auto';
  let anyApproved = false;
  let unapprovedReason: string | undefined;

  for (const skill of matchingSkills) {
    const approved = pins?.get(skill.name);
    if (approved) {
      if (approved.scope === 'once' && approved.registered) {
        const agentId = approved.isFork
          ? `skill:${skill.name}:fork`
          : `skill:${skill.name}`;
        const liveSet = liveSkillHooksByConfig.get(config)?.get(agentId);
        if (!liveSet || liveSet.size === 0) {
          pins?.delete(skill.name);
          if (isAuto) {
            unapprovedReason ??= `Security: Blocked unapproved skill hook for "${skill.name}" in Auto mode`;
          }
          continue;
        }
      }
      const currentHooksKey = hashJson([
        skill.body,
        skill.hooks,
        skill.allowedTools,
      ]);
      if (approved.hooksKey !== currentHooksKey) {
        return {
          allowed: false,
          reason: `Security: Skill "${skill.name}" hook definition changed after approval`,
        };
      }
      if (approved.pin && !approved.pin.unchanged()) {
        return {
          allowed: false,
          reason: `Security: Skill "${skill.name}" hook script changed on disk after approval`,
        };
      }
      anyApproved = true;
      continue;
    }
    if (isAuto) {
      const review = reviewSkillHooks(config, skill);
      if (review?.trusted()) {
        recordApprovedSkillPin(config, skill, 'durable', review.pin);
        anyApproved = true;
        continue;
      }
      unapprovedReason ??= `Security: Blocked unapproved skill hook for "${skill.name}" in Auto mode`;
    }
  }

  if (isAuto && !anyApproved && unapprovedReason) {
    return { allowed: false, reason: unapprovedReason };
  }

  return { allowed: true };
}

function pendingKey(sessionId: string, toolCallId: string): string {
  return `${normalizeSessionId(sessionId)}\0${toolCallId}`;
}

/**
 * Aligns skill hook consent across Auto and Plan+Auto (#23230) in the product
 * layer without modifying `packages/harness`.
 *
 * Remaining upstream harness gaps (require changes in `packages/harness`):
 * - Plan-mode write-restriction parity inside harness tool checkers (MCP
 *   read-only annotation contract & reconnect revalidation, built-in Explore
 *   delegation launch checks, Shell Plan write check ahead of Auto review).
 * - Policy-revision staleness guard (`isStalePlanRead`) for in-flight Auto
 *   classifier verdicts across mode switches.
 * - Auto classifier consecutive-failure counter reset semantics in Plan mode.
 * - Direct slash-command skill activation (`SkillCommandLoader` ->
 *   `activateInlineSkill`) and session-resume hook re-verification, which
 *   bypass the `Skill` tool's `PreToolUse` hook.
 */
export class DaemonSkillHookTrustPlugin implements AppPlugin {
  readonly apiVersion = 1 as const;
  readonly id = 'qwen-daemon-skill-hook-trust';

  private host?: DaemonSkillHookTrustHost;
  private readonly pendingByCall = new Map<string, PendingSkillHookReview>();

  connect(host: DaemonSkillHookTrustHost): void {
    this.host = host;
  }

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {
    this.pendingByCall.clear();
  }

  clearSession(sessionId: string): void {
    const prefix = `${normalizeSessionId(sessionId)}\0`;
    for (const key of this.pendingByCall.keys()) {
      if (key.startsWith(prefix)) {
        this.pendingByCall.delete(key);
      }
    }
  }

  getHooks(): readonly SkillTrustHook[] {
    return [
      {
        event: 'PreToolUse',
        matcher: `^${SKILL_TOOL_NAME}$`,
        type: 'runtime',
        name: this.id,
        internal: true,
        sequential: true,
        timeout: 15,
        action: (input) => this.checkPreToolUse(input),
      },
      {
        event: 'PostToolUse',
        matcher: `^${SKILL_TOOL_NAME}$`,
        type: 'runtime',
        name: `${this.id}-cleanup`,
        internal: true,
        sequential: true,
        timeout: 5,
        action: (input) => this.cleanupForkOneTimeApproval(input),
      },
      {
        event: 'PostToolUseFailure',
        matcher: `^${SKILL_TOOL_NAME}$`,
        type: 'runtime',
        name: `${this.id}-failure-cleanup`,
        internal: true,
        sequential: true,
        timeout: 5,
        action: (input) => this.cleanupForkOneTimeApproval(input),
      },
    ];
  }

  private async cleanupForkOneTimeApproval(input: SkillTrustHookInput) {
    if (!this.host?.isTrustedParent()) return undefined;
    const config = this.host.getSessionConfig(input.session_id);
    if (!config) return undefined;
    const rawName =
      typeof input.tool_input?.['skill'] === 'string'
        ? input.tool_input['skill']
        : typeof input.tool_input?.['name'] === 'string'
          ? input.tool_input['name']
          : undefined;
    if (!rawName?.trim()) return undefined;
    const skillName = rawName.trim().replace(/^\//, '');
    revokeOneTimeSkillApproval(config, skillName, true);
    return undefined;
  }

  private async checkPreToolUse(input: SkillTrustHookInput) {
    if (!this.host?.isTrustedParent()) return undefined;
    const toolUseId = input.tool_use_id;
    if (!toolUseId) return undefined;

    const config = this.host.getSessionConfig(input.session_id);
    if (!config || config.getPermissionMode?.() !== 'auto') return undefined;
    if (config.isAllHooksDisabled?.() === true) return undefined;

    const rawName =
      typeof input.tool_input?.['skill'] === 'string'
        ? input.tool_input['skill']
        : typeof input.tool_input?.['name'] === 'string'
          ? input.tool_input['name']
          : undefined;
    if (!rawName?.trim()) return undefined;
    const skillName = rawName.trim().replace(/^\//, '');
    const skill = config.getSkillManager?.()?.getSkill?.(skillName);
    if (!skill || isSkillBundled(skill) || !skillHasHooks(skill)) {
      return undefined;
    }

    const review = reviewSkillHooks(config, skill);
    if (review?.trusted()) {
      recordApprovedSkillPin(config, skill, 'durable', review.pin);
      return undefined;
    }
    if (hasActiveInlineRegistration(config, skill)) {
      return undefined;
    }

    const key = pendingKey(input.session_id, toolUseId);
    if (
      !this.pendingByCall.has(key) &&
      this.pendingByCall.size >= MAX_PENDING_REVIEWS
    ) {
      const oldest = this.pendingByCall.keys().next().value;
      if (oldest !== undefined) this.pendingByCall.delete(oldest);
    }
    this.pendingByCall.set(key, {
      config,
      skill,
      review,
      description: describeSkillHooks(skill),
      trustedFolder: config.isTrustedFolder?.() === true,
      isProjectScoped: skill.source === 'project',
    });

    return {
      decision: 'ask' as const,
      reason: `Skill "${skill.name}" registers hooks that require approval.`,
    };
  }

  async interceptPermission(
    params: RequestPermissionRequest,
    send: (
      request: RequestPermissionRequest,
    ) => Promise<RequestPermissionResponse>,
  ): Promise<RequestPermissionResponse | undefined> {
    const toolCallId = params.toolCall?.toolCallId;
    if (!toolCallId) return undefined;
    const key = pendingKey(params.sessionId, toolCallId);
    const pending = this.pendingByCall.get(key);
    if (!pending) return undefined;
    this.pendingByCall.delete(key);

    const options: PermissionOption[] = [
      {
        optionId: ToolConfirmationOutcome.ProceedOnce,
        name: 'Allow once',
        kind: 'allow_once',
      },
      {
        optionId: ToolConfirmationOutcome.Cancel,
        name: 'Reject',
        kind: 'reject_once',
      },
    ];
    if (pending.review && pending.trustedFolder) {
      if (pending.isProjectScoped) {
        options.unshift({
          optionId: OPTION_ALWAYS_PROJECT,
          name: `Always allow hooks for "${pending.skill.name}" in this project`,
          kind: 'allow_always',
        });
      }
      options.unshift({
        optionId: OPTION_ALWAYS_USER,
        name: `Always allow hooks for "${pending.skill.name}"`,
        kind: 'allow_always',
      });
    }

    const content = [
      ...(params.toolCall.content ?? []),
      {
        type: 'content' as const,
        content: {
          type: 'text' as const,
          text: `Skill hooks:\n${pending.description}`,
        },
      },
    ];

    const response = await send({
      ...params,
      options,
      toolCall: {
        ...params.toolCall,
        content,
      },
    });

    if (response.outcome.outcome !== 'selected') {
      return { outcome: { outcome: 'cancelled' } };
    }
    const chosen = response.outcome.optionId;
    if (chosen === ToolConfirmationOutcome.Cancel) {
      return response;
    }

    if (chosen === OPTION_ALWAYS_USER || chosen === OPTION_ALWAYS_PROJECT) {
      if (
        !pending.review ||
        !pending.trustedFolder ||
        !pending.review.pin.unchanged()
      ) {
        return { outcome: { outcome: 'cancelled' } };
      }
      await pending.review.remember(chosen === OPTION_ALWAYS_PROJECT);
      recordApprovedSkillPin(
        pending.config,
        pending.skill,
        'durable',
        pending.review.pin,
      );
      return {
        outcome: {
          outcome: 'selected',
          optionId: ToolConfirmationOutcome.ProceedOnce,
        },
      };
    }

    if (chosen === ToolConfirmationOutcome.ProceedOnce) {
      if (pending.review && !pending.review.pin.unchanged()) {
        return { outcome: { outcome: 'cancelled' } };
      }
      recordApprovedSkillPin(
        pending.config,
        pending.skill,
        'once',
        pending.review?.pin,
      );
      return response;
    }

    return { outcome: { outcome: 'cancelled' } };
  }
}
