/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildManagedLoopSkill,
  assertSentinelsExpanded,
  MANAGED_LOOP_PROFILES,
  type ManagedLoopProfile,
} from './managed-loop-skill.js';
import { parseSkillContent } from '../../skill-load.js';
import { compileCron } from '../../../managed-runtime/managed-automation-slots.js';
import { parseCron } from '../../../utils/cronParser.js';

const here = dirname(fileURLToPath(import.meta.url));
const contractsDir = join(here, '../../../managed-runtime/contracts');

/** The raw bundled body + frontmatter description, as the variant generator
 * consumes them (it normalizes internally). The daemon publishes the body
 * trimmed; the bundled-body reference sidecar pins that trimmed wire value
 * against parseSkillContent in its own test below. */
function bundled(): { body: string; description: string } {
  const raw = readFileSync(join(here, 'SKILL.md'), 'utf8');
  const normalized = raw
    .replace(/^/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) throw new Error('SKILL.md frontmatter not found');
  const descLine = match[1]
    .split('\n')
    .find((line) => line.startsWith('description:'));
  if (!descLine) throw new Error('SKILL.md frontmatter has no description');
  return {
    body: match[2],
    description: descLine.slice('description:'.length).trim(),
  };
}

const ASSETS: Record<ManagedLoopProfile, string> = {
  union: 'managed-loop-skill-union.json',
  cron: 'managed-loop-skill-cron.json',
  wakeup: 'managed-loop-skill-wakeup.json',
};

function asset(profile: ManagedLoopProfile): {
  description: string;
  body: string;
} {
  return JSON.parse(readFileSync(join(contractsDir, ASSETS[profile]), 'utf8'));
}

/** The profiles that declare the fixed-interval creator, derived from the
 * shipped bodies rather than a hand-kept pair: the Nd caveat and substitution
 * reach exactly the bodies that teach CronCreate, so a profile added or removed
 * upstream cannot leave these pins iterating a stale list. */
const FIXED_INTERVAL_PROFILES = MANAGED_LOOP_PROFILES.filter((profile) =>
  asset(profile).body.includes('CronCreate'),
);

/** Strip block and line comments from Java source. The files read below carry
 * no string literal containing a comment marker, so both forms strip cleanly. */
function stripJavaComments(javaCode: string): string {
  return javaCode.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/** Single declaration pattern shared by both the reader and the liveness guard
 * so their grammars cannot drift apart. Anchoring the field type rejects a
 * static-block `PROFILE_KEYS = Map.of(...)` assignment whose separate field
 * declaration line would otherwise remain after stripping and read as live. */
const PROFILE_KEYS_DECLARATION =
  /Map<String,\s*String>\s+PROFILE_KEYS\s*=\s*Map\.of\(([\s\S]*?)\);/g;

/** Read the routing DECLARATION, not the selector's control flow. Java routes
 * by looking a profile up in ManagedLoopSkill.PROFILE_KEYS, so there is no
 * if / else-if chain left to re-derive: any behaviour-preserving rewrite of
 * forProfile that still reads PROFILE_KEYS inside ManagedLoopSkill.java
 * (Optional::map, ternary, same-file helper extraction, getOrDefault) stays
 * green. Kept a top-level pure declaration so synthetic declarations can
 * witness every fail-closed branch. */
function declaredRouting(javaCode: string): Map<string, string> {
  const code = stripJavaComments(javaCode);
  const declarations = [...code.matchAll(PROFILE_KEYS_DECLARATION)];
  if (declarations.length === 0) {
    throw new Error(
      'ManagedLoopSkill no longer declares PROFILE_KEYS as Map.of(...); the parity reader must be updated with it',
    );
  }
  if (declarations.length > 1) {
    throw new Error(
      `ManagedLoopSkill declares PROFILE_KEYS ${declarations.length} times`,
    );
  }
  const body = declarations[0]![1]!;
  // Every argument pair inside Map.of(...) must match the exact
  // WorkspaceToolProfiles.<NAME>, "<key>" grammar. Checking the whole body
  // rather than counting mentions or quotes separately leaves no room for any
  // unparsed entry — hyphenated keys, parenthesised keys, string-literal
  // profile keys, alias-spelled entries (`ALIAS, KEY_CONST`), or an empty
  // Map.of() all fail closed here.
  const wholeBody =
    /^\s*WorkspaceToolProfiles\.\w+\s*,\s*"\w+"(?:\s*,\s*WorkspaceToolProfiles\.\w+\s*,\s*"\w+")*\s*$/;
  if (!wholeBody.test(body)) {
    throw new Error(
      'PROFILE_KEYS contains an entry that is not a WorkspaceToolProfiles.<NAME>, "<key>" pair',
    );
  }
  const routed = new Map<string, string>();
  for (const match of body.matchAll(
    /WorkspaceToolProfiles\.(\w+)\s*,\s*"(\w+)"/g,
  )) {
    const [, profile, key] = match;
    // Map.of rejects duplicate keys at class initialisation, so a declaration
    // repeating a profile is one Java would never load. Fail closed rather
    // than certify a mapping the server cannot produce.
    if (routed.has(profile!)) {
      throw new Error(`PROFILE_KEYS declares ${profile} twice`);
    }
    routed.set(profile!, key!);
  }
  return routed;
}

/** Whether ManagedLoopSkill.java actually reads PROFILE_KEYS outside its own
 * declaration (ignoring comments and string literals). Shares
 * PROFILE_KEYS_DECLARATION with declaredRouting and fails closed when the
 * declaration is absent or duplicated (for example a static-block
 * initialisation whose field line would otherwise look like a read). Checking
 * identifier liveness within ManagedLoopSkill.java rather than pinning one
 * call spelling keeps same-file behaviour-preserving rewrites of forProfile
 * green while catching an inline rewrite that leaves PROFILE_KEYS dead data. */
function hasDeclarationRead(javaCode: string): boolean {
  const code = stripJavaComments(javaCode);
  if ([...code.matchAll(PROFILE_KEYS_DECLARATION)].length !== 1) return false;
  const withoutDeclaration = code
    .replace(PROFILE_KEYS_DECLARATION, '')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
  return /\bPROFILE_KEYS\b/.test(withoutDeclaration);
}

/** The profile constants whose own Javadoc declares a /loop creator. Used as a
 * ONE-WAY subset check — documented-loop implies declared — not as an equality
 * oracle. The direction matters: equality reddened on a docs-only reword that
 * dropped the keywords, which is why the equality form was removed; the subset
 * form stays green on that reword (even when every declared creator is
 * reworded) and still reddens when a newly documented creator is forgotten in
 * PROFILE_KEYS. Non-vacuity is witnessed synthetically below rather than via a
 * real-source floor, so a uniform docs-only reword never reddens. */
function documentedLoopProfiles(javaCode: string): string[] {
  return [
    ...javaCode.matchAll(
      // The doc body is tempered so it cannot run past its own `*/` while
      // still accepting wrapped multi-line Javadocs with `*` prefixes; the gap
      // admits line comments and annotations (including one level of balanced
      // parentheses, e.g. `@Audited(by = @Auditor("x"))`) Java allows between
      // a doc and its declaration; and the modifiers accept any
      // public/static/final order.
      /(?:\/\*\*((?:[^*]|\*(?!\/))*)\*\/(?:\s|\/\/[^\n]*|@[A-Za-z_][\w.]*(?:\((?:[^()]|\([^()]*\))*\))?)*)?(?:(?:public|static|final)\s+){3}String\s+(\w+)\s*=/g,
    ),
  ]
    .filter((match) => /loop|cron/i.test(match[1] ?? ''))
    .map((match) => match[2]!);
}

/** The loop.md section of a body, up to the next top-level heading. */
function loopMdSection(body: string): string {
  const start = body.indexOf('## loop.md task-file mode');
  if (start < 0) return '';
  const next = body.indexOf('\n## ', start + 1);
  return body.slice(start, next < 0 ? undefined : next);
}

describe('managed loop skill parity', () => {
  const { body, description } = bundled();

  it.each(MANAGED_LOOP_PROFILES)(
    'the committed %s sidecar equals the generator output byte-for-byte',
    (profile) => {
      // Regenerate after editing SKILL.md:
      //   npx tsx packages/core/src/skills/bundled/loop/regenerate-managed-loop-assets.ts
      // A drift in the bundled source or the committed sidecar reddens this.
      const expected = buildManagedLoopSkill(profile, body, description);
      const committed = asset(profile);
      expect(committed.description).toBe(expected.description);
      expect(committed.body).toBe(expected.body);
    },
  );

  it('the union description is the bundled frontmatter description', () => {
    expect(asset('union').description).toBe(description);
    expect(asset('cron').description).toContain('fixed schedule');
    expect(asset('cron').description).not.toContain('self-paced wakeups');
    expect(asset('wakeup').description).toContain('self-paced wakeups');
    expect(asset('wakeup').description).not.toContain('fixed schedule');
  });

  it('the union body keeps both creators with Managed wording', () => {
    const union = asset('union').body;
    expect(union).toContain('CronCreate');
    expect(union).toContain('LoopWakeup');
    expect(union).toContain('a Managed schedule is always durable');
    expect(union).toContain('runs until cancelled');
    expect(union).not.toContain('defaults to session-only');
    expect(union).not.toContain('7 days after creation');
  });

  it('the cron body names cron creators and never the wakeup creator', () => {
    const cron = asset('cron').body;
    expect(cron).toContain('CronCreate');
    expect(cron).toContain('CronList');
    expect(cron).toContain('CronDelete');
    expect(cron).not.toMatch(/loop_wakeup|LoopWakeup/);
    expect(cron).not.toContain('## Prompt-only self-paced path');
  });

  it('the wakeup body names the wakeup creator and never cron_create', () => {
    const wakeup = asset('wakeup').body;
    expect(wakeup).toContain('LoopWakeup');
    expect(wakeup).toContain('CronList');
    expect(wakeup).toContain('CronDelete');
    expect(wakeup).not.toMatch(/cron_create|CronCreate/);
    expect(wakeup).not.toContain('## Fixed-interval recurring path');
  });

  it('carries the stop rule per profile', () => {
    const pins = [
      'cancel only the wakeup whose prompt matches this loop',
      'a user request to stop, or repeated monitor auto-stop',
    ];
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(asset(profile).body).toContain(
        'is stale: do not resume the task, restart the monitor, or re-arm',
      );
    }
    for (const pin of pins) {
      expect(asset('union').body).toContain(pin);
      expect(asset('wakeup').body).toContain(pin);
      expect(asset('cron').body).not.toContain(pin);
    }
    const fixed =
      'call CronDelete only on the job whose prompt matches this loop';
    expect(asset('union').body).toContain(fixed);
    expect(asset('cron').body).toContain(fixed);
    expect(asset('wakeup').body).not.toContain(fixed);
    // The stored job ID comes first: two loops can share a prompt.
    const byId =
      'call CronDelete with the job ID CronCreate returned. If you no longer have the ID, call CronList and ';
    expect(asset('union').body).toContain(byId + fixed);
    expect(asset('cron').body).toContain(byId + fixed);
    // The cron sidecar also serves hosted-workspace-team-lead/2, which declares
    // `monitor`, so it needs the stale-tick rule as well.
    const stale =
      'Once the deletion succeeded, any later tick of this loop, including a `<task-notification>` from its monitor or agent, is stale';
    expect(asset('union').body).toContain(stale);
    expect(asset('cron').body).toContain(stale);
    // The cron body has no self-paced section for "above" to refer to.
    expect(asset('union').body).toContain(
      '(same rule as above: not a negation',
    );
    expect(asset('cron').body).toContain('stop this loop (not a negation');
    expect(asset('cron').body).not.toContain('same rule as above');
  });

  it('never teaches TaskStop, which no Managed loop profile declares', () => {
    expect(body).toContain('TaskStop');
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(asset(profile).body).not.toMatch(/task_stop|TaskStop/);
    }
    expect(() =>
      buildManagedLoopSkill(
        'cron',
        body.replace('## Input', '## Input\n\nCall TaskStop.'),
        description,
      ),
    ).toThrow('names TaskStop');
  });

  it('no body claims the workspace project loop.md file', () => {
    for (const profile of MANAGED_LOOP_PROFILES) {
      const b = asset(profile).body;
      expect(b).not.toContain('`.qwen/loop.md` (project)');
      expect(b).not.toContain('project wins');
      // The project-path trigger phrase must not be advertised either.
      expect(b).not.toContain('the tasks in .qwen/loop.md');
    }
    // The wakeup fire resolves <QWEN_HOME>/loop.md (every managed deployment
    // sets QWEN_HOME), so the bodies must name that spelling, not ~/.qwen.
    expect(asset('union').body).toContain('$QWEN_HOME/loop.md');
    expect(asset('wakeup').body).toContain('$QWEN_HOME/loop.md');
    expect(asset('union').body).not.toContain('~/.qwen/loop.md');
    expect(asset('wakeup').body).not.toContain('~/.qwen/loop.md');
  });

  it('the bundled-body reference sidecar equals the body the daemon publishes', () => {
    const reference = JSON.parse(
      readFileSync(
        join(contractsDir, 'managed-loop-skill-bundled-body.json'),
        'utf8',
      ),
    );
    // Pin the reference to the producer that actually publishes the wire value
    // (parseSkillContent trims), not to the raw frontmatter remainder: an
    // untrimmed reference never matches a real creation's trimmed body.
    const published = parseSkillContent(
      readFileSync(join(here, 'SKILL.md'), 'utf8'),
      join(here, 'SKILL.md'),
    );
    expect(reference.body).toBe(published.body);
  });

  it('the cron body carries no loop.md task-file mode and no sentinel at all', () => {
    // A cron fire expands no sentinel and the model cannot open the home file,
    // so the cron body must not teach the file mode or any sentinel.
    const cron = asset('cron').body;
    expect(cron).not.toContain('## loop.md task-file mode');
    expect(cron).not.toMatch(/<<[^>]+>>/);
  });

  it('the union loop.md mode is self-paced only (no cron file bullet)', () => {
    const section = loopMdSection(asset('union').body);
    expect(section).toContain('<<loop.md-dynamic>>');
    expect(section).not.toContain('CronCreate');
  });

  it('the cron and union bodies teach no non-expanding cron sentinel', () => {
    for (const profile of ['union', 'cron'] as const) {
      expect(asset(profile).body).not.toMatch(
        /<<loop\.md>>|<<autonomous-loop>>/,
      );
    }
    expect(asset('wakeup').body).toContain('<<loop.md-dynamic>>');
    expect(asset('wakeup').body).toContain('<<autonomous-loop-dynamic>>');
  });

  it('the loop.md fallback/confirmation passage ships exactly once', () => {
    const count = (b: string) => (b.match(/absent at fire time/g) ?? []).length;
    expect(count(asset('union').body)).toBe(1);
    expect(count(asset('wakeup').body)).toBe(1);
    expect(count(asset('cron').body)).toBe(0);
  });

  it('the cron body drops the sentinel-era short-reminder sentence', () => {
    expect(asset('cron').body).not.toContain(
      'later fires send a short reminder',
    );
    expect(asset('union').body).toContain('later fires send a short reminder');
    expect(asset('wakeup').body).toContain('later fires send a short reminder');
  });

  it('no body says midnight local (Managed defaults to UTC)', () => {
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(asset(profile).body).not.toContain('midnight local');
    }
    expect(asset('cron').body).toContain('midnight UTC');
    expect(asset('union').body).toContain('midnight UTC');
  });

  it('the wakeup parsing strips a requested interval and routes interval-only input', () => {
    const wakeup = asset('wakeup').body;
    expect(wakeup).toContain('strip the interval token');
    expect(wakeup).toContain('self-paced follow-ups only');
    // Both the compact and the unit-word "every" forms are honoured.
    expect(wakeup).toContain('every <N> <unit-word>');
    // An interval with no prompt routes to the self-paced autonomous sentinel.
    expect(wakeup).toContain('Interval with no prompt');
    expect(wakeup).toContain('`5m` → self-paced autonomous loop');
  });

  it('pins the shared steward prose to the bundled source per profile', () => {
    const marker =
      'The first immediate check, and each scheduled fire, advance work';
    const idx = body.indexOf(marker);
    expect(idx).toBeGreaterThanOrEqual(0);
    const cut = body.indexOf(' In self-paced mode re-arm', idx);
    const steward = body.slice(idx, cut < 0 ? undefined : cut).trimEnd();
    expect(asset('union').body).toContain(steward);
    expect(asset('wakeup').body).toContain(steward);
    // Cron additionally drops the short-reminder sentence.
    const rem = steward.indexOf(
      ' The first fire (and the first after a compaction) delivers fuller guidance',
    );
    const cronSteward = (rem < 0 ? steward : steward.slice(0, rem)).trimEnd();
    expect(asset('cron').body).toContain(cronSteward);
  });

  it('rejects an unclassified bundled section instead of silently dropping it', () => {
    const withNewSection = `${body}\n## What to do on failure\n\nNew guidance.\n`;
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(() =>
        buildManagedLoopSkill(profile, withNewSection, description),
      ).toThrow(/Unclassified bundled loop section: What to do on failure/);
    }
  });

  it('rejects any sentinel smuggled into the cron body, including -dynamic', () => {
    const mutated = body.replace(
      '# /loop — run a prompt repeatedly',
      '# /loop — run a prompt repeatedly\n\n<<loop.md-dynamic>>',
    );
    expect(() => buildManagedLoopSkill('cron', mutated, description)).toThrow(
      /cron fires expand none: <<loop\.md-dynamic>>/,
    );
  });

  it('rejects an unlisted sentinel in every profile, including wakeup', () => {
    const mutated = body.replace(
      '# /loop — run a prompt repeatedly',
      '# /loop — run a prompt repeatedly\n\n<<autonomous-loop>>',
    );
    expect(mutated).not.toBe(body);
    for (const profile of MANAGED_LOOP_PROFILES) {
      // Each profile is rejected for its own reason: cron expands nothing,
      // the others require allow-list membership.
      expect(() =>
        buildManagedLoopSkill(profile, mutated, description),
      ).toThrow(
        profile === 'cron'
          ? /cron fires expand none: <<autonomous-loop>>/
          : /outside the expanding allow-list: <<autonomous-loop>>/,
      );
    }
  });

  it('throws when the loop.md fallback sentence drifts (fail-closed cut)', () => {
    const mutated = body.replace(
      'is absent at fire time',
      'is missing at fire time',
    );
    expect(mutated).not.toBe(body);
    expect(() => buildManagedLoopSkill('union', mutated, description)).toThrow(
      /absent-file fallback marker/,
    );
  });

  it('throws when the steward re-arm sentence drifts (fail-closed cut)', () => {
    const mutated = body.replace(
      'In self-paced mode re-arm',
      'In self-paced mode rearm',
    );
    expect(mutated).not.toBe(body);
    expect(() => buildManagedLoopSkill('union', mutated, description)).toThrow(
      /self-paced re-arm marker/,
    );
  });

  it('throws when a Parsing rule is added that a profile shell does not carry', () => {
    const mutated = body.replace(
      'Examples:',
      '5. **Stop keyword**: a new rule.\n\nExamples:',
    );
    expect(mutated).not.toBe(body);
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(() =>
        buildManagedLoopSkill(profile, mutated, description),
      ).toThrow(
        new RegExp(
          `Parsing rule not carried into the ${profile} body: Stop keyword`,
        ),
      );
    }
  });

  it('throws when a carried Parsing rule sentence is reworded', () => {
    const mutated = body.replace(
      'Only match when what follows "every" is a time expression',
      'Only match when "every" is followed by a duration',
    );
    expect(mutated).not.toBe(body);
    expect(() => buildManagedLoopSkill('union', mutated, description)).toThrow(
      /Parsing rule not carried into the union body: Trailing "every" clause/,
    );
  });

  it('throws when the short-reminder marker drifts (fail-closed cut, cron)', () => {
    const mutated = body.replace(
      'The first fire (and the first after a compaction) delivers fuller guidance',
      'The first fire (and the first after a compaction) delivers full guidance',
    );
    expect(mutated).not.toBe(body);
    expect(() => buildManagedLoopSkill('cron', mutated, description)).toThrow(
      /short-reminder marker/,
    );
  });

  it('the bundled Parsing section keeps the full rule inventory', () => {
    // The drift guard checks source→body coverage, so a rule DELETED from the
    // bundled source is invisible to it (fewer rules to carry). Pin the rule
    // inventory itself so deleting a rule reddens here instead of silently
    // shrinking the contract.
    const start = body.indexOf('## Parsing');
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = body.slice(start);
    const next = rest.indexOf('\n## ', 1);
    const section = next < 0 ? rest : rest.slice(0, next);
    const rules = [...section.matchAll(/^\d+\. \*\*([^*]+)\*\*/gm)].map(
      (match) => match[1],
    );
    expect(rules).toEqual([
      'Empty input',
      'Leading interval token',
      'Trailing "every" clause',
      'Prompt-only input',
    ]);
  });

  it('each profile shell keeps its own Parsing rule inventory', () => {
    // The bundled inventory above cannot see the managed-only rules the cron
    // and wakeup shells write themselves: deleting the cron shell's "No
    // interval" rule, or renaming wakeup's "Interval requested", would
    // regenerate green. Pin each shell's rule names. The Record is keyed by
    // ManagedLoopProfile, so a new profile cannot skip this pin.
    const expected: Record<ManagedLoopProfile, readonly string[]> = {
      union: [
        'Empty input',
        'Leading interval token',
        'Trailing "every" clause',
        'Prompt-only input',
      ],
      cron: [
        'Leading interval token',
        'Trailing "every" clause',
        'No interval',
      ],
      wakeup: [
        'Empty input',
        'Interval requested',
        'Interval with no prompt',
        'Prompt-only input',
      ],
    };
    for (const profile of MANAGED_LOOP_PROFILES) {
      const text = asset(profile).body;
      const start = text.indexOf('## Parsing');
      expect(start).toBeGreaterThanOrEqual(0);
      const rest = text.slice(start);
      const next = rest.indexOf('\n## ', 1);
      const section = next < 0 ? rest : rest.slice(0, next);
      const rules = [...section.matchAll(/^\d+\. \*\*([^*]+)\*\*/gm)].map(
        (match) => match[1],
      );
      expect({ profile, rules }).toEqual({
        profile,
        rules: [...expected[profile]],
      });
    }
  });

  it('the committed sidecar set equals the declared profile set', () => {
    // The producer derives its targets from MANAGED_LOOP_PROFILES; this pins
    // the other direction — a profile removed without deleting its sidecar
    // (still copied to the Java classpath and served) reddens here. The
    // bundled-body reference is not a profile and is excluded.
    const committed = readdirSync(contractsDir)
      .filter(
        (name) =>
          name.startsWith('managed-loop-skill-') &&
          name.endsWith('.json') &&
          name !== 'managed-loop-skill-bundled-body.json',
      )
      .sort();
    const declared = MANAGED_LOOP_PROFILES.map(
      (profile) => `managed-loop-skill-${profile}.json`,
    ).sort();
    expect(committed).toEqual(declared);
  });

  it('the Java sidecar map and routing serve exactly the declared profile set', () => {
    // Two Java declarations decide whether a profile gets a /loop skill:
    // sidecars() SUPPLIES bodies, PROFILE_KEYS decides which workspace profile
    // reaches one, and forProfile looks the latter up. Pin the supply key set
    // AND the profile→key mapping — a target set alone cannot see two profiles
    // swapping bodies, which would hand a workspace the wrong creators. The
    // Java routing test binds an independent expected map to forProfile()'s
    // runtime behaviour over every declared constant, while this test reads
    // PROFILE_KEYS and checks that ManagedLoopSkill.java reads it outside its
    // declaration. The provenance-only "bundled" key is allowed in sidecars()
    // (it backs the bundled-import comparison, not a tool profile); a
    // creator-less profile is absent from PROFILE_KEYS and receives no skill.
    const javaSource = readFileSync(
      join(
        here,
        '../../../../../managed-agent-server/persistence/src/main/java/com/alibaba/qwen/code/managedagent/persistence/ManagedLoopSkill.java',
      ),
      'utf8',
    );
    // Read code, not prose: a comment that happens to spell a declaration
    // entry must not redden this suite. The file carries no string literal
    // containing a comment marker, so the two comment forms strip cleanly.
    const javaCode = stripJavaComments(javaSource);
    const javaKeys = [...javaCode.matchAll(/"(\w+)",\s*readSidecar\(/g)]
      .map((match) => match[1])
      .filter((key) => key !== 'bundled')
      .sort();
    expect(javaKeys).toEqual([...MANAGED_LOOP_PROFILES].sort());
    const routed = declaredRouting(javaCode);
    // Liveness: PROFILE_KEYS must actually be read outside its declaration, so
    // an inline rewrite of forProfile() that stops consulting the declaration
    // cannot leave it dead data while both suites stay green.
    expect(hasDeclarationRead(javaSource)).toBe(true);
    expect(Object.fromEntries(routed)).toEqual({
      SHELL_V4: 'union',
      FILES_V4: 'cron',
      INTERNAL_TEAM_LEAD_V2: 'cron',
      SHELL_V3: 'wakeup',
    });
    expect([...new Set(routed.values())].sort()).toEqual(
      [...MANAGED_LOOP_PROFILES].sort(),
    );
    // A newly documented creator that nobody declared would otherwise be
    // invisible: the Java test's expected map has no entry for it, so it
    // asserts the null production returns, and this reader sees an unchanged
    // declaration. One-way subset — documented implies declared — catches it
    // without reddening on a docs-only reword (even when every declared
    // creator is reworded). Non-vacuity of documentedLoopProfiles is witnessed
    // synthetically below rather than by a real-source `length > 0` floor.
    const profilesSource = readFileSync(
      join(
        here,
        '../../../../../managed-agent-server/contracts/src/main/java/com/alibaba/qwen/code/managedagent/contracts/workspace/WorkspaceToolProfiles.java',
      ),
      'utf8',
    );
    const undocumented = documentedLoopProfiles(profilesSource).filter(
      (profile) => !routed.has(profile),
    );
    expect(undocumented).toEqual([]);
  });

  it('the documented-creator subset is one-way, witnessed synthetically', () => {
    const declared = new Set(['SHELL_V4', 'FILES_V3']);
    const constant = (doc: string | null, name: string) =>
      `${doc === null ? '' : `/** ${doc} */\n`}public static final String ${name} = "x/1";`;
    // Composed from parts, never patched with String.replace: a drifted target
    // would silently return the untouched source and the assertion would
    // compare the same string twice.
    const build = (parts: string[]) => parts.join('\n');
    const creatorDoc = 'Fixed-interval /loop: plus the cron trio.';
    const rewordedDoc = 'Scheduled automation support.';
    const plainDoc = '#15076: adds todo_write, no creator.';
    const declaredCreator = constant(creatorDoc, 'SHELL_V4');
    const declaredPlain = constant(plainDoc, 'FILES_V3');
    const undeclaredCreator = constant(
      'Self-paced /loop revision.',
      'SHELL_V5',
    );
    const undeclared = (src: string) =>
      documentedLoopProfiles(src).filter((p) => !declared.has(p));
    const baseline = build([declaredCreator, declaredPlain]);
    // Non-vacuity witness: the classifier must actually observe SHELL_V4 on
    // the baseline, so a classifier that matches nothing fails here rather
    // than turning the subset check into expect([]).toEqual([]).
    expect(documentedLoopProfiles(baseline)).toEqual(['SHELL_V4']);
    expect(undeclared(baseline)).toEqual([]);
    // The shape the declaration alone cannot see: a newly documented creator
    // nobody declared.
    const withUndeclared = build([
      declaredCreator,
      declaredPlain,
      undeclaredCreator,
    ]);
    expect(documentedLoopProfiles(withUndeclared)).toEqual([
      'SHELL_V4',
      'SHELL_V5',
    ]);
    expect(undeclared(withUndeclared)).toEqual(['SHELL_V5']);
    // The direction that made the equality form untenable: rewording a
    // DECLARED creator's doc to drop the keywords actually removes SHELL_V4
    // from documentedLoopProfiles (equality would redden), while the one-way
    // subset stays green — even when zero documented creators remain.
    const rewordedOnly = build([
      constant(rewordedDoc, 'SHELL_V4'),
      declaredPlain,
    ]);
    expect(documentedLoopProfiles(rewordedOnly)).toEqual([]);
    expect(undeclared(rewordedOnly)).toEqual([]);
    const rewordedWithUndeclared = build([
      constant(rewordedDoc, 'SHELL_V4'),
      declaredPlain,
      undeclaredCreator,
    ]);
    expect(documentedLoopProfiles(rewordedWithUndeclared)).toEqual([
      'SHELL_V5',
    ]);
    expect(undeclared(rewordedWithUndeclared)).toEqual(['SHELL_V5']);
    // The residual direction, measured: rewording a NON-creator's doc to ADD
    // the keywords does redden, because the guard reads prose. Disclosed in the
    // design record rather than claimed away.
    expect(
      undeclared(
        build([
          declaredCreator,
          constant('Reads files. Not a cron tool provider.', 'MCP'),
          undeclaredCreator,
        ]),
      ),
    ).toEqual(['MCP', 'SHELL_V5']);
    // A constant with no doc at all is not classified either way.
    expect(documentedLoopProfiles(constant(null, 'MCP'))).toEqual([]);
    expect(undeclared(constant(null, 'MCP'))).toEqual([]);
    // The doc capture is tempered so it cannot run past its own `*/`, and the
    // gap admits the line comments Java allows between a doc and its
    // declaration. Each shape below is a distinct capture failure the earlier
    // rounds measured; they are kept because the classifier is kept.
    expect(
      documentedLoopProfiles(
        build([
          '/** Self-paced /loop revision. */',
          '/** #15076: adds todo_write, no creator. */',
          'public static final String MCP = "x/1";',
        ]),
      ),
    ).toEqual([]);
    expect(
      documentedLoopProfiles(
        build([
          '/** Fixed-interval /loop: plus cron. */',
          '/* not a doc */',
          'public static final String MCP = "x/1";',
        ]),
      ),
    ).toEqual([]);
    expect(
      documentedLoopProfiles(
        build([
          '/** Fixed-interval /loop: plus cron. */',
          '// rollout note',
          'public static final String SHELL_V5 = "x/1";',
        ]),
      ),
    ).toEqual(['SHELL_V5']);
    // Real WorkspaceToolProfiles docs wrap across lines with `*` prefixes:
    // this directly witnesses the `\*(?!\/)` branch of the tempered capture,
    // which single-line fixtures never reach.
    expect(
      documentedLoopProfiles(
        build([
          '/**',
          ' * Fixed-interval /loop revision:',
          ' * plus the cron trio.',
          ' */',
          'public static final String SHELL_V5 = "x/1";',
        ]),
      ),
    ).toEqual(['SHELL_V5']);
    // Annotations between the Javadoc and the constant, and alternative valid
    // Java modifier orderings, must still be classified rather than silently
    // leaving the one-way subset green.
    expect(
      documentedLoopProfiles(
        build([
          '/** Fixed-interval /loop: plus cron. */',
          '@Deprecated',
          '@SuppressWarnings("unused")',
          '@Audited(by = @Auditor("x"))',
          'public static final String SHELL_V5 = "x/1";',
        ]),
      ),
    ).toEqual(['SHELL_V5']);
    expect(
      documentedLoopProfiles(
        build([
          '/** Fixed-interval /loop: plus cron. */',
          'public final static String SHELL_V5 = "x/1";',
          '/** Self-paced /loop revision. */',
          'static public final String SHELL_V6 = "x/2";',
        ]),
      ),
    ).toEqual(['SHELL_V5', 'SHELL_V6']);
  });

  it('the declaration reader is comment-blind and fails closed, witnessed synthetically', () => {
    const entries = [
      'WorkspaceToolProfiles.SHELL_V4, "union"',
      'WorkspaceToolProfiles.FILES_V4, "cron"',
      'WorkspaceToolProfiles.INTERNAL_TEAM_LEAD_V2, "cron"',
      'WorkspaceToolProfiles.SHELL_V3, "wakeup"',
    ];
    // Composed, not patched: a String.replace whose target drifted would
    // silently return the untouched declaration and the positive assertions
    // below would compare an unmodified mapping, witnessing nothing.
    const build = (lines: string[]) =>
      [
        'private static final Map<String, String> PROFILE_KEYS = Map.of(',
        ...lines.map((line, i) =>
          i === lines.length - 1 ? `        ${line});` : `        ${line},`,
        ),
      ].join('\n');
    const declaration = build(entries);
    const expected = {
      SHELL_V4: 'union',
      FILES_V4: 'cron',
      INTERNAL_TEAM_LEAD_V2: 'cron',
      SHELL_V3: 'wakeup',
    };
    expect(Object.fromEntries(declaredRouting(declaration))).toEqual(expected);
    // A commented-out entry must not be read. The comment sits INSIDE the
    // declaration body without a stray comma outside the comment: a comment
    // before `Map.of(` is outside the captured group and proves nothing.
    const inside = (comment: string) =>
      [
        'private static final Map<String, String> PROFILE_KEYS = Map.of(',
        `        ${comment}`,
        ...entries.map((line, i) =>
          i === entries.length - 1 ? `        ${line});` : `        ${line},`,
        ),
      ].join('\n');
    expect(
      Object.fromEntries(
        declaredRouting(inside('// WorkspaceToolProfiles.READ, "cron",')),
      ),
    ).toEqual(expected);
    expect(
      Object.fromEntries(
        declaredRouting(inside('/* WorkspaceToolProfiles.READ, "cron", */')),
      ),
    ).toEqual(expected);
    // Map.of rejects a duplicate key at class initialisation, so a repeated
    // profile is a declaration Java would never load: fail closed rather than
    // pick a winner the server cannot produce.
    expect(() =>
      declaredRouting(
        build([...entries, 'WorkspaceToolProfiles.SHELL_V4, "cron"']),
      ),
    ).toThrow(/declares SHELL_V4 twice/);
    // Any entry that does not match WorkspaceToolProfiles.<NAME>, "<key>"
    // fails closed under the whole-body grammar — hyphenated key,
    // parenthesised key, string-literal profile key, alias-spelled entry, or
    // an empty Map.of().
    const invalidEntry = /not a WorkspaceToolProfiles\.<NAME>, "<key>" pair/;
    expect(() =>
      declaredRouting(
        build([
          entries[0]!,
          'WorkspaceToolProfiles.FILES_V4, "cron-2"',
          entries[2]!,
          entries[3]!,
        ]),
      ),
    ).toThrow(invalidEntry);
    expect(() =>
      declaredRouting(
        build([
          'WorkspaceToolProfiles.SHELL_V4, "un(ion)"',
          entries[1]!,
          entries[2]!,
          entries[3]!,
        ]),
      ),
    ).toThrow(invalidEntry);
    expect(() =>
      declaredRouting(
        build([...entries, '"hosted-workspace-team-lead/3", "union"']),
      ),
    ).toThrow(invalidEntry);
    expect(() =>
      declaredRouting(build([...entries, 'SOME_ALIAS, CRON_KEY'])),
    ).toThrow(invalidEntry);
    expect(() =>
      declaredRouting(
        'private static final Map<String, String> PROFILE_KEYS = Map.of();',
      ),
    ).toThrow(invalidEntry);
    // A second declaration in the same file fails closed instead of letting
    // the first match shadow the second.
    expect(() => declaredRouting(`${declaration}\n${declaration}`)).toThrow(
      /declares PROFILE_KEYS 2 times/,
    );
    // A selector rewritten without the declaration leaves nothing to read:
    // the reader names that rather than returning an empty mapping that
    // would silently satisfy a subset assertion.
    expect(() =>
      declaredRouting('String key = switch (profile) { default -> null; };'),
    ).toThrow(/no longer declares PROFILE_KEYS/);
    // Liveness: any same-file rewrite of forProfile that still reads
    // PROFILE_KEYS stays live, while an inline bypass (even with a comment or
    // string mentioning PROFILE_KEYS) or a static-block declaration fails
    // closed.
    expect(
      hasDeclarationRead(
        `${declaration}\nString k = Optional.ofNullable(p).map(PROFILE_KEYS::get).orElse(null);`,
      ),
    ).toBe(true);
    expect(
      hasDeclarationRead(
        `${declaration}\n// PROFILE_KEYS\nString k = "PROFILE_KEYS";`,
      ),
    ).toBe(false);
    expect(
      hasDeclarationRead(
        'private static final Map<String, String> PROFILE_KEYS;\nstatic { PROFILE_KEYS = Map.copyOf(m); }',
      ),
    ).toBe(false);
    expect(
      hasDeclarationRead(
        'private static final Map<String, String> PROFILE_KEYS;\nstatic { PROFILE_KEYS = Map.of(WorkspaceToolProfiles.SHELL_V4, "union"); }',
      ),
    ).toBe(false);
    expect(
      hasDeclarationRead(
        `${declaration}\n${declaration}\nPROFILE_KEYS.get(p);`,
      ),
    ).toBe(false);
  });

  it('the Nd month-boundary caveat matches the Managed slot compiler', () => {
    // The caveat flows verbatim from SKILL.md (no substitution), so deleting
    // or rewording it would otherwise regenerate green. Its arithmetic is
    // DERIVED from compileCron — the TypeScript twin of the Java CronSlots
    // scanner that actually fires a Managed schedule — instead of restated as
    // prose, so a wrong bound or a wrong example gap reddens even when the pin
    // text is updated to match it. The N ≤ 31 off-by-one survived two review
    // rounds precisely because nothing computed the bound. utils/cronParser
    // serves the local CLI scheduler, not this one: a Managed slot-semantics
    // change would leave that parser (and a pin derived from it) untouched.
    const daySet = (step: number): ReadonlySet<number> =>
      compileCron(`0 0 */${step} * *`).dayOfMonth;
    // The day-of-month field is [1, 31] and a step past 31 collects day 1
    // alone, so scanning 1..31 covers every distinct day set.
    let maxStep = 1;
    for (let step = 1; step <= 31; step += 1) {
      if (daySet(step).size > 1) maxStep = step;
    }
    const exampleDays = [...daySet(2)];
    const lastFire = (monthLength: number): number =>
      Math.max(...exampleDays.filter((day) => day <= monthLength));
    // The boundary gap runs from the month's last fire to the next month's
    // day 1, which the step always collects.
    const boundaryGap = (monthLength: number): number =>
      monthLength - lastFire(monthLength) + 1;
    const ordinal = (day: number): string => {
      const teen = day % 100 >= 11 && day % 100 <= 13;
      return `${day}${teen ? 'th' : (['th', 'st', 'nd', 'rd'][day % 10] ?? 'th')}`;
    };
    // The caveat also reaches the local CLI scheduler, whose CronCreate
    // validates with utils/cronParser. Bind the two evaluators: they expand
    // */N identically today, and a divergence must redden here rather than
    // leave one scheduler teaching a cadence the other does not honour.
    for (let step = 1; step <= 31; step += 1) {
      expect([...parseCron(`0 0 */${step} * *`).dayOfMonth].sort()).toEqual(
        [...daySet(step)].sort(),
      );
    }
    for (const profile of FIXED_INTERVAL_PROFILES) {
      const text = asset(profile).body;
      expect(text).toContain('day-of-month step, not a rolling N-day cadence');
      expect(text).toContain('at most N days');
      expect(text).toContain(`Keep N ≤ ${maxStep}`);
      // Each worked example is asserted as ONE clause, so a gap cannot be
      // swapped between the two month lengths: separate presence checks
      // would both still pass while the pairing taught the wrong arithmetic.
      expect(text).toContain(
        `in a 30-day month \`*/2\` fires on the ${ordinal(lastFire(30))} then the 1st — a ${boundaryGap(30)}-day gap`,
      );
      expect(text).toContain(
        `in a 31-day month on the ${ordinal(lastFire(31))} then the 1st — a ${boundaryGap(31)}-day gap`,
      );
    }
  });

  it('the managed Nd table cell keeps the corrected substitution', () => {
    // The managed-side half of the Nd fix is the sub() that rewrites the
    // table row; reverting its replacement string and regenerating would
    // otherwise teach "every N days" again with every gate green. Pin the
    // substituted cell and forbid the pre-fix wording.
    // The derivation itself is pinned: a body that stopped teaching CronCreate
    // would silently shrink the set and leave these pins iterating fewer
    // profiles, so the expected membership is asserted, not assumed.
    expect([...FIXED_INTERVAL_PROFILES].sort()).toEqual(['cron', 'union']);
    for (const profile of FIXED_INTERVAL_PROFILES) {
      const text = asset(profile).body;
      expect(text).toContain('midnight UTC on days 1, 1+N, … of each month');
      // The carried-over timezone clause is model-facing content in its own
      // right: it is the only text telling the model that UTC midnight is not
      // the user's local midnight, and no other assertion reads it.
      expect(text).toContain(
        "(pass the user's IANA `timezone` for local midnight)",
      );
      expect(text).not.toContain('every N days');
    }
    // The bundled source row is pinned directly too. sub() is fail-closed on
    // its exact text, so a reworded row already reddens the parity build — but
    // a coordinated edit of the row AND sub()'s source string would agree and
    // slip through, so the source semantics are asserted here as well.
    expect(body).toContain('midnight local on days 1, 1+N, … of each month');
    expect(body).not.toContain('every N days');
  });

  it('the sentinel guard is an allow-list, so a new sentinel ships red', () => {
    // Only the two wakeup-expanded -dynamic forms may appear in a union or
    // wakeup body; cron may carry none. A deny-list of known non-expanding
    // forms would let a newly added sentinel slip through.
    expect(() =>
      assertSentinelsExpanded(
        'uses <<loop.md-dynamic>> and <<autonomous-loop-dynamic>>',
        'union',
      ),
    ).not.toThrow();
    expect(() =>
      assertSentinelsExpanded('uses <<loop.md-dynamic>>', 'wakeup'),
    ).not.toThrow();
    expect(() =>
      assertSentinelsExpanded('no sentinels here', 'cron'),
    ).not.toThrow();
    // An unknown sentinel is reported as unlisted, not as "non-expanding":
    // the allow-list establishes membership, and nothing here checks whether
    // an unknown token expands somewhere else.
    expect(() =>
      assertSentinelsExpanded('teaches <<brand-new-sentinel>>', 'union'),
    ).toThrow(/outside the expanding allow-list: <<brand-new-sentinel>>/);
    expect(() =>
      assertSentinelsExpanded('teaches <<brand-new-sentinel>>', 'wakeup'),
    ).toThrow(/outside the expanding allow-list/);
    expect(() =>
      assertSentinelsExpanded('teaches <<loop.md>>', 'union'),
    ).toThrow(/outside the expanding allow-list: <<loop\.md>>/);
    expect(() =>
      assertSentinelsExpanded('teaches <<loop.md-dynamic>>', 'cron'),
    ).toThrow(/cron fires expand none: <<loop\.md-dynamic>>/);
  });

  it('the sentinel guard runs on the assembled body at its call site', () => {
    // The isolated-helper test above would still pass if a later edit inlined
    // a deny-list back into buildManagedLoopSkill and left the export unused.
    // Inject a brand-new sentinel into the Input section (carried verbatim
    // into every profile body) and require the real build to reject it, so the
    // call site itself is load-bearing.
    const mutated = body.replace(
      '## Input',
      '## Input\n\nArm <<brand-new-sentinel>>.',
    );
    expect(mutated).not.toBe(body);
    for (const profile of MANAGED_LOOP_PROFILES) {
      expect(() =>
        buildManagedLoopSkill(profile, mutated, description),
      ).toThrow(
        profile === 'cron'
          ? /cron fires expand none: <<brand-new-sentinel>>/
          : /outside the expanding allow-list: <<brand-new-sentinel>>/,
      );
    }
  });
});
