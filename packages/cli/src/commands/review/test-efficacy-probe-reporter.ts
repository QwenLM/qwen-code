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
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function makeRunner(VitestTestRunner, getFn, chai, AssertionError, AsyncLocalStorage) {
  // Snapshots and custom matchers can throw ordinary Errors. Keep the actual
  // objects so catching a mismatch and throwing an unrelated error won't count.
  const attempt = new AsyncLocalStorage();
  function watch(target, key, matcher = false) {
    // A missing snapshot in CI and invalid property matchers throw without
    // an expected value. Neither proves a comparison failed.
    function record(error) {
      if (error && typeof error === 'object' && (matcher || error.expected !== undefined)) {
        attempt.getStore()?.add(error);
      }
      throw error;
    }
    const original = target[key];
    target[key] = function (...args) {
      // A soft matcher serializes its own error and returns normally. Only
      // observe writes made during a watched call inside the current body.
      const body = attempt.getStore();
      const test = body && matcher && chai.util.flag(this, 'soft') && chai.util.flag(this, 'vitest-test');
      const first = test?.result?.errors?.length ?? 0;
      function finish(value) {
        if (test && attempt.getStore() === body && test.result.errors?.length > first) {
          test.meta.qwenBodyAssertion = true;
        }
        return value;
      }
      try {
        const value = original.apply(this, args);
        return value instanceof Promise ? value.then(finish, record) : finish(value);
      } catch (error) {
        record(error);
      }
    };
  }
  const extend = chai.expect.extend;
  chai.expect.extend = function (expect, matchers) {
    const value = extend.call(this, expect, matchers);
    for (const name of Object.keys(matchers)) watch(chai.Assertion.prototype, name, true);
    return value;
  };

  return class extends VitestTestRunner {
    constructor(config) {
      super(config);
      watch(this.snapshotClient, 'assert');
    }
    onBeforeTryTask(test, options) {
      // A retry can fail in setup without ever entering runTask.
      test.meta.qwenBodyAssertion = false;
      test.meta.qwenUnclassifiedBodyError = false;
      return super.onBeforeTryTask(test, options);
    }
    // A thrown error is still the original object here. Vitest serializes it
    // after runTask and appends teardown errors later, even on a retry.
    async runTask(test) {
      const first = test.result.errors?.length ?? 0;
      const mismatches = new WeakSet();
      try {
        await attempt.run(mismatches, getFn(test));
      } catch (error) {
        test.meta.qwenBodyAssertion ||= (Array.isArray(error) ? error : [error]).some(e =>
          mismatches.has(e) || e instanceof chai.AssertionError ||
          e instanceof AssertionError || e?.name === 'TestingLibraryElementError'
        );
        test.meta.qwenUnclassifiedBodyError = !test.meta.qwenBodyAssertion;
        throw error;
      } finally {
        // expect.soft records its error directly instead of throwing.
        if (test.result.errors?.slice(first).some(e => e.name === 'AssertionError')) {
          test.meta.qwenBodyAssertion = true;
        }
      }
    }
    onAfterRunTask(test) {
      // Vitest flips it.fails after teardown. A final failure here means
      // the expected failure did not happen.
      if (test.fails) test.meta.qwenBodyAssertion = test.result.state === 'fail';
      return super.onAfterRunTask(test);
    }
  };
}

export default class {
  onInit(ctx) {
    // All projects run under the same CLI. A child package can depend on a
    // different major with an incompatible runner and a separate task map.
    const require = createRequire(realpathSync(process.argv[1]));
    if (!ctx.version.startsWith('3.') || require('vitest/package.json').version !== ctx.version) {
      console.error('test-efficacy: unsupported Vitest runner version', ctx.version);
      return;
    }
    const vitest = require.resolve('vitest/runners');
    const runner = createRequire(vitest).resolve('@vitest/runner');
    const source = 'import { VitestTestRunner } from ' + JSON.stringify(pathToFileURL(vitest)) + ';\n' +
      'import { getFn } from ' + JSON.stringify(pathToFileURL(runner)) + ';\n' +
      'import { chai } from ' + JSON.stringify(new URL('./index.js', pathToFileURL(vitest))) + ';\n' +
      'import { AssertionError } from "node:assert";\n' +
      'import { AsyncLocalStorage } from "node:async_hooks";\n' +
      'export default (' + makeRunner + ')(VitestTestRunner, getFn, chai, AssertionError, AsyncLocalStorage);';
    const url = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
    for (const {config} of ctx.projects) {
      if (config.runner) {
        console.error('test-efficacy: custom runner retained, body assertions unavailable');
        continue;
      }
      config.runner = url;
    }
  }
}
`);
