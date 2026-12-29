/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The Java integration-test jobs split `*IT.java` by name: `Hosted*IT` runs
// only in the Hosted MySQL jobs, and every other `*IT` runs in the MySQL 8.4
// mysql-integration job.
// Maven still passes when a profile's <includes>, or -Dit.test in MAVEN_ARGS
// or .mvn/maven.config, narrows that selection, so after a job's tests this
// compares the failsafe reports with the source tree of each module: every
// `*IT` class of the job's family must have run at least one test (so an
// abstract base class must not end in IT), and no other test class may have
// run. The reports also record Maven's user properties, so a run under
// -Dit.test or -Dfailsafe.includesFile/excludesFile fails too. Shards require
// the exact class-only selector computed from the source tree or Hosted manifest.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const isHosted = (className) => /^Hosted.*IT$/.test(className);
const isMySql = (className) => /IT$/.test(className) && !isHosted(className);
const isGate = (className) => /^Hosted.*Gate$/.test(className);
const [family, ...modules] = process.argv.slice(2);
const mysqlShard =
  family === 'mysql-shard' || family === 'mysql-shard-selector';
const sharded =
  mysqlShard || family === 'hosted-shard' || family === 'hosted-shard-selector';
const printSelector = sharded && family.endsWith('-selector');
const shard = sharded ? modules.shift() : undefined;
const gcMqClass = 'SessionResourceCollectionMySqlIT';
const optIn = new Map([
  ['o4-mysql', ['O4MySqlGate']],
  ['o4-oss', ['O4OssGate']],
  ['event-transport', ['EventTransportBrokerGate']],
  ['event-transport-multi-node', ['EventTransportMultiNodeGate', gcMqClass]],
]).get(family);
const inFamily = optIn
  ? (className) => optIn.includes(className)
  : new Map([
      ['hosted', isHosted],
      ['hosted-shard', isHosted],
      ['hosted-shard-selector', isHosted],
      ['non-hosted', isMySql],
      ['mysql-shard', isMySql],
      ['mysql-shard-selector', isMySql],
      ['hosted-gates', isGate],
    ]).get(family);
if (!inFamily || modules.length === 0 || (sharded && modules.length !== 1)) {
  console.error(
    'usage: node scripts/check-failsafe-reports.js hosted|non-hosted|hosted-gates|o4-mysql|o4-oss|event-transport|event-transport-multi-node <maven-module-dir>...\n' +
      '       node scripts/check-failsafe-reports.js hosted-shard|hosted-shard-selector|mysql-shard|mysql-shard-selector <shard> <maven-module-dir>',
  );
  process.exit(2);
}

const simpleName = (className) => className.split('.').at(-1);

function mysqlShardClasses(sources) {
  if (shard !== 'persistence' && shard !== 'integration') {
    throw new Error(`Unknown MySQL shard: ${shard}`);
  }
  const classes = sources.filter((name) => {
    if (!/^\w+(?:\.\w+)+$/.test(name)) {
      throw new Error(`Invalid MySQL test class: ${name}`);
    }
    const persistence = name.startsWith(
      'com.alibaba.qwen.code.managedagent.persistence.',
    );
    return persistence === (shard === 'persistence');
  });
  if (classes.length === 0)
    throw new Error(`MySQL shard ${shard} has no classes`);
  return classes.sort();
}

function hostedShardClasses(expected) {
  const roster = JSON.parse(
    readFileSync(
      new URL('./hosted-failsafe-shards.json', import.meta.url),
      'utf8',
    ),
  );
  if (!Object.hasOwn(roster, shard)) {
    throw new Error(`Unknown Hosted shard: ${shard}`);
  }
  const owners = new Set();
  for (const [name, classes] of Object.entries(roster)) {
    if (!Array.isArray(classes) || classes.length === 0) {
      throw new Error(`Hosted shard ${name} has no classes`);
    }
    for (const className of classes) {
      if (!/^\w+(?:\.\w+)+$/.test(className) || !expected.includes(className)) {
        throw new Error(
          `Hosted shard ${name} names an unknown class: ${className}`,
        );
      }
      if (owners.has(className)) {
        throw new Error(`Hosted class ${className} is assigned more than once`);
      }
      owners.add(className);
    }
  }
  const missing = expected.filter((name) => !owners.has(name));
  if (missing.length > 0) {
    throw new Error(`Unassigned Hosted classes: ${missing.join(', ')}`);
  }
  return roster[shard];
}

// A module can bind an `*IT` class to a surefire execution instead of failsafe.
// Such a class is then excluded from the mysql-integration failsafe (so it can
// never have a report) while still matching the non-hosted roster below, which
// is a contradiction rather than a missed run: #15820 item 1. Name each such
// class here, and keep the pom in agreement — the check below fails if a name
// is not bound to a surefire include and a failsafe exclude in that module.
const SUREFIRE_BOUND = new Map([
  ['packages/managed-agent-server/verification', ['ManagedAgentPackagingIT']],
]);

// A class gated by `@EnabledIfSystemProperty` runs only when an operator asks
// for it, so the mysql-integration job can never report it while the class
// still matches the non-hosted roster. Name each such class with the property
// that enables it, and keep the annotation in agreement: the check below fails
// when the source loses it, so a class that became unconditional is spotted
// instead of silently skipped.
const OPT_IN = new Map([
  [
    'packages/managed-agent-server/verification',
    { ManagedSqlPerformanceMySqlIT: 'sqlperf.enabled' },
  ],
]);

// The module argument is whatever the job passed to Maven: relative on CI,
// absolute in the meta-tests, so match its trailing segments.
const moduleValue = (table, module) => {
  const normalized = path.normalize(module).split(path.sep).join('/');
  for (const [dir, value] of table) {
    if (normalized === dir || normalized.endsWith(`/${dir}`)) return value;
  }
  return undefined;
};
const boundNames = (module) => moduleValue(SUREFIRE_BOUND, module) ?? [];

const rosterExempt = (module, name) => boundNames(module).includes(name);

const pomBindsBoth = (module, name) => {
  const pom = path.join(module, 'pom.xml');
  if (!existsSync(pom)) return false;
  const xml = readFileSync(pom, 'utf8');
  return (
    xml.includes(`<include>**/${name}.java</include>`) &&
    xml.includes(`<exclude>**/${name}.java</exclude>`)
  );
};
// Not readdirSync's `recursive`: a Node older than 18.17 ignores it, and the
// check would then find no integration test at all.
const javaFiles = (dir, prefix = []) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? javaFiles(path.join(dir, entry.name), [...prefix, entry.name])
      : [[...prefix, entry.name].join('.')],
  );
let failed = false;
for (const requestedModule of modules) {
  const module =
    path.basename(path.resolve(requestedModule)) === 'managed-agent-server'
      ? path.join(requestedModule, 'verification')
      : requestedModule;
  const sources = javaFiles(path.join(module, 'src', 'test', 'java'))
    .filter((file) => file.endsWith('.java'))
    .map((file) => file.slice(0, -'.java'.length))
    .filter((className) => inFamily(simpleName(className)))
    .filter((className) => {
      const name = simpleName(className);
      if (!rosterExempt(module, name)) return true;
      if (!printSelector)
        console.log(`${module}: ${name} runs under surefire, not failsafe`);
      return false;
    })
    .filter((className) => {
      const name = simpleName(className);
      const property = (moduleValue(OPT_IN, module) ?? {})[name];
      if (property === undefined) return true;
      const annotation = `@EnabledIfSystemProperty(named = "${property}", matches = "true")`;
      const source = readFileSync(
        `${path.join(module, 'src', 'test', 'java', ...className.split('.'))}.java`,
        'utf8',
      );
      const header = source
        .replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
        .split('{', 1)[0];
      const gate = header.match(
        /^\s*@EnabledIfSystemProperty\s*\(\s*named\s*=\s*"([^"]+)"\s*,\s*matches\s*=\s*"true"\s*\)/m,
      );
      if (gate?.[1] !== property) {
        failed = true;
        console.error(
          `::error::${module}: ${name} is listed as opt-in but no longer carries ${annotation}`,
        );
        return true;
      }
      if (!printSelector)
        console.log(`${module}: ${name} runs only with -D${property}=true`);
      return false;
    });
  for (const name of boundNames(module)) {
    if (!pomBindsBoth(module, name)) {
      failed = true;
      console.error(
        `::error::${module}: ${name} is listed as surefire-bound but its pom no longer binds it to a surefire include and a failsafe exclude`,
      );
    }
  }
  const expected = mysqlShard
    ? mysqlShardClasses(sources)
    : sharded
      ? hostedShardClasses(sources)
      : sources;
  const selector = sharded ? expected.join(',') : undefined;
  if (printSelector) {
    if (failed) process.exit(1);
    console.log(selector);
    continue;
  }
  if (expected.length === 0) {
    failed = true;
    console.error(`::error::${module}: no ${family} test sources found`);
  }
  for (const gate of optIn ?? []) {
    if (
      expected.filter((className) => simpleName(className) === gate).length !==
      1
    ) {
      failed = true;
      console.error(`::error::${module}: expected exactly one ${gate} source`);
    }
  }
  const reports = path.join(module, 'target', 'failsafe-reports');
  const ran = new Map();
  const filters = new Set();
  const unrecorded = [];
  for (const file of existsSync(reports) ? readdirSync(reports) : []) {
    // A nested class that gets a report of its own counts as its outer class.
    const className = /^TEST-(.+)\.xml$/.exec(file)?.[1].split('$')[0];
    if (!className) continue;
    // Count test cases, not the suite's `tests` attribute: some failsafe
    // versions fold @Nested cases into the outer report and leave it at 0.
    const report = readFileSync(path.join(reports, file), 'utf8').replace(
      /<!\[CDATA\[[\s\S]*?\]\]>/g,
      '',
    );
    const count = (element) =>
      report.match(new RegExp(`<${element}\\b`, 'g'))?.length ?? 0;
    if (
      optIn &&
      ['skipped', 'failure', 'error'].some((element) => count(element))
    ) {
      failed = true;
      console.error(
        `::error::${module}: ${file} contains a skipped or failed gate case`,
      );
    }
    if (sharded && (count('failure') || count('error'))) {
      failed = true;
      console.error(
        `::error::${module}: ${file} contains a failed ${mysqlShard ? 'MySQL' : 'Hosted'} case`,
      );
    }
    if (
      family === 'event-transport-multi-node' &&
      simpleName(className) === gcMqClass &&
      (count('testcase') !== 1 ||
        !/<testcase\b[^>]*\sname="rocketMqWakeupsAndPolling(?:\([^"]*\))?"/.test(
          report,
        ))
    ) {
      failed = true;
      console.error(
        `::error::${module}: ${file} must report exactly the rocketMqWakeupsAndPolling case`,
      );
    }
    ran.set(
      className,
      (ran.get(className) ?? 0) + count('testcase') - count('skipped'),
    );
    if (!/<properties\b/.test(report)) unrecorded.push(file);
    let selectorRecorded = false;
    for (const [, name, value] of report.matchAll(
      /<property name="(it\.test|failsafe\.(?:in|ex)cludesFile)" value="([^"]*)"/g,
    )) {
      if (sharded && name === 'it.test' && value === selector) {
        selectorRecorded = true;
      } else {
        filters.add(`-D${name}=${value}`);
      }
    }
    if (sharded && !selectorRecorded) {
      failed = true;
      console.error(
        `::error::${module}: ${file} did not record the ${shard} selector`,
      );
    }
  }
  for (const filter of filters) {
    failed = true;
    console.error(`::error::${module}: ${filter} narrowed this run`);
  }
  for (const file of unrecorded) {
    failed = true;
    console.error(
      `::error::${module}: ${file} records no properties, so its selection cannot be checked`,
    );
  }
  for (const className of expected) {
    if (ran.get(className) > 0) {
      console.log(`${module}: ${className} ran ${ran.get(className)} test(s)`);
    } else {
      failed = true;
      console.error(`::error::${module}: ${className} ran no test in this job`);
    }
  }
  for (const className of ran.keys()) {
    if (!inFamily(simpleName(className))) {
      failed = true;
      console.error(
        `::error::${module}: ${className} ran outside the ${family} family`,
      );
    } else if (sharded && !expected.includes(className)) {
      failed = true;
      console.error(
        `::error::${module}: ${className} ran outside the ${shard} shard`,
      );
    }
  }
}
process.exitCode = failed ? 1 : 0;
