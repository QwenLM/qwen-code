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

  it('refuses recordSent on revoked, expired, exhausted, or scope-mismatched links and isolates owner quotas', async () => {
    let clock = 1_700_000_000_000;
    const { storagePath, store } = await makeStore(() => clock);

    const scoped = await store.create(
      {
        text: 'Scoped one-time prompt',
        workspaceId: 'ws-a',
        sessionId: 'sess-1',
        maxUses: 1,
        expiresInMs: 60_000,
      },
      ALICE,
    );

    // Scope mismatch rejected for both client events and sent attribution.
    expect(
      await store.recordClientEvent(
        scoped.id,
        { kind: 'opened', workspaceId: 'ws-b', sessionId: 'sess-1' },
        BOB,
      ),
    ).toEqual({ ok: false, code: 'prompt_link_scope_mismatch' });
    expect(
      await store.recordSent({
        id: scoped.id,
        actor: BOB,
        sessionId: 'sess-2',
        workspaceId: 'ws-a',
        promptId: 'p-wrong-session',
      }),
    ).toBe(false);

    // First valid send succeeds and exhausts the one-time link.
    expect(
      await store.recordSent({
        id: scoped.id,
        actor: BOB,
        sessionId: 'sess-1',
        workspaceId: 'ws-a',
        promptId: 'p-1',
      }),
    ).toBe(true);
    // Second distinct send after exhaustion does not increment sentCount past maxUses.
    expect(
      await store.recordSent({
        id: scoped.id,
        actor: BOB,
        sessionId: 'sess-1',
        workspaceId: 'ws-a',
        promptId: 'p-2',
      }),
    ).toBe(false);
    const [afterExhaust] = await store.list(ALICE);
    expect(afterExhaust.sentCount).toBe(1);

    // Revoked and expired links ignore recordSent.
    const toRevoke = await store.create({ text: 'Will revoke' }, ALICE);
    await store.revoke(toRevoke.id, ALICE);
    expect(
      await store.recordSent({
        id: toRevoke.id,
        actor: BOB,
        sessionId: 'sess-9',
        promptId: 'p-revoked',
      }),
    ).toBe(false);

    const toExpire = await store.create(
      { text: 'Will expire', expiresInMs: 1_000 },
      ALICE,
    );
    clock += 1_000;
    expect(
      await store.recordSent({
        id: toExpire.id,
        actor: BOB,
        sessionId: 'sess-9',
        promptId: 'p-expired',
      }),
    ).toBe(false);

    // Malformed event entries on disk are safely skipped without crashing.
    const disk = JSON.parse(await fs.readFile(storagePath, 'utf8')) as {
      schemaVersion: 1;
      links: Array<Record<string, unknown>>;
    };
    disk.links.push({
      ...disk.links[0],
      id: 'corruptEventsLink1234',
      events: [{ kind: 'opened', at: 1, actor: null }],
    });
    await fs.writeFile(storagePath, JSON.stringify(disk), 'utf8');
    const reloaded = new PromptLinkStore({ storagePath, now: () => clock });
    const reloadedLinks = await reloaded.list(ALICE);
    expect(
      reloadedLinks.some((item) => item.id === 'corruptEventsLink1234'),
    ).toBe(false);

    // Bob spamming >100 links prunes only Bob's links and never evicts Alice's active links.
    const aliceActive = await store.create({ text: 'Alice stays' }, ALICE);
    let lastBobLinkId = '';
    for (let i = 0; i < 105; i += 1) {
      lastBobLinkId = (await store.create({ text: `Bob spam ${i}` }, BOB)).id;
    }
    const bobLinks = await store.list(BOB);
    expect(bobLinks.length).toBe(100);
    // Same-millisecond creation must never evict the just-created entry.
    expect(bobLinks.some((item) => item.id === lastBobLinkId)).toBe(true);
    expect(
      (await store.list(ALICE)).some((item) => item.id === aliceActive.id),
    ).toBe(true);
  });

  it('rejects a new owner at global 500 active capacity instead of returning a dead link, and survives event-ring eviction for promptId dedup', async () => {
    let clock = 1_700_000_000_000;
    const { storagePath, store } = await makeStore(() => clock);

    // Fill all 500 global slots with 5 distinct OAuth owners (100 active links each).
    const owners: DaemonPromptLinkActor[] = Array.from(
      { length: 5 },
      (_, idx) => ({
        kind: 'oauth',
        providerId: 'github',
        subject: `owner-${idx}`,
        displayName: `owner-${idx}`,
      }),
    );
    let revocableId = '';
    for (const owner of owners) {
      for (let i = 0; i < 100; i += 1) {
        clock += 1;
        const created = await store.create(
          { text: `${owner.displayName}-${i}` },
          owner,
        );
        if (!revocableId) revocableId = created.id;
      }
    }

    const sixthOwner: DaemonPromptLinkActor = {
      kind: 'oauth',
      providerId: 'github',
      subject: 'owner-6',
      displayName: 'owner-6',
    };

    // 6th owner cannot evict other owners' active links and must not get a dead link.
    await expect(
      store.create({ text: 'Sixth owner first link' }, sixthOwner),
    ).rejects.toMatchObject({ code: 'prompt_link_capacity_reached' });
    expect(await store.list(sixthOwner)).toEqual([]);

    // Existing owner at global cap can still replace their own oldest active link.
    clock += 1;
    const replacement = await store.create(
      { text: 'Owner 0 replacement' },
      owners[0],
    );
    expect((await store.getForRecipient(replacement.id)).ok).toBe(true);
    expect((await store.list(owners[0])).length).toBe(100);

    // Once any link becomes inactive (revoked), a new owner can take its slot.
    const activeOwner0 = (await store.list(owners[0]))[0];
    await store.revoke(activeOwner0.id, owners[0]);
    clock += 1;
    const sixthCreated = await store.create(
      { text: 'Sixth owner succeeds after revoke' },
      sixthOwner,
    );
    expect((await store.getForRecipient(sixthCreated.id)).ok).toBe(true);

    // promptId deduplication survives >50 subsequent events AND disk reload.
    expect(
      await store.recordSent({
        id: sixthCreated.id,
        actor: BOB,
        sessionId: 'sess-1',
        promptId: 'prompt-dedup-1',
      }),
    ).toBe(true);
    for (let i = 0; i < 55; i += 1) {
      clock += 1;
      await store.recordClientEvent(sixthCreated.id, { kind: 'opened' }, BOB);
    }
    const beforeReplay = (await store.list(sixthOwner))[0];
    expect(beforeReplay.events.length).toBe(50);
    expect(
      beforeReplay.events.some(
        (e) => e.kind === 'sent' && e.promptId === 'prompt-dedup-1',
      ),
    ).toBe(false);

    // Reload from disk to prove sentPromptIds is persisted, not only in memory.
    const reloaded = new PromptLinkStore({ storagePath, now: () => clock });
    expect(
      await reloaded.recordSent({
        id: sixthCreated.id,
        actor: BOB,
        sessionId: 'sess-1',
        promptId: 'prompt-dedup-1',
      }),
    ).toBe(true);
    const afterReplay = (await reloaded.list(sixthOwner))[0];
    expect(afterReplay.sentCount).toBe(1);
    expect(afterReplay.events.some((e) => e.kind === 'sent')).toBe(false);
  });

  it('hydrates sentPromptIds from legacy disk files and caps persisted sentPromptIds at 1,000 entries', async () => {
    let clock = 1_700_000_000_000;
    const { storagePath, store } = await makeStore(() => clock);
    const created = await store.create({ text: 'Legacy backfill link' }, ALICE);
    expect(
      await store.recordSent({
        id: created.id,
        actor: BOB,
        sessionId: 'sess-legacy',
        promptId: 'legacy-prompt-1',
      }),
    ).toBe(true);

    // Strip sentPromptIds on disk to simulate an older file before the field existed.
    const legacyDisk = JSON.parse(await fs.readFile(storagePath, 'utf8')) as {
      schemaVersion: 1;
      links: Array<Record<string, unknown>>;
    };
    delete legacyDisk.links[0]['sentPromptIds'];
    await fs.writeFile(storagePath, JSON.stringify(legacyDisk), 'utf8');

    const hydratedStore = new PromptLinkStore({
      storagePath,
      now: () => clock,
    });
    // Push 55 opened events to evict the legacy sent event from the 50-event ring.
    for (let i = 0; i < 55; i += 1) {
      clock += 1;
      await hydratedStore.recordClientEvent(
        created.id,
        { kind: 'opened' },
        BOB,
      );
    }
    const beforeLegacyReplay = (await hydratedStore.list(ALICE))[0];
    expect(beforeLegacyReplay.events.some((e) => e.kind === 'sent')).toBe(
      false,
    );
    expect(
      await hydratedStore.recordSent({
        id: created.id,
        actor: BOB,
        sessionId: 'sess-legacy',
        promptId: 'legacy-prompt-1',
      }),
    ).toBe(true);
    expect((await hydratedStore.list(ALICE))[0].sentCount).toBe(1);

    // Seed 999 sentPromptIds on disk, reload, then record 2 more distinct sends and verify the 1,000 cap.
    const capDisk = JSON.parse(await fs.readFile(storagePath, 'utf8')) as {
      schemaVersion: 1;
      links: Array<Record<string, unknown>>;
    };
    capDisk.links[0]['sentPromptIds'] = Array.from(
      { length: 999 },
      (_, idx) => `seed-p-${idx}`,
    );
    await fs.writeFile(storagePath, JSON.stringify(capDisk), 'utf8');

    const cappedStore = new PromptLinkStore({
      storagePath,
      now: () => clock,
    });
    expect(
      await cappedStore.recordSent({
        id: created.id,
        actor: BOB,
        sessionId: 'sess-legacy',
        promptId: 'new-p-1000',
      }),
    ).toBe(true);
    expect(
      await cappedStore.recordSent({
        id: created.id,
        actor: BOB,
        sessionId: 'sess-legacy',
        promptId: 'new-p-1001',
      }),
    ).toBe(true);
    const persisted = JSON.parse(await fs.readFile(storagePath, 'utf8')) as {
      schemaVersion: 1;
      links: Array<{ id: string; sentPromptIds?: string[] }>;
    };
    const ids = persisted.links.find((l) => l.id === created.id)?.sentPromptIds;
    expect(ids).toHaveLength(1000);
    expect(ids?.[0]).toBe('seed-p-1');
    expect(ids?.at(-1)).toBe('new-p-1001');
  });
});
