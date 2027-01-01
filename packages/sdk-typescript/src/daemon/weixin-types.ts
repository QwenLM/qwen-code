/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * WeChat login state. The credential is process-global (one account.json in
 * the daemon's home), so these views are served outside any workspace scope.
 * Neither carries the bot token: it is consumed by the daemon when it saves
 * the account and is never returned to a client.
 */
export interface DaemonWeixinAccountStatus {
  /** False once the daemon has disposed these routes; login is unavailable. */
  enabled: boolean;
  configured: boolean;
  userId?: string;
  savedAt?: string;
}

export interface DaemonWeixinLoginFlow {
  id: string;
  /** Not monotonic: `scanned` can return to `waiting` with a replacement QR. */
  status: 'waiting' | 'scanned' | 'ready' | 'expired' | 'error';
  /** Block-glyph QR rendering, absent when the encoder could not render it. */
  qrText?: string;
  /**
   * The URL the operator scans. A live status does not guarantee one: while
   * the daemon mints a replacement after an expiry the view has neither this
   * nor qrText, and terminal views have neither. Derive the scan prompt from
   * these two fields, never from `status`.
   */
  qrcodeUrl?: string;
  /** Set on the failure terminals only; `ready` carries none. */
  errorCode?: string;
}
