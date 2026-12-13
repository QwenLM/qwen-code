/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach } from 'vitest';
import type { ModRuntime } from './runtime.js';
import type { ModLog } from './types.js';

export const signal = () => new AbortController().signal;
export const fixture = (
  handler = "return { text: String(++count) + ':' + e.args };",
) => `
  let count = 0;
  export async function register(on) {
    await Promise.resolve();
    on('session.start', async ($, e, next) => {
      const registration = await $.command.register({name:'hello',description:'Hello'});
      $.ui.log('start:' + registration.command + ':' + e.surface + ':' + e.isInteractive);
      return next(e);
    });
    on('command.run', {command:'hello'}, async ($, e, next) => { ${handler} });
    on('session.end', ($, e, next) => {
      $.ui.log('end:' + e.reason + ':' + e.sessionId + ':' + e.resume.id);
      return next(e);
    });
  }
`;

export function setupRuntimeTests() {
  const runtimes: ModRuntime[] = [];
  const logs: ModLog[] = [];
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
    logs.length = 0;
  });
  return { runtimes, logs };
}
