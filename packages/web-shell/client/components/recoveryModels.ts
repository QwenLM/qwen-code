import type { RecoveryModels } from './TurnModelSwitch';

export function buildRecoveryModels(
  enabled: boolean,
  client: RecoveryModels['client'],
  models: RecoveryModels['models'],
  lock: RecoveryModels['lock'],
  refreshModels: () => Promise<unknown>,
): RecoveryModels | undefined {
  if (!enabled) return undefined;
  return {
    client,
    models,
    lock,
    refreshContext: () => {
      void refreshModels().catch(() => undefined);
    },
  };
}
