/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AutoApprovalReviews } from '../permissions/auto-approval.js';

export function createAutoApprovalReviews(
  notify: () => void,
): AutoApprovalReviews {
  return new AutoApprovalReviews(notify);
}
