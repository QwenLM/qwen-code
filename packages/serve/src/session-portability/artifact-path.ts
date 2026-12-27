/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function isPortableArtifactPath(name: string) {
  const parts = name.split('/');
  return (
    name.length <= 4096 &&
    parts.length <= 64 &&
    parts.every(
      (part) =>
        part &&
        !/^(?:\.{1,2}|\.git|\.qwen|\.ssh|\.env(?:\..*)?|\.npmrc|\.netrc|\.aws|\.gnupg|\.config|\.vscode|\.idea|\.github|con|prn|aux|nul|(?:com|lpt)\d)(?:\..*)?$/i.test(
          part,
        ) &&
        !/[\\:]/.test(part) &&
        !/[. ]$/.test(part) &&
        ![...part].some((c) => c.charCodeAt(0) < 32),
    )
  );
}
