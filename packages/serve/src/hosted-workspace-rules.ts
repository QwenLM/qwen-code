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
const RULE_TIME_LIMIT_MS = 100;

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
function withinTimeLimit<T>(run: () => T): T | undefined {
  sandbox ??= createContext({});
  sandbox['run'] = run;
  try {
    return script.runInContext(sandbox, { timeout: RULE_TIME_LIMIT_MS }) as T;
  } catch {
    return undefined;
  } finally {
    sandbox['run'] = undefined;
  }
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

/** The rules in order, without the ones that no longer fit into the layer. */
function rulesSection(rules: readonly RuleFile[]): string[] {
  const shown: string[] = [];
  const left: string[] = [];
  let bytes = 0;
  for (const rule of rules) {
    const text = formatRules([rule], '');
    const length = Buffer.byteLength(text);
    if (bytes + length > MAX_LAYER_BYTES) {
      left.push(rule.filePath);
    } else {
      bytes += length;
      shown.push(text);
    }
  }
  return left.length
    ? [
        ...shown,
        `Rules not shown because of the context limit: ${left.join(', ')}`,
      ]
    : shown;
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
  private readonly baselineSection: readonly string[];
  private readonly conditional = new Map<string, ConditionalRule>();
  private readonly tooComplex: string[] = [];

  private constructor(
    private readonly session: ManagedSession,
    files: ReadonlyArray<{ name: string; text: string }>,
    private activeNames: readonly string[],
  ) {
    const baseline: RuleFile[] = [];
    for (const { name, text } of files) {
      const parsed = withinTimeLimit(() => {
        const rule = parseRuleFile(text, name);
        return { rule, matches: rule?.paths && compileRulePaths(rule) };
      });
      if (!parsed) this.tooComplex.push(name);
      else if (parsed.rule && parsed.matches)
        this.conditional.set(name, {
          rule: parsed.rule,
          matches: parsed.matches,
        });
      else if (parsed.rule) baseline.push(parsed.rule);
    }
    this.baselineSection = rulesSection(baseline);
  }

  static async open(
    ref: ManagedSessionDurableRef,
    session: ManagedSession,
  ): Promise<HostedWorkspaceRules> {
    const text = await readHostedInstructions(ref, session.resources);
    const state = session.authority.domainRecord('rules_state');
    const active = state
      ? parseHostedRulesState(
          JSON.parse(
            (await session.resources.read(state.recordRef)).toString('utf8'),
          ),
        )
      : [];
    return new HostedWorkspaceRules(session, parseHostedRules(text!), active);
  }

  get baseline(): string {
    return [
      ...this.baselineSection,
      ...(this.tooComplex.length
        ? [
            `Rules not used because they are too complex: ${this.tooComplex.join(', ')}`,
          ]
        : []),
    ].join('\n\n');
  }

  get active(): string {
    return rulesSection(
      this.activeNames.flatMap((name) => {
        const rule = this.conditional.get(name)?.rule;
        return rule ? [rule] : [];
      }),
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
    const matched: string[] = [];
    for (const [name, { matches }] of inactive) {
      const match = withinTimeLimit(() => projectPaths.some(matches));
      if (match) matched.push(name);
      if (match === undefined) {
        this.conditional.delete(name);
        this.tooComplex.push(name);
        await setImmediate();
      }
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
