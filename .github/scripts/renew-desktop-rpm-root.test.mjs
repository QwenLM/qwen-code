/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  buildRenewalPrBody,
  parseWwwAuthenticateBearer,
  renewDesktopRpmRoot,
  resolveCentosStream10Digest,
  updateDesktopReleaseYaml,
  updateVerifyActionYaml,
} from './renew-desktop-rpm-root.mjs';

const OLD_DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;
const NEW_DIGEST = `sha256:${'c'.repeat(64)}`;

function makeIndexResponse(
  manifest,
  { digestOverride, status = 200, headers = {} } = {},
) {
  const raw = Buffer.from(JSON.stringify(manifest), 'utf8');
  const digest =
    digestOverride ??
    `sha256:${createHash('sha256').update(raw).digest('hex')}`;
  const headerMap = new Map(
    Object.entries({
      'content-type': 'application/vnd.oci.image.index.v1+json',
      'docker-content-digest': digest,
      ...headers,
    }).map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name) => headerMap.get(name.toLowerCase()) ?? null,
    },
    arrayBuffer: async () => raw,
    json: async () => manifest,
  };
}

describe('parseWwwAuthenticateBearer', () => {
  it('parses realm, service, and scope parameters', () => {
    assert.deepEqual(
      parseWwwAuthenticateBearer(
        'Bearer realm="https://quay.io/v2/auth",service="quay.io",scope="repository:centos/centos:pull"',
      ),
      {
        realm: 'https://quay.io/v2/auth',
        service: 'quay.io',
        scope: 'repository:centos/centos:pull',
      },
    );
  });

  it('returns null for non-Bearer or missing realm headers', () => {
    assert.equal(parseWwwAuthenticateBearer(null), null);
    assert.equal(parseWwwAuthenticateBearer('Basic realm="x"'), null);
    assert.equal(parseWwwAuthenticateBearer('Bearer service="quay.io"'), null);
  });
});

describe('resolveCentosStream10Digest', () => {
  it('resolves a direct 200 OCI image index containing linux/amd64', async () => {
    const manifest = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        { platform: { os: 'linux', architecture: 'arm64' } },
        { platform: { os: 'linux', architecture: 'amd64' } },
      ],
    };
    const raw = Buffer.from(JSON.stringify(manifest), 'utf8');
    const expectedDigest = `sha256:${createHash('sha256').update(raw).digest('hex')}`;

    const result = await resolveCentosStream10Digest({
      fetchImpl: async (_url, init) => {
        assert.equal(init.method, 'GET');
        assert.match(
          init.headers.Accept,
          /application\/vnd\.oci\.image\.index\.v1\+json/,
        );
        return makeIndexResponse(manifest);
      },
    });

    assert.equal(result.digest, expectedDigest);
    assert.deepEqual(result.platforms, ['linux/arm64', 'linux/amd64']);
  });

  it('handles a 401 Bearer challenge on quay.io and retries with the token', async () => {
    const manifest = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [{ platform: { os: 'linux', architecture: 'amd64' } }],
    };
    const calls = [];
    const result = await resolveCentosStream10Digest({
      fetchImpl: async (url, init) => {
        calls.push({ url, headers: init.headers });
        if (calls.length === 1) {
          return makeIndexResponse(
            {},
            {
              status: 401,
              headers: {
                'www-authenticate':
                  'Bearer realm="https://quay.io/v2/auth",service="quay.io",scope="repository:centos/centos:pull"',
              },
            },
          );
        }
        if (calls.length === 2) {
          assert.match(
            url,
            /^https:\/\/quay\.io\/v2\/auth\?service=quay\.io&scope=repository%3Acentos%2Fcentos%3Apull$/,
          );
          return {
            ok: true,
            status: 200,
            json: async () => ({ token: 'anon-token' }),
          };
        }
        assert.equal(init.headers.Authorization, 'Bearer anon-token');
        return makeIndexResponse(manifest);
      },
    });

    assert.equal(calls.length, 3);
    assert.match(result.digest, /^sha256:[0-9a-f]{64}$/);
  });

  it('rejects untrusted Bearer auth realms outside quay.io', async () => {
    await assert.rejects(
      () =>
        resolveCentosStream10Digest({
          fetchImpl: async () =>
            makeIndexResponse(
              {},
              {
                status: 401,
                headers: {
                  'www-authenticate':
                    'Bearer realm="https://evil.example/token",service="quay.io"',
                },
              },
            ),
        }),
      /Refusing untrusted registry auth realm/,
    );
  });

  it('rejects a response whose body digest disagrees with docker-content-digest', async () => {
    const manifest = {
      manifests: [{ platform: { os: 'linux', architecture: 'amd64' } }],
    };
    await assert.rejects(
      () =>
        resolveCentosStream10Digest({
          fetchImpl: async () =>
            makeIndexResponse(manifest, { digestOverride: NEW_DIGEST }),
        }),
      /does not match docker-content-digest/,
    );
  });

  it('rejects an index missing linux/amd64', async () => {
    const manifest = {
      manifests: [{ platform: { os: 'linux', architecture: 'arm64' } }],
    };
    await assert.rejects(
      () =>
        resolveCentosStream10Digest({
          fetchImpl: async () => makeIndexResponse(manifest),
        }),
      /does not include linux\/amd64/,
    );
  });
});

describe('workflow and action digest updates', () => {
  const realWorkflow = readFileSync(
    '.github/workflows/desktop-release.yml',
    'utf8',
  );
  const realAction = readFileSync(
    '.github/actions/verify-desktop-rpm/action.yml',
    'utf8',
  );

  it('updates both CentOS Stream 10 pins in desktop-release.yml while preserving byte length and Fedora/glibc lines', () => {
    const updated = updateDesktopReleaseYaml(realWorkflow, NEW_DIGEST);
    assert.equal(updated.changed, true);
    assert.equal(updated.content.length, realWorkflow.length);
    assert.equal(
      (
        updated.content.match(
          new RegExp(`quay\\.io/centos/centos@${NEW_DIGEST}`, 'g'),
        ) ?? []
      ).length,
      2,
    );
    assert.match(updated.content, /glibc_floor: '2\.39'/);
    assert.match(
      updated.content,
      /ghcr\.io\/qwenlm\/qwen-code-mirror\/fedora@sha256:/,
    );

    const secondPass = updateDesktopReleaseYaml(updated.content, NEW_DIGEST);
    assert.equal(secondPass.changed, false);
    assert.equal(secondPass.content, updated.content);
  });

  it('converges when the build root and verify_rpm_install digests disagree', () => {
    const drifted = realWorkflow
      .replace(
        /container: 'quay\.io\/centos\/centos@sha256:[0-9a-f]{64}'/,
        `container: 'quay.io/centos/centos@${OLD_DIGEST}'`,
      )
      .replace(
        /image: 'quay\.io\/centos\/centos@sha256:[0-9a-f]{64}'/,
        `image: 'quay.io/centos/centos@${OTHER_DIGEST}'`,
      );
    const updated = updateDesktopReleaseYaml(drifted, NEW_DIGEST);
    assert.equal(updated.changed, true);
    assert.deepEqual(updated.previousDigests, [OLD_DIGEST, OTHER_DIGEST]);
    assert.equal(
      (
        updated.content.match(
          new RegExp(`quay\\.io/centos/centos@${NEW_DIGEST}`, 'g'),
        ) ?? []
      ).length,
      2,
    );
  });

  it('updates the CentOS Stream 10 pin in verify-desktop-rpm/action.yml and leaves Fedora untouched', () => {
    const updated = updateVerifyActionYaml(realAction, NEW_DIGEST);
    assert.equal(updated.changed, true);
    assert.equal(updated.content.length, realAction.length);
    assert.match(
      updated.content,
      new RegExp(`uses: 'docker://quay\\.io/centos/centos@${NEW_DIGEST}'`),
    );
    assert.match(
      updated.content,
      /uses: 'docker:\/\/ghcr\.io\/qwenlm\/qwen-code-mirror\/fedora@sha256:[0-9a-f]{64}'/,
    );
  });

  it('fails closed when a CentOS pin is missing or an unexpected extra pin exists', () => {
    assert.throws(
      () => updateDesktopReleaseYaml('jobs: {}\n', NEW_DIGEST),
      /Expected exactly 2 quay\.io\/centos\/centos@sha256:/,
    );
    assert.throws(
      () =>
        updateDesktopReleaseYaml(
          `${realWorkflow}\n# quay.io/centos/centos@${OLD_DIGEST}\n`,
          NEW_DIGEST,
        ),
      /Expected exactly 2 quay\.io\/centos\/centos@sha256:/,
    );
    assert.throws(
      () => updateVerifyActionYaml('runs: {}\n', NEW_DIGEST),
      /Expected exactly 1 quay\.io\/centos\/centos@sha256:/,
    );
  });

  it('supports dry-run and apply modes end to end on temporary copies', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'renew-centos-'));
    try {
      const wfPath = join(dir, 'desktop-release.yml');
      const actPath = join(dir, 'action.yml');
      const bodyPath = join(dir, 'pr-body.md');
      writeFileSync(wfPath, realWorkflow, 'utf8');
      writeFileSync(actPath, realAction, 'utf8');

      const dryResult = await renewDesktopRpmRoot({
        workflowPath: wfPath,
        actionPath: actPath,
        digestOverride: NEW_DIGEST,
        dryRun: true,
        prBodyOut: bodyPath,
        runUrl: 'https://github.com/QwenLM/qwen-code/actions/runs/123',
      });
      assert.equal(dryResult.changed, true);
      assert.deepEqual(dryResult.updatedFiles, []);
      assert.equal(readFileSync(wfPath, 'utf8'), realWorkflow);
      assert.equal(readFileSync(actPath, 'utf8'), realAction);
      const body = readFileSync(bodyPath, 'utf8');
      assert.match(body, /## What this PR does/);
      assert.match(body, /<summary>中文说明<\/summary>/);
      assert.match(body, new RegExp(NEW_DIGEST));

      const applyResult = await renewDesktopRpmRoot({
        workflowPath: wfPath,
        actionPath: actPath,
        digestOverride: NEW_DIGEST,
        dryRun: false,
      });
      assert.equal(applyResult.changed, true);
      assert.deepEqual(applyResult.updatedFiles, [wfPath, actPath]);
      assert.match(readFileSync(wfPath, 'utf8'), new RegExp(NEW_DIGEST));
      assert.match(readFileSync(actPath, 'utf8'), new RegExp(NEW_DIGEST));

      const noopResult = await renewDesktopRpmRoot({
        workflowPath: wfPath,
        actionPath: actPath,
        digestOverride: NEW_DIGEST,
        dryRun: false,
      });
      assert.equal(noopResult.changed, false);
      assert.deepEqual(noopResult.updatedFiles, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders bilingual PR body text without hard-wrapped prose regressions', () => {
    const body = buildRenewalPrBody({
      previousDigests: [OLD_DIGEST],
      resolvedDigest: NEW_DIGEST,
      platforms: ['linux/amd64', 'linux/arm64'],
    });
    assert.match(body, /## Reviewer Test Plan/);
    assert.match(body, /Refs #16909/);
    assert.match(body, /## 评审测试计划/);
  });
});

describe('renew-desktop-rpm-root workflow contract', () => {
  const workflow = readFileSync(
    '.github/workflows/renew-desktop-rpm-root.yml',
    'utf8',
  );
  const sizeBaseline = readFileSync('.github/workflows/.size-baseline', 'utf8');
  const ci = readFileSync('.github/workflows/ci.yml', 'utf8');

  it('configures schedule, safe workflow_dispatch dry_run default, concurrency, and hosted runner', () => {
    assert.match(workflow, /schedule:\n[\s\S]*?- cron: '0 8 \* \* \*'/);
    assert.match(workflow, /workflow_dispatch:\n[\s\S]*?dry_run:/);
    assert.match(workflow, /default: true/);
    assert.match(workflow, /group: 'renew-desktop-rpm-root'/);
    assert.match(workflow, /runs-on: 'ubuntu-latest'/);
    assert.match(workflow, /persist-credentials: false/);
  });

  it('uses REST for PR create/update instead of gh pr edit and authenticates with CI_DEV_BOT_PAT', () => {
    assert.match(
      workflow,
      /GITHUB_TOKEN: '\$\{\{ secrets\.CI_DEV_BOT_PAT \}\}'/,
    );
    assert.match(workflow, /gh api -X PATCH/);
    assert.match(workflow, /gh api -X POST/);
    assert.doesNotMatch(workflow, /\bgh pr edit\b/);
  });

  it('publishes the renewal branch only from main', () => {
    const stepStart = workflow.indexOf("- name: 'Open or update renewal PR'");
    assert.notEqual(stepStart, -1);
    const publish = workflow.slice(stepStart);
    const guard = publish.search(/GITHUB_REF.*!= *'refs\/heads\/main'/);
    const branch = publish.indexOf('git checkout -B');
    assert.notEqual(guard, -1);
    assert.notEqual(branch, -1);
    assert.ok(
      guard < branch,
      'the main-ref guard must run before the renewal branch is created',
    );
    // Fail closed, not advisory: the guard's own block must exit before the
    // step reaches the neighbouring credential check, which also exits.
    assert.match(
      publish.slice(guard, branch),
      /'refs\/heads\/main' \]\]; then\s+echo "::error::[^\n]+\n\s+exit 1\n\s+fi/,
    );
  });

  it('registers renew-desktop-rpm-root.yml in .size-baseline and its test suite in ci.yml', () => {
    assert.match(sizeBaseline, /^\d+ renew-desktop-rpm-root\.yml$/m);
    for (const key of ['HELPER_TESTS_DEP_FREE', 'HELPER_TESTS']) {
      const line = ci.match(new RegExp(`^  ${key}: .*$`, 'm'))?.[0] ?? '';
      assert.match(
        line,
        /\.github\/scripts\/renew-desktop-rpm-root\.test\.mjs/,
        `${key} in ci.yml must include renew-desktop-rpm-root.test.mjs`,
      );
    }
  });
});
