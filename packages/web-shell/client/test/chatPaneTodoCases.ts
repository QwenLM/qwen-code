import { describe, expect, it } from 'vitest';

export function registerPaneTodoCases(
  mount: (
    messages: never[],
    options?: { active?: boolean; catchingUp?: boolean },
  ) => HTMLElement,
  testid: (id: string) => HTMLElement | null,
) {
  describe('pane floating todo panel (#13353)', () => {
    const todoGroupMessage = (
      todos: Array<{ id: string; content: string; status: string }>,
    ) =>
      [
        { id: 'm1', role: 'user', content: 'hi' },
        {
          id: 'm2',
          timestamp: 1,
          role: 'tool_group',
          tools: [
            {
              id: 'tool-1',
              callId: 'tool-1',
              toolName: 'todo_write',
              kind: 'think',
              status: 'completed',
              args: { todos },
            },
          ],
        },
      ] as never[];

    it("shows the pane's own session todos as a floating chip", () => {
      const messages = todoGroupMessage([
        { id: 'a', content: 'First step', status: 'in_progress' },
        { id: 'b', content: 'Second step', status: 'pending' },
      ]);
      const container = mount(messages);

      expect(container.textContent).toContain('Step 1 / 2');
      // The hover detail carries the full list for the pane's session.
      expect(container.textContent).toContain('First step');
      expect(container.textContent).toContain('Second step');
      // The chip overlays the transcript, so the pane root must publish the
      // inset var that MessageList consumes as bottom clearance.
      expect(
        testid('chat-pane')!.style.getPropertyValue(
          '--web-shell-bottom-panel-inset',
        ),
      ).toBe('40px');
    });

    it('spins the in-progress row only while an activity source is live', () => {
      const messages = todoGroupMessage([
        { id: 'a', content: 'First step', status: 'in_progress' },
        { id: 'b', content: 'Second step', status: 'pending' },
      ]);
      // No streaming, no daemon prompt — only the session work-state bridge
      // reports activity.
      const container = mount(messages, { active: true });

      expect(
        container.querySelectorAll('[class*="loadingIcon"]').length,
      ).toBeGreaterThan(0);
      expect(container.textContent).not.toContain('◐');
    });

    it('shows static status icons when no activity source is live', () => {
      const messages = todoGroupMessage([
        { id: 'a', content: 'First step', status: 'in_progress' },
        { id: 'b', content: 'Second step', status: 'pending' },
      ]);
      const container = mount(messages);

      expect(container.querySelectorAll('[class*="loadingIcon"]')).toHaveLength(
        0,
      );
      expect(container.textContent).toContain('◐');
    });

    it('feeds the pane transcript the todo contexts of its own messages', () => {
      const messages = [
        ...todoGroupMessage([
          { id: 'a', content: 'First step', status: 'in_progress' },
          { id: 'b', content: 'Second step', status: 'pending' },
        ]),
        {
          id: 'm3',
          timestamp: 2,
          role: 'tool_group',
          tools: [
            {
              id: 'tool-2',
              callId: 'tool-2',
              toolName: 'todo_write',
              kind: 'think',
              status: 'completed',
              args: {
                todos: [
                  { id: 'a', content: 'First step', status: 'completed' },
                  { id: 'b', content: 'Second step', status: 'completed' },
                ],
              },
            },
          ],
        },
      ] as never[];
      mount(messages);

      // Two witnessed snapshots, keyed by tool callId, with the witnessed
      // started/completed transitions — computed from the pane's messages.
      expect(
        JSON.parse(
          testid('pane-messages')!.getAttribute('data-todo-timeline')!,
        ),
      ).toEqual([
        ['tool-1', [['started', 'a']]],
        [
          'tool-2',
          [
            ['completed', 'a'],
            ['completed', 'b'],
          ],
        ],
      ]);
      expect(
        testid('pane-messages')!.getAttribute('data-todo-details'),
      ).not.toBe('0');
    });

    it('stays hidden while the pane transcript catches up', () => {
      const messages = todoGroupMessage([
        { id: 'a', content: 'First step', status: 'in_progress' },
        { id: 'b', content: 'Second step', status: 'pending' },
      ]);
      const container = mount(messages, { catchingUp: true });

      expect(container.textContent).not.toContain('Step 1 / 2');
    });

    it('hides once every todo of the pane session is completed', () => {
      const messages = todoGroupMessage([
        { id: 'a', content: 'First step', status: 'completed' },
        { id: 'b', content: 'Second step', status: 'completed' },
      ]);
      const container = mount(messages);

      // The panel is unmounted entirely, not merely emptied of its counter.
      expect(container.textContent).not.toContain('Step ');
      expect(container.textContent).not.toContain('First step');
      expect(container.textContent).not.toContain('Second step');
    });

    it('stays hidden when the pane session has no todos', () => {
      const container = mount([]);

      expect(container.textContent).not.toContain('Step ');
      expect(
        testid('chat-pane')!.style.getPropertyValue(
          '--web-shell-bottom-panel-inset',
        ),
      ).toBe('');
    });
  });
}
