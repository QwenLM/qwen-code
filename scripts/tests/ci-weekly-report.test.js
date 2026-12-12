/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../..', import.meta.url));
const script = 'scripts/ci/weekly-report.py';

it('only summarizes from main with read permissions and no PR checkout', () => {
  const workflow = parse(
    readFileSync(`${root}/.github/workflows/ci-weekly-report.yml`, 'utf8'),
  );
  expect(Object.keys(workflow.on).sort()).toEqual([
    'schedule',
    'workflow_dispatch',
  ]);
  expect(workflow.permissions).toEqual({
    actions: 'read',
    checks: 'read',
    contents: 'read',
  });
  const job = workflow.jobs.report;
  expect(job.if).toContain("github.ref == 'refs/heads/main'");
  expect(job['runs-on']).toBe('ubuntu-latest');
  const [checkout, summary] = job.steps;
  expect(checkout.with['persist-credentials']).toBe(false);
  expect(checkout.with.ref).toBeUndefined();
  expect(summary.run).toContain(`python3 -I ${script}`);
});

it.skipIf(process.platform === 'win32')(
  'separates PR and push, counts repeated jobs, and never renders untrusted markup',
  () => {
    const output = execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `
import json, runpy, tempfile, os
from datetime import date
from pathlib import Path
m = runpy.run_path('${script}')
with tempfile.TemporaryDirectory() as tmp:
    os.chdir(tmp)
    path = Path('packages/core/junit.xml')
    path.parent.mkdir(parents=True)
    path.write_text('<testsuites><testsuite name="src/slow.test.ts" time="91.5"/></testsuites>')
    slow = json.dumps(list(m['slow_tests']().items()) + [['<img>', 600]])
    path.write_text('<!DOCTYPE x><testsuites/>')
    assert not m['slow_tests']()
assert len(m['top20']({str(x): x for x in range(22)})) == 20
def cache_note(text):
    return dict(annotation_level='notice', title='CI workspace cache', message=text)
hit = cache_note('core=1 cli=0 web-shell=1')
for invalid in ([], [hit, hit], [cache_note('')], [cache_note('core=1 cli=2 web-shell=1')], [cache_note(hit['message'] + ' extra')]):
    assert m['workspace_cache']({'check_run_url': 'checks/3'}, lambda _: invalid) is None
def get(path):
    if path == 'rules/branches/main':
        return []
    if 'workflows/' in path:
        runs = []
        if 'pull_request' in path and '2026-12-09' in path:
            runs = [dict(id=i, conclusion='success', pull_requests=[{'base': {'ref': 'main'}}],
                         created_at='2026-12-09T00:00:00Z') for i in (1, 2)]
        return dict(total_count=len(runs), workflow_runs=runs)
    if '/annotations?' in path:
        if '/3/' in path:
            return [hit]
        assert '/4/' not in path, 'skipped workspace restores have no measurements'
        title, message = ('CI linter archive', 'hit') if '/1/' in path else ('CI slow tests', slow)
        return [dict(annotation_level='notice', title=title, message=message)]
    assert 'jobs?filter=all' in path
    jobs = []
    for name in m['REQUIRED'] | m['SHARDS'] | m['NO_AK'] | {m['BUILD']}:
        job = dict(name=name, run_attempt=1, conclusion='success', started_at='2026-12-09T00:13:00Z',
                   completed_at='2026-12-09T00:15:00Z', check_run_url='checks/1' if name==m['LINT'] else 'checks/2')
        if name == m['BUILD']:
            job['steps'] = [dict(name=step, conclusion='skipped' if step.startswith('Pack') else 'success')
                            for step in ('Restore the build cache', 'Build', 'Pack the build cache')]
            restored = '/runs/1/' in path
            job['check_run_url'] = 'checks/3' if restored else 'checks/4'
            job['steps'].append(dict(name='Restore large workspace outputs',
                                     conclusion='success' if restored else 'skipped'))
        if name in m['NO_AK']:
            job['steps'] = [dict(name='Run required no-AK integration gate',
                                 conclusion='skipped' if '/runs/2/' in path else 'success')]
        if name == m['LINT']:
            jobs.append(dict(job, conclusion='failure'))
            job['run_attempt'] = 2
        jobs.append(job)
    return dict(total_count=len(jobs), jobs=jobs)
m['report'](date(2026,12,10), get)
`,
      ],
      { cwd: root, encoding: 'utf8' },
    );
    const [pr, push] = output.split('## push');
    expect(pr).toContain('15-minute target missed');
    expect(pr).toContain('1 / 15.00 / 15.00');
    expect(pr).toContain('Excluded 1 due to');
    expect(pr).toContain(
      'Shared tree and scoped cache restore including fallback: 2/2 (100%)',
    );
    expect(pr).toContain('Core dist cache: 1/1 (100%)');
    expect(pr).toContain('CLI dist cache: 0/1 (0%)');
    expect(pr).toContain('Web Shell dist cache: 1/1 (100%)');
    expect(push).not.toContain('dist cache');
    expect(pr).toContain('archive cache: 2/2 (100%)');
    expect(pr).toContain('4.00 runner-min');
    expect(pr).toContain('91.50s `packages/core/src/slow.test.ts`');
    expect(pr).not.toContain('<img>');
    expect(push).toContain('disabled on push');
    expect(push).toContain('No file observations.');
  },
);
