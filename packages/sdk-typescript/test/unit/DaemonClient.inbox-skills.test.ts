/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { DaemonClient } from '../../src/daemon/DaemonClient.js';
import { DaemonHttpError } from '../../src/daemon/DaemonHttpError.js';
import {
  createInboxLearningClient,
  type DaemonInboxLearningClient,
  type DaemonInboxManagedSkillRecord,
  type DaemonInboxSkillDraftSummary,
  type DaemonInboxSkillInstallRequest,
  type DaemonInboxSkillInstallResponse,
  type DaemonInboxSkillsListResponse,
  type DaemonInboxSkillsQuery,
  type DaemonInboxSkillUninstallRequest,
  type DaemonInboxSkillUninstallResponse,
} from '../../src/daemon/index.js';

const baseUrl = 'http://daemon/prefix';
const slug = 'inbox-pr-attention-0123456789ab';
const fp1 = 'a'.repeat(64);
const fp2 = 'b'.repeat(64);

const sampleSkill: DaemonInboxManagedSkillRecord = {
  workspaceId: 'ws-a',
  experienceId: 'exp-1',
  slug,
  relativePath: `.qwen/skills/${slug}/SKILL.md`,
  installedAt: 1750000000000,
  contentSha256: fp1,
  actualSha256: fp1,
  driftStatus: 'clean',
  sourceStatus: 'in_sync',
  latestFingerprint: fp1,
};

const sampleDraft: DaemonInboxSkillDraftSummary = {
  experienceId: 'exp-1',
  slug,
  relativePath: `.qwen/skills/${slug}/SKILL.md`,
  eligible: true,
  fingerprint: fp1,
  content: `---\nname: ${slug}\ndescription: Review Inbox events.\n---\n`,
};

const sampleListResponse: DaemonInboxSkillsListResponse = {
  workspaceId: 'ws-a',
  learningEnabled: true,
  items: [sampleSkill],
  drafts: [sampleDraft],
};

function makeClient(fetchImpl: typeof fetch) {
  const client = new DaemonClient({
    baseUrl,
    token: 'primary-token',
    fetch: fetchImpl,
  });
  return { client, learning: createInboxLearningClient(client) };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('DaemonClient.inboxLearning controlled skill endpoints', () => {
  it('lists, installs, and uninstalls managed skills with strict request encoding and response validation', async () => {
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, body });

      if (url.includes('/learning/skills?')) {
        return jsonResponse(sampleListResponse);
      }
      if (url.endsWith('/learning/skills/install')) {
        return jsonResponse({ installed: true, skill: sampleSkill });
      }
      if (url.endsWith('/learning/skills/uninstall')) {
        return jsonResponse({
          uninstalled: true,
          slug,
          workspaceId: 'ws-a',
        });
      }
      return jsonResponse({ error: 'unexpected' }, 500);
    });

    const { learning } = makeClient(fetchMock);
    const controller = new AbortController();

    const listed = await learning.listInboxSkills(
      { workspaceId: 'ws-a' },
      controller.signal,
    );
    expect(listed).toEqual(sampleListResponse);

    const installed = await learning.installInboxSkill(
      {
        workspaceId: 'ws-a',
        experienceId: 'exp-1',
        confirmed: true,
        expectedFingerprint: fp1,
      },
      controller.signal,
    );
    expect(installed).toEqual({ installed: true, skill: sampleSkill });

    const uninstalled = await learning.uninstallInboxSkill(
      {
        workspaceId: 'ws-a',
        slug,
        confirmed: true,
        expectedContentSha256: fp1,
        force: false,
      },
      controller.signal,
    );
    expect(uninstalled).toEqual({
      uninstalled: true,
      slug,
      workspaceId: 'ws-a',
    });

    expect(requests).toEqual([
      {
        url: `${baseUrl}/daemon/inbox/agent/learning/skills?workspaceId=ws-a`,
        method: 'GET',
        body: undefined,
      },
      {
        url: `${baseUrl}/daemon/inbox/agent/learning/skills/install`,
        method: 'POST',
        body: {
          workspaceId: 'ws-a',
          experienceId: 'exp-1',
          confirmed: true,
          expectedFingerprint: fp1,
        },
      },
      {
        url: `${baseUrl}/daemon/inbox/agent/learning/skills/uninstall`,
        method: 'POST',
        body: {
          workspaceId: 'ws-a',
          slug,
          confirmed: true,
          expectedContentSha256: fp1,
          force: false,
        },
      },
    ]);
  });

  it.each([null, fp2])(
    'sends the reviewed disk state %s on force rollback',
    async (expectedActualSha256) => {
      const fetchMock = vi.fn<typeof fetch>(async () =>
        jsonResponse({ uninstalled: true, slug, workspaceId: 'ws-a' }),
      );
      const { learning } = makeClient(fetchMock);
      const request = {
        workspaceId: 'ws-a',
        slug,
        confirmed: true,
        force: true,
        expectedContentSha256: fp1,
        expectedActualSha256,
      } as const;
      await learning.uninstallInboxSkill(request);
      expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual(
        request,
      );
    },
  );

  it('rejects invalid requests before sending any HTTP traffic', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const { learning } = makeClient(fetchMock);

    await expect(
      learning.listInboxSkills({
        workspaceId: '../bad',
      } as DaemonInboxSkillsQuery),
    ).rejects.toThrow(/Invalid Inbox skills query/);

    await expect(
      learning.listInboxSkills({ workspaceId: '..' }),
    ).rejects.toThrow(/Invalid Inbox skills query/);

    await expect(
      learning.installInboxSkill({
        workspaceId: 'ws-a',
        experienceId: 'exp-1',
        confirmed: false as unknown as true,
      }),
    ).rejects.toThrow(/Invalid Inbox skill install request/);

    // Extra field (e.g. caller-supplied content) is rejected client-side.
    await expect(
      learning.installInboxSkill({
        workspaceId: 'ws-a',
        experienceId: 'exp-1',
        confirmed: true,
        content: 'forged',
      } as DaemonInboxSkillInstallRequest),
    ).rejects.toThrow(/Invalid Inbox skill install request/);

    await expect(
      learning.uninstallInboxSkill({
        workspaceId: 'ws-a',
        slug: 'my-handwritten-skill',
        confirmed: true,
      }),
    ).rejects.toThrow(/Invalid Inbox skill uninstall request/);

    await expect(
      learning.uninstallInboxSkill({
        workspaceId: 'ws-a',
        slug,
        confirmed: true,
        expectedContentSha256: 'not-a-sha256',
      }),
    ).rejects.toThrow(/Invalid Inbox skill uninstall request/);

    for (const fields of [
      { force: true, expectedContentSha256: fp1 },
      { force: true, expectedActualSha256: null },
      { force: true, expectedContentSha256: fp1, expectedActualSha256: 'bad' },
      { force: false, expectedActualSha256: null },
    ]) {
      await expect(
        learning.uninstallInboxSkill({
          workspaceId: 'ws-a',
          slug,
          confirmed: true,
          ...fields,
        } as DaemonInboxSkillUninstallRequest),
      ).rejects.toThrow(/Invalid Inbox skill uninstall request/);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      'mismatched workspaceId',
      { ...sampleListResponse, workspaceId: 'ws-other' },
    ],
    [
      'escaped relativePath on skill record',
      {
        ...sampleListResponse,
        items: [{ ...sampleSkill, relativePath: '../../etc/passwd' }],
      },
    ],
    [
      'clean drift with mismatched actualSha256',
      {
        ...sampleListResponse,
        items: [{ ...sampleSkill, actualSha256: fp2 }],
      },
    ],
    [
      'in_sync sourceStatus with mismatched latestFingerprint',
      {
        ...sampleListResponse,
        items: [{ ...sampleSkill, latestFingerprint: fp2 }],
      },
    ],
    [
      'outdated sourceStatus missing latestFingerprint',
      {
        ...sampleListResponse,
        items: [
          {
            ...sampleSkill,
            sourceStatus: 'outdated',
            latestFingerprint: undefined,
          },
        ],
      },
    ],
    [
      'blocked draft leaking content',
      {
        ...sampleListResponse,
        drafts: [
          {
            ...sampleDraft,
            eligible: false,
            blockedReason: 'sensitive_text',
            fingerprint: undefined,
            content: 'leaked',
          },
        ],
      },
    ],
    [
      'duplicate slugs in items',
      {
        ...sampleListResponse,
        items: [sampleSkill, { ...sampleSkill }],
      },
    ],
  ])('rejects malformed list response: %s', async (_label, payload) => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse(payload));
    const { learning } = makeClient(fetchMock);
    await expect(
      learning.listInboxSkills({ workspaceId: 'ws-a' }),
    ).rejects.toThrow(/Invalid Inbox skills list response/);
  });

  it('rejects mismatched install and uninstall responses and preserves 404/409 DaemonHttpError', async () => {
    const { learning: badInstall } = makeClient(
      vi.fn<typeof fetch>(async () =>
        jsonResponse({
          installed: true,
          skill: {
            ...sampleSkill,
            contentSha256: fp2,
            actualSha256: fp2,
            latestFingerprint: fp2,
          },
        }),
      ),
    );
    await expect(
      badInstall.installInboxSkill({
        workspaceId: 'ws-a',
        experienceId: 'exp-1',
        confirmed: true,
        expectedFingerprint: fp1,
      }),
    ).rejects.toThrow(/Invalid Inbox skill install response/);

    const { learning: badUninstall } = makeClient(
      vi.fn<typeof fetch>(async () =>
        jsonResponse({
          uninstalled: true,
          slug: 'inbox-other-0123456789ab',
          workspaceId: 'ws-a',
        }),
      ),
    );
    await expect(
      badUninstall.uninstallInboxSkill({
        workspaceId: 'ws-a',
        slug,
        confirmed: true,
      }),
    ).rejects.toThrow(/Invalid Inbox skill uninstall response/);

    const { learning: oldDaemon } = makeClient(
      vi.fn<typeof fetch>(async () =>
        jsonResponse({ error: 'Not found' }, 404),
      ),
    );
    await expect(
      oldDaemon.listInboxSkills({ workspaceId: 'ws-a' }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DaemonHttpError && err.status === 404,
    );

    const { learning: driftedDaemon } = makeClient(
      vi.fn<typeof fetch>(async () =>
        jsonResponse({ error: 'Drifted', code: 'skill_drifted' }, 409),
      ),
    );
    await expect(
      driftedDaemon.uninstallInboxSkill({
        workspaceId: 'ws-a',
        slug,
        confirmed: true,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DaemonHttpError &&
        err.status === 409 &&
        (err.body as { code?: string })?.code === 'skill_drifted',
    );
  });

  it('exposes strongly typed skill methods on DaemonInboxLearningClient', () => {
    expectTypeOf<DaemonInboxLearningClient['listInboxSkills']>().toEqualTypeOf<
      (
        query: DaemonInboxSkillsQuery,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxSkillsListResponse>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['installInboxSkill']
    >().toEqualTypeOf<
      (
        request: DaemonInboxSkillInstallRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxSkillInstallResponse>
    >();
    expectTypeOf<
      DaemonInboxLearningClient['uninstallInboxSkill']
    >().toEqualTypeOf<
      (
        request: DaemonInboxSkillUninstallRequest,
        signal?: AbortSignal,
      ) => Promise<DaemonInboxSkillUninstallResponse>
    >();
  });
});
