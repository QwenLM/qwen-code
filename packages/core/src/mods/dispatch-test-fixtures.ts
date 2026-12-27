/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach } from 'vitest';
import { ModRuntime } from './runtime.js';
import type { ModLog } from './types.js';

export const signal = () => new AbortController().signal;
export const provider = `let count = 0;
export function register(on) {
  on('session.start', async ($, e, next) => { await $.command.register({name:'hello',description:'Hello'}); return next(e); });
  on('command.run', {command:'hello'}, ($, e) => { $.ui.log('effect:' + ++count); return {text: count + ':' + e.args}; });
}`;

export function setupDispatchTests() {
  const runtimes: ModRuntime[] = [];
  const logs: Array<ModLog & { plugin: string }> = [];
  const group = async (...sources: string[]) => {
    const runtime = await ModRuntime.createGroup(
      sources.map((source, i) => ({
        id: 'id' + i,
        name: 'plugin' + i,
        options: {},
        source: {
          root: '/fixture' + i,
          entry: '/fixture' + i + '/mod.js',
          source,
        },
      })),
      '/workspace',
      (entry, plugin) => logs.push({ ...entry, plugin }),
      signal(),
    );
    runtimes.push(runtime);
    return runtime;
  };
  const effects = () =>
    logs.filter((log) => log.text.startsWith('effect:')).map((log) => log.text);
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
    logs.length = 0;
  });
  return { group, logs, effects };
}
