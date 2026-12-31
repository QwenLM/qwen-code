/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/sdk-java.yml', 'utf8');

describe('SDK Java MySQL shard selection', () => {
  it.skipIf(process.platform === 'win32').each([
    { modern: true, suite: 'unit-1', mode: 'unit', unitSharded: true },
    { modern: true, suite: 'unit-2', mode: 'unit', unitSharded: true },
    { modern: true, suite: 'unit-1', mode: 'unit', unitSharded: false },
    { modern: true, suite: 'unit-2', mode: 'skip', unitSharded: false },
    { modern: true, suite: 'integration', mode: 'integration', sharded: true },
    { modern: true, suite: 'persistence', mode: 'integration', sharded: true },
    { modern: true, suite: 'persistence', mode: 'skip' },
    { modern: false, suite: 'persistence', mode: 'skip' },
    { modern: true, suite: 'integration', mode: 'integration' },
    { modern: false, suite: 'integration', mode: 'combined' },
    { modern: false, suite: 'unit-1', mode: 'skip' },
    { modern: false, suite: 'unit-2', mode: 'skip' },
  ])(
    'selects $mode for the $suite leg (new profile: $modern, sharded: $sharded, unitSharded: $unitSharded)',
    ({ modern, suite, mode, sharded, unitSharded }) => {
      const { steps } = parse(workflow).jobs['mysql-integration'];
      const select = steps.find((s) => s.id === 'managed_validation');
      const verify = steps.find((s) => s.run?.includes('-Pmysql-integration'));
      expect(select.env.MANAGED_VALIDATION_SUITE).toBe('${{ matrix.suite }}');
      const dir = mkdtempSync(join(tmpdir(), 'sdk-java-managed-phase-'));
      const base = 'com.alibaba.qwen.code.managedagent';
      const selectedClass =
        suite === 'persistence' ? 'persistence.StoreIT' : 'ServiceIT';
      const selector = sharded ? ` -Dit.test=${base}.${selectedClass}` : '';
      const pom = 'packages/managed-agent-server/verification/pom.xml';
      const home = join(dir, 'home');
      const output = join(dir, 'output');
      try {
        mkdirSync(dirname(join(dir, pom)), { recursive: true });
        mkdirSync(home);
        writeFileSync(
          join(dir, pom),
          modern ? readFileSync(pom, 'utf8') : '<project/>',
        );
        const checker = 'scripts/check-failsafe-reports.js';
        mkdirSync(join(dir, 'scripts'));
        writeFileSync(join(dir, checker), sharded ? readFileSync(checker) : '');
        const unitHelper = '.github/scripts/managed-agent-gate-unit-shards.mjs';
        if (unitSharded) {
          mkdirSync(dirname(join(dir, unitHelper)), { recursive: true });
          writeFileSync(join(dir, unitHelper), readFileSync(unitHelper));
          const src = join(
            dir,
            dirname(pom),
            'src/test/java',
            ...base.split('.'),
          );
          mkdirSync(src, { recursive: true });
          writeFileSync(
            join(src, 'AlphaTest.java'),
            'class AlphaTest { @Test void a() {} }',
          );
          writeFileSync(
            join(src, 'BetaTest.java'),
            'class BetaTest { @Test void b() {} }',
          );
        }
        if (sharded) {
          writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
          const src = join(
            dir,
            dirname(pom),
            'src/test/java',
            ...base.split('.'),
          );
          mkdirSync(join(src, 'persistence'), { recursive: true });
          writeFileSync(join(src, 'ServiceIT.java'), '');
          writeFileSync(join(src, 'persistence/StoreIT.java'), '');
        }
        const options = {
          cwd: dir,
          encoding: 'utf8',
          timeout: 5000,
          env: {
            ...process.env,
            HOME: home,
            GITHUB_OUTPUT: output,
            GITHUB_WORKSPACE: dir,
            MANAGED_VALIDATION_SUITE: suite,
            RUNNER_TEMP: dir,
            MYSQL_PORT_1: '43219',
            MYSQL_PORT_2: '43220',
          },
        };
        const selected = spawnSync('bash', ['-e', '-c', select.run], options);
        expect(selected.error).toBeUndefined();
        expect(selected.status, selected.stderr).toBe(0);
        const selectedMode = readFileSync(output, 'utf8');
        const emitsShard =
          Boolean(sharded) || (Boolean(unitSharded) && mode === 'unit');
        expect(selectedMode).toBe(
          (emitsShard ? `shard=${suite}\n` : '') + `mode=${mode}\n`,
        );
        if (mode === 'skip') return;

        const helper = '.github/scripts/maven-cache-seed.sh';
        mkdirSync(dirname(join(dir, helper)), { recursive: true });
        writeFileSync(join(dir, helper), readFileSync(helper));
        const body = verify.run.replaceAll(/\$\{\{[^}]+\}\}/g, 'fixture');
        const setup = `
        source "$GITHUB_OUTPUT"
        export MYSQL_VALIDATION_MODE="$mode"
        export MYSQL_SHARD="\${shard:-}"
        mvn() {
          printf 'mvn <%s>\n' "$*"
          if [[ "$*" != *' install' ]]; then return "$MVN_SUITE_STATUS"; fi
        }
        flock() { return 1; }
      `;
        for (const status of [0, 23]) {
          const tested = spawnSync('bash', ['-e', '-c', `${setup}\n${body}`], {
            ...options,
            env: { ...options.env, MVN_SUITE_STATUS: String(status) },
          });
          expect(tested.error).toBeUndefined();
          expect(tested.status, tested.stdout + tested.stderr).toBe(status);
          const calls = tested.stdout.match(/^mvn .*$/gm);
          const expectedCalls =
            mode === 'unit' && unitSharded && suite === 'unit-1' && status === 0
              ? 3
              : 2;
          expect(calls).toHaveLength(expectedCalls);
          expect(calls[0]).toContain('-Dmaven.javadoc.skip=true install>');
          const command = calls[1];
          if (mode === 'unit') {
            if (unitSharded) {
              expect(command).toMatch(
                /^mvn <--batch-mode --no-transfer-progress -T 2 -Djacoco\.skip=true -Dqwen\.ci\.deduplicate-broker-tests=true -Dsurefire\.failIfNoSpecifiedTests=false -Dtest=com\.alibaba\.qwen\.code\.managedagent\.\w+Test clean test-compile surefire:test@default-test>$/,
              );
              if (suite === 'unit-1' && status === 0) {
                expect(calls[2]).toBe(
                  'mvn <--batch-mode --no-transfer-progress -T 2 -Djacoco.skip=true -Dqwen.ci.deduplicate-broker-tests=true test-compile surefire:test@broker-native-producer-tests>',
                );
              }
            } else {
              expect(command).toBe(
                'mvn <--batch-mode --no-transfer-progress -T 2 -Djacoco.skip=true -Dqwen.ci.deduplicate-broker-tests=true clean test>',
              );
            }
          } else {
            const flag =
              mode === 'combined'
                ? '-Dqwen.ci.deduplicate-broker-tests=true'
                : '-Dqwen.ci.mysql-integration-only=true';
            expect(command).toContain(
              `-T 2 -Djacoco.skip=true -Pmysql-integration ${flag}${selector} -Dmysql.integration.forks=2 `,
            );
            expect(command.match(/-Dqwen\.ci\./g)).toHaveLength(1);
            expect(command).toMatch(/ clean verify checkstyle:check>$/);
          }
          if (status !== 0)
            expect(tested.stdout).toContain(`failed with status ${status}`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
