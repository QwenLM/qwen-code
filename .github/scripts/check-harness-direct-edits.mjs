#!/usr/bin/env node
/**
 * Block pull requests that edit packages/harness directly.
 *
 * The upstream Harness repository's sync script writes that directory, so a
 * direct edit has to be replayed by hand on every sync. A sync always updates
 * harness-source.json, which is what tells the two apart. A maintainer can let
 * an urgent fix through with the `harness-edit-approved` label.
 *
 * Fails closed: an unreadable or truncated file list never passes silently.
 *
 * Dependency-free (node:* builtins only) so it runs in lint_and_static before
 * dependency installation and in HELPER_TESTS_DEP_FREE.
 */
import { pathToFileURL } from 'node:url';

import { curlJson } from './check-test-growth.mjs';

export const BYPASS_LABEL = 'harness-edit-approved';
export const HARNESS_ROOT = 'packages/harness/';
export const SOURCE_FILE = `${HARNESS_ROOT}harness-source.json`;

const PER_PAGE = 100;
// The PR files API returns no more than this many files.
export const MAX_FILES = 3000;

const HOW_TO_FIX =
  'Make the change in the upstream Harness repository and sync it here. ' +
  `For an urgent fix, ask a maintainer to add the '${BYPASS_LABEL}' label, ` +
  "then re-run 'Lint & Static' (adding the label does not trigger CI).";

/** Why these PR files need the bypass label, or null when they do not. */
export function findProblem(files) {
  const paths = files.flatMap((file) =>
    [file.filename, file.previous_filename].filter(Boolean),
  );
  if (paths.includes(SOURCE_FILE)) return null;
  const edited = paths.filter((path) => path.startsWith(HARNESS_ROOT));
  if (edited.length > 0) {
    return (
      `This PR edits ${HARNESS_ROOT} without updating ${SOURCE_FILE} ` +
      `(${edited.length} path(s), e.g. ${edited[0]}).`
    );
  }
  if (files.length >= MAX_FILES) {
    return (
      `GitHub lists only the first ${MAX_FILES} files of a PR, so this one ` +
      `cannot be checked for direct ${HARNESS_ROOT} edits.`
    );
  }
  return null;
}

/** The annotation to print (null for none) and whether the check passes. */
export async function check({
  fetchJson,
  repo,
  prNumber,
  retryDelayMs = 1000,
}) {
  const fetchWithRetry = async (path) => {
    try {
      return await fetchJson(path);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      return fetchJson(path);
    }
  };
  const pr = `/repos/${repo}/pulls/${prNumber}`;

  const files = [];
  for (let page = 1; files.length < MAX_FILES; page++) {
    const batch = await fetchWithRetry(
      `${pr}/files?per_page=${PER_PAGE}&page=${page}`,
    );
    files.push(...batch);
    if (batch.length < PER_PAGE) break;
  }

  const problem = findProblem(files);
  if (!problem) return { ok: true, annotation: null };

  const { labels } = await fetchWithRetry(pr);
  if (labels.some((label) => label.name === BYPASS_LABEL)) {
    return {
      ok: true,
      annotation: `::warning title=Harness direct edit (bypassed)::${problem} Allowed by label '${BYPASS_LABEL}'.`,
    };
  }
  return {
    ok: false,
    annotation: `::error title=Harness direct edit::${problem} ${HOW_TO_FIX}`,
  };
}

async function main() {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER } = process.env;
  try {
    if (!GITHUB_TOKEN || !GITHUB_REPOSITORY || !PR_NUMBER) {
      throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY or PR_NUMBER missing');
    }
    const { ok, annotation } = await check({
      fetchJson: (path) => curlJson(path, GITHUB_TOKEN),
      repo: GITHUB_REPOSITORY,
      prNumber: PR_NUMBER,
    });
    console.log(annotation ?? `No direct ${HARNESS_ROOT} edits.`);
    if (!ok) process.exitCode = 1;
  } catch (error) {
    // One line: an annotation ends at the first newline.
    const reason = String(error.message).split('\n')[0];
    console.log(
      `::error title=Harness direct edit::The check could not run (${reason}); failing closed. Re-run 'Lint & Static' to try again.`,
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
