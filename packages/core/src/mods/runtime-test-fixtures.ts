/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach } from 'vitest';
import { ModRuntime, type ModPromptQueue } from './runtime.js';
import type { ModLog, ModOptions } from './types.js';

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

export const turnEnd = {
  answer: 'Done.',
  durationMs: 12,
  isAborted: false,
  turnId: 'turn-1',
  reason: 'answer' as const,
  usage: {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 90,
    cache_creation_input_tokens: 0,
    model: 'qwen-max',
  },
};

export const prompt = {
  text: 'Fix it',
  wait: false,
  origin: { kind: 'composer' as const },
};

export function createModRuntimeHelpers(
  runtimes: ModRuntime[],
  logs: ModLog[],
) {
  const create = async (
    source = fixture(),
    abort = signal(),
    options: ModOptions = {},
  ) => {
    const runtime = await ModRuntime.create(
      { root: '/fixture', entry: '/fixture/mod.js', source },
      '/workspace',
      (log) => logs.push(log),
      abort,
      options,
    );
    runtimes.push(runtime);
    return runtime;
  };
  const createTerminal = async (sources = [fixture()]) => {
    const runtime = await ModRuntime.createGroup(
      sources.map((source, index) => ({
        id: `mod-${index}`,
        name: `mod-${index}`,
        source: { root: '/fixture', entry: '/fixture/mod.js', source },
        options: {},
      })),
      '/workspace',
      (log) => logs.push(log),
      signal(),
      undefined,
      'terminal',
    );
    runtimes.push(runtime);
    return runtime;
  };
  const createTurns = async (
    sources: string[],
    abortTurn?: (turnId: string) => void,
    queuePrompt?: ModPromptQueue,
  ) => {
    const runtime = await ModRuntime.createGroup(
      sources.map((source, index) => ({
        id: `mod-${index}`,
        name: `mod-${index}`,
        source: { root: '/fixture', entry: '/fixture/mod.js', source },
        options: {},
      })),
      '/workspace',
      (log) => logs.push(log),
      signal(),
      undefined,
      'terminal',
      '1.2.3',
      undefined,
      abortTurn,
      undefined,
      true,
      queuePrompt,
    );
    runtimes.push(runtime);
    return runtime;
  };
  return { create, createTerminal, createTurns };
}
