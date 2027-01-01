import { expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

it('passes automatic recap through without changing manual requests or results', async () => {
  const result = {
    sessionId: 'live',
    recap: 'OK',
    outcome: 'success',
    contentVersion: 'version',
  };
  const session = {
    ...createMockSession('live'),
    recap: vi.fn().mockResolvedValue(result),
  };
  const { actions } = createActionsHarness({ session });
  expect(await actions.recapSession({ trigger: 'automatic' })).toEqual(result);
  expect(session.recap).toHaveBeenCalledWith({ trigger: 'automatic' });
  await actions.recapSession();
  expect(session.recap).toHaveBeenLastCalledWith(undefined);
});
