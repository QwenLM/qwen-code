/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { canonicalSessionPrUrl } from './session-pr-service.js';

type PrIdentity = { number: number; url: string };

export function prIdentityKey(pr: PrIdentity): string {
  return `${pr.number}\0${canonicalSessionPrUrl(pr.url)}`;
}

/** A number identifies a PR only when it has one distinct canonical URL. */
export function indexSessionPrs<T extends PrIdentity>(prs: readonly T[] = []) {
  const byKey = new Map<string, T>();
  for (const pr of prs) {
    byKey.set(prIdentityKey(pr), pr);
  }
  const soleByNumber = new Map<number, T | null>();
  for (const pr of byKey.values()) {
    soleByNumber.set(pr.number, soleByNumber.has(pr.number) ? null : pr);
  }
  return { byKey, soleByNumber };
}
