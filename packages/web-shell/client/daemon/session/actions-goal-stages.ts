import type {
  DaemonSessionClient,
  DaemonSessionGoalStageAckRequest,
  DaemonSessionGoalStagesResponse,
} from '@qwen-code/sdk/daemon';
import { withActionTimeout } from '../timing.js';
import { extractHttpStatus } from './httpErrors.js';

export function createGoalStageSessionActions(sessionRef: {
  current: DaemonSessionClient | undefined;
}) {
  return {
    async getGoalStages(): Promise<DaemonSessionGoalStagesResponse> {
      const session = sessionRef.current;
      if (!session || typeof session.goalStages !== 'function') {
        return { stages: [] };
      }
      try {
        return await withActionTimeout(
          session.goalStages(),
          'Load goal stages timed out',
        );
      } catch (error) {
        const status = extractHttpStatus(error);
        if (status === 404 || status === 405 || status === 501) {
          return { stages: [] };
        }
        throw error;
      }
    },

    async acknowledgeGoalStage(
      request?: DaemonSessionGoalStageAckRequest,
    ): Promise<DaemonSessionGoalStagesResponse | undefined> {
      const session = sessionRef.current;
      if (!session || typeof session.acknowledgeGoalStage !== 'function') {
        return undefined;
      }
      try {
        return await withActionTimeout(
          session.acknowledgeGoalStage(request),
          'Acknowledge goal stage timed out',
        );
      } catch (error) {
        const status = extractHttpStatus(error);
        if (status === 404 || status === 405 || status === 501) {
          return undefined;
        }
        throw error;
      }
    },
  };
}
