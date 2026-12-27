import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkBudget, measureWorkflow } from './check-ci-budget.mjs';

const workflow = `on:
  pull_request:
jobs:
  build:
    timeout-minutes: 10
    steps:
      - run: echo ok
        timeout-minutes: 3
  test:
    runs-on: ubuntu-latest
`;

test('measures PR triggers and job-level timeouts, excluding scheduled workflows', () => {
  for (const trigger of [
    'pull_request',
    'pull_request_target',
    'merge_group',
  ]) {
    assert.deepEqual(
      measureWorkflow(workflow.replace('pull_request', trigger)),
      [2, 10, 1, 2, 0],
    );
  }
  assert.deepEqual(
    measureWorkflow(
      workflow
        .replace('pull_request:', "'pull_request' :")
        .replace('timeout-minutes: 10', '"timeout-minutes" : 10'),
    ),
    [2, 10, 1, 2, 0],
  );
  assert.equal(
    measureWorkflow(workflow.replace('pull_request', 'schedule')),
    null,
  );
  assert.throws(
    () => measureWorkflow('on: [pull_request]\njobs: {}'),
    /block-style/,
  );
  assert.throws(() => measureWorkflow('on:\n  pull_request:\n'), /block-style/);
  assert.deepEqual(
    measureWorkflow(workflow.replace('10', '${{ inputs.timeout }}')),
    [2, 0, 2, 2, 0],
  );
});

test('counts static matrix legs across flow, block, cartesian, include, and exclude forms', () => {
  const flowAndInclude = `on:
  pull_request:
jobs:
  shards:
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        shard: [1, 2, 3]
  targets:
    timeout-minutes: 10
    strategy:
      matrix:
        include:
          # Linux leg
          - os: 'ubuntu-24.04'
            arch: 'x64'
          - os: 'ubuntu-24.04-arm'
            arch: 'arm64'
      fail-fast: false
  plain:
    timeout-minutes: 5
    strategy:
      fail-fast: false
`;
  assert.deepEqual(measureWorkflow(flowAndInclude), [3, 35, 0, 6, 0]);

  const cartesianWithExcludeAndInclude = `on:
  pull_request:
jobs:
  test:
    timeout-minutes: 15
    strategy:
      matrix:
        os:
          - 'ubuntu-latest'
          - 'macos-latest'
        mode:
        - 'sandbox:none'
        - 'sandbox:docker'
        exclude:
          - os: macos-latest
            mode: 'sandbox:docker'
        include:
          - os: 'ubuntu-latest'
            extra: true
          - os: 'windows-latest'
            mode: 'sandbox:none'
`;
  // 2 * 2 = 4 base, -1 exclude = 3, first include augments ubuntu legs (+0),
  // second include adds a windows leg (+1) => 4 expanded jobs.
  assert.deepEqual(
    measureWorkflow(cartesianWithExcludeAndInclude),
    [1, 15, 0, 4, 0],
  );

  const multilineFlow = `on:
  pull_request:
jobs:
  test:
    timeout-minutes: 10
    strategy:
      matrix:
        node: [
          '20', # lts
          '22',
        ]
`;
  assert.deepEqual(measureWorkflow(multilineFlow), [1, 10, 0, 2, 0]);

  // An apostrophe inside a plain scalar is a literal character, so both entries
  // keep every key: the first augments the ubuntu leg, the second adds one.
  const apostrophes = `on:
  pull_request:
jobs:
  test:
    timeout-minutes: 10
    strategy:
      matrix:
        os: [ubuntu-latest]
        include:
          - {label: don't stop, note: can't, os: ubuntu-latest}
          - {os: macos-latest, label: it's fine}
`;
  assert.deepEqual(measureWorkflow(apostrophes), [1, 10, 0, 2, 0]);
});

test('tracks dynamic expression matrices separately and rejects unsupported matrix syntax', () => {
  const dynamicFolded = `on:
  pull_request:
jobs:
  install:
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        os: >-
          \${{ fromJSON(github.event_name == 'schedule' && '["ubuntu-latest","macos-latest"]' || '["ubuntu-latest"]') }}
`;
  assert.deepEqual(measureWorkflow(dynamicFolded), [1, 20, 0, 0, 1]);

  const dynamicInline = `on:
  pull_request:
jobs:
  review:
    timeout-minutes: '\${{ 60 }}'
    strategy:
      matrix:
        target: '\${{ fromJSON(needs.scan.outputs.targets) }}'
`;
  assert.deepEqual(measureWorkflow(dynamicInline), [1, 0, 1, 0, 1]);

  const dynamicRoot = `on:
  pull_request:
jobs:
  run:
    timeout-minutes: 10
    strategy:
      matrix: \${{ fromJSON(needs.plan.outputs.matrix) }}
`;
  assert.deepEqual(measureWorkflow(dynamicRoot), [1, 10, 0, 0, 1]);

  const dynamicInclude = `on:
  pull_request:
jobs:
  run:
    timeout-minutes: 10
    strategy:
      matrix:
        os: [ubuntu-latest, macos-latest]
        include:
          - os: '\${{ inputs.target_os }}'
`;
  assert.deepEqual(measureWorkflow(dynamicInclude), [1, 10, 0, 0, 1]);

  // An expression inside a dimension item leaves the leg count to the runner,
  // whether or not the matrix also has include/exclude.
  const dynamicSequenceItem = `on:
  pull_request:
jobs:
  run:
    timeout-minutes: 10
    strategy:
      matrix:
        shard: ['\${{ inputs.shards }}']
`;
  assert.deepEqual(measureWorkflow(dynamicSequenceItem), [1, 10, 0, 0, 1]);
  assert.deepEqual(
    measureWorkflow(
      dynamicSequenceItem.replace(
        "shard: ['${{ inputs.shards }}']",
        "shard:\n          - '${{ inputs.shards }}'",
      ),
    ),
    [1, 10, 0, 0, 1],
  );

  // An include-only matrix has nothing to match, so an expression in any entry
  // decides the expanded count; a literal entry still counts one leg.
  const includeOnly = `on:
  pull_request:
jobs:
  run:
    timeout-minutes: 10
    strategy:
      matrix:
        include:
          - os: '\${{ fromJSON(inputs.os_list) }}'
`;
  assert.deepEqual(measureWorkflow(includeOnly), [1, 10, 0, 0, 1]);
  assert.deepEqual(
    measureWorkflow(
      includeOnly.replace("'${{ fromJSON(inputs.os_list) }}'", 'ubuntu-latest'),
    ),
    [1, 10, 0, 1, 0],
  );

  // The whole strategy or matrix can sit behind an expression one level up.
  const inlineStrategy = `on:
  pull_request:
jobs:
  run:
    timeout-minutes: 10
    strategy: \${{ fromJSON(needs.plan.outputs.strategy) }}
`;
  assert.deepEqual(measureWorkflow(inlineStrategy), [1, 10, 0, 0, 1]);
  assert.deepEqual(
    measureWorkflow(
      inlineStrategy.replace(
        '${{ fromJSON(needs.plan.outputs.strategy) }}',
        '{}',
      ),
    ),
    [1, 10, 0, 1, 0],
  );
  assert.deepEqual(
    measureWorkflow(
      inlineStrategy.replace(
        'strategy: ${{ fromJSON(needs.plan.outputs.strategy) }}',
        'strategy:\n      matrix: >-\n        ${{ fromJSON(inputs.matrix) }}',
      ),
    ),
    [1, 10, 0, 0, 1],
  );

  // Values the parser cannot fold or compare faithfully are rejected instead of
  // being counted as legs the workflow will not run.
  for (const matrix of [
    'include:\n          - os: >-\n              ubuntu-latest',
    'exclude:\n          - os: >-\n              macos-latest',
    'cfg: [{os: macos}, {os: linux}]\n        exclude:\n          - cfg: {os: macos}',
    'include: [{cfg: {os: macos}}]',
    'include:\n          - cfg:\n              os: macos',
  ]) {
    assert.throws(
      () =>
        measureWorkflow(`on:
  pull_request:
jobs:
  bad:
    strategy:
      matrix:
        ${matrix}
`),
      /Unsupported nested matrix value|Unexpected indentation in matrix/,
    );
  }

  assert.throws(
    () =>
      measureWorkflow(`on:
  pull_request:
jobs:
  bad:
    strategy: { matrix: { shard: [1, 2] } }
`),
    /block-style strategy/,
  );
  assert.throws(
    () =>
      measureWorkflow(`on:
  pull_request:
jobs:
  bad:
    strategy:
      matrix: *shared_matrix
`),
    /block-style matrix/,
  );
  assert.throws(
    () =>
      measureWorkflow(`on:
  pull_request:
jobs:
  bad:
    strategy:
      matrix:
        shard: *shared_shards
`),
    /Unsupported matrix value/,
  );
});

test('requires a ledger entry and enforces each budget dimension', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const matrixWorkflow = `on:
  pull_request:
jobs:
  build:
    timeout-minutes: 10
    strategy:
      matrix:
        shard: [1, 2]
  test:
    runs-on: ubuntu-latest
`;
  writeFileSync(join(dir, 'ci.yml'), matrixWorkflow);
  const ledger = join(dir, '.ci-budget');
  assert.throws(() => checkBudget(dir), /ENOENT/);

  for (const budget of ['2 10 1 3 0', '3 20 2 5 1']) {
    writeFileSync(ledger, `# budget\n${budget} ci.yml\n`);
    assert.deepEqual(checkBudget(dir), []);
  }
  for (const [budget, message] of [
    ['1 10 1 3 0', 'jobs 1 -> 2'],
    ['2 9 1 3 0', 'timeout-minutes 9 -> 10'],
    ['2 10 0 3 0', 'jobs without fixed timeout 0 -> 1'],
    ['2 10 1 2 0', 'expanded jobs 2 -> 3'],
  ]) {
    writeFileSync(ledger, `${budget} ci.yml\n`);
    const errors = checkBudget(dir);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes(message));
  }

  // Converting a static matrix to a dynamic expression matrix must fail the gate.
  writeFileSync(
    join(dir, 'ci.yml'),
    matrixWorkflow.replace('[1, 2]', "'${{ fromJSON(inputs.shards) }}'"),
  );
  writeFileSync(ledger, '2 10 1 3 0 ci.yml\n');
  const dynamicErrors = checkBudget(dir);
  assert.equal(dynamicErrors.length, 1);
  assert.ok(dynamicErrors[0].includes('jobs with dynamic matrix 0 -> 1'));

  writeFileSync(ledger, '');
  assert.match(checkBudget(dir)[0], /missing budget/);
  for (const invalid of [
    'bad entry',
    '2 10 1 ci.yml',
    '2 10 1 3 0 ci.yml\n2 10 1 3 0 ci.yml',
  ]) {
    writeFileSync(ledger, invalid);
    assert.throws(() => checkBudget(dir), /Invalid budget entry/);
  }
});
