/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createSourceFile,
  forEachChild,
  isCallExpression,
  isImportDeclaration,
  isNamedImports,
  isNumericLiteral,
  isObjectLiteralExpression,
  isPropertyAssignment,
  isStringLiteral,
  ScriptTarget,
  type CallExpression,
  type Node,
} from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { MAX_READY_PROMPT_BUDGET_MS } from '../../integration-tests/ready-prompt-budget.js';

// A wait ceiling is invisible on a green run: the editor-parity repaints land
// in well under a second locally, so nothing here observes #17544's CI expiry,
// and whether that expiry is a pool stall or an ink-leg render defect is still
// open on the issue. This pins the executed budget, not that verdict, where
// test:scripts collects it on every PR.
//
// The budgets are imported and executed, not matched against the suite's
// text: a source pin greens on a commented-out copy and reds on a
// behaviour-identical reformat. Same shape as ready-prompt-budget.test.ts.
//
// Whole runner environments, like the process.env the suite passes: a CI tier
// carries Actions' CI=true beside the runner marker.
const SELF_HOSTED = { CI: 'true', RUNNER_ENVIRONMENT: 'self-hosted' };
const SELF_HOSTED_DOCKER = { ...SELF_HOSTED, QWEN_SANDBOX: 'docker' };

async function budgetsIn(ci: boolean) {
  vi.stubEnv('CI', ci ? 'true' : '');
  vi.resetModules();
  return import(
    '../../integration-tests/interactive/tui-editor-parity-budget.js'
  );
}

const repoRoot = resolve(import.meta.dirname, '../..');
const rawSource = readFileSync(
  join(repoRoot, 'integration-tests/interactive/tui-editor-parity.test.ts'),
  'utf8',
);
const FOCUS_PIN = /^\s*(?:it|describe|test)\s*\.\s*(?:only|skip|todo)\s*\(/m;

// Registrations come from the parse tree, not from a line spelling: this
// suite also registers cases inside for loops, and a ceiling can ride in an
// options object as well as in a bare third argument.
const TEST_CALLEE = /^(?:it|test|describe)(?:\.\w+)?$/;
function testCalls(text: string): CallExpression[] {
  const tree = createSourceFile('suite.ts', text, ScriptTarget.Latest, true);
  const calls: CallExpression[] = [];
  const visit = (node: Node) => {
    if (isCallExpression(node) && TEST_CALLEE.test(node.expression.getText()))
      calls.push(node);
    forEachChild(node, visit);
  };
  visit(tree);
  return calls;
}
const calls = testCalls(rawSource);

// What the suite binds, not what the module exports: a local
// createUntil(12_000) beside a dropped import reverts the ceiling with every
// budget assertion still green.
function budgetImports(): string[] {
  const tree = createSourceFile(
    'suite.ts',
    rawSource,
    ScriptTarget.Latest,
    true,
  );
  return tree.statements.flatMap((stmt) =>
    isImportDeclaration(stmt) &&
    isStringLiteral(stmt.moduleSpecifier) &&
    stmt.moduleSpecifier.text === './tui-editor-parity-budget.js' &&
    stmt.importClause?.namedBindings &&
    isNamedImports(stmt.importClause.namedBindings)
      ? stmt.importClause.namedBindings.elements.map(
          (element) => (element.propertyName ?? element.name).text,
        )
      : [],
  );
}

function permissionsCases(parsed: CallExpression[]) {
  return parsed.flatMap((call) => {
    const [name] = call.arguments;
    return name && isStringLiteral(name) && name.text.startsWith('permissions-')
      ? [{ name: name.text, call }]
      : [];
  });
}

// A literal ceiling in either spelling vitest accepts: a bare number, or a
// `timeout: <number>` options object.
function literalCeiling(arg: Node): boolean {
  return (
    isNumericLiteral(arg) ||
    (isObjectLiteralExpression(arg) &&
      arg.properties.some(
        (prop) =>
          isPropertyAssignment(prop) &&
          prop.name.getText() === 'timeout' &&
          isNumericLiteral(prop.initializer),
      ))
  );
}

describe('tui-editor-parity wait ceiling (#17544)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.resetModules();
  });

  it('keeps the mid-turn repaint wait at the original budget, scaled for CI', async () => {
    const { WAIT_LOCAL_MS, until } = await budgetsIn(true);
    const { scaledWait } = await import(
      '../../integration-tests/interactive/wait.js'
    );
    const ciWaitMs = scaledWait(WAIT_LOCAL_MS);
    // #17544's failing waits poll client-only transitions, so a raise cannot
    // fix them and is withdrawn; this holds the suite's original budget.
    expect(ciWaitMs).toBe(36_000);

    // A case spends its boot window before the wait starts, so the pair must
    // fit the per-test default together; otherwise a stalled repaint dies as
    // vitest's bare "Test timed out" with no until label. The config's own
    // value, so lowering it moves this bound too.
    const { default: config } = await import(
      '../../integration-tests/vitest.config.js'
    );
    expect(MAX_READY_PROMPT_BUDGET_MS + ciWaitMs).toBeLessThan(
      config.test?.testTimeout ?? 0,
    );

    expect(budgetImports().sort()).toEqual(['permissionsCaseOptions', 'until']);

    // The helper the suite really polls with, measured rather than re-spelled:
    // wiring it to a smaller budget than WAIT_LOCAL_MS reds here.
    vi.useFakeTimers();
    const start = Date.now();
    const expiry = until(() => false, 'repaint').then(
      () => -1,
      () => Date.now() - start,
    );
    await vi.advanceTimersByTimeAsync(ciWaitMs);
    expect(await expiry).toBe(ciWaitMs);
  });

  it('keeps every per-case ceiling at the documented tier, enabled and unretried', async () => {
    // The figures both design versions advertise, matched as whole objects:
    // an undocumented cut of the repaint multiplier, a dropped retry: 0 or a
    // skip key in any position reds here. The CI tiers lead so a multiplier
    // cut reports a documented figure, and each tier runs with the ambient CI
    // stubbed the other way, so a process.env read reds here too.
    const ci = await budgetsIn(false);
    const noAk = ci.permissionsCaseOptions(SELF_HOSTED);
    expect(noAk).toEqual({
      timeout: 258_000,
      retry: 0,
    });
    expect(ci.permissionsCaseOptions(SELF_HOSTED_DOCKER)).toEqual({
      timeout: 348_000,
      retry: 0,
    });
    const local = await budgetsIn(true);
    expect(local.permissionsCaseOptions({})).toEqual({
      timeout: 126_000,
      retry: 0,
    });

    // The set the design doc's contract needs, not a count of whatever the
    // file happens to register: deleting the case that carries the "must
    // still exit" half reds here.
    const cases = permissionsCases(calls);
    expect(cases.map(({ name }) => name)).toEqual([
      'permissions-edits-and-completes-without-model',
      'permissions-clear-undo-replace-without-model',
      'permissions-second-control-c-exits-without-model',
    ]);
    // The required no-AK gate runs this whole file in one shard inside a
    // 20-minute step (.github/workflows/ci.yml, pinned by
    // scripts/tests/no-ak-integration-ci.test.js), so the ceilings together
    // must fit it: a re-raised wait reds here instead of killing that step
    // mid-run with no per-case evidence.
    expect(cases.length * noAk.timeout).toBeLessThanOrEqual(20 * 60_000);
    // The TUI parity workflow runs this file in three serial legs with
    // --retry=0, so the same ceilings are spent nine times inside that job.
    // Keep the job's own timeout above the worst case, or a fully stalled run
    // is killed at job level with no per-case evidence. The overhead is the
    // measured non-leg time of run 46855891552 (2151 s job minus the 1146 s
    // acceptance step = 1005 s), rounded up for setup variance.
    const workflow = parseYaml(
      readFileSync(join(repoRoot, '.github/workflows/tui-parity.yml'), 'utf8'),
    ) as {
      jobs?: Record<
        string,
        {
          'timeout-minutes'?: number;
          steps?: Array<{ name?: string; run?: string }>;
        }
      >;
    };
    const parity = workflow.jobs?.['parity'];
    const timeoutMinutes = parity?.['timeout-minutes'];
    expect(timeoutMinutes).toBeTypeOf('number');
    const acceptance = parity?.steps?.find((step) =>
      step.name?.startsWith('Three-leg product acceptance'),
    );
    const legs = /for leg in ([^;\n]+); do/
      .exec(acceptance?.run ?? '')?.[1]
      .trim()
      .split(/\s+/);
    expect(legs, 'three-leg acceptance step').toHaveLength(3);
    const PARITY_JOB_OVERHEAD_MS = 17 * 60_000;
    expect(
      cases.length * legs!.length * noAk.timeout + PARITY_JOB_OVERHEAD_MS,
      'worst-case parity ceilings plus job overhead must fit the job timeout',
    ).toBeLessThanOrEqual(timeoutMinutes! * 60_000);
    // The options ride in the second argument: an object in the third is the
    // deprecated form Vitest 4 throws on.
    for (const { call } of cases) {
      expect(call.arguments[1]?.getText()).toBe('PERMISSIONS_CASE_OPTIONS');
    }
    expect(
      calls
        .filter((call) => call.arguments.slice(1).some(literalCeiling))
        .map((call) => call.arguments[0]?.getText()),
    ).toEqual([]);
    expect(rawSource).not.toMatch(FOCUS_PIN);
  });

  it('reds a registration revert the budget values cannot see', () => {
    // Spliced at parse-tree positions, not at a hardcoded spelling: a reflow
    // of the registration must not silently turn a fixture into a no-op.
    const [, undoReplace, secondControlC] = permissionsCases(calls).map(
      ({ call }) => call,
    );

    const calleeEnd = undoReplace.expression.end;
    const skipped =
      rawSource.slice(0, calleeEnd) + '.skip' + rawSource.slice(calleeEnd);
    expect(skipped).toMatch(FOCUS_PIN);

    const options = undoReplace.arguments[1];
    const droppedOptions =
      rawSource.slice(0, options.pos) +
      rawSource.slice(options.end).replace(/^,/, '');
    const dropped = permissionsCases(testCalls(droppedOptions)).find(
      ({ name }) => name === 'permissions-clear-undo-replace-without-model',
    );
    expect(dropped?.call.arguments[1]?.getText()).not.toBe(
      'PERMISSIONS_CASE_OPTIONS',
    );

    const deleted = rawSource.slice(0, secondControlC.getStart());
    expect(
      permissionsCases(testCalls(deleted)).map(({ name }) => name),
    ).not.toContain('permissions-second-control-c-exits-without-model');

    const loopCase = `${rawSource}
for (const variant of ['extra']) {
  it(\`permissions-\${variant}\`, { timeout: 90_000 }, () => Promise.resolve());
}
`;
    expect(
      testCalls(loopCase).filter((call) =>
        call.arguments.slice(1).some(literalCeiling),
      ),
    ).not.toHaveLength(0);
  });
});
