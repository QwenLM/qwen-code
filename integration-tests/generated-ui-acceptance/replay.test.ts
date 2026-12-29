/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Deterministic replay of the #14019 acceptance cases through the real daemon,
 * Web Shell, bundled Generated UI provider and Chromium. The model is replaced
 * by reference documents, so this measures what the runtime and host support.
 *
 * Opt-in: set QWEN_GENERATED_UI_ACCEPTANCE=1 (needs a bundled `dist/cli.js`
 * via TEST_CLI_PATH and Playwright Chromium). The expected status table is
 * pinned: a later stage that adds a capability flips its entries here.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { errors } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runActivityForm,
  runBillSplitter,
  runChecklist,
  runComparator,
} from './cases.js';
import {
  SHOW_TOOL,
  setValue,
  startAcceptanceEnv,
  text,
  waitForStill,
  type AcceptanceEnv,
  type ReplayScript,
} from './harness.js';
import {
  ACTIVITY_FORM_PROMPT,
  BILL_SPLITTER_PROMPT,
  CHECKLIST_PROMPT,
  COMPARATOR_PROMPT,
  COMPARATOR_RESET_PROMPT,
  COMPARATOR_SUPPORT_PROMPT,
} from './prompts.js';
import {
  activityFormReplay,
  billSplitterReplay,
  checklistReplay,
  comparatorReplay,
  singleCard,
} from './replay.js';
import {
  renderMarkdown,
  statusMap,
  type CaseResult,
  type CheckResult,
} from './report.js';
import { toolUse } from './tool-use.js';

const enabled = process.env['QWEN_GENERATED_UI_ACCEPTANCE'] === '1';

let env: AcceptanceEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function run(
  name: string,
  script: ReplayScript,
  drive: (env: AcceptanceEnv) => Promise<CheckResult[]>,
  workspaces = 1,
): Promise<CaseResult> {
  env = await startAcceptanceEnv({
    mode: { kind: 'replay', script },
    workspaces,
  });
  const checks = await drive(env);
  const requests = env.mainRequests();
  const otherTools = new Set(
    requests
      .flatMap((request) => request.tools)
      .filter((name) => name !== SHOW_TOOL && name !== ToolNames.SKILL),
  );
  expect([...otherTools]).toEqual([]);
  const result: CaseResult = {
    case: name,
    model: 'replay',
    trial: 1,
    ...toolUse(requests),
    secondsToFirstCard:
      env.firstCardMs === undefined
        ? undefined
        : Math.round(env.firstCardMs / 1000),
    checks,
  };
  const out = process.env['QWEN_GENERATED_UI_ACCEPTANCE_OUT'];
  if (out) {
    await fs.mkdir(out, { recursive: true });
    await fs.writeFile(
      path.join(out, `replay-${name}.json`),
      JSON.stringify(result, null, 2),
    );
  }
  console.log(renderMarkdown([result]));
  return result;
}

describe.runIf(enabled)('Generated UI acceptance replay (#14019)', () => {
  it('keeps diagram panels exclusive and steps aligned under wrapped headings', async () => {
    const steps = '<ol class="gu-flow">' + '<li>Step</li>'.repeat(5) + '</ol>';
    const script = singleCard({
      title: 'Request paths',
      summary: 'Compare two paths and check the timeout.',
      html: `<div class="gu-tabs">
        <div><button>Paths</button><button>Timeout</button></div>
        <section id="paths"><div class="gu-compare">
          <article><h3>Client<small>CLI</small></h3>${steps}</article>
          <article><h3>Server<small style="flex-basis:100%">Local implementation</small></h3>${steps}</article>
        </div></section>
        <section id="timeout" style="display:flex!important"><div class="gu-compare">
          <article><h3>Client</h3>${steps}</article>
          <article><h3>Server</h3>${steps}<small>Timeout varies.</small></article>
        </div></section>
      </div>`,
      css: '#paths {display:grid!important} .gu-compare {width:640px}',
      javascript: '',
    });
    env = await startAcceptanceEnv({ mode: { kind: 'replay', script } });
    await env.startSession('Compare request paths and timeouts.');
    const { view } = await env.waitForCard(0);
    await env.waitForIdle();
    const visible = () =>
      view
        .locator('section:visible')
        .evaluateAll((panels) => panels.map((p) => p.id));
    expect.soft(await visible()).toEqual(['paths']);
    const rows = () =>
      view
        .locator('section:visible article')
        .evaluateAll((articles) =>
          articles.map((article) =>
            Array.from(
              article.querySelectorAll('li'),
              (li) => li.getBoundingClientRect().top,
            ),
          ),
        );
    const [left, right] = await rows();
    expect(left).toHaveLength(5);
    expect.soft(left).toEqual(right);
    await view.getByRole('tab', { name: 'Timeout' }).click();
    expect.soft(await visible()).toEqual(['timeout']);
    const [plain, withNote] = await rows();
    expect(plain).toHaveLength(5);
    expect.soft(plain).toEqual(withNote);
    await view.getByRole('tab', { name: 'Timeout' }).press('Home');
    expect(await visible()).toEqual(['paths']);
  }, 600_000);

  it('bill splitter', async () => {
    const result = await run('bill', billSplitterReplay, (e) =>
      runBillSplitter(e, BILL_SPLITTER_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.bill);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('checklist', async () => {
    const result = await run('checklist', checklistReplay, (e) =>
      runChecklist(e, CHECKLIST_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.checklist);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('activity form', async () => {
    const result = await run('form', activityFormReplay, (e) =>
      runActivityForm(e, ACTIVITY_FORM_PROMPT),
    );
    expect(statusMap([result])).toEqual(EXPECTED.form);
    expect(result.viewErrors).toBe(0);
  }, 600_000);

  it('comparator', async () => {
    const result = await run('comparator', comparatorReplay, (e) =>
      runComparator(e, {
        initial: COMPARATOR_PROMPT,
        support: COMPARATOR_SUPPORT_PROMPT,
        reset: COMPARATOR_RESET_PROMPT,
      }),
    );
    expect(statusMap([result])).toEqual(EXPECTED.comparator);
    expect(result.viewErrors).toBe(0);
  }, 900_000);

  it('exports at the reference seat limit and rejects seats above it', async () => {
    env = await startAcceptanceEnv({
      mode: { kind: 'replay', script: comparatorReplay },
    });
    await env.startSession(COMPARATOR_PROMPT);
    const { view } = await env.waitForCard(0);
    await env.waitForIdle();
    const seats = view.locator('#seats');
    const exportButton = view.locator('#export');

    await setValue(view, 'seats', '500');
    await seats.blur();
    await expect
      .poll(() => text(view, 'selected'), { timeout: 5_000 })
      .toContain('500 seats');
    await exportButton.scrollIntoViewIfNeeded();
    await waitForStill(exportButton);
    const [file] = await Promise.all([
      env.page.waitForEvent('download', { timeout: 5_000 }),
      exportButton.click(),
    ]);
    expect(file.suggestedFilename()).toBe('plans.csv');

    await setValue(view, 'seats', '501');
    await seats.blur();
    await expect
      .poll(() => text(view, 'selected'), { timeout: 5_000 })
      .toBe('Seats must be a whole number from 1 to 500.');
    await waitForStill(exportButton);
    await Promise.all([
      expect(
        env.page.waitForEvent('download', { timeout: 2_000 }),
      ).rejects.toBeInstanceOf(errors.TimeoutError),
      exportButton.click(),
    ]);
  }, 600_000);
});

/**
 * Baseline on main, 2026-11. Every check passes: the checklist keeps its items
 * through saved view state (stage 6), the bill splitter's copy and the
 * comparator's export go through the host, and the comparator's follow-ups
 * revise the earlier card (stage 8).
 */
const EXPECTED: Record<string, Record<string, string>> = {
  bill: {
    'bill.called-tool': 'pass',
    'bill.defaults': 'pass',
    'bill.scenario': 'pass',
    'bill.conserves-cents': 'pass',
    'bill.fair-rounding': 'pass',
    'bill.chart-updates': 'pass',
    'bill.rejects-invalid': 'pass',
    'bill.copies-current': 'pass',
    'bill.reset': 'pass',
    'bill.edits-start-no-turn': 'pass',
  },
  checklist: {
    'checklist.called-tool': 'pass',
    'checklist.empty-state': 'pass',
    'checklist.add': 'pass',
    'checklist.check-and-filter': 'pass',
    'checklist.delete': 'pass',
    'checklist.repeated-undo': 'pass',
    'checklist.edit': 'pass',
    'checklist.persists-after-reload': 'pass',
    'checklist.persists-after-reopen': 'pass',
    'checklist.save-acknowledged': 'pass',
    'checklist.isolated-across-sessions': 'pass',
  },
  form: {
    'form.called-tool': 'pass',
    'form.edits-start-no-turn': 'pass',
    'form.first-click-submits': 'pass',
    'form.one-submission': 'pass',
    'form.submits-every-field': 'pass',
    'form.reports-acceptance': 'pass',
    'form.answer-uses-values': 'pass',
  },
  comparator: {
    'comparator.called-tool': 'pass',
    'comparator.monthly-vs-payment': 'pass',
    'comparator.support-totals': 'pass',
    'comparator.keeps-choices': 'pass',
    'comparator.extends-existing-card': 'pass',
    'comparator.exports-current-csv': 'pass',
    'comparator.reset-via-follow-up': 'pass',
  },
};
