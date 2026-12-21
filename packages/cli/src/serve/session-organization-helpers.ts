/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';

export function createSessionOrganizationService(
  workspaceCwd: string,
): SessionOrganizationService {
  return new SessionOrganizationService(workspaceCwd, (message) => {
    writeStderrLine(`qwen serve: session-org: ${message}`);
  });
}
