/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { posix } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createContext, Script, type Context } from 'node:vm';
import type { Part } from '@google/genai';
import {
  compileRulePaths,
  formatRules,
  parseRuleFile,
  type RuleFile,
} from '@qwen-code/qwen-code-core/config/rulesDiscovery.js';
import { extractToolFilePaths } from '@qwen-code/qwen-code-core/core/coreToolScheduler.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { readHostedInstructions } from './hosted-agent-definition.js';
import { HOSTED_TOOL_RESULT_SCHEME } from './hosted-tool-result-reference.js';

const MAX_LAYER_BYTES = 64 * 1024;
const NOT_SHOWN = 'Rules not shown because of the context limit: ';
const TOO_SLOW = 'Rules not used because checking them takes too long: ';
/** The first try is short, so that slow rules leave time for all the others. */
const TRY_LIMITS_MS = [5, 100];
const SLICE_LIMIT_MS = 100;
const TOTAL_LIMIT_MS = 1_000;

interface ConditionalRule {
  readonly rule: RuleFile;
  readonly matches: (projectPath: string) => boolean;
}

const script = new Script('run()');
let sandbox: Context | undefined;

/**
 * Many tenants share this process, and a glob or a file that a tenant wrote can
 * keep a regular expression busy for hours. Only a `vm` timeout can stop one.
 */
function withinTimeLimit<T>(run: () => T, timeout: number): T | undefined {
  sandbox ??= createContext({});
  sandbox['run'] = run;
  try {
    return script.runInContext(sandbox, { timeout }) as T;
  } catch {
    return undefined;
  } finally {
    sandbox['run'] = undefined;
  }
}

/**
 * The results of the rules that passed the check within the limits. A machine
 * can stall in any try, so a rule gets a second one, and a stall uses up only a
 * part of the total.
 */
async function checkRules<R, T>(
  rules: readonly R[],
  check: (rule: R) => T,
): Promise<Map<R, T>> {
  const results = new Map<R, T>();
  let total = 0;
  let slice = 0;
  for (const tryLimit of TRY_LIMITS_MS) {
    for (const rule of rules) {
      const limit = Math.min(tryLimit, Math.floor(TOTAL_LIMIT_MS - total));
      if (results.has(rule) || limit < 1) continue;
      if (slice + limit > SLICE_LIMIT_MS) {
        await setImmediate();
        slice = 0;
      }
      const started = performance.now();
      const result = withinTimeLimit(() => check(rule), limit);
      const elapsed = performance.now() - started;
      total += Math.min(elapsed, SLICE_LIMIT_MS);
      slice += elapsed;
      if (result !== undefined) results.set(rule, result);
    }
  }
  return results;
}

export function parseHostedRules(
  text: string,
): Array<{ name: string; text: string }> {
  const files = (JSON.parse(text) as { files?: unknown } | null)?.files;
  if (
    !Array.isArray(files) ||
    files.some(
      (file) => typeof file?.name !== 'string' || typeof file.text !== 'string',
    )
  )
    throw new Error('Stored Workspace rules are invalid.');
  return files;
}

/** The names in a `rules_state` record. */
export function parseHostedRulesState(record: unknown): string[] {
  const active = (record as { active?: unknown } | null)?.active;
  if (
    !Array.isArray(active) ||
    active.some((name) => typeof name !== 'string') ||
    new Set(active).size !== active.length
  )
    throw new Error('Stored active rules are invalid.');
  return active;
}

/** The bytes of a text and of the separator after it. */
const bytesOf = (text: string) => Buffer.byteLength(text) + 2;

/**
 * The rules in order, without the ones that no longer fit into the layer. Each
 * of `names` keeps its room in the lines that name rules until its rule is
 * shown, so the layer stays within the limit whichever rules they name.
 */
function rulesSection(
  rules: readonly RuleFile[],
  names: readonly string[],
): string[] {
  const shown: string[] = [];
  const left: string[] = [];
  let bytes = [NOT_SHOWN, TOO_SLOW, ...names]
    .map(bytesOf)
    .reduce((sum, length) => sum + length);
  for (const rule of rules) {
    const text = formatRules([rule], '');
    const length = bytesOf(text) - bytesOf(rule.filePath);
    if (bytes + length > MAX_LAYER_BYTES) {
      left.push(rule.filePath);
    } else {
      bytes += length;
      shown.push(text);
    }
  }
  return left.length ? [...shown, NOT_SHOWN + left.join(', ')] : shown;
}

/** The project paths that the successful calls of one batch named. */
function touchedPaths(
  calls: readonly Part[],
  results: readonly Part[],
): string[] {
  const succeeded = new Set(
    results.flatMap(({ functionResponse: result }) =>
      result?.id && result.response && !('error' in result.response)
        ? [result.id]
        : [],
    ),
  );
  return calls
    .flatMap(({ functionCall: call }) =>
      call?.id &&
      call.name &&
      succeeded.has(call.id) &&
      call.args?.['extension_source'] === undefined
        ? extractToolFilePaths(call.name, call.args)
        : [],
    )
    .filter(
      (path) =>
        !path.startsWith(HOSTED_TOOL_RESULT_SCHEME) && !posix.isAbsolute(path),
    );
}

/** The rules a Session pinned at its creation, and the ones it activated. */
export class HostedWorkspaceRules {
  private constructor(
    private readonly session: ManagedSession,
    private readonly baselineSection: readonly string[],
    private readonly conditional: Map<string, ConditionalRule>,
    private readonly tooSlow: string[],
    private activeNames: readonly string[],
  ) {}

  static async open(
    ref: ManagedSessionDurableRef,
    session: ManagedSession,
  ): Promise<HostedWorkspaceRules> {
    const text = await readHostedInstructions(ref, session.resources);
    const files = parseHostedRules(text!);
    const state = session.authority.domainRecord('rules_state');
    const active = state
      ? parseHostedRulesState(
          JSON.parse(
            (await session.resources.read(state.recordRef)).toString('utf8'),
          ),
        )
      : [];
    const parsed = await checkRules(files, (file) => {
      const rule = parseRuleFile(file.text, file.name);
      return { rule, matches: rule?.paths && compileRulePaths(rule) };
    });
    const baseline: RuleFile[] = [];
    const conditional = new Map<string, ConditionalRule>();
    const tooSlow: string[] = [];
    for (const file of files) {
      const result = parsed.get(file);
      if (!result) tooSlow.push(file.name);
      else if (result.rule && result.matches)
        conditional.set(file.name, {
          rule: result.rule,
          matches: result.matches,
        });
      else if (result.rule) baseline.push(result.rule);
    }
    const names = files.map(({ name }) => name);
    return new HostedWorkspaceRules(
      session,
      rulesSection(baseline, names),
      conditional,
      tooSlow,
      active,
    );
  }

  get baseline(): string {
    return [
      ...this.baselineSection,
      ...(this.tooSlow.length ? [TOO_SLOW + this.tooSlow.join(', ')] : []),
    ].join('\n\n');
  }

  get active(): string {
    return rulesSection(
      this.activeNames.flatMap((name) => {
        const rule = this.conditional.get(name)?.rule;
        return rule ? [rule] : [];
      }),
      [...this.conditional.keys()],
    ).join('\n\n');
  }

  /**
   * Activates the rules that a batch of saved tool calls matches. Repeating it
   * for the same batch changes nothing, so a recovery just calls it again.
   */
  async activate(
    calls: readonly Part[],
    results: readonly Part[],
    workingDirectory: () => Promise<string>,
  ): Promise<void> {
    const inactive = [...this.conditional].filter(
      ([name]) => !this.activeNames.includes(name),
    );
    const paths = inactive.length ? touchedPaths(calls, results) : [];
    if (!paths.length) return;
    const directory = await workingDirectory();
    const projectPaths = paths
      .map((path) => posix.join(directory, path).replace(/\/$/, ''))
      .filter((path) => !/^\.\.?$|^\.\.\//.test(path));
    if (!projectPaths.length) return;
    const checked = await checkRules(inactive, ([, { matches }]) =>
      projectPaths.some(matches),
    );
    const matched: string[] = [];
    for (const rule of inactive) {
      const [name] = rule;
      if (checked.get(rule)) matched.push(name);
      if (checked.has(rule)) continue;
      this.conditional.delete(name);
      this.tooSlow.push(name);
    }
    if (!matched.length) return;
    const active = [...this.activeNames, ...matched];
    const contentDigest = managedToolDigest({ active });
    await this.session.authority.commitDomainRecord(
      {
        operation: 'activateWorkspaceRules',
        commandId: `rules:${contentDigest}`,
        sessionKey: this.session.authority.sessionHeader.sessionKey,
        contentDigest,
      },
      { domain: 'rules_state', content: { active } },
      { class: 'trusted_entry' },
    );
    this.activeNames = active;
  }
}
