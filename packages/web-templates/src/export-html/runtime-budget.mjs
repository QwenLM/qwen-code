/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const SEMVER_PRERELEASE_SUFFIX =
  /^\d+\.\d+\.\d+(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)$/;

// Cap the prerelease allowance so an oversized version tag or unexpected
// duplicate placeholder injections cannot bypass the runtime byte ceiling
// without bound. Nightly suffixes are ~26 bytes (`-nightly.20261219.202fdcdb`).
export const MAX_PRERELEASE_VERSION_BUDGET_ALLOWANCE_BYTES = 64;

export function countSubstringOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let searchFrom = 0;
  while (true) {
    const index = text.indexOf(needle, searchFrom);
    if (index === -1) return count;
    count += 1;
    searchFrom = index + needle.length;
  }
}

export function computePrereleaseVersionSuffixBytes(
  packageVersion,
  placeholderCount,
) {
  if (
    typeof packageVersion !== 'string' ||
    !Number.isInteger(placeholderCount) ||
    placeholderCount <= 0
  ) {
    return 0;
  }
  const match = SEMVER_PRERELEASE_SUFFIX.exec(packageVersion);
  if (!match) return 0;
  const suffixBytes = Buffer.byteLength(match[1], 'utf8');
  return Math.min(
    suffixBytes * placeholderCount,
    MAX_PRERELEASE_VERSION_BUDGET_ALLOWANCE_BYTES,
  );
}

// Quality Checks builds the repo's core `X.Y.Z` version, whereas Publish
// Release rewrites package.json to a prerelease tag (e.g.
// `0.30.6-nightly.20261219.202fdcdb`, +26 bytes). Exclude that bounded suffix
// overhead from the budget comparison so prerelease cuts evaluate against the
// same code/i18n budget as the commit they were cut from while still reporting
// and shipping the exact emitted byte length.
export function evaluateDocumentRuntimeBudget({
  emittedBytes,
  packageVersion,
  placeholderCount,
  warningBytes,
  maxBytes,
}) {
  const prereleaseSuffixBytes = computePrereleaseVersionSuffixBytes(
    packageVersion,
    placeholderCount,
  );
  const budgetBytes = Math.max(0, emittedBytes - prereleaseSuffixBytes);
  return {
    emittedBytes,
    prereleaseSuffixBytes,
    budgetBytes,
    exceedsMax: budgetBytes > maxBytes,
    exceedsWarning: budgetBytes > warningBytes,
  };
}
