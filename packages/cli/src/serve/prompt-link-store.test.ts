/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonPromptLinkActor } from '@qwen-code/sdk/daemon';
import {
  MAX_PROMPT_LINK_TEXT_LENGTH,
  PromptLinkStore,
  PromptLinkValidationError,
} from './prompt-link-store.js';

const ALICE: DaemonPromptLinkActor = {
  kind: 'oauth',
  providerId: 'github',
  subject: '101',
  displayName: 'alice',
};

const BOB: DaemonPromptLinkActor = {
  kind: 'oauth',
  providerId: 'github',
  subject: '202',
  displayName: 'bob',
};

const LOCAL: DaemonPromptLinkActor = { kind: 'local' };
const BEARER: DaemonPromptLinkActor = { kind: 'bearer' };

const tempDirs: string[] = [];

async function makeStore(nowFn?: () => number) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prompt-link-store-'));
  tempDirs.push(dir);
  const storagePath = path.join(dir, 'prompt-links.json');
  return {
    storagePath,
    store: new PromptLinkStore({ storagePath, now: nowFn }),
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('PromptLinkStore', () => {
  it('tracks full lifecycle from create through open, apply, and sent with persistence', async () => {
    let clock = 1_700_000_000_000;
    const { storagePath, store } = await makeStore(() => clock);

    const created = await store.create(
      {
        text: 'Review PR #42\r\nFocus on auth',
        workspaceId: 'ws-1',
        maxUses: 1,
      },
      ALICE,
    );
    expect(created.text).toBe('Review PR #42\nFocus on auth');
    expect(created.status).toBe('active');
    expect(created.usageStage).toBe('unused');
    expect(created.createdBy).toEqual(ALICE);

    const recipientView = await store.getForRecipient(created.id);
    expect(recipientView.ok).toBe(true);
    if (recipientView.ok) {
      expect(recipientView.link.text).toBe('Review PR #42\nFocus on auth');
      expect(recipientView.link.createdBy).toEqual(ALICE);
    }

    clock += 1000;
    expect(
      await store.recordClientEvent(
        created.id,
        { kind: 'opened', workspaceId: 'ws-1' },
        BOB,
      ),
    ).toEqual({ ok: true });
    let [listed] = await store.list(ALICE);
    expect(listed.usageStage).toBe('opened');
    expect(listed.openCount).toBe(1);

    clock += 1000;
    expect(
      await store.recordClientEvent(
        created.id,
        { kind: 'applied', workspaceId: 'ws-1' },
        BOB,
      ),
    ).toEqual({ ok: true });
    [listed] = await store.list(ALICE);
    expect(listed.usageStage).toBe('applied');
    expect(listed.applyCount).toBe(1);

    clock += 1000;
    const recorded = await store.recordSent({
      id: created.id,
      actor: BOB,
      sessionId: 'sess-9',
      workspaceId: 'ws-1',
      workspaceCwd: '/repo',
      promptId: 'prompt-1',
      edited: true,
    });
    expect(recorded).toBe(true);
    // Duplicate promptId is idempotent.
    expect(
      await store.recordSent({
        id: created.id,
        actor: BOB,
        sessionId: 'sess-9',
        workspaceId: 'ws-1',
        workspaceCwd: '/repo',
        promptId: 'prompt-1',
        edited: true,
      }),
    ).toBe(true);

    // Exhausted after maxUses: 1 — recipient lookup refuses without returning text.
    const afterExhaust = await store.getForRecipient(created.id);
    expect(afterExhaust).toEqual({
      ok: false,
      code: 'prompt_link_exhausted',
      status: 'exhausted',
    });

    // Reload from disk in a fresh store instance.
    const reloaded = new PromptLinkStore({ storagePath, now: () => clock });
    const [persisted] = await reloaded.list(ALICE);
    expect(persisted.status).toBe('exhausted');
    expect(persisted.usageStage).toBe('sent');
    expect(persisted.sentCount).toBe(1);
    expect(persisted.events.at(-1)).toMatchObject({
      kind: 'sent',
      actor: BOB,
      sessionId: 'sess-9',
      workspaceCwd: '/repo',
      edited: true,
    });
  });

  it('scopes list, revoke, and remove to the creator under OAuth while sharing operator bucket for local/bearer', async () => {
    const { store } = await makeStore();
    const aliceLink = await store.create({ text: 'Alice task' }, ALICE);
    const localLink = await store.create({ text: 'Local task' }, LOCAL);

    expect((await store.list(ALICE)).map((l) => l.id)).toEqual([aliceLink.id]);
    expect(await store.list(BOB)).toEqual([]);
    expect(await store.revoke(aliceLink.id, BOB)).toEqual({
      ok: false,
      code: 'prompt_link_forbidden',
    });
    expect(await store.remove(aliceLink.id, BOB)).toEqual({
      ok: false,
      code: 'prompt_link_forbidden',
    });

    // Local and bearer share the single-owner operator bucket, isolated from OAuth users.
    expect((await store.list(BEARER)).map((l) => l.id)).toEqual([localLink.id]);
    expect(await store.revoke(aliceLink.id, BEARER)).toEqual({
      ok: false,
      code: 'prompt_link_forbidden',
    });
    const revokedLocal = await store.revoke(localLink.id, BEARER);
    expect(revokedLocal.ok).toBe(true);
    if (revokedLocal.ok) {
      expect(revokedLocal.link.status).toBe('revoked');
    }
    expect(await store.getForRecipient(localLink.id)).toEqual({
      ok: false,
      code: 'prompt_link_revoked',
      status: 'revoked',
    });
  });

  it('transitions to expired based on clock and marks dismissed when all opens are dismissed', async () => {
    let clock = 1_700_000_000_000;
    const { store } = await makeStore(() => clock);
    const link = await store.create(
      { text: 'Check staging', expiresInMs: 60_000 },
      LOCAL,
    );

    await store.recordClientEvent(link.id, { kind: 'opened' }, LOCAL);
    await store.recordClientEvent(link.id, { kind: 'dismissed' }, LOCAL);
    let [listed] = await store.list(LOCAL);
    expect(listed.usageStage).toBe('dismissed');

    clock += 60_000;
    [listed] = await store.list(LOCAL);
    expect(listed.status).toBe('expired');
    expect(await store.getForRecipient(link.id)).toEqual({
      ok: false,
      code: 'prompt_link_expired',
      status: 'expired',
    });
  });

  it('rejects blank, command-like, oversized, and invalid parameter payloads', async () => {
    const { store } = await makeStore();
    await expect(store.create({ text: '   ' }, LOCAL)).rejects.toThrow(
      PromptLinkValidationError,
    );
    await expect(store.create({ text: ' /help' }, LOCAL)).rejects.toThrow(
      PromptLinkValidationError,
    );
    await expect(store.create({ text: '\u200B/help' }, LOCAL)).rejects.toThrow(
      PromptLinkValidationError,
    );
    await expect(store.create({ text: '\u200B\u2066' }, LOCAL)).rejects.toThrow(
      PromptLinkValidationError,
    );
    await expect(store.create({ text: '!rm -rf' }, LOCAL)).rejects.toThrow(
      PromptLinkValidationError,
    );
    await expect(
      store.create(
        { text: 'a'.repeat(MAX_PROMPT_LINK_TEXT_LENGTH + 1) },
        LOCAL,
      ),
    ).rejects.toThrow(PromptLinkValidationError);
    await expect(
      store.create({ text: 'ok', maxUses: 0 }, LOCAL),
    ).rejects.toThrow(PromptLinkValidationError);
    await expect(
      store.create({ text: 'ok', expiresInMs: -1 }, LOCAL),
    ).rejects.toThrow(PromptLinkValidationError);
  });
});
