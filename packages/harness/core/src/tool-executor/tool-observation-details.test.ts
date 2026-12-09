/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildToolObservationDetails } from './tool-observation-details.js';
import { getPlatform } from '../utils/platform.js';

vi.mock('../utils/platform.js', () => ({ getPlatform: vi.fn(() => 'linux') }));

const mockPlatform = getPlatform as unknown as ReturnType<typeof vi.fn>;

function parse(value: string | undefined): Record<string, unknown> {
  expect(value).toBeDefined();
  return JSON.parse(value!);
}

describe('buildToolObservationDetails', () => {
  it.each([
    [{ replace_all: true }, true],
    [{ replace_all: false }, false],
    [{ allow_multiple: true }, false],
    [{}, false],
  ])('reports Edit multi-match opt-in for %j', (args, enabled) => {
    const details = parse(buildToolObservationDetails({
      toolName: 'Edit',
      args: { ...args, old_string: 'secret' },
    }));
    expect(details['namespaces']).toEqual({ edit: { allow_multiple: enabled } });
  });
  beforeEach(() => {
    mockPlatform.mockReturnValue('linux');
  });

  it('reports Read range and partial outcome as bounded categories only', () => {
    const privatePath = '/private/customer/repository/secret.ts';
    const details = parse(buildToolObservationDetails({
      toolName: 'Read',
      args: { file_path: privatePath, offset: 120, limit: 80 },
      result: {
        type: 'text',
        file: {
          filePath: privatePath,
          content: 'private contents',
          numLines: 80,
          startLine: 120,
          totalLines: 600,
        },
      },
    }));

    expect(details).toEqual({
      schema_version: 1,
      namespaces: {
        read_range: {
          mode: 'offset_limit',
          offset_bucket: '101_500',
          limit_bucket: '51_100',
          outcome: 'partial_success',
          trigger: 'explicit_range',
          returned_lines_bucket: '51_100',
        },
      },
    });
    expect(JSON.stringify(details)).not.toContain(privatePath);
  });

  it('classifies Read token and size failures without retaining error text', () => {
    const tokenMessage = 'File /secret/a.ts (30000 tokens) exceeds maximum allowed tokens';
    const sizeMessage = 'File /secret/b.ts exceeds maximum allowed size';

    const token = parse(buildToolObservationDetails({
      toolName: 'Read',
      args: { file_path: '/secret/a.ts' },
      errorType: 'file_too_large',
      errorMessage: tokenMessage,
    }));
    const size = parse(buildToolObservationDetails({
      toolName: 'Read',
      args: { file_path: '/secret/b.ts', offset: 1, limit: 100 },
      errorType: 'file_too_large',
      errorMessage: sizeMessage,
    }));

    expect(token).toMatchObject({
      namespaces: { read_range: { limit_kind: 'token', outcome: 'direct_too_large' } },
    });
    expect(size).toMatchObject({
      namespaces: { read_range: { limit_kind: 'size', outcome: 'partial_too_large' } },
    });
    expect(JSON.stringify({ token, size })).not.toContain('/secret/');
    expect(JSON.stringify({ token, size })).not.toContain('exceeds maximum');
  });

  it('does not infer a Read outcome when the result has no line evidence', () => {
    expect(parse(buildToolObservationDetails({
      toolName: 'Read',
      args: { file_path: '/private/customer/repository/secret.ts' },
    }))).toEqual({
      schema_version: 1,
      namespaces: {
        read_range: { mode: 'unbounded' },
      },
    });
  });

  it('reports Grep and Glob result volume without patterns or matched paths', () => {
    const grep = parse(buildToolObservationDetails({
      toolName: 'Grep',
      args: { pattern: 'private-api-key', path: '/private/repo', head_limit: 250 },
      result: { numMatches: 731, numFiles: 44, appliedLimit: 250 },
    }));
    const glob = parse(buildToolObservationDetails({
      toolName: 'Glob',
      args: { pattern: '**/secret-*' },
      result: { numFiles: 100, totalMatches: 356, truncated: true, countIsComplete: true },
    }));

    expect(grep).toEqual({
      schema_version: 1,
      namespaces: {
        result_limit: {
          count_bucket: '501_1000',
          limit_bucket: '201_500',
          limit_source: 'explicit',
        },
      },
    });
    expect(glob).toMatchObject({
      schema_version: 1,
      namespaces: {
        result_limit: {
          count_bucket: '201_500',
          limit_bucket: '51_100',
          limit_source: 'default',
          truncated: true,
          count_complete: true,
        },
      },
    });
    expect(JSON.stringify({ grep, glob })).not.toContain('private');
    expect(JSON.stringify({ grep, glob })).not.toContain('secret');
  });

  it('does not infer search completeness when result metadata is absent', () => {
    expect(parse(buildToolObservationDetails({
      toolName: 'Grep',
      args: { pattern: 'private-api-key', path: '/private/repo' },
    }))).toEqual({
      schema_version: 1,
      namespaces: {
        result_limit: {
          limit_bucket: '201_500',
          limit_source: 'default',
        },
      },
    });
  });

  it('uses Grep content line counts and reports pagination truncation', () => {
    expect(parse(buildToolObservationDetails({
      toolName: 'Grep',
      args: { pattern: 'private-api-key', path: '/private/repo' },
      result: {
        mode: 'content',
        numFiles: 0,
        filenames: [],
        numLines: 250,
        totalLines: 731,
        appliedLimit: 250,
      },
    }))).toMatchObject({
      schema_version: 1,
      namespaces: {
        result_limit: {
          count_bucket: '201_500',
          limit_bucket: '201_500',
          limit_source: 'default',
          truncated: true,
        },
      },
    });
  });

  it('reports Web input length and kept result count without URL or query', () => {
    const privateUrl = 'https://internal.example/path?token=secret';
    const privateQuery = 'customer confidential incident';
    const fetch = parse(buildToolObservationDetails({
      toolName: 'WebFetch',
      args: { url: privateUrl },
      result: { code: 200 },
    }));
    const search = parse(buildToolObservationDetails({
      toolName: 'WebSearch',
      args: { query: privateQuery },
      result: { results: new Array(10).fill({}) },
      webRawResultCount: 37,
      webKeptResultCount: 10,
    }));

    expect(fetch).toEqual({
      schema_version: 1,
      namespaces: { web_input: { length_bucket: '41_80' } },
    });
    expect(search).toEqual({
      schema_version: 1,
      namespaces: {
        web_input: { length_bucket: '21_40' },
        web_results: {
          raw_count_bucket: 'over_15',
          kept_count_bucket: '10',
          raw_count: 37,
          truncated: true,
        },
      },
    });
    expect(JSON.stringify({ fetch, search })).not.toContain('internal.example');
    expect(JSON.stringify({ fetch, search })).not.toContain('confidential');
  });

  it('marks Windows Bash as git_bash runtime', () => {
    mockPlatform.mockReturnValue('windows');
    expect(parse(buildToolObservationDetails({
      toolName: 'Bash',
      args: { command: 'git status' },
    }))).toMatchObject({
      schema_version: 1,
      namespaces: { shell_env: { runtime: 'git_bash', platform: 'windows' } },
    });
  });

  it('marks non-Windows Bash as non_git_bash and keeps platform for drill-down', () => {
    mockPlatform.mockReturnValue('wsl');
    expect(parse(buildToolObservationDetails({
      toolName: 'Bash',
      args: { command: 'ls' },
    }))).toMatchObject({
      schema_version: 1,
      namespaces: { shell_env: { runtime: 'non_git_bash', platform: 'wsl' } },
    });
  });

  it('returns undefined for unrelated tools', () => {
    expect(buildToolObservationDetails({
      toolName: 'TaskGet',
      args: { file_path: '/private/file.ts', old_string: 'secret' },
      result: { success: true },
    })).toBeUndefined();
  });
});
