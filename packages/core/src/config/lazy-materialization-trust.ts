/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from './config.js';

const pathTrustChecks = new WeakMap<Config, (candidate: string) => boolean>();

export function setLazyMaterializationPathTrust(
  config: Config,
  check: (candidate: string) => boolean,
): void {
  pathTrustChecks.set(config, check);
}

export function configureLazyMaterializationPathTrust(
  config: Config,
  enabled: boolean,
  loadTrustedFolders: () => {
    isPathTrusted(candidate: string): boolean | undefined;
  },
): void {
  if (!enabled) return;
  pathTrustChecks.set(
    config,
    (candidate) => loadTrustedFolders().isPathTrusted(candidate) === true,
  );
}

export function isLazyMaterializationPathTrusted(
  config: Config,
  candidate: string,
): boolean {
  const check = pathTrustChecks.get(config);
  return check ? check(candidate) === true : true;
}
