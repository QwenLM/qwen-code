/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'check-failsafe-reports.js',
);
const hostedRoster = JSON.parse(
  readFileSync(join(dirname(script), 'hosted-failsafe-shards.json'), 'utf8'),
);
const hostedSources = Object.values(hostedRoster).flat();
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'check-failsafe-reports-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// A Maven module holding test sources and the failsafe reports of a run.
// Each report lists `[ran, skipped]` test cases as failsafe writes them, with
// a passing test's log in CDATA, where markup is only text.
function module(name, sources, reports = {}, properties = '') {
  const dir = join(root, name);
  mkdirSync(join(dir, 'src', 'test', 'java'), { recursive: true });
  for (const className of sources) {
    const file = `${join(dir, 'src', 'test', 'java', ...className.split('.'))}.java`;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  }
  const reportDir = join(dir, 'target', 'failsafe-reports');
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, 'failsafe-summary.xml'), '<failsafe-summary/>');
  for (const [className, [ran, skipped]] of Object.entries(reports)) {
    const cases = [
      ...Array(ran).fill(
        '<testcase name="passes"><system-out><![CDATA[log: <skipped/><failure/><error/>]]></system-out></testcase>',
      ),
      ...Array(skipped).fill(
        '<testcase name="skips"><skipped message="disabled"/></testcase>',
      ),
    ];
    writeFileSync(
      join(reportDir, `TEST-${className}.xml`),
      `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${className}" tests="${ran + skipped}" skipped="${skipped}">\n<properties>${properties}</properties>\n${cases.join('\n')}\n</testsuite>\n`,
    );
  }
  return dir;
}

function runCheck(checker, ...args) {
  const result = spawnSync(process.execPath, [checker, ...args], {
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

const check = (...args) => runCheck(script, ...args);

describe('check-failsafe-reports', () => {
  it('partitions the ordinary MySQL source tree exactly once', () => {
    const dir = 'packages/managed-agent-server';
    const expected = readdirSync(join(dir, 'verification/src/test/java'), {
      recursive: true,
    })
      .map((file) => file.replaceAll('\\', '/'))
      .filter(
        (file) =>
          file.endsWith('IT.java') &&
          !/(^|\/)(Hosted.*|ManagedAgentPackaging|ManagedSqlPerformanceMySql)IT\.java$/.test(
            file,
          ),
      )
      .map((file) => file.slice(0, -5).replaceAll('/', '.'));
    const selected = ['integration', 'persistence'].flatMap((shard) => {
      const result = check('mysql-shard-selector', shard, dir);
      expect(result.status, result.output).toBe(0);
      return result.output.trim().split(',');
    });
    expect(selected.sort()).toEqual(expected.sort());
  });

  const store = 'com.alibaba.qwen.code.managedagent.persistence.StoreIT';
  const child = 'com.alibaba.qwen.code.managedagent.persistence.sql.QueryIT';
  const broker = 'com.alibaba.qwen.code.runtimebroker.persistence.OtherIT';
  const ordinary = [child, broker, store, 'example.HostedServiceIT'];
  it.each([
    ['integration', [broker]],
    ['persistence', [store, child]],
  ])('validates exact whole-class MySQL selectors for %s', (shard, classes) => {
    const selector = classes.join(',');
    const dir = module(
      'mysql',
      ordinary,
      Object.fromEntries(classes.map((name) => [name, [1, 0]])),
      `<property name="it.test" value="${selector}"/>`,
    );
    expect(check('mysql-shard-selector', shard, dir)).toEqual({
      status: 0,
      output: selector + '\n',
    });
    const result = check('mysql-shard', shard, dir);
    expect(result.status, result.output).toBe(0);
  });

  it('rejects incomplete, filtered and cross-shard MySQL reports', () => {
    const dir = module(
      'mysql',
      ordinary,
      { [store]: [0, 1], [broker]: [1, 0] },
      `<property name="it.test" value="${store}#one"/>`,
    );
    const result = check('mysql-shard', 'persistence', dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain(store + ' ran no test');
    expect(result.output).toContain(child + ' ran no test');
    expect(result.output).toContain(
      broker + ' ran outside the persistence shard',
    );
    expect(result.output).toContain(store + '#one narrowed this run');
  });

  it('fails closed on unknown, empty or invalid MySQL selections', () => {
    const dir = module('mysql', [broker]);
    expect(check('mysql-shard-selector', 'other', dir).status).toBe(1);
    expect(check('mysql-shard-selector', 'persistence', dir).status).toBe(1);
    const invalid = module('invalid', ['example.Test#caseIT']);
    expect(check('mysql-shard-selector', 'integration', invalid).status).toBe(
      1,
    );
  });

  it.each(Object.entries(hostedRoster))(
    'selects and verifies each whole class assigned to %s',
    (shard, classes) => {
      const selector = classes.join(',');
      const reports = Object.fromEntries(classes.map((name) => [name, [2, 1]]));
      const dir = module(
        'sharded',
        hostedSources,
        { ...reports, [classes[0] + '$Nested']: [1, 0] },
        '<property name="it.test" value="' + selector + '"/>',
      );
      expect(check('hosted-shard-selector', shard, dir)).toEqual({
        status: 0,
        output: selector + '\n',
      });
      const verified = check('hosted-shard', shard, dir);
      expect(verified.status, verified.output).toBe(0);
      expect(verified.output).toContain(classes[0] + ' ran 3 test(s)');
      expect(check('hosted', dir).output).toContain('-Dit.test=' + selector);
    },
  );

  it.each([
    ['unassigned', 'Unassigned Hosted classes'],
    ['duplicate', 'is assigned more than once'],
    ['non-Hosted', 'names an unknown class'],
    ['empty', 'has no classes'],
  ])(
    'rejects a %s Hosted class assignment before running Maven',
    (change, error) => {
      const checker = join(root, 'check-failsafe-reports.mjs');
      writeFileSync(checker, readFileSync(script));
      const roster = structuredClone(hostedRoster);
      if (change === 'unassigned') roster.workspace.pop();
      if (change === 'duplicate')
        roster.workspace.push(roster['runtime-relay'][0]);
      if (change === 'non-Hosted') roster.workspace.push('com.example.OtherIT');
      if (change === 'empty') roster.workspace = [];
      writeFileSync(
        join(root, 'hosted-failsafe-shards.json'),
        JSON.stringify(roster),
      );
      const dir = module('assignment', [
        ...hostedSources,
        'com.example.OtherIT',
      ]);
      const result = runCheck(
        checker,
        'hosted-shard-selector',
        'workspace',
        dir,
      );
      expect(result.status).toBe(1);
      expect(result.output).toContain(error);
    },
  );

  it.each([
    ['missing selector', 'did not record the workspace selector'],
    ['method filter', 'narrowed this run'],
    ['second selector', 'narrowed this run'],
    ['missing class', 'ran no test in this job'],
    ['outside shard', 'ran outside the workspace shard'],
    ['failed case', 'contains a failed Hosted case'],
  ])('rejects Hosted reports with a %s', (problem, error) => {
    const classes = hostedRoster.workspace;
    const selector = classes.join(',');
    const reports = Object.fromEntries(classes.map((name) => [name, [2, 0]]));
    let properties = '<property name="it.test" value="' + selector + '"/>';
    if (problem === 'missing selector') properties = '';
    if (problem === 'method filter') {
      properties = '<property name="it.test" value="' + classes[0] + '#one"/>';
    }
    if (problem === 'second selector') {
      properties +=
        '<property name="failsafe.excludesFile" value="other.txt"/>';
    }
    if (problem === 'missing class') delete reports[classes[0]];
    if (problem === 'outside shard')
      reports[hostedRoster['runtime-relay'][0]] = [1, 0];
    const dir = module('sharded', hostedSources, reports, properties);
    if (problem === 'failed case') {
      const file = join(
        dir,
        'target',
        'failsafe-reports',
        'TEST-' + classes[0] + '.xml',
      );
      writeFileSync(
        file,
        '<testsuite><properties>' +
          properties +
          '</properties><testcase name="fails"><failure/></testcase></testsuite>',
      );
    }
    const result = check('hosted-shard', 'workspace', dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain(error);
  });

  it.each([
    ['o4-mysql', 'O4MySqlGate', 'failure'],
    ['o4-mysql', 'O4MySqlGate', 'error'],
    ['o4-oss', 'O4OssGate', 'failure'],
    ['o4-oss', 'O4OssGate', 'error'],
    ['event-transport', 'EventTransportBrokerGate', 'failure'],
    ['event-transport', 'EventTransportBrokerGate', 'error'],
    ['event-transport-multi-node', 'EventTransportMultiNodeGate', 'failure'],
    ['event-transport-multi-node', 'EventTransportMultiNodeGate', 'error'],
  ])('rejects %s %s %s even with Maven failure-ignore', (family, gate, tag) => {
    const className = `com.example.${gate}`;
    const dir = module('failed', [className]);
    writeFileSync(
      join(dir, 'target', 'failsafe-reports', `TEST-${className}.xml`),
      `<testsuite name="${className}" tests="1" failures="${tag === 'failure' ? 1 : 0}" errors="${tag === 'error' ? 1 : 0}" skipped="0"><properties><property name="maven.test.failure.ignore" value="true"/></properties><testcase name="fails"><${tag} message="failed"/></testcase></testsuite>`,
    );
    const result = check(family, dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain('skipped or failed gate case');
  });

  it.each([
    ['o4-mysql', 'O4MySqlGate'],
    ['o4-oss', 'O4OssGate'],
    ['event-transport', 'EventTransportBrokerGate'],
  ])(
    'requires complete opt-in %s evidence without changing the ordinary family',
    (family, gate) => {
      const sources = [
        'com.example.OrdersIT',
        'com.example.O4MySqlGate',
        'com.example.O4OssGate',
        'com.example.EventTransportBrokerGate',
        'com.example.EventTransportMultiNodeGate',
      ];
      const complete = module('complete', sources, {
        [`com.example.${gate}`]: [3, 0],
      });
      expect(check(family, complete).status).toBe(0);
      const ordinary = module('ordinary', sources, {
        'com.example.OrdersIT': [1, 0],
      });
      expect(check('non-hosted', ordinary).status).toBe(0);
      expect(check(family, ordinary).status).toBe(1);
      const skipped = module('skipped', sources, {
        [`com.example.${gate}`]: [2, 1],
      });
      expect(check(family, skipped).output).toContain(
        'skipped or failed gate case',
      );
      expect(check(family, skipped).status).toBe(1);
      const narrowed = module(
        'narrowed',
        sources,
        { [`com.example.${gate}`]: [1, 0] },
        `<property name="it.test" value="${gate}#one"/>`,
      );
      expect(check(family, narrowed).status).toBe(1);
      const absent = module('absent', ['com.example.OrdersIT']);
      expect(check(family, absent).status).toBe(1);
    },
  );

  it.each([
    ['passes', 'rocketMqWakeupsAndPolling(Path)', '', 0],
    ['skipped', 'rocketMqWakeupsAndPolling(Path)', '<skipped/>', 1],
    ['failed', 'rocketMqWakeupsAndPolling(Path)', '<failure/>', 1],
    ['errored', 'rocketMqWakeupsAndPolling(Path)', '<error/>', 1],
    ['wrong method', 'rowCountPageBoundariesAndResumeAcrossOwners', '', 1],
    ['missing report', null, '', 1],
  ])('checks the GC MQ case when it is %s', (label, method, result, status) => {
    const eventGate = 'com.example.EventTransportMultiNodeGate';
    const gcGate = 'com.example.SessionResourceCollectionMySqlIT';
    const dir = module(label, [eventGate, gcGate], { [eventGate]: [1, 0] });
    if (method !== null) {
      writeFileSync(
        join(dir, 'target', 'failsafe-reports', `TEST-${gcGate}.xml`),
        `<testsuite name="${gcGate}"><properties/><testcase name="${method}" classname="${gcGate}">${result}</testcase></testsuite>`,
      );
    }
    const checked = check('event-transport-multi-node', dir);
    expect(checked.status, checked.output).toBe(status);
  });

  it('passes when every integration test of the family ran, whatever the other family did', () => {
    const sources = [
      'com.example.OrdersIT',
      'com.example.store.LedgerIT',
      'com.example.HostedFlowIT',
      'com.example.HostedFlowTest',
    ];
    const mariadb = module('mariadb', sources, {
      'com.example.OrdersIT': [2, 1],
      'com.example.OrdersIT$Retry': [1, 0],
      'com.example.store.LedgerIT': [1, 0],
    });
    const result = check('non-hosted', mariadb);
    expect(result.output).toContain('com.example.OrdersIT ran 3 test(s)');
    expect(result.output).toContain('com.example.store.LedgerIT ran 1 test(s)');
    expect(result.status).toBe(0);
    const hosted = module('hosted', sources, {
      'com.example.HostedFlowIT': [1, 0],
    });
    expect(check('hosted', hosted).status).toBe(0);
  });

  it('exempts a class the module binds to surefire, and fails when the pom disagrees', () => {
    // The real module name, because the exemption is keyed on it: the pom binds
    // ManagedAgentPackagingIT to a surefire execution and excludes it from the
    // mysql-integration failsafe, so it can never satisfy the non-hosted roster.
    const name = 'packages/managed-agent-server/verification';
    const sources = [
      'com.example.ManagedAgentPackagingIT',
      'com.example.OrdersIT',
    ];
    const bound = module(name, sources, { 'com.example.OrdersIT': [1, 0] });
    writeFileSync(
      join(bound, 'pom.xml'),
      '<project><plugin><configuration><includes><include>**/ManagedAgentPackagingIT.java</include></includes></configuration></plugin><plugin><configuration><excludes><exclude>**/ManagedAgentPackagingIT.java</exclude></excludes></configuration></plugin></project>',
    );
    const exempt = check('non-hosted', bound);
    expect(exempt.output).toContain(
      'ManagedAgentPackagingIT runs under surefire, not failsafe',
    );
    expect(exempt.status).toBe(0);

    // Drift guard: the exemption is only valid while the pom keeps both bindings.
    writeFileSync(
      join(bound, 'pom.xml'),
      '<project><plugin><configuration><excludes><exclude>**/ManagedAgentPackagingIT.java</exclude></excludes></configuration></plugin></project>',
    );
    const drifted = check('non-hosted', bound);
    expect(drifted.output).toContain(
      'no longer binds it to a surefire include',
    );
    expect(drifted.status).toBe(1);
  });

  it('exempts an opt-in class only while it still carries its enabling annotation', () => {
    // The real module name, because the exemption is keyed on it: the MySQL job
    // never passes -Dsqlperf.enabled, so the class can never satisfy the roster.
    const name = 'packages/managed-agent-server/verification';
    const dir = module(
      name,
      ['com.example.ManagedSqlPerformanceMySqlIT', 'com.example.OrdersIT'],
      { 'com.example.OrdersIT': [1, 0] },
    );
    const java = join(
      dir,
      'src',
      'test',
      'java',
      'com',
      'example',
      'ManagedSqlPerformanceMySqlIT.java',
    );
    // The module key also carries the surefire-bound exemption, whose drift
    // guard requires the pom binding.
    writeFileSync(
      join(dir, 'pom.xml'),
      '<project><plugin><configuration><includes><include>**/ManagedAgentPackagingIT.java</include></includes></configuration></plugin><plugin><configuration><excludes><exclude>**/ManagedAgentPackagingIT.java</exclude></excludes></configuration></plugin></project>',
    );
    writeFileSync(
      java,
      '@EnabledIfSystemProperty(\n    named = "sqlperf.enabled", matches = "true")\nclass ManagedSqlPerformanceMySqlIT {}\n',
    );
    const exempt = check('non-hosted', dir);
    expect(exempt.output).toContain(
      'ManagedSqlPerformanceMySqlIT runs only with -Dsqlperf.enabled=true',
    );
    expect(exempt.status).toBe(0);

    // A passing report leaves annotation drift as the only reason to fail.
    writeFileSync(
      join(
        dir,
        'target',
        'failsafe-reports',
        'TEST-com.example.ManagedSqlPerformanceMySqlIT.xml',
      ),
      '<testsuite><properties/><testcase name="passes"/></testsuite>',
    );
    writeFileSync(
      java,
      '// @EnabledIfSystemProperty(named = "sqlperf.enabled", matches = "true")\nclass ManagedSqlPerformanceMySqlIT {}\n',
    );
    const drifted = check('non-hosted', dir);
    expect(drifted.output).toContain(
      'is listed as opt-in but no longer carries',
    );
    expect(drifted.status).toBe(1);
  });

  it('counts the test cases failsafe folds into an outer report', () => {
    const dir = module('nested', ['com.example.OrdersIT']);
    writeFileSync(
      join(dir, 'target', 'failsafe-reports', 'TEST-com.example.OrdersIT.xml'),
      '<testsuite name="com.example.OrdersIT" tests="0" skipped="0">\n<properties/>\n<testcase name="runs" classname="com.example.OrdersIT$Inner"/>\n</testsuite>\n',
    );
    const result = check('non-hosted', dir);
    expect(result.output).toContain('com.example.OrdersIT ran 1 test(s)');
    expect(result.status).toBe(0);
  });

  it('names every integration test of the family that ran no test', () => {
    const dir = module(
      'narrowed',
      ['com.example.OrdersIT', 'com.example.LedgerIT', 'com.example.AuditIT'],
      {
        'com.example.OrdersIT': [2, 0],
        'com.example.LedgerIT': [0, 0],
        'com.example.AuditIT': [0, 2],
      },
    );
    const result = check('non-hosted', dir);
    expect(result.output).toContain('com.example.LedgerIT ran no test');
    expect(result.output).toContain('com.example.AuditIT ran no test');
    expect(result.output).not.toContain('com.example.OrdersIT ran no test');
    expect(result.status).toBe(1);
    const unrun = module('unrun', ['com.example.HostedFlowIT']);
    expect(check('hosted', unrun).output).toContain(
      'com.example.HostedFlowIT ran no test',
    );
  });

  it('rejects a run under -Dit.test even when every class ran a test', () => {
    const dir = module(
      'filtered',
      ['com.example.OrdersIT', 'com.example.LedgerIT'],
      {
        'com.example.OrdersIT': [1, 0],
        'com.example.LedgerIT': [1, 0],
      },
      '<property name="it.test" value="OrdersIT#one,LedgerIT#one"/>',
    );
    const result = check('non-hosted', dir);
    expect(result.output).toContain(
      '-Dit.test=OrdersIT#one,LedgerIT#one narrowed this run',
    );
    expect(result.status).toBe(1);
    const listed = module(
      'listed',
      ['com.example.OrdersIT'],
      { 'com.example.OrdersIT': [1, 0] },
      '<property name="failsafe.includesFile" value="/work/selected.txt"/>',
    );
    expect(check('non-hosted', listed).output).toContain(
      '-Dfailsafe.includesFile=/work/selected.txt narrowed this run',
    );
  });

  it('rejects a report that records no properties', () => {
    const dir = module('bare', ['com.example.OrdersIT']);
    writeFileSync(
      join(dir, 'target', 'failsafe-reports', 'TEST-com.example.OrdersIT.xml'),
      '<testsuite name="com.example.OrdersIT" tests="1" skipped="0">\n<testcase name="runs"/>\n</testsuite>\n',
    );
    const result = check('non-hosted', dir);
    expect(result.output).toContain(
      'TEST-com.example.OrdersIT.xml records no properties',
    );
    expect(result.status).toBe(1);
  });

  it('rejects a test class of the other family, or no family at all', () => {
    const mariadb = module('mariadb', ['com.example.HostedFlowIT'], {
      'com.example.HostedFlowIT$Retry': [1, 0],
      'com.example.OrdersTest': [1, 0],
    });
    const result = check('non-hosted', mariadb);
    expect(result.output).toContain(
      'com.example.HostedFlowIT ran outside the non-hosted family',
    );
    expect(result.output).toContain(
      'com.example.OrdersTest ran outside the non-hosted family',
    );
    expect(result.status).toBe(1);
    const hosted = module(
      'hosted',
      ['com.example.HostedFlowIT', 'com.example.OrdersIT'],
      {
        'com.example.HostedFlowIT': [1, 0],
        'com.example.OrdersIT': [1, 0],
        'com.example.HostedFlowTest': [1, 0],
      },
    );
    const widened = check('hosted', hosted);
    expect(widened.output).toContain(
      'com.example.OrdersIT ran outside the hosted family',
    );
    expect(widened.output).toContain(
      'com.example.HostedFlowTest ran outside the hosted family',
    );
    expect(widened.status).toBe(1);
  });

  it('checks every module it is given', () => {
    const complete = module('complete', ['com.example.OrdersIT'], {
      'com.example.OrdersIT': [1, 0],
    });
    const incomplete = module('incomplete', ['com.example.LedgerIT']);
    const result = check('non-hosted', complete, incomplete);
    expect(result.output).toContain('com.example.LedgerIT ran no test');
    expect(result.status).toBe(1);
    const noFamily = join(root, 'no-family');
    mkdirSync(join(noFamily, 'src', 'test', 'java'), { recursive: true });
    expect(check('hosted', noFamily).status).toBe(1);
    expect(check('hosted', noFamily).output).toContain(
      'no hosted test sources found',
    );
  });

  it('hosts admission gates as their own family and rejects drift in both directions', () => {
    const gates = module('gates', ['com.example.HostedAdmissionGate'], {
      'com.example.HostedAdmissionGate': [1, 0],
    });
    expect(check('hosted-gates', gates).status).toBe(0);
    expect(check('hosted-gates', gates).output).toContain(
      'gates: com.example.HostedAdmissionGate ran 1 test(s)',
    );
    const outside = module('outsiders', ['com.example.HostedFlowIT'], {
      'com.example.HostedFlowIT': [1, 0],
    });
    expect(check('hosted-gates', outside).output).toContain(
      'com.example.HostedFlowIT ran outside the hosted-gates family',
    );
    expect(check('hosted-gates', outside).status).toBe(1);
    const unrun = module('unrun-gate', ['com.example.HostedWedgeGate']);
    expect(check('hosted-gates', unrun).output).toContain(
      'com.example.HostedWedgeGate ran no test in this job',
    );
    expect(check('hosted-gates', unrun).status).toBe(1);
  });

  it('refuses an unknown family or a missing module', () => {
    expect(check('mariadb', root).status).toBe(2);
    expect(check('constructor', root).status).toBe(2);
    expect(check('hosted').status).toBe(2);
    expect(check('hosted', join(root, 'absent')).status).not.toBe(0);
  });
});
