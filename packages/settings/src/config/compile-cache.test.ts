/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  publishEntryCompileCache,
  publishPendingCompileCache,
} from './compile-cache.js';

const PENDING = 'QWEN_CODE_PENDING_COMPILE_CACHE';
const ENABLED = 1;
const FAILED = 3;

describe('publishEntryCompileCache', () => {
  it('publishes the directory this call enabled', () => {
    const env: NodeJS.ProcessEnv = {};
    publishEntryCompileCache(
      { status: ENABLED, directory: '/tmp/cache' },
      ENABLED,
      env,
    );
    expect(env[PENDING]).toBe('/tmp/cache');
  });

  it('never overrides an explicit NODE_COMPILE_CACHE', () => {
    const env: NodeJS.ProcessEnv = { NODE_COMPILE_CACHE: '/tmp/explicit' };
    publishEntryCompileCache(
      { status: ENABLED, directory: '/tmp/cache' },
      ENABLED,
      env,
    );
    expect(env[PENDING]).toBeUndefined();
    expect(env['NODE_COMPILE_CACHE']).toBe('/tmp/explicit');
  });

  it('does not publish a cache Node refused to enable', () => {
    const env: NodeJS.ProcessEnv = {};
    publishEntryCompileCache(
      { status: FAILED, directory: '/tmp/cache' },
      ENABLED,
      env,
    );
    expect(env[PENDING]).toBeUndefined();
  });

  it('does not publish when the runtime cannot report an enabled status', () => {
    const env: NodeJS.ProcessEnv = {};
    publishEntryCompileCache({ directory: '/tmp/cache' }, undefined, env);
    expect(env[PENDING]).toBeUndefined();
  });

  it('does not publish without a directory or without a probe result', () => {
    const noDirectory: NodeJS.ProcessEnv = {};
    publishEntryCompileCache({ status: ENABLED }, ENABLED, noDirectory);
    expect(noDirectory[PENDING]).toBeUndefined();

    const noResult: NodeJS.ProcessEnv = {};
    publishEntryCompileCache(undefined, ENABLED, noResult);
    expect(noResult[PENDING]).toBeUndefined();
  });

  it('treats status 0 as a real enabled sentinel rather than a falsy value', () => {
    const env: NodeJS.ProcessEnv = {};
    publishEntryCompileCache({ status: 0, directory: '/tmp/cache' }, 0, env);
    expect(env[PENDING]).toBe('/tmp/cache');
  });

  it('hands the published directory to children and clears the pending key', () => {
    const env: NodeJS.ProcessEnv = {};
    publishEntryCompileCache(
      { status: ENABLED, directory: '/tmp/cache' },
      ENABLED,
      env,
    );
    publishPendingCompileCache(env);
    expect(env['NODE_COMPILE_CACHE']).toBe('/tmp/cache');
    expect(env[PENDING]).toBeUndefined();
  });

  it('does not hand a disabled cache to children', () => {
    const env: NodeJS.ProcessEnv = { NODE_DISABLE_COMPILE_CACHE: '1' };
    publishEntryCompileCache(
      { status: ENABLED, directory: '/tmp/cache' },
      ENABLED,
      env,
    );
    publishPendingCompileCache(env);
    expect(env['NODE_COMPILE_CACHE']).toBeUndefined();
    expect(env[PENDING]).toBeUndefined();
  });
});
