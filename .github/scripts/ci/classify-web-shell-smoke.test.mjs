import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { classifyChangedFiles } from './classify-web-shell-smoke.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'classify-web-shell-smoke.mjs');

describe('classify-web-shell-smoke', () => {
  it('triggers on web-shell, workspace dependencies, serve, transcript export, and root/CI files', () => {
    const triggers = [
      'packages/web-shell/client/App.tsx',
      'packages/web-templates/src/index.ts',
      'packages/acp-bridge/src/index.ts',
      'packages/acp-protocol/src/child/methods.ts',
      'packages/sdk-typescript/src/client.ts',
      'packages/channels/github/src/index.ts',
      'packages/serve/src/support/runtime/workspace-remember-errors.ts',
      'packages/serve/src/mcp-app-sandbox.ts',
      'packages/cli/src/ui/utils/export/formatters/html.ts',
      'integration-tests/chat-transcript-document.test.ts',
      'integration-tests/document-export-budget.ts',
      'integration-tests/published-renderer-assets.ts',
      'integration-tests/fixtures/chat-transcript-contract/v1/sample.json',
      'integration-tests/fixtures/mock-acp-child/agent.mjs',
      'integrations/generated-ui/src/contracts.ts',
      'integrations/test-failure-explorer/src/app/fixtures/LayoutHarness.tsx',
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
      'package.json',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      '.pnpmfile.mjs',
      'tsconfig.json',
      'tsconfig.base.json',
      '.github/workflows/ci.yml',
      '.github/scripts/ci/classify-pr-profile.sh',
      '.github/scripts/ci/classify-web-shell-smoke.mjs',
    ];
    for (const file of triggers) {
      assert.equal(
        classifyChangedFiles([{ filename: file, status: 'modified' }]),
        'true',
        file,
      );
    }
  });

  it('skips for unrelated packages, CLI TUI/core changes, scripts, and docs', () => {
    const skips = [
      'packages/core/src/core/client.ts',
      'packages/cli/src/ui/components/InputPrompt.tsx',
      'packages/cli/src/commands/review.ts',
      'packages/vscode-ide-companion/src/extension.ts',
      'packages/chrome-extension/src/background/service-worker.ts',
      'packages/qwen-live/src/orchestrator/live-session.ts',
      'packages/channels/feishu/src/adapter.ts',
      'packages/channels/gitlab/src/adapter.ts',
      'packages/web-shell/client/App.test.tsx',
      'packages/serve/src/routes/sessions.test.ts',
      'packages/acp-bridge/src/index.test.ts',
      'scripts/lint.js',
      '.github/scripts/check-disk-floor.sh',
      'docs/users/features/headless.md',
    ];
    assert.equal(
      classifyChangedFiles(
        skips.map((file) => ({ filename: file, status: 'modified' })),
      ),
      'false',
    );
  });

  it('triggers when any file in a mixed PR matches', () => {
    assert.equal(
      classifyChangedFiles([
        { filename: 'packages/core/src/core/client.ts', status: 'modified' },
        { filename: 'packages/web-shell/client/App.tsx', status: 'modified' },
      ]),
      'true',
    );
  });

  it('checks previous_filename on renames and fails open on empty or malformed entries', () => {
    assert.equal(classifyChangedFiles([]), 'true');
    assert.equal(classifyChangedFiles([{}]), 'true');
    assert.equal(
      classifyChangedFiles([
        {
          filename: 'packages/core/src/moved.ts',
          status: 'renamed',
          previous_filename: 'packages/web-shell/client/old.ts',
        },
      ]),
      'true',
    );
    assert.equal(
      classifyChangedFiles([
        {
          filename: 'packages/core/src/moved.ts',
          status: 'renamed',
        },
      ]),
      'true',
    );
    assert.equal(
      classifyChangedFiles([
        {
          filename: 'packages/core/src/new.ts',
          status: 'renamed',
          previous_filename: 'packages/core/src/old.ts',
        },
      ]),
      'false',
    );
  });

  it('fails open on a non-matching filename with a missing or unrecognized status', () => {
    assert.equal(
      classifyChangedFiles([{ filename: 'packages/core/src/new.ts' }]),
      'true',
    );
    assert.equal(
      classifyChangedFiles([
        { filename: 'packages/core/src/new.ts', status: 'unrecognized' },
      ]),
      'true',
    );
    assert.equal(
      classifyChangedFiles([
        { filename: 'packages/core/src/new.ts', status: '' },
      ]),
      'true',
    );
  });

  it('runs as a CLI against a JSONL changed-files listing and fails open without input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'classify-web-shell-smoke-'));
    try {
      const listPath = join(dir, 'files.jsonl');
      writeFileSync(
        listPath,
        `${JSON.stringify({ filename: 'packages/core/src/a.ts', status: 'modified' })}\n`,
      );
      assert.equal(
        execFileSync(process.execPath, [SCRIPT, listPath], {
          encoding: 'utf8',
        }).trim(),
        'false',
      );
      assert.equal(
        execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).trim(),
        'true',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails open when a changed-files line is not valid JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'classify-web-shell-smoke-'));
    try {
      const listPath = join(dir, 'files.jsonl');
      writeFileSync(
        listPath,
        '{"filename":"packages/core/src/x.ts","status":"mod\n',
      );
      assert.equal(
        execFileSync(process.execPath, [SCRIPT, listPath], {
          encoding: 'utf8',
        }).trim(),
        'true',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails open when a valid entry is mixed with a malformed null entry', () => {
    assert.equal(
      classifyChangedFiles([
        { filename: 'packages/core/src/a.ts', status: 'modified' },
        null,
      ]),
      'true',
    );
  });

  it('fails open when a changed-files line parses to a non-object value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'classify-web-shell-smoke-'));
    try {
      const listPath = join(dir, 'files.jsonl');
      writeFileSync(
        listPath,
        `${JSON.stringify({ filename: 'packages/core/src/a.ts', status: 'modified' })}\nnull\n`,
      );
      assert.equal(
        execFileSync(process.execPath, [SCRIPT, listPath], {
          encoding: 'utf8',
        }).trim(),
        'true',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails open when a changed-files line parses to a JSON string', () => {
    const dir = mkdtempSync(join(tmpdir(), 'classify-web-shell-smoke-'));
    try {
      const listPath = join(dir, 'files.jsonl');
      writeFileSync(
        listPath,
        `${JSON.stringify({ filename: 'packages/core/src/a.ts', status: 'modified' })}\n${JSON.stringify('docs/a.md')}\n`,
      );
      assert.equal(
        execFileSync(process.execPath, [SCRIPT, listPath], {
          encoding: 'utf8',
        }).trim(),
        'true',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('classifies object-form entries, the real producer shape', () => {
    assert.equal(
      classifyChangedFiles([
        { filename: 'packages/web-shell/client/App.tsx', status: 'modified' },
      ]),
      'true',
    );
    assert.equal(
      classifyChangedFiles([
        { filename: 'packages/core/src/core/client.ts', status: 'modified' },
      ]),
      'false',
    );
  });

  it('fails open when the changed-files listing cannot be read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'classify-web-shell-smoke-'));
    try {
      assert.equal(
        execFileSync(process.execPath, [SCRIPT, join(dir, 'missing.jsonl')], {
          encoding: 'utf8',
        }).trim(),
        'true',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
