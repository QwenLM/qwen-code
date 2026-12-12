/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, vi } from 'vitest';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type {
  ManagedHookCatalog,
  ManagedHookControl,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { parseHookRegistration } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-record.js';
import { HostedHookSession } from '../hosted-hook-session.js';

export async function verifyLegacyHookRegistration(
  hooks: HostedHookSession,
  session: ManagedSession,
  pin: { catalogId: string; catalogRevision: number; definitionDigest: string },
  catalog: ManagedHookCatalog,
  options: { baseUrl: string; token: string },
  requests: ManagedHookControl[],
) {
  await hooks.ensureReady();
  const saved = session.authority
    .extensionRecordsInDomain('hook_registration')
    .at(-1)!;
  const original = parseHookRegistration(saved.record);
  const legacy = { ...pin, catalogRevision: Number.MAX_SAFE_INTEGER };
  const run = {
    ...original.run,
    definition: {
      ...original.run.definition!,
      definitionRevision: legacy.catalogRevision,
    },
  };
  const oldCatalog = { ...catalog, ...legacy };
  const record = {
    ...original,
    catalogRevision: legacy.catalogRevision,
    run,
    catalogRef: await session.resources.publish(
      'managed-hook-catalog',
      Buffer.from(JSON.stringify(oldCatalog)),
    ),
  };
  expect(() => parseHookRegistration(record)).toThrow();
  const stored = { ...saved, record, run };
  const recordsInDomain = session.authority.extensionRecordsInDomain.bind(
    session.authority,
  );
  const recordById = session.authority.extensionRecord.bind(session.authority);
  vi.spyOn(session.authority, 'extensionRecordsInDomain').mockImplementation(
    (domain) =>
      domain === 'hook_registration' ? [stored] : recordsInDomain(domain),
  );
  vi.spyOn(session.authority, 'extensionRecord').mockImplementation(
    (domain, id) =>
      domain === 'hook_registration' && id === record.registrationId
        ? stored
        : recordById(domain, id),
  );
  const reopened = new HostedHookSession(options, session, legacy);
  await reopened.ensureReady();
  expect(reopened.selectedPin).toEqual(legacy);
  expect(reopened.getCatalog()).toEqual(oldCatalog);
  expect(
    requests.filter((request) => request.kind === 'hook-catalog'),
  ).toHaveLength(1);
}
