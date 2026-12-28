/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Additive `runtime` members describing native session-scan helper health.
 * Kept beside the status report rather than inline so the report file stays
 * within its file-size ratchet.
 */
export interface DaemonNativeScannerRuntime {
  /**
   * Native session-scan helper health. Additive — older daemons omit this
   * field. `available: false` with `sessionScanShipped: true` marks a degraded
   * install that silently fell back to the JS scanners.
   * `sessionScanShipped: false` means the OS/arch is outside the native
   * platform matrix (e.g. freebsd), not a degraded install of a supported
   * target. Path-free by contract.
   */
  nativeScanner?: {
    available: boolean;
    disabled: boolean;
    sessionScanShipped: boolean;
    expectedPackage?: string;
    unavailableReason?: 'missing_package' | 'env_override' | 'retired';
    retired?: true;
    retiredReason?: string;
  };
}
