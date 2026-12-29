#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Deterministically partitions the Managed Agent unit and H2 Surefire test
// classes (excluding Runtime Broker tests run in the test job, except the two
// native-producer Broker tests) across balanced shards and verifies Surefire
// reports after each shard completes.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const BROKER_NATIVE_PRODUCER_CLASSES = [
  'com.alibaba.qwen.code.runtimebroker.adapter.HttpRuntimeTransportTest',
  'com.alibaba.qwen.code.runtimebroker.provisioning.external.ExternalWorkspaceBootContractTest',
];

const BASE = 'com.alibaba.qwen.code.managedagent';
const TENANT_CASES = new Map([
  [
    `${BASE}.Issue13180SignedModeTest`,
    ['signedTrafficCreatesAndReadsBackWithinTheSignedTenant'],
  ],
  [
    `${BASE}.ManagedStatusApiTest`,
    [
      'unauthorizedAndCrossTenantWorkspacesFailClosedWith404',
      'sessionsAndIncidentsQueryRespectOwnerOnlyRbacAndZeroLeakage',
      'channelDeliveryRetryEnforcesRbacOwnerOnlyAndIdempotency',
    ],
  ],
  [
    `${BASE}.ManagedSessionStoreIntegrationTest`,
    [
      'readsInlineResourcesInBatchOrderAndPreservesWriterScope',
      'fencesWritersAndReplaysExactTransactions',
    ],
  ],
  [
    `${BASE}.harness.QwenHostedHarnessConnectorTest`,
    [1, 2, 3, 4].map(
      (i) =>
        `pooledSessionRejectsMismatchedRegistration(String, String, String)[${i}]`,
    ),
  ],
]);

// Matches Maven Surefire's default test class naming patterns.
const SUREFIRE_NAME_RE = /^(Test.*|.*Test|.*Tests|.*TestCase)$/;
const RUNTIME_BROKER_PREFIX = 'com/alibaba/qwen/code/runtimebroker/';
const SPRING_CONTEXT_RE =
  /@(?:SpringBootTest|WebMvcTest|DataJpaTest|JdbcTest)\b/;
const H2_DB_RE = /\bh2\b|jdbc:h2|ManagedSchema|DataSource|JdbcTemplate/i;
const TEST_METHOD_RE =
  /@(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b/g;

// Heuristic load weight added to shard 1 to compensate for running the two
// broker-native-producer-tests classes after default-test.
const NATIVE_PRODUCER_BASE_WEIGHT = 30;

function resolveVerificationModule(moduleDir) {
  return path.basename(path.resolve(moduleDir)) === 'managed-agent-server'
    ? path.join(moduleDir, 'verification')
    : moduleDir;
}

// Compatible with Node <18.17 where readdirSync({ recursive }) is ignored.
function walkJavaFiles(dir, prefix = []) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walkJavaFiles(path.join(dir, entry.name), [...prefix, entry.name])
      : entry.name.endsWith('.java')
        ? [[...prefix, entry.name].join('/')]
        : [],
  );
}

function stripJavaComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
}

function isExecutableUnitClass(code, simpleName) {
  if (
    new RegExp(
      `\\b(?:abstract\\s+class|interface|enum|record)\\s+${simpleName}\\b`,
    ).test(code)
  ) {
    return false;
  }
  const classHeader = code.split(new RegExp(`\\bclass\\s+${simpleName}\\b`))[0];
  if (classHeader === undefined) return false;
  if (/@Disabled\b/.test(classHeader)) return false;
  if (/@Tag\s*\(\s*"fault-gate"\s*\)/.test(classHeader)) return false;
  return true;
}

function estimateClassWeight(source, code) {
  const isSpring = SPRING_CONTEXT_RE.test(code);
  const isH2 = H2_DB_RE.test(code);
  const testCount = (code.match(TEST_METHOD_RE) ?? []).length;
  const lineCount = source.split('\n').length;
  return (
    4 +
    (isSpring ? 14 : 0) +
    (isH2 ? 4 : 0) +
    Math.min(testCount, 40) * 0.4 +
    Math.min(lineCount, 2000) * 0.002
  );
}

export function discoverUnitTestClasses(moduleDir) {
  const moduleRoot = resolveVerificationModule(moduleDir);
  const testJavaDir = path.join(moduleRoot, 'src', 'test', 'java');
  const files = walkJavaFiles(testJavaDir).sort();
  const entries = [];

  for (const rel of files) {
    if (rel.startsWith(RUNTIME_BROKER_PREFIX)) continue;
    const simpleName = path.basename(rel, '.java');
    if (!SUREFIRE_NAME_RE.test(simpleName)) continue;

    const fullPath = path.join(testJavaDir, ...rel.split('/'));
    const source = readFileSync(fullPath, 'utf8');
    const code = stripJavaComments(source);
    if (!isExecutableUnitClass(code, simpleName)) continue;

    entries.push({
      fqcn: rel.slice(0, -'.java'.length).replaceAll('/', '.'),
      weight: estimateClassWeight(source, code),
    });
  }

  return entries;
}

export function partitionUnitShards(entries, totalShards, shardIndex) {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`Invalid totalShards: ${totalShards}`);
  }
  if (
    !Number.isInteger(shardIndex) ||
    shardIndex < 1 ||
    shardIndex > totalShards
  ) {
    throw new Error(
      `Invalid shardIndex ${shardIndex} for totalShards ${totalShards}`,
    );
  }
  if (entries.length < totalShards) {
    throw new Error(
      `Cannot partition ${entries.length} unit test classes into ${totalShards} shards`,
    );
  }

  const ordered = [...entries].sort(
    (a, b) => b.weight - a.weight || a.fqcn.localeCompare(b.fqcn),
  );
  const buckets = Array.from({ length: totalShards }, () => []);
  const totals = Array.from({ length: totalShards }, () => 0);
  if (totalShards > 1) {
    totals[0] = NATIVE_PRODUCER_BASE_WEIGHT;
  }

  for (let idx = 0; idx < ordered.length; idx++) {
    const entry = ordered[idx];
    const emptyCount = buckets.filter((b) => b.length === 0).length;
    const remaining = ordered.length - idx;
    let target;
    if (emptyCount > 0 && remaining <= emptyCount) {
      target = buckets.findIndex((b) => b.length === 0);
    } else {
      target = 0;
      for (let i = 1; i < totalShards; i++) {
        if (totals[i] < totals[target]) target = i;
      }
    }
    buckets[target].push(entry.fqcn);
    totals[target] += entry.weight;
  }

  return buckets[shardIndex - 1].sort();
}

export function verifyUnitShardReports(moduleDir, shardIndex, totalShards) {
  const moduleRoot = resolveVerificationModule(moduleDir);
  const discovered = discoverUnitTestClasses(moduleRoot);
  const expected = partitionUnitShards(discovered, totalShards, shardIndex);
  if (shardIndex === 1) {
    expected.push(...BROKER_NATIVE_PRODUCER_CLASSES);
    expected.sort();
  }
  const expectedSet = new Set(expected);

  const { ran, failedClasses, tenantResults } = readReports(
    moduleRoot,
    TENANT_CASES,
  );
  const unconfirmed = [];
  for (const [fqcn, names] of TENANT_CASES) {
    if (
      !expectedSet.has(fqcn) &&
      discovered.some((entry) => entry.fqcn === fqcn)
    )
      continue;
    for (const name of names) {
      const key = `${fqcn}#${name}`;
      if (!tenantResults.get(key)) unconfirmed.push(key);
    }
  }

  const missing = expected.filter((name) => !(ran.get(name) > 0));
  const unexpected = [...ran.keys()]
    .filter((name) => !expectedSet.has(name))
    .sort();
  const failed = [...failedClasses].sort();

  return {
    ok:
      missing.length === 0 &&
      unexpected.length === 0 &&
      failed.length === 0 &&
      unconfirmed.length === 0,
    unconfirmed,
    expected,
    ran,
    missing,
    unexpected,
    failed,
  };
}

function readReports(moduleRoot, requiredCases) {
  const reportsDir = path.join(moduleRoot, 'target', 'surefire-reports');
  const ran = new Map();
  const failedClasses = new Set();
  const tenantResults = new Map();

  for (const file of existsSync(reportsDir) ? readdirSync(reportsDir) : []) {
    const outerClass = /^TEST-(.+)\.xml$/.exec(file)?.[1].split('$')[0];
    if (!outerClass) continue;
    const xml = readFileSync(path.join(reportsDir, file), 'utf8').replace(
      /<!\[CDATA\[[\s\S]*?\]\]>/g,
      '',
    );
    const count = (tag) =>
      xml.match(new RegExp(`<${tag}\\b`, 'g'))?.length ?? 0;
    const totalCases = count('testcase');
    if (count('failure') > 0 || count('error') > 0) {
      failedClasses.add(outerClass);
    }
    ran.set(outerClass, (ran.get(outerClass) ?? 0) + totalCases);

    const report = xml.replace(/<!--[\s\S]*?-->/g, '');
    const cases = /<testcase\s+([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
    for (const [, attrs, body = ''] of report.matchAll(cases)) {
      const fqcn = /(?:^|\s)classname="([^"]+)"/.exec(attrs)?.[1];
      if (!requiredCases.has(fqcn)) continue;
      const name = /(?:^|\s)name="([^"]+)"/.exec(attrs)?.[1];
      const key = `${fqcn}#${name}`;
      tenantResults.set(
        key,
        file === `TEST-${fqcn}.xml` &&
          !tenantResults.has(key) &&
          !/<(?:skipped|failure|error)\b/.test(body),
      );
    }
  }

  return { ran, failedClasses, tenantResults };
}

function parsePositiveInt(raw, label) {
  if (!/^[1-9]\d*$/.test(String(raw ?? ''))) {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  return Number(raw);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const [command, shardArg, totalArg, moduleDir] = args;
  const verifyBroker = command === 'verify-broker';
  if (
    (verifyBroker && (args.length !== 2 || !shardArg)) ||
    (!verifyBroker &&
      (!['selector', 'verify'].includes(command) ||
        args.length !== 4 ||
        !shardArg ||
        !totalArg ||
        !moduleDir))
  ) {
    console.error(
      'usage: node .github/scripts/managed-agent-gate-unit-shards.mjs selector|verify <shard-index> <total-shards> <maven-module-dir> | verify-broker <maven-module-dir>',
    );
    process.exit(2);
  }

  try {
    if (command === 'verify-broker') {
      const broker = 'com.alibaba.qwen.code.runtimebroker';
      const cases = new Map([
        [
          `${broker}.RuntimeBrokerStorageAdmissionTest`,
          'preCreateBusyPreservesTheOriginalIdentityAcrossRetriesAndBrokerRestart',
        ],
        [
          `${broker}.RuntimeExternalWorkspaceDrainTest`,
          'lostMandatoryAckNeverStopsAndRetryCommitsReceiptBeforeRetiredCleanup',
        ],
      ]);
      const { tenantResults, failedClasses } = readReports(
        resolveVerificationModule(shardArg),
        cases,
      );
      for (const fqcn of [...failedClasses].sort()) {
        console.error(`::error::${fqcn} reported a failed or errored test`);
        process.exitCode = 1;
      }
      for (const [fqcn, name] of cases) {
        const key = `${fqcn}#${name}`;
        if (!tenantResults.get(key)) {
          console.error(`::error::expected one successful Broker case ${key}`);
          process.exitCode = 1;
        }
      }
      if (!process.exitCode) {
        console.log('Verified both Broker tenant cases');
      }
    } else {
      const shardIndex = parsePositiveInt(shardArg, 'shard-index');
      const totalShards = parsePositiveInt(totalArg, 'total-shards');
      if (command === 'selector') {
        const classes = partitionUnitShards(
          discoverUnitTestClasses(moduleDir),
          totalShards,
          shardIndex,
        );
        process.stdout.write(`${classes.join(',')}\n`);
      } else {
        const result = verifyUnitShardReports(
          moduleDir,
          shardIndex,
          totalShards,
        );
        for (const name of result.unconfirmed) {
          console.error(
            `::error::${moduleDir}: expected one successful tenant case ${name} in unit shard ${shardIndex}/${totalShards}`,
          );
        }
        for (const name of result.failed) {
          console.error(
            `::error::${moduleDir}: ${name} reported a failed or errored unit test`,
          );
        }
        for (const name of result.missing) {
          console.error(
            `::error::${moduleDir}: ${name} ran no test in unit shard ${shardIndex}/${totalShards}`,
          );
        }
        for (const name of result.unexpected) {
          console.error(
            `::error::${moduleDir}: ${name} ran outside unit shard ${shardIndex}/${totalShards}`,
          );
        }
        if (!result.ok) {
          process.exitCode = 1;
        } else {
          console.log(
            `${moduleDir}: verified ${result.expected.length} unit/H2 test classes in shard ${shardIndex}/${totalShards}`,
          );
        }
      }
    }
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
