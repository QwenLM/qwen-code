/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { workflowPreflightError } from './workflow-preflight.js';

describe('saved workflow static preflight', () => {
  it.each([
    ['return ( PRIVATE ;', 'syntax'],
    ["return import('PRIVATE')", 'syntax'],
    ['agent()', 'agent'],
    ['return await agent(42)', 'agent'],
    ['agent([])', 'agent'],
    ['agent({})', 'agent'],
    [
      "export const meta = { name: 'test', description: 'test' };\nawait agent('')",
      'agent',
    ],
    ['await agent(``)', 'agent'],
    ['await agent(42); function helper(agent) { return agent; }', 'agent'],
    ['await agent(42); const helper = () => { var agent = 1; };', 'agent'],
    ['await agent(42); { const agent = 1; }', 'agent'],
    ['await agent(42); try {} catch (agent) {}', 'agent'],
    ['await agent`write code`', 'agent'],
    ['await agent``', 'agent'],
    ['await parallel`x`', 'parallel'],
    ['await pipeline`x${42}`', 'pipeline'],
    ['await parallel({})', 'parallel'],
    ['await parallel(`x`)', 'parallel'],
    ['await parallel([`x`])', 'parallel'],
    ['return parallel([42])', 'parallel'],
    ['await pipeline(null)', 'pipeline'],
    ['await pipeline(`x`)', 'pipeline'],
    ['await pipeline([], `x`)', 'pipeline'],
    ['pipeline([], false)', 'pipeline'],
    ['pipeline([], {})', 'pipeline'],
    ['parallel([,])', 'parallel'],
  ])('classifies %s without returning source', (source, code) => {
    expect(workflowPreflightError(source)).toBe(code);
  });

  it.each([
    'throw new Error("not executed")',
    'return await agent(args)',
    'await agent(` `)',
    'await agent(`${args}`)',
    'agent(...args)',
    'return agent(42); function agent() {}',
    'return agent(42); if (false) { var agent = 1; }',
    'return agent(42); for (var { a: agent } of []) {}',
    'const agent = x => x; return agent(42)',
    'if (args) await agent(42)',
    'return 1; await agent(42)',
    'try { await agent(42) } catch {}',
    'await obj.agent(42)',
    'return /agent\\(42\\)/',
    'return parallel(tag`x`)',
    'return await pipeline`x`',
    'return await pipeline`x${() => 1}`',
    'return await pipeline`x${args}`',
    'return await agent`x`; function agent() {}',
    'await obj.agent`x`',
    'return parallel([() => agent("go"), ...args])',
    'return pipeline([], x => x)',
  ])('does not block %s', (source) => {
    expect(workflowPreflightError(source)).toBeUndefined();
  });
});
