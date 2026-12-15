import { describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

describe('Deferred approval mode on prompt dispatch', () => {
  it('applies approvalMode before dispatching prompt and notifies once server confirms', async () => {
    const order: string[] = [];
    const session = createMockSession('session-deferred-mode');
    session.client.setSessionApprovalMode.mockImplementation(async () => {
      order.push('setApprovalMode');
      return {
        sessionId: 'session-deferred-mode',
        mode: 'auto',
        previous: 'default',
        persisted: false,
      };
    });
    session.submitPrompt.mockImplementation(async () => {
      order.push('submitPrompt');
      return { promptId: 'prompt-deferred-1' };
    });
    const onApprovalModeApplied = vi.fn(() => {
      order.push('onApprovalModeApplied');
    });
    const h = createActionsHarness({ session });

    const pending = h.actions.sendPrompt('run query', {
      approvalMode: 'auto',
      planMode: false,
      onApprovalModeApplied,
    });
    await vi.waitFor(() =>
      expect(
        h.activePromptsRef.current.get('session-deferred-mode')?.resolve,
      ).toBeTypeOf('function'),
    );
    h.activePromptsRef.current
      .get('session-deferred-mode')
      ?.resolve?.({ stopReason: 'end_turn' });
    await pending;

    expect(session.client.setSessionApprovalMode).toHaveBeenCalledWith(
      'session-deferred-mode',
      'auto',
      expect.objectContaining({ planMode: false }),
    );
    expect(order).toEqual([
      'setApprovalMode',
      'onApprovalModeApplied',
      'submitPrompt',
    ]);
    expect(h.getConnection().currentMode).toBe('auto');
  });

  it('blocks prompt dispatch and skips optimistic user message when applying approvalMode fails with SESSION_BUSY', async () => {
    const session = createMockSession('session-deferred-busy');
    session.client.setSessionApprovalMode.mockRejectedValue(
      new DaemonHttpError(409, { code: 'SESSION_BUSY' }, 'SESSION_BUSY'),
    );
    const addNotice = vi.fn();
    const onApprovalModeApplied = vi.fn();
    const onAdmissionStarted = vi.fn();
    const h = createActionsHarness({ session, addNotice });

    await expect(
      h.actions.sendPrompt('next question', {
        approvalMode: 'auto',
        planMode: false,
        onApprovalModeApplied,
        onAdmissionStarted,
      }),
    ).rejects.toThrow();

    expect(session.submitPrompt).not.toHaveBeenCalled();
    expect(onApprovalModeApplied).not.toHaveBeenCalled();
    expect(onAdmissionStarted).not.toHaveBeenCalled();
    expect(h.store.appendLocalUserMessage).not.toHaveBeenCalled();
    expect(addNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'set_approval_mode',
      }),
    );
  });
});
