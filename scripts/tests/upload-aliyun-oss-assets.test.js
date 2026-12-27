/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseUploadArgs,
  resolveAttemptTimeoutMs,
  uploadAssets,
} from '../upload-aliyun-oss-assets.js';

describe('parseUploadArgs', () => {
  it('returns help=true and skips later validation when --help is passed', () => {
    const args = parseUploadArgs(['--help']);
    expect(args.help).toBe(true);
    // Other fields stay at their defaults; no fail() is thrown.
    expect(args.assets).toEqual([]);
  });

  it('parses required options and asset list', () => {
    const args = parseUploadArgs([
      '--bucket',
      'my-bucket',
      '--config',
      '/tmp/.ossutilconfig',
      '--prefix',
      'releases/qwen-code/v1.2.3',
      'a.tar.gz',
      'b.zip',
    ]);
    expect(args).toMatchObject({
      bucket: 'my-bucket',
      config: '/tmp/.ossutilconfig',
      prefix: 'releases/qwen-code/v1.2.3',
      assets: ['a.tar.gz', 'b.zip'],
      help: false,
    });
  });

  it('strips a trailing slash from --prefix', () => {
    const args = parseUploadArgs([
      '--bucket',
      'b',
      '--config',
      'c',
      '--prefix',
      'installation/',
      'one.txt',
    ]);
    expect(args.prefix).toBe('installation');
  });

  it.each([
    [['--bucket', 'b', '--config', 'c', 'asset.txt'], '--prefix'],
    [['--config', 'c', '--prefix', 'p', 'asset.txt'], '--bucket'],
    [['--bucket', 'b', '--prefix', 'p', 'asset.txt'], '--config'],
    [['--bucket', 'b', '--config', 'c', '--prefix', 'p'], 'ASSET path'],
  ])('rejects when %j is missing', (argv, expectedFragment) => {
    expect(() => parseUploadArgs(argv)).toThrow(
      new RegExp(expectedFragment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
  });

  it('rejects unknown options', () => {
    expect(() =>
      parseUploadArgs([
        '--bucket',
        'b',
        '--config',
        'c',
        '--prefix',
        'p',
        '--bogus',
        'asset.txt',
      ]),
    ).toThrow(/Unknown option: --bogus/);
  });

  it('errors when an option is missing its value', () => {
    expect(() => parseUploadArgs(['--bucket'])).toThrow();
  });
});

describe('uploadAssets (integration)', () => {
  function makeOssutilShim(workDir, behavior = 'success', accessDeniedOutput) {
    fs.mkdirSync(workDir, { recursive: true });
    const ossutilPath = path.join(workDir, 'ossutil-shim.cjs');
    const logPath = path.join(workDir, 'ossutil.log');
    const behaviorLines =
      behavior === 'hang'
        ? ['setTimeout(() => {}, 60000);'] // never exits on its own
        : behavior === 'access-denied'
          ? [
              `console.error(${JSON.stringify(accessDeniedOutput)});`,
              'process.exit(1);',
            ]
          : [`process.exit(${behavior === 'fail' ? 1 : 0});`];
    fs.writeFileSync(
      ossutilPath,
      [
        "const fs = require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(logPath)}, process.argv.slice(2).join('\\n') + '\\n');`,
        ...behaviorLines,
        '',
      ].join('\n'),
    );
    return {
      logPath,
      ossutilCommand: process.execPath,
      ossutilCommandArgs: [ossutilPath],
    };
  }

  it('spawns ossutil with the expected cp arguments per asset', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-upload-'));
    try {
      const { logPath, ossutilCommand, ossutilCommandArgs } =
        makeOssutilShim(tmp);
      const assets = ['a.tar.gz', 'b.zip'].map((name) => {
        const filePath = path.join(tmp, name);
        fs.writeFileSync(filePath, name);
        return filePath;
      });
      const configPath = path.join(tmp, '.ossutilconfig');
      fs.writeFileSync(configPath, '[Credentials]\n');

      uploadAssets(
        {
          assets,
          bucket: 'qwen-test-bucket',
          config: configPath,
          prefix: 'releases/qwen-code/v0.0.0',
        },
        { ossutilCommand, ossutilCommandArgs },
      );

      const log = fs.readFileSync(logPath, 'utf8');
      expect(log).toContain(
        `oss://qwen-test-bucket/releases/qwen-code/v0.0.0/a.tar.gz`,
      );
      expect(log).toContain(
        `oss://qwen-test-bucket/releases/qwen-code/v0.0.0/b.zip`,
      );
      expect(log).toContain(`-c\n${configPath}`);
      expect(log).toContain('--acl\npublic-read');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('aggregates failures from ossutil non-zero exits', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-upload-fail-'));
    try {
      const { logPath, ossutilCommand, ossutilCommandArgs } = makeOssutilShim(
        tmp,
        'fail',
      );
      const assetPath = path.join(tmp, 'asset.tar.gz');
      fs.writeFileSync(assetPath, 'asset');
      const configPath = path.join(tmp, '.ossutilconfig');
      fs.writeFileSync(configPath, '[Credentials]\n');

      expect(() =>
        uploadAssets(
          {
            assets: [assetPath],
            bucket: 'qwen-test-bucket',
            config: configPath,
            prefix: 'releases/qwen-code/v0.0.0',
          },
          { ossutilCommand, ossutilCommandArgs },
        ),
      ).toThrow(/ossutil failed after 3 attempts/);
      const uploadAttempts = fs
        .readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line === assetPath);
      expect(uploadAttempts).toHaveLength(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    [
      'ErrorCode=AccessDenied',
      'Error: oss: service returned error: StatusCode=403, ErrorCode=AccessDenied, ErrorMessage="You have no right to access this object because of bucket acl."',
    ],
    [
      'Ec=0003-00000001',
      'Error: oss: service returned error: StatusCode=403, RequestId=ABC123, Ec=0003-00000001.',
    ],
  ])(
    'fails fast with a RAM policy hint on 403 %s instead of retrying',
    (_label, accessDeniedOutput) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-upload-403-'));
      try {
        const { logPath, ossutilCommand, ossutilCommandArgs } = makeOssutilShim(
          tmp,
          'access-denied',
          accessDeniedOutput,
        );
        const assetPath = path.join(tmp, 'app.js');
        fs.writeFileSync(assetPath, 'console.log(1);');
        const configPath = path.join(tmp, '.ossutilconfig');
        fs.writeFileSync(configPath, '[Credentials]\n');

        expect(() =>
          uploadAssets(
            {
              assets: [assetPath],
              bucket: 'qwen-test-bucket',
              config: configPath,
              prefix: 'export-renderer/sha384-abc',
            },
            { ossutilCommand, ossutilCommandArgs },
          ),
        ).toThrow(
          /403 AccessDenied.*ALIYUN_OSS_ROLE_ARN.*acs:oss:\*:\*:qwen-test-bucket\/export-renderer\/sha384-abc\/\*/,
        );
        const uploadAttempts = fs
          .readFileSync(logPath, 'utf8')
          .split(/\r?\n/)
          .filter((line) => line === assetPath);
        expect(uploadAttempts).toHaveLength(1);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('kills a stalled attempt and retries it when attemptTimeoutMs is set', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-upload-hang-'));
    try {
      const { logPath, ossutilCommand, ossutilCommandArgs } = makeOssutilShim(
        tmp,
        'hang',
      );
      const assetPath = path.join(tmp, 'asset.tar.gz');
      fs.writeFileSync(assetPath, 'asset');
      const configPath = path.join(tmp, '.ossutilconfig');
      fs.writeFileSync(configPath, '[Credentials]\n');

      // Without the bound this test would sit in the shim's 60s hang; the
      // kill turns the stall into an ordinary failed attempt, so all three
      // attempts happen and the uploader fails loudly instead of hanging.
      // The bound must stay above worst-case child-spawn latency: a SIGKILL
      // landing before the shim's first appendFileSync loses that attempt's
      // log line, so the count below reads short (or the log is never
      // created at all) even though all three attempts ran. 400ms did
      // exactly that under CPU contention; 2000ms keeps the worst case of
      // three kills plus 6s of backoff inside this test's 30s budget.
      expect(() =>
        uploadAssets(
          {
            assets: [assetPath],
            bucket: 'qwen-test-bucket',
            config: configPath,
            prefix: 'releases/qwen-code/v0.0.0',
          },
          { ossutilCommand, ossutilCommandArgs, attemptTimeoutMs: 2000 },
        ),
      ).toThrow(/ossutil failed after 3 attempts/);
      const uploadAttempts = fs
        .readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .filter((line) => line === assetPath);
      expect(uploadAttempts).toHaveLength(3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it('succeeds within the attempt bound when the upload is fast', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-upload-fast-'));
    try {
      const { ossutilCommand, ossutilCommandArgs } = makeOssutilShim(tmp);
      const assetPath = path.join(tmp, 'asset.tar.gz');
      fs.writeFileSync(assetPath, 'asset');
      const configPath = path.join(tmp, '.ossutilconfig');
      fs.writeFileSync(configPath, '[Credentials]\n');

      expect(() =>
        uploadAssets(
          {
            assets: [assetPath],
            bucket: 'qwen-test-bucket',
            config: configPath,
            prefix: 'releases/qwen-code/v0.0.0',
          },
          { ossutilCommand, ossutilCommandArgs, attemptTimeoutMs: 5000 },
        ),
      ).not.toThrow();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('resolveAttemptTimeoutMs', () => {
  const KEY = 'OSS_UPLOAD_ATTEMPT_TIMEOUT_MS';

  it('defaults to unbounded when the env var is unset', () => {
    delete process.env[KEY];
    expect(resolveAttemptTimeoutMs()).toBe(0);
  });

  it('reads a millisecond bound from the environment', () => {
    process.env[KEY] = '120000';
    try {
      expect(resolveAttemptTimeoutMs()).toBe(120000);
    } finally {
      delete process.env[KEY];
    }
  });

  it('rejects a non-integer or negative bound', () => {
    for (const bad of ['soon', '-5', '1.5']) {
      process.env[KEY] = bad;
      try {
        expect(() => resolveAttemptTimeoutMs()).toThrow(
          /non-negative integer of milliseconds/,
        );
      } finally {
        delete process.env[KEY];
      }
    }
  });
});

describe('Aliyun OIDC RAM release policy prefixes', () => {
  function extractOidcUploadTargets(workflowContent, rendererScript) {
    const targets = new Set();

    for (const invocation of workflowContent.matchAll(
      /node\s+scripts\/upload-aliyun-oss-assets\.js(?:\\\r?\n|[^\n])*/g,
    )) {
      const prefixValues = [
        ...invocation[0].matchAll(
          /--prefix(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s"']+))/g,
        ),
      ].map((match) => match[1] ?? match[2] ?? match[3]);
      if (prefixValues.length !== 1) {
        throw new Error(
          `upload-aliyun-oss-assets.js invocation must declare exactly one --prefix (found ${prefixValues.length})`,
        );
      }
      targets.add(prefixValues[0]);
    }

    for (const match of workflowContent.matchAll(
      /oss:\/\/(?:\$\{ALIYUN_OSS_BUCKET\}|qwen-code-assets)\/([^\s"'`]+)/g,
    )) {
      targets.add(match[1]);
    }

    if (
      workflowContent.includes('run-release-step.sh publish-export-renderer')
    ) {
      const objectKeys = [
        ...rendererScript.matchAll(/^\s*const objectKey = `([^`]+)`/gm),
      ].map((match) => match[1]);
      if (objectKeys.length === 0) {
        throw new Error(
          'publish-export-renderer is wired but no objectKey was extracted from scripts/publish-export-renderer-oss.js',
        );
      }
      for (const objectKey of objectKeys) {
        targets.add(objectKey);
      }
    }

    if (
      workflowContent.includes(
        'run-release-step.sh publish-managed-runtime-oss',
      )
    ) {
      const releaseStepScript = fs.readFileSync(
        '.github/scripts/run-release-step.sh',
        'utf8',
      );
      const caseBody =
        releaseStepScript
          .split('  publish-managed-runtime-oss)')[1]
          ?.split('\n    ;;')[0] ?? '';
      const prefixes = [
        ...caseBody.matchAll(/--prefix\s+(?:"([^"]+)"|'([^']+)'|([^\s\\]+))/g),
      ].map((match) => match[1] ?? match[2] ?? match[3]);
      if (prefixes.length !== 1) {
        throw new Error(
          `publish-managed-runtime-oss must declare exactly one --prefix in run-release-step.sh (found ${prefixes.length})`,
        );
      }
      targets.add(prefixes[0]);
    }

    return targets;
  }

  it('keeps every ALIYUN_OSS_ROLE_ARN upload prefix covered by the documented RAM policy', () => {
    const guide = fs.readFileSync(
      'scripts/installation/INSTALLATION_GUIDE.md',
      'utf8',
    );
    const documentedPrefixes = [
      ...guide.matchAll(
        /^- `acs:oss:\*:\*:qwen-code-assets\/([^`\s*<>]+)\*`$/gm,
      ),
    ].map((match) => match[1]);
    expect(documentedPrefixes).toEqual([
      'releases/qwen-code/',
      'installation/',
      'desktop/',
      'live-host/',
      'export-renderer/',
    ]);

    const workflowDir = '.github/workflows';
    const oidcWorkflows = fs
      .readdirSync(workflowDir)
      .filter((name) => name.endsWith('.yml'))
      .sort()
      .filter((name) =>
        fs
          .readFileSync(path.join(workflowDir, name), 'utf8')
          .includes('vars.ALIYUN_OSS_ROLE_ARN'),
      );
    expect(oidcWorkflows.length).toBeGreaterThan(0);

    const rendererScript = fs.readFileSync(
      'scripts/publish-export-renderer-oss.js',
      'utf8',
    );

    const uncovered = [];
    for (const workflowFile of oidcWorkflows) {
      const content = fs.readFileSync(
        path.join(workflowDir, workflowFile),
        'utf8',
      );
      const targets = extractOidcUploadTargets(content, rendererScript);
      expect(
        targets.size,
        `${workflowFile} uses vars.ALIYUN_OSS_ROLE_ARN but no OSS upload prefix was extracted`,
      ).toBeGreaterThan(0);

      for (const target of targets) {
        const normalized = `${target.replace(/^\/+|\/+$/g, '')}/`;
        const covered = documentedPrefixes.some((prefix) =>
          normalized.startsWith(prefix),
        );
        if (!covered) {
          uncovered.push(`${workflowFile}: ${target}`);
        }
      }
    }

    expect(
      uncovered,
      'New OSS upload prefixes must be added to the Aliyun RAM role policy for ALIYUN_OSS_ROLE_ARN and documented in scripts/installation/INSTALLATION_GUIDE.md',
    ).toEqual([]);
  });

  it('rejects an upload invocation whose --prefix is missing', () => {
    const workflow = [
      'run: |',
      '  node scripts/upload-aliyun-oss-assets.js \\',
      '    --bucket "$ALIYUN_OSS_BUCKET" \\',
      '    --config "$RUNNER_TEMP/.ossutilconfig" \\',
      '    "${assets[@]}"',
    ].join('\n');
    expect(() => extractOidcUploadTargets(workflow, '')).toThrow(
      /must declare exactly one --prefix \(found 0\)/,
    );
  });

  it('rejects an upload invocation with more than one --prefix', () => {
    const workflow = [
      'run: |',
      '  node scripts/upload-aliyun-oss-assets.js \\',
      '    --prefix "releases/qwen-code/v1" \\',
      '    --prefix "releases/qwen-code/v2" \\',
      '    --bucket b --config c a.txt',
    ].join('\n');
    expect(() => extractOidcUploadTargets(workflow, '')).toThrow(
      /must declare exactly one --prefix \(found 2\)/,
    );
  });

  it('rejects a wired renderer publish step whose script exposes no objectKey', () => {
    const workflow =
      "run: '.release-workflow/.github/scripts/run-release-step.sh publish-export-renderer'";
    expect(() =>
      extractOidcUploadTargets(workflow, 'const somethingElse = 1;'),
    ).toThrow(/no objectKey was extracted/);
  });
});
