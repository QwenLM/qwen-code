/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const doc = parse(readFileSync('.github/workflows/e2e.yml', 'utf8'));
const KNOWN_CONSUMER_LEGS = [
  'e2e-test-linux',
  'e2e-test-macos',
  'e2e-interactive-opentui',
  'isolated-nightly',
];

// Membership by the behaviour the contract protects — pulling the e2e-build
// archive — not by step name: a leg fetching it under off-convention names
// must still carry the retry pair and time-boxing below.
const consumers = Object.entries(doc.jobs).filter(([, job]) =>
  (job.steps ?? []).some(
    (s) =>
      String(s.uses || '').startsWith('actions/download-artifact@') &&
      s.with?.name === 'e2e-build',
  ),
);

describe('e2e build artifact upload retry (e2e.yml build job)', () => {
  // Run 34208365262 died with "Upload progress stalled." after ten minutes
  // and skipped every leg: the upload is the single point that feeds all
  // download-artifact consumers. The workflow's answer is one bounded retry,
  // and its semantics live entirely in step properties nothing else asserts
  // on. A regression here — the retry dropped, its trigger or overwrite
  // removed, the names drifting apart — is silent until the next transient
  // stall reddens a main run again, so pin the contract.
  const buildSteps = doc.jobs.build.steps;
  const uploads = buildSteps.filter((s) =>
    String(s.uses || '').startsWith('actions/upload-artifact@'),
  );
  const downloads = Object.values(doc.jobs).flatMap((job) =>
    (job.steps ?? []).filter((s) =>
      String(s.uses || '').startsWith('actions/download-artifact@'),
    ),
  );

  it('keeps the two-attempt shape with the retry gated on the first outcome', () => {
    // Scope to the archive, not the action: an unrelated second artifact in
    // the build job must not redden the retry contract, and the two attempts
    // are bound by step name, never by position.
    const archiveUploads = uploads.filter((s) => s.with?.name === 'e2e-build');
    expect(
      archiveUploads.map((s) => s.name),
      'the e2e-build archive must be uploaded twice in order: first attempt plus one bounded retry',
    ).toEqual(['Upload build artifact', 'Upload build artifact (retry)']);
    const [first, retry] = archiveUploads;
    // The first attempt's failure must not red the job before the retry runs;
    // the retry carries no continue-on-error, so a double failure still fails
    // the job and a deterministic failure (missing archive) stays red through
    // both attempts.
    expect(first.id).toBe('upload-build');
    expect(first['continue-on-error']).toBe(true);
    expect(retry['continue-on-error']).toBeUndefined();
    // A job-level key computes the build conclusion green whatever either
    // attempt exits, and every leg behind needs: ['build'] then runs against
    // a missing artifact. isolated-nightly's deliberate job-level key is a
    // different job — this pins build only.
    expect(doc.jobs.build['continue-on-error']).toBeUndefined();
    // The whole expression, not a substring: a prepended failure() conjunct
    // is false once the first attempt's continue-on-error absorbs the stall
    // (its conclusion is success; only its outcome is failure), so the retry
    // would never run while a substring pin still reads green.
    expect(retry.if).toBe("${{ steps.upload-build.outcome == 'failure' }}");
    // v4+ 409s a same-name upload only against an artifact finalized in this
    // run attempt — a stall aborts before finalize and reserves nothing, so
    // overwrite guards the finalize-then-fail window: an attempt that
    // finalized e2e-build and only then reported failure.
    expect(retry.with.overwrite).toBe(true);
    // Both attempts publish the same payload under the same name; the
    // missing-archive guard rides on both so a pack regression fails fast in
    // either attempt. overwrite is the one intentional asymmetry, so compare
    // the with: blocks rather than a hand-picked key subset.
    expect(first.with['if-no-files-found']).toBe('error');
    const retryWith = { ...retry.with };
    delete retryWith.overwrite;
    expect(
      retryWith,
      'retry must publish the same payload as the first attempt',
    ).toEqual(first.with);
    expect(retry.uses, 'both attempts must run the same action pin').toBe(
      first.uses,
    );
    // Pin the handoff, not just the agreement: the toEqual above only
    // compares the two upload with: blocks to each other, so a directory
    // drift moving both together would stay green. The two sides spell one
    // directory differently — the shell ${RUNNER_TEMP} in the pack run vs.
    // the ${{ runner.temp }} expression in the upload with: — so pin each
    // literal separately rather than comparing them as one.
    const pack = buildSteps.find((s) => s.name === 'Pack build outputs');
    expect(
      pack,
      "the build job must have a 'Pack build outputs' step",
    ).toBeDefined();
    const archive = first.with.path.split('/').pop();
    expect(
      pack.run,
      'pack step must write the archive the upload publishes',
    ).toContain('"${RUNNER_TEMP}/' + archive + '"');
    expect(
      first.with.path,
      'the upload must publish the exact file the pack step writes',
    ).toBe('${{ runner.temp }}/' + archive);
    expect(buildSteps.indexOf(pack)).toBeLessThan(buildSteps.indexOf(first));
    expect(buildSteps.indexOf(first)).toBeLessThan(buildSteps.indexOf(retry));

    // An absorbed first attempt leaves the job green, so the main-CI failure
    // tracker — gated on conclusion == "failure" — never records the stall
    // the retry recovered from. The announce step keeps it countable as a
    // warning annotation (the same surface that named run 34208365262's
    // "Upload progress stalled.") without reddening the job; after the retry,
    // the implicit success() gate scopes it to the absorbed case — a double
    // failure reddens the job directly.
    const announce = buildSteps.find(
      (s) => s.name === 'Announce absorbed upload failure',
    );
    expect(
      announce,
      "the build job must have an 'Announce absorbed upload failure' step",
    ).toBeDefined();
    expect(
      announce.if,
      'the announce step must be gated on the first attempt outcome, exactly like the retry',
    ).toBe("${{ steps.upload-build.outcome == 'failure' }}");
    expect(
      announce.uses,
      'the announce step must be a plain run step — an action would carry its own failure modes',
    ).toBeUndefined();
    expect(
      announce.run,
      'the announce step must emit a warning annotation the check-run annotations API keeps queryable',
    ).toMatch(/::warning::/);
    expect(
      announce.run,
      'the announce step must not be able to turn the build job red',
    ).not.toMatch(/::error::|exit\s+[1-9]/);
    expect(buildSteps.indexOf(retry)).toBeLessThan(
      buildSteps.indexOf(announce),
    );
    // The archive name above is derived from the upload side, so the consumer
    // side must be pinned against it too: a rename moving the pack step and
    // both upload paths together re-derives `archive` and stays green here
    // while every leg still unpacks the old name. The legs download into
    // runner.temp/e2e-build/ and unpack from there, so assert the run's
    // trailing argument, not the upload's full path.
    const unpacks = Object.values(doc.jobs).flatMap((job) =>
      (job.steps ?? []).filter((s) => s.name === 'Unpack build artifact'),
    );
    expect(unpacks).toHaveLength(consumers.length);
    for (const unpack of unpacks) {
      expect(
        unpack.run.endsWith('/' + archive + '"'),
        'a leg unpacks a different archive than the build job uploads',
      ).toBe(true);
    }
  });

  it('feeds every download leg a name the workflow actually uploads', () => {
    // Compare against every name the workflow uploads: a consumed name no job
    // uploads still fails, while a second, correctly-uploaded artifact does
    // not.
    const consumed = new Set(downloads.map((s) => s.with?.name));
    const uploaded = new Set(
      Object.values(doc.jobs).flatMap((job) =>
        (job.steps ?? [])
          .filter((s) =>
            String(s.uses || '').startsWith('actions/upload-artifact@'),
          )
          .map((s) => s.with?.name),
      ),
    );
    for (const name of consumed) {
      expect(
        uploaded.has(name),
        `a leg downloads '${name}', which no job uploads`,
      ).toBe(true);
    }
    expect(
      consumed.has('e2e-build'),
      'no leg downloads the artifact the build job publishes',
    ).toBe(true);
  });
});

describe('e2e build artifact download retry and time-boxing (consumer legs)', () => {
  // Run 35250857883's macOS shard 2/2 died in 'Download build artifact' with
  // the build job green behind it (#12125): the download crosses the same
  // runner-to-blobstore network as the #11364 upload stall, so every consumer
  // leg carries one bounded retry. #12132 time-boxed both attempts and capped
  // every consuming leg at the job level so a stalling retry cannot hold its
  // runner unbounded.

  it('finds every leg that consumes the build artifact', () => {
    // The pins below are per consumer; an empty match set would green them
    // vacuously, so fail if a known leg drops out, while a new leg
    // downloading e2e-build joins `consumers` on its own and inherits every
    // retry and time-boxing pin below.
    const consumerNames = consumers.map(([jobName]) => jobName);
    for (const leg of KNOWN_CONSUMER_LEGS) {
      expect(consumerNames, leg).toContain(leg);
    }
  });

  it('caps the build job and every artifact-consuming leg at their job ceilings', () => {
    // `build` produces the archive on a 30-minute budget while the legs
    // consume it on 60, and 60 is also the number the shard-retry budget gate
    // in run-e2e-tests.sh takes its 25-minute reserve out of.
    expect(doc.jobs.build['timeout-minutes']).toBe(30);
    for (const [jobName, job] of consumers) {
      expect(job['timeout-minutes'], jobName).toBe(60);
    }
  });

  it('keeps the two-attempt, time-boxed shape per leg, gated on the first outcome', () => {
    for (const [jobName, job] of consumers) {
      const steps = job.steps;
      // Scope to the archive, not the action: an unrelated second artifact
      // download in a leg must not redden the retry contract.
      const archiveDownloads = steps.filter(
        (s) =>
          String(s.uses || '').startsWith('actions/download-artifact@') &&
          s.with?.name === 'e2e-build',
      );
      expect(
        archiveDownloads.map((s) => s.name),
        `${jobName} must download e2e-build twice in order: first attempt plus one bounded retry`,
      ).toEqual(['Download build artifact', 'Download build artifact (retry)']);
      const [first, retry] = archiveDownloads;
      // The first attempt's failure must not red the leg before the retry
      // runs; the retry carries no continue-on-error, so a double failure
      // still fails the leg and a deterministic failure — the artifact
      // missing — stays red through both attempts.
      expect(first.id, jobName).toBe('download-build');
      expect(first['continue-on-error'], jobName).toBe(true);
      // Both attempts are time-boxed at 10 minutes: an absorbed stall on the
      // first attempt must convert into a retryable failure instead of
      // burning the job budget, and a stalling retry must not hold the runner
      // unbounded (#12132). On e2e-test-linux, up to 600s of absorbed stall
      // plus the 60s wait is charged to run-e2e-tests.sh's 2100s shard-retry
      // budget (60-minute job timeout minus 25-minute reserve).
      expect(
        first['timeout-minutes'],
        `${jobName} first download attempt must be time-boxed`,
      ).toBe(10);
      expect(
        retry['timeout-minutes'],
        `${jobName} retry download attempt must be time-boxed`,
      ).toBe(10);
      expect(retry['continue-on-error'], jobName).toBeUndefined();
      // A job-level key computes the leg's conclusion green whatever either
      // attempt exits. isolated-nightly carries one deliberately, so it is
      // exempt — the fork-gated legs must not grow one.
      if (jobName !== 'isolated-nightly') {
        expect(job['continue-on-error'], jobName).toBeUndefined();
      }
      // The whole expression, not a substring: a prepended failure() conjunct
      // is false once the first attempt's continue-on-error absorbs the stall
      // (its conclusion is success; only its outcome is failure), so the retry
      // would never run while a substring pin still reads green.
      expect(retry.if, jobName).toBe(
        "${{ steps.download-build.outcome == 'failure' }}",
      );
      // Both attempts pull the same artifact into the same path — unpack
      // reads the first attempt's path, so a retry downloading elsewhere
      // leaves the leg red on a recovered download. There is no asymmetry
      // like the upload's overwrite here: a download reserves nothing.
      expect(
        retry.with,
        `${jobName} retry must download the same payload to the same path`,
      ).toEqual(first.with);
      expect(
        retry.uses,
        `${jobName} attempts must run the same action pin`,
      ).toBe(first.uses);
      // The retry must not fire back-to-back: the artifact client treats a
      // network-level timeout as fail-fast (NetworkError on ETIMEDOUT — no
      // internal retry), so two immediate attempts sample one degradation
      // window — run 37119220504's macOS shard 1/2 lost both inside a window
      // at least 2.5 minutes long while its sibling shard downloaded the same
      // artifact (#13284). The wait step re-times the retry to a later
      // network state, gated on the same outcome so the absorbed-stall path
      // is the only one that pays it.
      const wait = steps.find((s) => s.name === 'Wait before download retry');
      expect(
        wait,
        `${jobName} must have a 'Wait before download retry' step`,
      ).toBeDefined();
      expect(
        wait.if,
        `${jobName} wait must be gated on the first attempt outcome, exactly like the retry`,
      ).toBe("${{ steps.download-build.outcome == 'failure' }}");
      expect(
        wait.uses,
        `${jobName} wait must be a plain run step — an action would carry its own failure modes`,
      ).toBeUndefined();
      expect(
        wait.run,
        `${jobName} wait must sleep exactly 60s — the spacing is the contract, so changing it is a reviewed test diff`,
      ).toBe('sleep 60');
      expect(steps.indexOf(first), jobName).toBeLessThan(steps.indexOf(wait));
      expect(steps.indexOf(wait), jobName).toBeLessThan(steps.indexOf(retry));
      // Unpack consumes what the download produced, so it must wait for the
      // retry: wedged between the attempts it would run on the first
      // attempt's empty path and fail the leg the retry would have saved.
      const unpack = steps.find((s) => s.name === 'Unpack build artifact');
      expect(
        unpack,
        `${jobName} must have an 'Unpack build artifact' step`,
      ).toBeDefined();
      expect(steps.indexOf(retry), jobName).toBeLessThan(steps.indexOf(unpack));
    }
  });

  it('announces an absorbed first-attempt failure per leg', () => {
    // A recovered download leaves the leg green, so the main-CI failure
    // tracker — gated on conclusion == "failure" — never records the stall
    // the retry absorbed, and the recurrence count goes quiet while the
    // network class keeps striking. Same remedy as the upload side: a warning
    // annotation keeps it countable without reddening the leg; placed after
    // the retry, the implicit success() gate scopes it to the absorbed case —
    // a double failure reddens the leg directly.
    for (const [jobName, job] of consumers) {
      const steps = job.steps;
      const announce = steps.find(
        (s) => s.name === 'Announce absorbed download failure',
      );
      expect(
        announce,
        `${jobName} must have an 'Announce absorbed download failure' step`,
      ).toBeDefined();
      expect(
        announce.if,
        `${jobName} announce must be gated on the first attempt outcome, exactly like the retry`,
      ).toBe("${{ steps.download-build.outcome == 'failure' }}");
      expect(
        announce.uses,
        `${jobName} announce must be a plain run step — an action would carry its own failure modes`,
      ).toBeUndefined();
      expect(
        announce.run,
        `${jobName} announce must emit a warning annotation the check-run annotations API keeps queryable`,
      ).toMatch(/::warning::/);
      expect(
        announce.run,
        `${jobName} announce must not be able to turn the leg red`,
      ).not.toMatch(/::error::|exit\s+[1-9]/);
      const retry = steps.find(
        (s) => s.name === 'Download build artifact (retry)',
      );
      expect(
        retry,
        `${jobName} must have a 'Download build artifact (retry)' step`,
      ).toBeDefined();
      const unpack = steps.find((s) => s.name === 'Unpack build artifact');
      expect(
        unpack,
        `${jobName} must have an 'Unpack build artifact' step`,
      ).toBeDefined();
      expect(steps.indexOf(retry), jobName).toBeLessThan(
        steps.indexOf(announce),
      );
      expect(steps.indexOf(announce), jobName).toBeLessThan(
        steps.indexOf(unpack),
      );
    }
  });
});
