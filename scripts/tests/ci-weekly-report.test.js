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
    'pull-requests': 'read',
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
import json, runpy, subprocess, tempfile, os
from datetime import date
from pathlib import Path
m = runpy.run_path('${script}')
with tempfile.TemporaryDirectory() as tmp:
    os.chdir(tmp)
    path = Path('packages/core/junit.xml')
    path.parent.mkdir(parents=True)
    path.write_text('<testsuites><testsuite name="src/slow.test.ts" time="91.5"/></testsuites>')
    for directory, name in [('scripts/tests', 'scripts/tests/slow.test.js'),
                            ('packages/web-shell', 'components/Dialog.test.tsx')]:
        report = Path(directory) / 'junit.xml'
        report.parent.mkdir(parents=True)
        report.write_text(f'<testsuites><testsuite name="{name}" time="82"/></testsuites>')
    slow = json.dumps(list(m['slow_tests']().items()) + [['<img>', 600]])
    path.write_text('<!DOCTYPE x><testsuites/>')
    assert 'packages/core/src/slow.test.ts' not in m['slow_tests']()
assert len(m['top20']({str(x): x for x in range(22)})) == 20
run = dict(head_sha='a'*40, head_branch='fix', head_repository={'full_name':'owner/repo'},
           pull_requests=[], created_at='2026-12-09T00:00:00Z')
pr = dict(head=dict(sha=run['head_sha'], ref='fix', repo=run['head_repository']),
          base={'ref':'main'}, created_at='2026-12-08T00:00:00Z', closed_at='2026-12-10T00:00:00Z')
assert m['targets_main'](run, lambda _: [pr])
for candidates in ([pr, pr], [dict(pr, base={'ref':'release'})],
                   [dict(pr, head=dict(pr['head'], sha='b'*40))],
                   [dict(pr, closed_at='2026-12-08T12:00:00Z')]):
    assert not m['targets_main'](run, lambda _: candidates)
# A failed lookup is not an unrelated PR: stay visible, never silently excluded.
def failing(error):
    def lookup(path):
        raise error
    return lookup
for error in (subprocess.CalledProcessError(1, 'gh'), ValueError('bad json')):
    try:
        verdict = m['targets_main'](run, failing(error))
    except type(error):
        continue
    raise AssertionError(f'lookup failure must propagate, got {verdict!r}')
def cache_note(text):
    return dict(annotation_level='notice', title='CI workspace cache', message=text)
hit = cache_note('core=1 cli=0 web-shell=1')
for invalid in ([], [hit, hit], [cache_note('')], [cache_note('core=1 cli=2 web-shell=1')], [cache_note(hit['message'] + ' extra')]):
    assert m['workspace_cache']({'check_run_url': 'checks/3'}, lambda _: invalid) is None
def get(path, skip_unit=False):
    if path == 'rules/branches/main':
        return []
    if 'workflows/' in path:
        runs = []
        if 'pull_request' in path and '2026-12-09' in path:
            runs = [dict(id=i, conclusion='success', pull_requests=[{'base': {'ref': 'main'}}],
                         created_at='2026-12-09T00:00:00Z') for i in (1, 2, 3, 4)]
        return dict(total_count=len(runs), workflow_runs=runs)
    if '/annotations?' in path:
        if '/5/' in path:
            return [dict(annotation_level='notice', title='CI RPC retry seconds', message='90')]
        if '/3/' in path:
            return [hit]
        assert '/4/' not in path, 'skipped workspace restores have no measurements'
        title, message = ('CI linter archive', 'hit') if '/1/' in path else ('CI slow tests', slow)
        return [dict(annotation_level='notice', title=title, message=message)]
    assert 'jobs?filter=all' in path
    jobs = []
    scoped = '/runs/4/' in path
    for name in m['REQUIRED'] | m['SHARDS'] | m['NO_AK'] | {m['BUILD']}:
        job = dict(name=name, run_attempt=1, conclusion='success', started_at='2026-12-09T00:13:00Z',
                   completed_at='2026-12-09T00:15:00Z', check_run_url='checks/1' if name==m['LINT'] else 'checks/2')
        if scoped:
            job.update(started_at='2026-12-09T00:07:00Z', completed_at='2026-12-09T00:09:00Z')
        if name == m['BUILD']:
            job['steps'] = [dict(name=step, conclusion='skipped' if step.startswith('Pack') else 'success')
                            for step in ('Restore the build cache', 'Build', 'Pack the build cache')]
            restored = '/runs/1/' in path
            job['check_run_url'] = 'checks/3' if restored else 'checks/4'
            job['steps'].append(dict(name='Restore large workspace outputs',
                                     conclusion='success' if restored else 'skipped'))
            if scoped:
                job['steps'].append(dict(name='Check serve fast-path bundle closure', conclusion='skipped'))
        if name in m['SHARDS']:
            skipped = skip_unit and name == sorted(m['SHARDS'])[1]
            job['steps'] = [dict(name='Run tests and generate reports', conclusion='skipped' if skipped else 'success')]
        if name in m['NO_AK']:
            job['steps'] = [dict(name='Run required no-AK integration gate',
                                 conclusion='skipped' if scoped or '/runs/2/' in path else 'success')]
        if '/runs/3/' in path:
            if name == m['BUILD']:
                job.update(conclusion='failure', steps=[dict(name='Build', conclusion='skipped')])
            elif name == m['INTEGRATION']:
                job.update(conclusion='failure')
            elif name != 'Classify PR':
                continue
        if name == m['LINT'] and not scoped:
            jobs.append(dict(job, conclusion='failure'))
            job['run_attempt'] = 2
        if name == sorted(m['SHARDS'])[0] and '/runs/1/' in path:
            for attempt in (1, 2):
                jobs.append(dict(job, run_attempt=attempt, conclusion='failure', check_run_url='checks/5'))
            job['run_attempt'] = 3
        jobs.append(job)
    return dict(total_count=len(jobs), jobs=jobs)
m['report'](date(2026,12,10), get)
print('## Skipped unit step')
m['summarize']('pull_request', ['2026-12-09'], set(), lambda path: get(path, skip_unit=True))
`,
      ],
      { cwd: root, encoding: 'utf8' },
    );
    const [report, skipped] = output.split('## Skipped unit step');
    expect(skipped).not.toContain('Full PR required CI');
    expect(skipped).toContain('Incomplete or failed gate samples: 2');
    const [pr, push] = report.split('## push');
    expect(pr).toContain('15-minute target missed');
    expect(pr).toContain('1 / 15.00 / 15.00');
    expect(pr).toContain('Excluded 2 due to');
    expect(pr).toContain(
      'Isolated workspace PR required CI (count / P50 min / P90 min, target 5–10 min): 1 / 9.00 / 9.00',
    );
    expect(push).not.toContain('Isolated workspace PR');
    expect(pr).toContain(
      'Shared tree and scoped cache restore including fallback: 3/3 (100%)',
    );
    expect(pr).toContain('Core dist cache: 1/1 (100%)');
    expect(pr).toContain('CLI dist cache: 0/1 (0%)');
    expect(pr).toContain('Web Shell dist cache: 1/1 (100%)');
    expect(push).not.toContain('dist cache');
    expect(pr).toContain('archive cache: 3/3 (100%)');
    expect(pr).toContain('Incomplete or failed gate samples: 1');
    expect(pr).toContain('8.00 runner-min');
    expect(pr).toContain('worker RPC retries: 3.00 min');
    expect(pr).toContain('82.00s `scripts/tests/slow.test.js`');
    expect(pr).toContain(
      '82.00s `packages/web-shell/client/components/Dialog.test.tsx`',
    );
    expect(pr).toContain('91.50s `packages/core/src/slow.test.ts`');
    expect(pr).not.toContain('<img>');
    expect(push).toContain('disabled on push');
    expect(push).toContain('No file observations.');
  },
);

it.skipIf(process.platform === 'win32')(
  'reports preinstalled lint tool notices alongside or without archive cache installs',
  () => {
    const output = execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `
import runpy
m = runpy.run_path('${script}')
def make_get(annotations):
    def get(path):
        if 'workflows/' in path:
            runs = [dict(id=1, conclusion='success', pull_requests=[{'base': {'ref': 'main'}}],
                         created_at='2026-12-09T00:00:00Z')]
            return dict(total_count=1, workflow_runs=runs)
        if '/annotations?' in path:
            return [dict(annotation_level='notice', title='CI linter archive', message=msg) for msg in annotations]
        job = dict(name=m['LINT'], run_attempt=1, conclusion='success',
                   started_at='2026-12-09T00:13:00Z', completed_at='2026-12-09T00:15:00Z',
                   check_run_url='checks/1', steps=[])
        return dict(total_count=1, jobs=[job])
    return get

print('=== PREINSTALLED_ONLY ===')
m['summarize']('pull_request', ['2026-12-09'], set(), make_get(['preinstalled', 'preinstalled']))
print('=== MIXED ===')
m['summarize']('pull_request', ['2026-12-09'], set(), make_get(['hit', 'miss', 'preinstalled']))
`,
      ],
      { cwd: root, encoding: 'utf8' },
    );
    const [, preOnly, mixed] = output.split(
      /=== (?:PREINSTALLED_ONLY|MIXED) ===/,
    );
    expect(preOnly).toContain(
      '- Verified lint tool archive cache: 2 preinstalled (0 archive installs)',
    );
    expect(mixed).toContain(
      '- Verified lint tool archive cache: 1/2 (50%), 1 preinstalled',
    );
  },
);

it.skipIf(process.platform === 'win32')(
  'counts web-shell scoped PRs (shard 1 no-AK success, shard 2 skipped) in isolated workspace timings',
  () => {
    const output = execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `
import runpy
m = runpy.run_path('${script}')
def get(path):
    if 'workflows/' in path:
        runs = [dict(id=10, conclusion='success', pull_requests=[{'base': {'ref': 'main'}}],
                     created_at='2026-12-09T00:00:00Z')]
        return dict(total_count=1, workflow_runs=runs)
    if '/annotations?' in path:
        return []
    jobs = []
    for name in m['REQUIRED'] | m['SHARDS'] | m['NO_AK'] | {m['BUILD']}:
        job = dict(name=name, run_attempt=1, conclusion='success',
                   started_at='2026-12-09T00:06:00Z', completed_at='2026-12-09T00:08:00Z',
                   check_run_url='checks/1', steps=[])
        if name == m['BUILD']:
            job['steps'] = [dict(name='Build', conclusion='success'),
                            dict(name='Check serve fast-path bundle closure', conclusion='success')]
        if name in m['SHARDS']:
            job['steps'] = [dict(name='Run tests and generate reports', conclusion='success')]
        if name in m['NO_AK']:
            shard2 = name.endswith('shard 2/2)')
            job['steps'] = [dict(name='Run required no-AK integration gate',
                                 conclusion='skipped' if shard2 else 'success')]
        jobs.append(job)
    return dict(total_count=len(jobs), jobs=jobs)
m['summarize']('pull_request', ['2026-12-09'], set(), get)
`,
      ],
      { cwd: root, encoding: 'utf8' },
    );
    expect(output).toContain('Incomplete or failed gate samples: 0.');
    expect(output).not.toContain('Full PR required CI');
    expect(output).toContain(
      'Isolated workspace PR required CI (count / P50 min / P90 min, target 5–10 min): 1 / 8.00 / 8.00',
    );
  },
);
