/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BROKER_NATIVE_PRODUCER_CLASSES,
  discoverUnitTestClasses,
  partitionUnitShards,
  verifyUnitShardReports,
} from './managed-agent-gate-unit-shards.mjs';

const SCRIPT = '.github/scripts/managed-agent-gate-unit-shards.mjs';

test('live repository 2-shard partition is exhaustive, disjoint, balanced, and excludes abstract/broker classes', () => {
  const discovered = discoverUnitTestClasses('packages/managed-agent-server');
  assert.ok(
    discovered.length > 400,
    `expected >400 unit test classes, found ${discovered.length}`,
  );
  assert.ok(
    !discovered.some((e) =>
      e.fqcn.startsWith('com.alibaba.qwen.code.runtimebroker.'),
    ),
    'runtimebroker classes must be excluded from default-test unit shards',
  );
  assert.ok(
    !discovered.some((e) =>
      e.fqcn.endsWith('.ToolPublicationRetentionStoreTest'),
    ),
    'abstract test base class must be excluded',
  );

  const shard1 = partitionUnitShards(discovered, 2, 1);
  const shard2 = partitionUnitShards(discovered, 2, 2);
  const set1 = new Set(shard1);
  const set2 = new Set(shard2);

  assert.equal(set1.size, shard1.length);
  assert.equal(set2.size, shard2.length);
  for (const name of shard1) {
    assert.ok(!set2.has(name), `duplicate class across shards: ${name}`);
  }
  assert.equal(
    shard1.length + shard2.length,
    discovered.length,
    'union of shards must equal discovered classes',
  );
  assert.ok(
    Math.abs(shard1.length - shard2.length) <= 15,
    `shards should be balanced (${shard1.length} vs ${shard2.length})`,
  );

  // Selector byte size must remain safely below Linux MAX_ARG_STRLEN (128 KiB).
  assert.ok(shard1.join(',').length < 65536);
  assert.ok(shard2.join(',').length < 65536);

  // CLI selector matches exported partition deterministically.
  const cli1 = spawnSync(
    process.execPath,
    [SCRIPT, 'selector', '1', '2', 'packages/managed-agent-server'],
    { encoding: 'utf8' },
  );
  assert.equal(cli1.status, 0, cli1.stderr);
  assert.equal(cli1.stdout.trim(), shard1.join(','));
});

test('verify checks shard completeness, rejects missing, unexpected, or failed reports', () => {
  const dir = mkdtempSync(join(tmpdir(), 'unit-shards-'));
  try {
    const src = join(
      dir,
      'verification',
      'src',
      'test',
      'java',
      'com',
      'alibaba',
      'qwen',
      'code',
      'managedagent',
    );
    const reports = join(dir, 'verification', 'target', 'surefire-reports');
    mkdirSync(src, { recursive: true });
    mkdirSync(reports, { recursive: true });

    for (const [name, body] of [
      ['AlphaTest', 'class AlphaTest { @Test void a() {} }'],
      ['BetaTest', 'class BetaTest { @Test void b() {} }'],
      ['GammaTest', '@SpringBootTest class GammaTest { @Test void c() {} }'],
      ['DeltaTest', '@SpringBootTest class DeltaTest { @Test void d() {} }'],
      [
        'BaseAbstractTest',
        'abstract class BaseAbstractTest { @Test void x() {} }',
      ],
    ]) {
      writeFileSync(join(src, `${name}.java`), body);
    }

    const base = 'com.alibaba.qwen.code.managedagent';
    const connector = `${base}.harness.QwenHostedHarnessConnectorTest`;
    const cases = {
      [`${base}.Issue13180SignedModeTest`]: [
        'signedTrafficCreatesAndReadsBackWithinTheSignedTenant',
      ],
      [`${base}.ManagedStatusApiTest`]: [
        'unauthorizedAndCrossTenantWorkspacesFailClosedWith404',
        'sessionsAndIncidentsQueryRespectOwnerOnlyRbacAndZeroLeakage',
        'channelDeliveryRetryEnforcesRbacOwnerOnlyAndIdempotency',
      ],
      [`${base}.ManagedSessionStoreIntegrationTest`]: [
        'readsInlineResourcesInBatchOrderAndPreservesWriterScope',
        'fencesWritersAndReplaysExactTransactions',
      ],
      [connector]: [1, 2, 3, 4].map(
        (i) =>
          `pooledSessionRejectsMismatchedRegistration(String, String, String)[${i}]`,
      ),
    };
    mkdirSync(join(src, 'harness'));
    for (const fqcn of Object.keys(cases)) {
      const name = fqcn.split('.').at(-1);
      writeFileSync(
        join(src, fqcn === connector ? 'harness' : '', `${name}.java`),
        `@SpringBootTest class ${name} {}`,
      );
    }
    const discovered = discoverUnitTestClasses(join(dir, 'verification'));
    assert.equal(discovered.length, 8);
    const shard1 = partitionUnitShards(discovered, 2, 1);
    const shard2 = partitionUnitShards(discovered, 2, 2);
    assert.equal(shard1.length + shard2.length, 8);

    const signed = `${base}.Issue13180SignedModeTest`;
    const signedSource = join(src, 'Issue13180SignedModeTest.java');
    writeFileSync(signedSource, '@Disabled class Issue13180SignedModeTest {}');
    const disabled = verifyUnitShardReports(join(dir, 'verification'), 1, 2);
    assert.ok(disabled.unconfirmed.includes(`${signed}#${cases[signed][0]}`));
    writeFileSync(
      signedSource,
      '@SpringBootTest class Issue13180SignedModeTest {}',
    );
    const writeReport = (fqcn, inner = '<testcase name="ok"/>') =>
      writeFileSync(
        join(reports, `TEST-${fqcn}.xml`),
        `<testsuite name="${fqcn}">${inner}</testsuite>`,
      );
    const moduleDir = join(dir, 'verification');
    for (const index of [2, 1]) {
      const classes =
        index === 1 ? [...shard1, ...BROKER_NATIVE_PRODUCER_CLASSES] : shard2;
      const verify = () => verifyUnitShardReports(moduleDir, index, 2);
      const other = '<testcase name="other"><skipped/></testcase>';
      for (const fqcn of classes) {
        const body = (cases[fqcn] ?? [])
          .map(
            (name) =>
              `<testcase name="${name}" classname="${fqcn}" time="0.1"/>`,
          )
          .join('');
        writeReport(fqcn, other + body);
      }
      assert.equal(verify().ok, true);
      for (const fqcn of classes) {
        for (const name of cases[fqcn] ?? []) {
          const attrs = `name="${name}" classname="${fqcn}"`;
          const pass = `<testcase ${attrs}/>`;
          const siblings = cases[fqcn]
            .filter((n) => n !== name)
            .map((n) => `<testcase name="${n}" classname="${fqcn}"/>`)
            .join('');
          for (const bad of [
            '',
            pass + pass,
            pass.replace(fqcn, 'WrongTest'),
            `<!--${pass}--><system-out><![CDATA[${pass}]]></system-out>`,
            ...['skipped', 'failure', 'error'].map(
              (tag) => `<testcase ${attrs}><${tag}/></testcase>`,
            ),
          ]) {
            writeReport(fqcn, other + siblings + bad);
            const result = verify();
            assert.equal(result.ok, false);
            assert.deepEqual(result.unconfirmed, [`${fqcn}#${name}`]);
          }
          writeReport(
            fqcn,
            other +
              siblings +
              `<testcase ${attrs}><system-out><![CDATA[<skipped/>]]></system-out></testcase>`,
          );
          assert.equal(verify().ok, true);
        }
      }
      if (index === 2) {
        for (const fqcn of classes) rmSync(join(reports, `TEST-${fqcn}.xml`));
      }
    }

    const ok = verifyUnitShardReports(join(dir, 'verification'), 1, 2);
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.missing, []);
    assert.deepEqual(ok.unexpected, []);
    assert.deepEqual(ok.failed, []);

    const cliOk = spawnSync(
      process.execPath,
      [SCRIPT, 'verify', '1', '2', join(dir, 'verification')],
      { encoding: 'utf8' },
    );
    assert.equal(cliOk.status, 0, cliOk.stderr);

    // Unexpected class from shard 2 fails closed.
    writeReport(shard2[0]);
    const unexpected = verifyUnitShardReports(join(dir, 'verification'), 1, 2);
    assert.equal(unexpected.ok, false);
    assert.deepEqual(unexpected.unexpected, [shard2[0]]);
    rmSync(join(reports, `TEST-${shard2[0]}.xml`));

    // Failed test case fails closed.
    writeReport(shard1[0], '<testcase name="bad"><failure/></testcase>');
    const failed = verifyUnitShardReports(join(dir, 'verification'), 1, 2);
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.failed, [shard1[0]]);

    // Errored test case fails closed.
    writeReport(shard1[0], '<testcase name="bad"><error/></testcase>');
    const errored = verifyUnitShardReports(join(dir, 'verification'), 1, 2);
    assert.equal(errored.ok, false);
    assert.deepEqual(errored.failed, [shard1[0]]);

    // A report carrying zero test cases counts as not run.
    writeReport(shard1[0], '');
    const empty = verifyUnitShardReports(join(dir, 'verification'), 1, 2);
    assert.equal(empty.ok, false);
    assert.deepEqual(empty.missing, [shard1[0]]);

    // Missing class fails closed.
    rmSync(join(reports, `TEST-${shard1[0]}.xml`));
    const missing = verifyUnitShardReports(join(dir, 'verification'), 1, 2);
    assert.equal(missing.ok, false);
    assert.deepEqual(missing.missing, [shard1[0]]);

    const cliFail = spawnSync(
      process.execPath,
      [SCRIPT, 'verify', '1', '2', join(dir, 'verification')],
      { encoding: 'utf8' },
    );
    assert.equal(cliFail.status, 1);
    assert.match(cliFail.stderr, /::error::/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('small class counts still keep every shard non-empty', () => {
  const pair = [
    { fqcn: 'com.alibaba.qwen.code.managedagent.AlphaTest', weight: 4.4 },
    { fqcn: 'com.alibaba.qwen.code.managedagent.BetaTest', weight: 4.4 },
  ];
  const s1 = partitionUnitShards(pair, 2, 1);
  const s2 = partitionUnitShards(pair, 2, 2);
  assert.equal(s1.length, 1);
  assert.equal(s2.length, 1);
  assert.notEqual(s1[0], s2[0]);
});

test('invalid arguments fail closed', () => {
  const bad = spawnSync(
    process.execPath,
    [SCRIPT, 'selector', '3', '2', 'packages/managed-agent-server'],
    { encoding: 'utf8' },
  );
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Invalid shardIndex/);
});
