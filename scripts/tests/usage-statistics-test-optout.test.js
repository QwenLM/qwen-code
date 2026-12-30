/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (relPath) => readFileSync(resolve(repoRoot, relPath), 'utf8');

const HAND_BUILT_INTEGRATION_TESTS = [
  'integration-tests/cli/mods-acp.test.ts',
  'integration-tests/cli/mods-env-settings-telemetry.test.ts',
  'integration-tests/cli/mods-claude-332.test.ts',
  'integration-tests/cli/mods-load-isolation.test.ts',
  'integration-tests/cli/mods-prompt-submit.test.ts',
  'integration-tests/cli/mods-session-messages.test.ts',
  'integration-tests/cli/qwen-serve-mod-rows.test.ts',
  'integration-tests/cli/qwen-serve-tool-timing.test.ts',
  'integration-tests/interactive/mods-assistant-message.test.ts',
  'integration-tests/interactive/mods-band-claude-332.test.ts',
  'integration-tests/interactive/mods-prompt-submit.test.ts',
  'integration-tests/interactive/mods-tool-middleware.test.ts',
];

describe('usage statistics opt-out in hand-built tests and standalone E2E runners (#23076)', () => {
  it.each(HAND_BUILT_INTEGRATION_TESTS)(
    'disables usage statistics in %s',
    (relPath) => {
      const source = read(relPath);
      expect(source).toContain("QWEN_USAGE_STATISTICS_ENABLED: 'false'");
      expect(source).toContain('privacy: { usageStatisticsEnabled: false }');
    },
  );

  it('defaults QWEN_USAGE_STATISTICS_ENABLED=false in standalone managed-agent and Java SDK E2E scripts', () => {
    const managedAgent = read('scripts/run-managed-agent-server-e2e.ts');
    expect(managedAgent).toContain(
      "process.env['QWEN_USAGE_STATISTICS_ENABLED'] ?? 'false'",
    );
    expect(
      managedAgent.match(/QWEN_USAGE_STATISTICS_ENABLED:/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(4);
    expect(
      managedAgent.match(/privacy: \{ usageStatisticsEnabled: false \}/g)
        ?.length ?? 0,
    ).toBeGreaterThanOrEqual(6);

    const prWatch = read('scripts/run-managed-pr-watch-e2e.mjs');
    expect(prWatch).toMatch(
      /QWEN_USAGE_STATISTICS_ENABLED:\s*process\.env\['QWEN_USAGE_STATISTICS_ENABLED'\]\s*\?\?\s*'false'/,
    );

    const javaDaemon = read('scripts/run-java-daemon-sdk-e2e.ts');
    expect(javaDaemon).toContain('privacy: { usageStatisticsEnabled: false }');
    expect(javaDaemon).toMatch(
      /QWEN_USAGE_STATISTICS_ENABLED:\s*process\.env\['QWEN_USAGE_STATISTICS_ENABLED'\]\s*\?\?\s*'false'/,
    );
  });

  it('sets QWEN_USAGE_STATISTICS_ENABLED=false in sdk-java and release-sdk-java workflows', () => {
    for (const relPath of [
      '.github/workflows/sdk-java.yml',
      '.github/workflows/release-sdk-java.yml',
    ]) {
      const workflow = parse(read(relPath));
      expect(workflow?.env?.QWEN_USAGE_STATISTICS_ENABLED, relPath).toBe(
        'false',
      );
    }
  });
});
