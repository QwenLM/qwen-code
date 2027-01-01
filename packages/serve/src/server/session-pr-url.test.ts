/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  pullRequestKey,
  pullRequestRepoSelector,
  samePullRequest,
} from './session-pr-url.js';

describe('pullRequestRepoSelector', () => {
  it('keeps a non-default port the identity key drops', () => {
    const url = 'https://ghe.corp.example:8443/o/r/pull/42';
    expect(pullRequestRepoSelector(url)).toBe('ghe.corp.example:8443/o/r');
    // Identity is unchanged: the port must not split one repository in two.
    expect(pullRequestKey(url)?.repo).toBe('ghe.corp.example/o/r');
    expect(samePullRequest(url, 'https://ghe.corp.example/o/r/pull/42')).toBe(
      true,
    );
  });

  it('normalises host case, www. and the default port', () => {
    expect(
      pullRequestRepoSelector('https://WWW.GitHub.com:443/o/r/pull/42'),
    ).toBe('github.com/o/r');
    expect(pullRequestRepoSelector('http://github.com/o/r/pull/42/files')).toBe(
      'github.com/o/r',
    );
    expect(pullRequestRepoSelector('https://github.com/O/R/pull/42.diff')).toBe(
      'github.com/o/r',
    );
  });

  it('normalises uppercase PULL paths and diff suffix variants', () => {
    for (const url of [
      'https://github.com/O/R/PULL/42',
      'https://github.com/o/r/pull/42.DIFF',
      'https://github.com/o/r/pull/42.PATCH',
    ]) {
      expect(pullRequestKey(url)).toEqual({
        repo: 'github.com/o/r',
        number: 42,
      });
    }
  });

  it('declines a url that names no pull request', () => {
    // Host trust is a separate gate (isAllowedPrSelectorHost); this spelling
    // only answers "does the url name a PR, and where".
    for (const url of [
      'https://github.com/o/r/issues/42',
      'https://github.com/o/r/pull/',
      'not a url',
      '',
    ]) {
      expect(pullRequestRepoSelector(url)).toBeUndefined();
    }
    expect(pullRequestRepoSelector('https://gitea.internal/o/r/pull/7')).toBe(
      'gitea.internal/o/r',
    );
  });
});
