/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { basename, dirname, relative, resolve } from 'node:path';
import { BaseSequencer, parseCLI, type TestSpecification } from 'vitest/node';
import timings from './linux-unit-weights.json' with { type: 'json' };

const weights: Record<string, number> = timings;

function packagesBase(root: string): string {
  let dir = dirname(root);
  while (dir !== dirname(dir)) {
    if (basename(dir) === 'packages') return dir;
    dir = dirname(dir);
  }
  return dirname(root);
}

const contracts = {
  serve: {
    file: 'src/hosted-harness-session.resident-scope.test.ts',
    names: [
      'header session before passive load at epoch 1',
      'initial tenant before passive load at epoch 1',
      'initial workspace before passive load at epoch 1',
      'header session before passive load at epoch 2',
      'initial workspace before passive load at epoch 2',
    ].map((row) => `Hosted Harness resident scope > checks ${row}`),
  },
  core: {
    file: 'src/managed-runtime/http-managed-session-store.settlement-recovery.test.ts',
    names: ['matching', 'tenantId', 'workspaceId', 'sessionId'].map(
      (field) =>
        `HTTP Managed Session store settlement recovery regressions (#14674) > cold load ownership > checks the cold genesis key before replay: ${field}`,
    ),
  },
};

class LinuxUnitSequencer extends BaseSequencer {
  private get contract() {
    const workspace = basename(this.ctx.config.root);
    if (
      process.env['GITHUB_JOB'] === 'test' &&
      (workspace === 'serve' || workspace === 'core')
    ) {
      return contracts[workspace];
    }
    return undefined;
  }

  // Vitest sorts after sharding, including when the lane preselected files.
  override async sort(files: TestSpecification[]) {
    const contract = this.contract;
    if (contract) {
      const path = resolve(this.ctx.config.root, contract.file);
      const spec = files.find((file) => file.moduleId === path);
      if (spec) {
        this.ctx.onClose(() => {
          const report = spec.testModule;
          const tests = report ? [...report.children.allTests()] : [];
          const missing = contract.names.filter((name) => {
            const matches = tests.filter((test) => test.fullName === name);
            return (
              matches.length !== 1 || matches[0].result().state !== 'passed'
            );
          });
          if (
            report?.moduleId !== path ||
            report.state() !== 'passed' ||
            missing.length
          ) {
            console.error(
              `Unconfirmed tenant contract: ${contract.file}`,
              missing,
            );
            process.exitCode = 1;
          } else {
            console.log(
              `Tenant contract: ${contract.file} (${contract.names.length} passed)`,
            );
          }
        });
      }
    }
    return super.sort(files);
  }

  override async shard(files: TestSpecification[]) {
    const { root, shard } = this.ctx.config;
    const contract = this.contract;
    if (
      contract &&
      !files.some((file) => file.moduleId === resolve(root, contract.file)) &&
      !parseCLI(['vitest', ...process.argv.slice(2)]).filter.length
    ) {
      throw new Error(`Missing tenant contract: ${contract.file}`);
    }
    if (!shard || shard.count < 2) return super.shard(files);

    // Every runner must compute the same plan, even with different checkout
    // paths, file discovery order and local Vitest caches.
    const base = packagesBase(root);
    const ranked = files.map((file) => {
      const key = relative(base, file.moduleId).replaceAll('\\', '/');
      return { file, key, seconds: weights[key] ?? 0 };
    });
    ranked.sort(
      (a, b) =>
        b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );

    // JUnit excludes file collection. Keep file counts even across all shards
    // by splitting each chunk of `count` files, giving heavier files to lighter
    // shards in deterministic index order.
    const count = shard.count;
    const totals = Array<number>(count).fill(0);
    const indices = Array.from({ length: count }, (_, idx) => idx);
    const selected: TestSpecification[] = [];
    for (let i = 0; i < ranked.length; i += count) {
      const order = [...indices].sort((a, b) => totals[a] - totals[b] || a - b);
      for (let k = 0; k < count; k += 1) {
        const entry = ranked[i + k];
        if (!entry) break;
        const bucket = order[k];
        totals[bucket] += entry.seconds;
        if (shard.index === bucket + 1) selected.push(entry.file);
      }
    }
    return selected;
  }
}

export const linuxUnitSequence = process.env['UNIT_TEST_SHARD']
  ? { sequencer: LinuxUnitSequencer }
  : {};
