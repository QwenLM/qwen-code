#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Classify whether a failed GitHub Actions job died solely from a transient
 * Maven artifact or metadata transfer failure.
 *
 * Consumes the job record from `run-jobs.json` and the raw job log already
 * downloaded by `main-ci-failure-issue.yml` (`actions/jobs/<id>/logs`).
 * Every read and ambiguity fails closed (returns `false` / exits 1) so real
 * compile, test, or configuration failures still file an issue.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// eslint-disable-next-line no-control-regex -- Strip raw ESC and printable ^[ ANSI codes.
const ANSI = /(?:\u001b|\^\[)\[[0-9;?]*[A-Za-z]/g;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;
const FAILED_EXIT =
  /^##\[error\]Process completed with exit code ([1-9]\d*)\.$/;
const DEFERRED_SUITE_ERROR =
  /^##\[error\]Maven suite '[^']+' failed with status ([1-9]\d*)$/;

// Require both a Maven transfer-failure subject and a transient upstream cause
// on the same [ERROR] line so deterministic 400/401/403/404, checksum, or
// compiler/test failures never match.
const MAVEN_TRANSFER_SUBJECT =
  /^\[ERROR\] .*(?:Could not transfer (?:artifact|metadata)\b|Transfer failed for https?:\/\/\S+)/i;

const TRANSIENT_TRANSFER_CAUSE =
  /(?:status(?: code)?[: =]+(?:429|502|503|504)\b|Return code is:\s*(?:429|502|503|504)\b|Transfer failed for https?:\/\/\S+(?:\s*-\s*status code:|\s+)(?:429|502|503|504)\b|(?:connect(?:ion)?|read|socket) timed out\b|connection reset\b|premature end of (?:Content-Length|chunk)[^\n]*message body\b|unexpected end of file from server\b|failed to respond\b|remote host (?:closed connection|terminated the handshake)\b)/i;

const MAVEN_SUMMARY_INFO =
  /^\[INFO\] (?:-+|Total time: .+|Finished at: .+|Final Memory: .+)$/;

const MAVEN_FOOTER =
  /^\[ERROR\](?:\s*|\s*-> \[Help \d+\]| To see the full stack trace of the errors, re-run Maven with the -e switch\.| Re-run Maven using the -X switch to enable full debug logging\.| For more information about the errors and possible solutions, please read the following articles:| \[Help \d+\] https?:\/\/\S+\/(?:PluginResolutionException|DependencyResolutionException|ProjectBuildingException|UnresolvableModelException|PluginContainerException|PluginManagerException|MojoExecutionException)| After correcting the problems, you can resume the build with the command|\s+mvn <args> -rf :\S+)$/;

// Maven 3.9+ splits a dependency or plugin resolution failure into a
// multi-line [ERROR] block: a wrapper header, optional per-artifact item
// labels, then the transfer cause on its own indented line. A wrapper carries
// no verdict of its own, so it is only tolerated while still open — the block
// must reach a transient cause line or the segment is rejected.
const MAVEN_RESOLUTION_WRAPPER =
  /^\[ERROR\] (?:Failed to execute goal on project \S+: Could not (?:resolve|collect) dependencies for project \S+|Plugin \S+ or one of its dependencies could not be resolved:|dependency: \S+(?: \([^)]*\))?|Failed to read artifact descriptor for \S+)$/;

const WRITEBACK_LINE =
  /^(?:##\[warning\]|::warning::|Waiting for the sdk-java host lock as queue ticket |Promoted sdk-java host lock queue ticket |holder of .* at timeout:|\(no holder visible from this host\))|sdk-java-tests\.lock\b/;

function normalizeLine(rawLine) {
  return rawLine
    .replace(/\r$/, '')
    .replace(/^\uFEFF/, '')
    .replace(ANSI, '')
    .replace(TIMESTAMP, '');
}

function isTransientTransferError(line) {
  return (
    MAVEN_TRANSFER_SUBJECT.test(line) && TRANSIENT_TRANSFER_CAUSE.test(line)
  );
}

function isMavenTailLine(line) {
  return (
    MAVEN_SUMMARY_INFO.test(line) ||
    isTransientTransferError(line) ||
    MAVEN_FOOTER.test(line)
  );
}

function isTransientMavenSegment(segment) {
  const exitMatch = (segment.at(-1) ?? '').match(FAILED_EXIT);
  if (!exitMatch) return false;
  const exitCode = exitMatch[1];

  const failureIdx = segment.lastIndexOf('[INFO] BUILD FAILURE');
  if (failureIdx < 0) return false;

  const scanIdx = segment.lastIndexOf(
    '[INFO] Scanning for projects...',
    failureIdx,
  );
  if (scanIdx < 0) return false;

  // Reject if a Maven invocation succeeded at or after this scan point
  // (for example, a recovered build followed by a non-Maven shell failure).
  if (segment.indexOf('[INFO] BUILD SUCCESS', scanIdx) !== -1) {
    return false;
  }

  for (let i = scanIdx + 1; i < failureIdx; i += 1) {
    const line = segment[i];
    if (
      line.startsWith('##[error]') ||
      (line.startsWith('[ERROR]') &&
        !isTransientTransferError(line) &&
        !MAVEN_FOOTER.test(line))
    ) {
      return false;
    }
  }

  const tail = segment.slice(failureIdx + 1, -1);
  let mavenTailEnd = tail.length;
  let hasDeferredSuiteError = false;
  const suiteMatch = (tail.at(-1) ?? '').match(DEFERRED_SUITE_ERROR);
  if (suiteMatch) {
    if (suiteMatch[1] !== exitCode) return false;
    hasDeferredSuiteError = true;
    mavenTailEnd = tail.length - 1;
  }

  let sawTransferError = false;
  let openWrapper = false;
  let cursor = 0;
  while (cursor < mavenTailEnd) {
    const line = tail[cursor];
    if (isTransientTransferError(line)) {
      sawTransferError = true;
      openWrapper = false;
    } else if (MAVEN_RESOLUTION_WRAPPER.test(line)) {
      openWrapper = true;
    } else if (openWrapper || !isMavenTailLine(line)) {
      break;
    }
    cursor += 1;
  }
  if (!sawTransferError || openWrapper) return false;

  if (cursor < mavenTailEnd) {
    if (!hasDeferredSuiteError) return false;
    for (let i = cursor; i < mavenTailEnd; i += 1) {
      const line = tail[i];
      if (
        line.startsWith('##[error]') ||
        line.startsWith('[ERROR]') ||
        line.startsWith('[INFO]') ||
        !WRITEBACK_LINE.test(line)
      ) {
        return false;
      }
    }
  }

  return true;
}

export function isMavenTransferFailure(job, logText) {
  if (
    !job ||
    !Array.isArray(job.steps) ||
    typeof logText !== 'string' ||
    !logText
  ) {
    return false;
  }
  if (
    job.steps.some(
      (step) =>
        step?.conclusion === 'cancelled' || step?.conclusion === 'timed_out',
    )
  ) {
    return false;
  }

  const failedSteps = job.steps.filter(
    (step) => step?.conclusion === 'failure',
  );
  if (failedSteps.length === 0) return false;

  const lines = [];
  for (const rawLine of logText.split('\n')) {
    const line = normalizeLine(rawLine);
    if (line.trim()) lines.push(line);
  }

  const exitIndices = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (FAILED_EXIT.test(lines[i])) {
      exitIndices.push(i);
    }
  }
  if (exitIndices.length !== failedSteps.length) return false;

  let start = 0;
  for (const exitIndex of exitIndices) {
    if (!isTransientMavenSegment(lines.slice(start, exitIndex + 1))) {
      return false;
    }
    start = exitIndex + 1;
  }
  return true;
}

function main(argv) {
  if (argv.length !== 3) return 1;
  const [jobsPath, jobId, logPath] = argv;
  try {
    const jobsDoc = JSON.parse(readFileSync(jobsPath, 'utf8'));
    const job = jobsDoc?.jobs?.find(
      (entry) => String(entry?.id) === String(jobId),
    );
    const logText = readFileSync(logPath, 'utf8');
    return isMavenTransferFailure(job, logText) ? 0 : 1;
  } catch {
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exitCode = main(process.argv.slice(2));
}
