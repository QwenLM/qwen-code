/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionClient,
  DaemonSessionTeamQuery,
  DaemonSessionTeamResponse,
} from '@qwen-code/sdk/daemon';
import { withActionTimeout } from '../timing.js';
import { extractHttpStatus } from './httpErrors.js';

export function createTeamSessionActions(sessionRef: {
  current: DaemonSessionClient | undefined;
}) {
  return {
    async getTeam(
      query?: DaemonSessionTeamQuery,
    ): Promise<DaemonSessionTeamResponse> {
      const session = sessionRef.current;
      if (!session || typeof session.team !== 'function') {
        return { state: 'not_found', team: null };
      }
      try {
        return await withActionTimeout(
          session.team(query),
          'Load agent team timed out',
        );
      } catch (error) {
        const status = extractHttpStatus(error);
        if (status === 404 || status === 405 || status === 501) {
          return { state: 'not_found', team: null };
        }
        throw error;
      }
    },
  };
}
