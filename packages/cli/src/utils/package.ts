/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PackageJson as BasePackageJson } from 'read-package-up';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';

export type PackageJson = BasePackageJson & {
  config?: {
    sandboxImageUri?: string;
  };
};

const __dirname = resolveBundleDir(import.meta.url);

// null once the lookup found no manifest, as in a bundle deployed on its own.
// Hosted Harness asks on every Turn, so a miss must not repeat the search.
let packageJson: PackageJson | null | undefined;

export async function getPackageJson(): Promise<PackageJson | undefined> {
  if (packageJson !== undefined) {
    return packageJson ?? undefined;
  }

  const { readPackageUp } = await import('read-package-up');
  const result = await readPackageUp({ cwd: __dirname });
  // TODO: Maybe bubble a missing manifest up as an error.
  packageJson = result?.packageJson ?? null;
  return packageJson ?? undefined;
}
