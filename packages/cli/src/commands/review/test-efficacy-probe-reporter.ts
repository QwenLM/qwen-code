/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Vitest's JSON includes test metadata but flattens errors to strings. Supply
// the same small reporter to the direct, container and guest runners without
// writing an executable into the reviewed tree or depending on a host path.
export const PROBE_REPORTER =
  '--reporter=data:text/javascript,' +
  encodeURIComponent(String.raw`
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function makeRunner(VitestTestRunner, getFn) {
  // Vitest 3 calls runTask after beforeEach and onTaskFinished before any
  // teardown. Only inspect errors appended in that window, even on retries.
  return class extends VitestTestRunner {
    starts = new WeakMap();
    runTask(test) {
      this.starts.set(test, test.result.errors?.length ?? 0);
      return getFn(test)();
    }
    onTaskFinished(test) {
      const first = this.starts.get(test);
      this.starts.delete(test);
      test.meta.qwenBodyAssertion = first !== undefined &&
        (test.result.errors?.slice(first).some(isAssertion) ?? false);
    }
  };
  // Vitest can serialize a custom matcher's constructor while preserving
  // only "Error" as its name. A plain Error with the same message is not it.
  function isAssertion(error) {
    if (!error || typeof error !== 'object') return false;
    return error.name === 'AssertionError' ||
      error.name === 'TestingLibraryElementError' ||
      error.constructor?.name === 'JestExtendError' ||
      error.constructor === 'Function<JestExtendError>' ||
      (error.name === 'Error' && 'expected' in error && 'actual' in error &&
        /^Snapshot \x60.+\x60 mismatched$/.test(error.message));
  }
}

export default class {
  onInit(ctx) {
    for (const {config} of ctx.projects) {
      // Preserve custom runners. Without positive evidence we stay inconclusive.
      if (config.runner) continue;
      // Resolve both modules inside the probe, including in an offline guest.
      const require = createRequire(join(config.root, 'package.json'));
      const vitest = require.resolve('vitest/runners');
      const runner = createRequire(vitest).resolve('@vitest/runner');
      const source = 'import { VitestTestRunner } from ' + JSON.stringify(pathToFileURL(vitest)) + ';\n' +
        'import { getFn } from ' + JSON.stringify(pathToFileURL(runner)) + ';\n' +
        'export default (' + makeRunner + ')(VitestTestRunner, getFn);';
      config.runner = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
    }
  }
}
`);
