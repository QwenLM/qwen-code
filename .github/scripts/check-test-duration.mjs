#!/usr/bin/env node
/**
 * Advisory test-duration reporter for pull-request unit test shards.
 *
 * Parses the JUnit XML files already emitted by Vitest in each Linux unit test
 * shard (`packages/<pkg>/junit.xml`, `packages/channels/<pkg>/junit.xml`,
 * `packages/cua-driver/typescript/junit.xml`, `integrations/<pkg>/junit.xml`) and:
 *   1. Highlights measured runtimes for test files added or modified in the PR.
 *   2. Emits file-level warning annotations when a PR-touched test file takes
 *      longer than SLOW_FILE_SECONDS (15s) or contains individual test cases
 *      above SLOW_CASE_SECONDS (3s) — surfacing accidental real sleeps, heavy
 *      barrel imports, or unmocked I/O right on the PR diff without flaking CI.
 *   3. Appends a collapsible Top-5 slowest files table for the current shard
 *      to track shard stragglers over time.
 *
 * Advisory only: always exits 0 and tolerates truncated JUnit XML tails (see
 * the note on `Publish Test Report` in ci.yml). Dependency-free (`node:*` only).
 */
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { curlJson } from './check-test-growth.mjs';

export const SLOW_FILE_SECONDS = 15;
export const SLOW_CASE_SECONDS = 3;
export const MAX_SLOW_CASES_PER_FILE = 3;
export const TOP_SLOWEST_LIMIT = 5;

// The files endpoint returns at most 3,000 files, so 30 pages of 100 covers it.
export const MAX_PR_FILES_PAGES = 30;

function decodeXmlEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttributes(tagAttrs) {
  const attrs = {};
  const attrRe = /([A-Za-z_][\w:-]*)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = attrRe.exec(tagAttrs)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2]);
  }
  return attrs;
}

/**
 * Resolves a Vitest suite name relative to its test root.
 */
export function resolveSuitePath(suiteName, junitRelPath) {
  const cleanSuite = suiteName.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleanSuite) return '';
  // `scripts/` and `.github/` are not absolute-from-repo prefixes here:
  // package-local Vitest roots (e.g. packages/browser-use) emit package
  // `scripts/` suites relative to that package, while root-level scripts
  // suites run under their own config and never land in these JUnit files.
  if (
    cleanSuite.startsWith('packages/') ||
    cleanSuite.startsWith('integrations/')
  ) {
    return posix.normalize(cleanSuite);
  }
  const baseDir = posix.dirname(junitRelPath.replace(/\\/g, '/'));
  if (baseDir === 'packages/web-shell') {
    return posix.join(baseDir, 'client', cleanSuite);
  }
  if (!baseDir || baseDir === '.') return posix.normalize(cleanSuite);
  return posix.normalize(posix.join(baseDir, cleanSuite));
}

/**
 * Fault-tolerant JUnit XML parser for Vitest reports. Handles truncated tails
 * by extracting every complete `<testsuite>` and `<testcase>` tag found.
 */
export function parseJunitXml(xml, junitRelPath) {
  const suites = [];
  if (!xml) return suites;

  const suiteOpenRe = /<testsuite\b([^>]*)>/g;
  const opens = [];
  let match;
  while ((match = suiteOpenRe.exec(xml)) !== null) {
    const attrs = parseAttributes(match[1]);
    opens.push({
      attrs,
      bodyStart: match.index + match[0].length,
      tagStart: match.index,
      selfClosing: match[0].endsWith('/>'),
    });
  }

  for (let i = 0; i < opens.length; i++) {
    const open = opens[i];
    const suiteName = open.attrs.name ?? '';
    const path = resolveSuitePath(suiteName, junitRelPath);
    if (!path) continue;

    const nextStart = i + 1 < opens.length ? opens[i + 1].tagStart : xml.length;
    const closeIdx = open.selfClosing
      ? open.bodyStart
      : xml.indexOf('</testsuite>', open.bodyStart);
    const bodyEnd =
      closeIdx !== -1 && closeIdx < nextStart ? closeIdx : nextStart;
    const body = open.selfClosing ? '' : xml.slice(open.bodyStart, bodyEnd);

    const timeSec = Number.parseFloat(open.attrs.time ?? '0');
    const tests = Number.parseInt(open.attrs.tests ?? '0', 10);
    const skipped = Number.parseInt(open.attrs.skipped ?? '0', 10);

    const slowCases = [];
    const caseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
    let caseMatch;
    while ((caseMatch = caseRe.exec(body)) !== null) {
      const inner = caseMatch[2] ?? '';
      if (/<skipped\b/.test(inner)) continue;
      const caseAttrs = parseAttributes(caseMatch[1]);
      const caseTime = Number.parseFloat(caseAttrs.time ?? '0');
      if (Number.isFinite(caseTime) && caseTime > SLOW_CASE_SECONDS) {
        slowCases.push({
          name: caseAttrs.name ?? '(unnamed test)',
          timeSec: caseTime,
        });
      }
    }
    slowCases.sort((a, b) => b.timeSec - a.timeSec);

    suites.push({
      path,
      timeSec: Number.isFinite(timeSec) ? timeSec : 0,
      tests: Number.isFinite(tests) ? tests : 0,
      skipped: Number.isFinite(skipped) ? skipped : 0,
      slowCases,
    });
  }

  return suites;
}

/**
 * Discovers JUnit XML files at the exact workspace depths uploaded by ci.yml
 * (avoids traversing pnpm node_modules symlinks).
 */
export function discoverJunitFiles(repoRoot) {
  const found = [];
  const check = (rel) => {
    if (existsSync(join(repoRoot, rel))) found.push(rel);
  };
  const scanChildren = (parentRel) => {
    const abs = join(repoRoot, parentRel);
    if (!existsSync(abs)) return;
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      check(posix.join(parentRel, entry.name, 'junit.xml'));
    }
  };

  scanChildren('packages');
  scanChildren('packages/channels');
  check('packages/cua-driver/typescript/junit.xml');
  scanChildren('integrations');
  return found.sort();
}

export function evaluateDurations(suites, changedFiles) {
  // `null` means the PR file list could not be read, which is not the same
  // statement as an empty list: only the latter proves nothing was touched.
  const changedFilesAvailable = changedFiles !== null;
  const changedSet = new Set(
    Array.from(changedFiles ?? [], (p) => p.replace(/\\/g, '/')),
  );

  // Merge duplicate suite entries for the same path if a test file was retried:
  // keep the longest run's file-level numbers, but union slow-case observations
  // so a slow case seen only in a shorter run still warns.
  const byPath = new Map();
  for (const suite of suites) {
    const existing = byPath.get(suite.path);
    if (!existing) {
      byPath.set(suite.path, {
        ...suite,
        slowCases: suite.slowCases.map((testCase) => ({ ...testCase })),
      });
      continue;
    }
    if (suite.timeSec > existing.timeSec) {
      existing.timeSec = suite.timeSec;
      existing.tests = suite.tests;
      existing.skipped = suite.skipped;
    }
    for (const testCase of suite.slowCases) {
      const seen = existing.slowCases.find((c) => c.name === testCase.name);
      if (!seen) existing.slowCases.push({ ...testCase });
      else if (testCase.timeSec > seen.timeSec) seen.timeSec = testCase.timeSec;
    }
  }
  for (const suite of byPath.values()) {
    suite.slowCases.sort((a, b) => b.timeSec - a.timeSec);
  }
  const unique = Array.from(byPath.values());

  const prSuites = unique
    .filter((s) => changedSet.has(s.path))
    .map((s) => ({
      ...s,
      isSlowFile: s.timeSec > SLOW_FILE_SECONDS,
      hasSlowCases: s.slowCases.length > 0,
    }))
    .sort((a, b) => b.timeSec - a.timeSec);

  const topSlowest = [...unique]
    .sort((a, b) => b.timeSec - a.timeSec)
    .slice(0, TOP_SLOWEST_LIMIT);

  return {
    totalSuites: unique.length,
    changedFilesAvailable,
    prSuites,
    slowPrFiles: prSuites.filter((s) => s.isSlowFile),
    slowPrCaseFiles: prSuites.filter((s) => s.hasSlowCases),
    topSlowest,
  };
}

function fmtSec(seconds) {
  return `${seconds.toFixed(2)}s`;
}

function escapeAnnotation(value) {
  return String(value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function escapeAnnotationProp(value) {
  return escapeAnnotation(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

export function renderAnnotations(report) {
  const lines = [];
  for (const suite of report.prSuites) {
    if (suite.isSlowFile) {
      lines.push(
        `::warning file=${escapeAnnotationProp(suite.path)},line=1,title=Slow test file::` +
          escapeAnnotation(
            `PR-touched test file took ${fmtSec(suite.timeSec)} (${suite.tests} tests; advisory threshold ${SLOW_FILE_SECONDS}s). ` +
              'Consider fake timers, narrower imports, or splitting slow cases.',
          ),
      );
    }
    for (const testCase of suite.slowCases.slice(0, MAX_SLOW_CASES_PER_FILE)) {
      lines.push(
        `::warning file=${escapeAnnotationProp(suite.path)},line=1,title=Slow test case::` +
          escapeAnnotation(
            `Test case "${testCase.name}" took ${fmtSec(testCase.timeSec)} (advisory threshold ${SLOW_CASE_SECONDS}s).`,
          ),
      );
    }
  }
  return lines;
}

export function renderSummary(report, { shard = '' } = {}) {
  if (report.prSuites.length === 0 && report.topSlowest.length === 0) return '';

  const heading = shard
    ? `### Test duration (shard ${shard})`
    : '### Test duration';
  const lines = [heading, ''];

  if (report.prSuites.length > 0) {
    lines.push(
      `| PR-touched test file | Tests | Duration | Slowest case (>${SLOW_CASE_SECONDS}s) | Status |`,
      '| --- | ---: | ---: | --- | --- |',
    );
    for (const suite of report.prSuites) {
      const topCase = suite.slowCases[0]
        ? `${fmtSec(suite.slowCases[0].timeSec)} — ${suite.slowCases[0].name.slice(0, 60)}`
        : '—';
      const status = suite.isSlowFile
        ? `Slow file (>${SLOW_FILE_SECONDS}s)`
        : suite.hasSlowCases
          ? `Slow case (>${SLOW_CASE_SECONDS}s)`
          : 'OK';
      lines.push(
        `| \`${suite.path}\` | ${suite.tests} | ${fmtSec(suite.timeSec)} | ${topCase.replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|')} | ${status} |`,
      );
    }
    lines.push('');
  } else {
    lines.push(
      report.changedFilesAvailable
        ? `No PR-touched test files ran in this shard (${report.totalSuites} suites measured).`
        : `PR file list unavailable — reporting shard-wide timings only (${report.totalSuites} suites measured).`,
      '',
    );
  }

  if (report.topSlowest.length > 0) {
    lines.push(
      '<details>',
      `<summary>Slowest ${report.topSlowest.length} test files in this shard</summary>`,
      '',
      '| File | Tests | Duration |',
      '| --- | ---: | ---: |',
    );
    for (const suite of report.topSlowest) {
      lines.push(
        `| \`${suite.path}\` | ${suite.tests} | ${fmtSec(suite.timeSec)} |`,
      );
    }
    lines.push('', '</details>', '');
  }

  return lines.join('\n');
}

export async function fetchChangedFiles({ fetchJson, repo, prNumber }) {
  if (!prNumber) return { files: [], truncated: false };
  const files = [];
  for (let page = 1; page <= MAX_PR_FILES_PAGES; page++) {
    const batch = await fetchJson(
      `/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) {
      return { files, truncated: false };
    }
    for (const entry of batch) {
      if (entry?.filename && entry.status !== 'removed') {
        files.push(entry.filename);
      }
    }
    if (batch.length < 100) return { files, truncated: false };
  }
  return { files, truncated: true };
}

async function main() {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, SHARD } = process.env;
  const repoRoot = process.cwd();
  const junitFiles = discoverJunitFiles(repoRoot);
  if (junitFiles.length === 0) {
    console.log('Test duration report: no junit.xml files found; skipping.');
    return;
  }

  const suites = [];
  for (const rel of junitFiles) {
    try {
      const xml = readFileSync(join(repoRoot, rel), 'utf8');
      suites.push(...parseJunitXml(xml, rel));
    } catch (error) {
      const reason = String(error.message).split('\n')[0];
      console.log(
        `::warning::test duration: failed to read ${rel} (${reason})`,
      );
    }
  }

  // Stays null until the list is actually read, so an unread list is reported
  // as unavailable rather than as "no PR-touched test files ran".
  let changedFiles = null;
  if (GITHUB_TOKEN && GITHUB_REPOSITORY && PR_NUMBER) {
    try {
      const { files, truncated } = await fetchChangedFiles({
        fetchJson: (path) => curlJson(path, GITHUB_TOKEN),
        repo: GITHUB_REPOSITORY,
        prNumber: PR_NUMBER,
      });
      changedFiles = files;
      if (truncated) {
        console.log(
          `::warning::test duration: PR file list capped at ${MAX_PR_FILES_PAGES * 100} files; PR-touched test detection may be incomplete`,
        );
      }
    } catch (error) {
      const reason = String(error.message).split('\n')[0];
      console.log(
        `::warning::test duration: could not fetch PR file list (${reason}); reporting shard slowest files only`,
      );
    }
  }

  const report = evaluateDurations(suites, changedFiles);
  const summary = renderSummary(report, { shard: SHARD ?? '' });
  if (summary) {
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
  }
  for (const annotation of renderAnnotations(report)) {
    console.log(annotation);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
