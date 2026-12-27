#!/usr/bin/env node
import { readFileSync } from 'node:fs';

// Paths that can affect either Playwright suite inside `web_shell_e2e_smoke`:
// - `packages/web-shell/**` + its workspace dependencies and `packages/serve/`
//   (imported by `client/e2e/utils/generatedUiSandbox.ts` and daemon contracts)
// - `integration-tests/chat-transcript-document.test.ts` + its export/template
//   dependencies (`packages/web-templates/`, `packages/cli/src/ui/utils/export/`)
// - Root workspace/dependency/tsconfig and workflow/classifier files.
const WEB_SHELL_SMOKE_PREFIXES = [
  'packages/web-shell/',
  'packages/web-templates/',
  'packages/acp-bridge/',
  'packages/acp-protocol/',
  'packages/sdk-typescript/',
  'packages/channels/base/',
  'packages/channels/email/',
  'packages/channels/github/',
  'packages/serve/',
  'packages/cli/src/ui/utils/export/',
  'integration-tests/fixtures/chat-transcript-contract/',
  'integration-tests/fixtures/mock-acp-child/',
  'integrations/generated-ui/',
  'integrations/test-failure-explorer/',
];

const WEB_SHELL_SMOKE_EXACT_FILES = new Set([
  'integration-tests/chat-transcript-document.test.ts',
  'integration-tests/document-export-budget.ts',
  'integration-tests/published-renderer-assets.ts',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.pnpmfile.mjs',
  '.github/workflows/ci.yml',
  '.github/scripts/ci/classify-pr-profile.sh',
  '.github/scripts/ci/classify-web-shell-smoke.mjs',
  // Spec-linked runtime dependencies outside the web-shell package: the core
  // modules imported by client components/hooks, the daemon harness and fake
  // server imported by `@smoke` specs, and the scripts the lane itself runs.
  'packages/core/src/utils/input-history.ts',
  'packages/core/src/utils/subscription-quota.ts',
  'packages/core/src/utils/insight-segments.ts',
  'packages/core/src/managed-runtime/managed-permission-rules.ts',
  'packages/core/src/telemetry/hook-lifecycle-contract.ts',
  'packages/core/src/utils/transcript-records.ts',
  'integration-tests/cli/_daemon-harness.ts',
  'integration-tests/helpers/daemon-process.ts',
  'integration-tests/fake-openai-server.ts',
  'integration-tests/vitest.config.ts',
  'integration-tests/globalSetup.ts',
  'scripts/copy_bundle_assets.js',
  '.github/scripts/ci/run-in-isolated-netns.sh',
  '.github/scripts/ecs-runner/check-font-baseline.sh',
]);

function isNonBrowserUnitTest(normalized) {
  if (normalized.startsWith('packages/web-shell/client/e2e/')) return false;
  if (normalized === 'integration-tests/chat-transcript-document.test.ts') {
    return false;
  }
  return (
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(normalized) ||
    /(?:^|\/)(?:__tests__|__snapshots__)\//.test(normalized)
  );
}

function matchesWebShellSmoke(file) {
  const normalized = file.replace(/\\/g, '/');
  if (WEB_SHELL_SMOKE_EXACT_FILES.has(normalized)) return true;
  if (isNonBrowserUnitTest(normalized)) return false;
  if (/^tsconfig(?:\.[^/]+)?\.json$/.test(normalized)) return true;
  return WEB_SHELL_SMOKE_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix),
  );
}

// `gh api pulls/{pr}/files` reports one of these `status` values. `renamed`
// is handled separately (its previous_filename matters); the rest are plain
// changes that safely classify a non-matching filename as a skip.
const WEB_SHELL_SMOKE_PLAIN_STATUSES = new Set([
  'added',
  'removed',
  'modified',
  'copied',
  'changed',
  'unchanged',
]);

function entryTriggersWebShellSmoke(entry) {
  const filename = entry?.filename;
  if (!filename) return true;
  if (matchesWebShellSmoke(filename)) return true;
  if (entry.status === 'renamed') {
    if (!entry.previous_filename) return true;
    return matchesWebShellSmoke(entry.previous_filename);
  }
  // A missing or unrecognized status is not producer output, so fail open
  // instead of letting a malformed entry classify as a skip.
  return !WEB_SHELL_SMOKE_PLAIN_STATUSES.has(entry.status);
}

export function classifyChangedFiles(files) {
  if (files.length === 0) return 'true';
  return files.some(entryTriggersWebShellSmoke) ? 'true' : 'false';
}

function parseChangedFiles(text) {
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        // Invalid JSON (e.g. a truncated line) is malformed input: return a
        // filename-less entry so the classifier fails open rather than
        // silently dropping it (which could let a mixed listing skip).
        return {};
      }
    });
}

function main() {
  const filePath = process.argv[2];
  if (!filePath) {
    console.log('true');
    return;
  }

  try {
    const files = parseChangedFiles(readFileSync(filePath, 'utf8'));
    console.log(classifyChangedFiles(files));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`::warning::Failed to read changed files: ${message}`);
    console.log('true');
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
