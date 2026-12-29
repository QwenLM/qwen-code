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

  // A `#` inside a quoted scalar that spans lines is text, not a comment, and a
  // continuation line starting with `#` belongs to that scalar: cutting at
  // either drops an item and counts two legs as one.
  const multilineQuotedHash = `on:
  pull_request:
jobs:
  test:
    timeout-minutes: 10
    strategy:
      matrix:
        os: ["multi
          line # hash",
          "second"]
        mode: ['a
          # b',
          'c']
`;
  assert.deepEqual(measureWorkflow(multilineQuotedHash), [1, 10, 0, 4, 0]);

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

  // A `-` is an ordinary character inside a flow item, so neither apostrophe
  // quotes anything and the sequence still has two items.
  const plainScalarDash = `on:
  pull_request:
jobs:
  test:
    timeout-minutes: 10
    strategy:
      matrix:
        os: [foo-'bar, baz']
`;
  assert.deepEqual(measureWorkflow(plainScalarDash), [1, 10, 0, 2, 0]);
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

test('fails closed on the remaining rejected shapes and counts escapes faithfully', () => {
  const matrixWorkflow = (body) => `on:
  pull_request:
jobs:
  bad:
    strategy:
      matrix:
        ${body}
`;
  for (const [body, message] of [
    ['os: ubuntu-latest', /Unsupported matrix value/],
    ['os: >-\n          ubuntu-latest', /Unsupported block scalar/],
    // An empty block-scalar item is the empty string in YAML, so storing the
    // literal `|` for it leaves an exclude on `''` unmatched and counts a leg
    // the workflow does not run.
    ['os:\n          - |\n          - b', /Unsupported block scalar/],
    ['os: [ubuntu-latest]\n        os: [macos-latest]', /Duplicate matrix key/],
    [
      'include:\n          - ubuntu-latest',
      /Expected mapping in matrix include/,
    ],
    [
      'exclude:\n          - ubuntu-latest',
      /Expected mapping in matrix exclude/,
    ],
    ['exclude:\n          - {}', /Empty mapping in matrix exclude/],
    ['include:\n          - {}', /Empty mapping in matrix include/],
    ['include:\n          - os: *shared', /node property/],
    ['include:\n          - &leg {os: ubuntu-latest}', /node property/],
    ['os: [ubuntu-latest, *shared]', /node property/],
    ['os: [!!str ubuntu-latest]', /node property/],
    [
      'os: [ubuntu-latest]\n        exclude:\n          - os: !!str ubuntu-latest',
      /node property/,
    ],
    ['os: ["a\\qb"]', /Unsupported YAML escape/],
    ['os: ["\\x4G"]', /Unsupported YAML escape/],
    ['os:\n\t- ubuntu-latest', /Tabs are not supported/],
  ]) {
    assert.throws(() => measureWorkflow(matrixWorkflow(body)), message);
  }

  // A matrix whose only entry is a comment has no dimension to count, while a
  // `strategy:` with no children leaves the job its single leg.
  assert.throws(
    () => measureWorkflow(matrixWorkflow('# only a comment')),
    /Empty matrix/,
  );
  assert.deepEqual(
    measureWorkflow('on:\n  pull_request:\njobs:\n  a:\n    strategy:\n'),
    [1, 0, 1, 1, 0],
  );

  // Shapes rejected before a matrix is reached.
  assert.throws(
    () =>
      measureWorkflow('on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n'),
    /block-style on\/jobs mapping/,
  );
  assert.throws(
    () =>
      measureWorkflow(
        'on:\n  pull_request:\njobs:\n  a:\n    strategy: null\n',
      ),
    /block-style strategy/,
  );
  assert.throws(
    () =>
      measureWorkflow(
        'on:\n  pull_request:\njobs:\n  a:\n    strategy:\n      {matrix: {os: [a, b]}}\n',
      ),
    /block-style strategy/,
  );

  // The expansion guard covers the plain product, the loop that materialises
  // combinations for include/exclude matching, and the total after includes.
  const oversized = (extra = '', counts = [101, 100]) =>
    matrixWorkflow(
      `os: [${Array.from({ length: counts[0] }, (_, i) => `'o${i}'`).join(', ')}]\n` +
        `        mode: [${Array.from({ length: counts[1] }, (_, i) => `'m${i}'`).join(', ')}]${extra}`,
    );
  assert.throws(() => measureWorkflow(oversized()), /static expansion limit/);
  assert.throws(
    () =>
      measureWorkflow(oversized('\n        exclude:\n          - os: nope')),
    /static expansion limit/,
  );
  // An exclude that trims the product back under the cap still throws: the
  // in-loop guard fires before the combinations are materialised, so the final
  // guard on the trimmed count cannot stand in for it.
  assert.throws(
    () =>
      measureWorkflow(oversized("\n        exclude:\n          - os: 'o0'")),
    /static expansion limit/,
  );
  // A product exactly at the cap plus one unmatched include entry still throws,
  // so neither of the other two guards can stand in for the final one.
  assert.throws(
    () =>
      measureWorkflow(
        oversized(
          '\n        include:\n          - os: nope\n            mode: nope',
          [100, 100],
        ),
      ),
    /static expansion limit/,
  );

  // A double-quoted escape decodes to the character it names, so `"a\nb"` stays
  // distinct from `anb` and an entry matches only the leg GitHub runs.
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow(
        'os: ["anb", "a\\nb"]\n        exclude:\n          - os: anb',
      ),
    ),
    [1, 0, 1, 1, 0],
  );
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow('os: ["a\\nb"]\n        include:\n          - os: anb'),
    ),
    [1, 0, 1, 2, 0],
  );
  // A single-quoted scalar stays literal, so `'a\nb'` is a different value from
  // the double-quoted `"a\nb"` and does not match it.
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow(
        `os: ["a\\nb"]\n        exclude:\n          - os: 'a\\nb'`,
      ),
    ),
    [1, 0, 1, 1, 0],
  );
  // A codepoint escape decodes to the character it names, so each form matches
  // the plain `a` leg and both legs go; the single-quoted form stays literal,
  // so only the plain leg goes.
  for (const escape of ['\\u0061', '\\x61', '\\U00000061']) {
    assert.deepEqual(
      measureWorkflow(
        matrixWorkflow(
          `os: ["a", "${escape}"]\n        exclude:\n          - os: a`,
        ),
      ),
      [1, 0, 1, 0, 0],
    );
  }
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow(
        `os: ["a", '\\u0061']\n        exclude:\n          - os: a`,
      ),
    ),
    [1, 0, 1, 1, 0],
  );
  // A doubled single quote folds to one apostrophe, so `'a''b'` excludes the
  // `"a'b"` leg.
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow(`os: ["a'b"]\n        exclude:\n          - os: 'a''b'`),
    ),
    [1, 0, 1, 0, 0],
  );
  // A quoted scalar is a string in YAML, so `"1"` and `"true"` never match the
  // unquoted dimension items `1` and `true`, while quoting both sides does.
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow('shard: [1, 2]\n        exclude:\n          - shard: "1"'),
    ),
    [1, 0, 1, 2, 0],
  );
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow('shard: [1, 2]\n        exclude:\n          - shard: 1'),
    ),
    [1, 0, 1, 1, 0],
  );
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow(
        'flag: [true]\n        exclude:\n          - flag: "true"',
      ),
    ),
    [1, 0, 1, 1, 0],
  );
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow(
        'flag: ["true"]\n        exclude:\n          - flag: "true"',
      ),
    ),
    [1, 0, 1, 0, 0],
  );

  // An expression in an exclude entry leaves the matching to the runner.
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow(
        "os: [ubuntu-latest, macos-latest]\n        exclude:\n          - os: '\\${{ inputs.skip }}'",
      ),
    ),
    [1, 0, 1, 0, 1],
  );
  // An expression in an entry's key can resolve to a dimension name, so the
  // entry is dynamic instead of being read as a key no dimension has.
  for (const list of ['include', 'exclude']) {
    assert.deepEqual(
      measureWorkflow(
        matrixWorkflow(
          `os: [ubuntu-latest]\n        ${list}:\n          - "\${{ 'os' }}": windows-latest`,
        ),
      ),
      [1, 0, 1, 0, 1],
    );
  }
  // A non-dimension attribute never takes part in matching, so an expression in
  // one leaves the leg count decidable.
  assert.deepEqual(
    measureWorkflow(
      matrixWorkflow(
        `os: [ubuntu-latest]\n        include:\n          - os: ubuntu-latest\n            label: '\${{ inputs.label }}'`,
      ),
    ),
    [1, 0, 1, 1, 0],
  );

  // A quoted or escaped job-level key names the same key, so the matrix behind
  // `"\u0073trategy"` is counted instead of certified as one leg.
  assert.deepEqual(
    measureWorkflow(
      'on:\n  pull_request:\njobs:\n  a:\n    timeout-minutes: 10\n    "\\u0073trategy":\n      matrix:\n        os: [a, b, c, d]\n',
    ),
    [1, 10, 0, 4, 0],
  );

  // Every key of a job's mapping shares one indent, so a body indented away
  // from the accepted subset must not certify one leg for a real matrix.
  const jobBody = (indent) => {
    const pad = ' '.repeat(indent);
    return `on:
  pull_request:
jobs:
  bad:
${pad}timeout-minutes: 10
${pad}strategy:
${pad}  matrix:
${pad}    shard: [1, 2, 3]
`;
  };
  assert.deepEqual(measureWorkflow(jobBody(4)), [1, 10, 0, 3, 0]);
  for (const indent of [3, 5, 6]) {
    assert.throws(
      () => measureWorkflow(jobBody(indent)),
      /four-space indentation/,
    );
  }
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
