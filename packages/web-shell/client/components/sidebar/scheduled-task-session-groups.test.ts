import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  getScheduledTaskRunTitle,
  getScheduledTaskSessionGroup,
  partitionScheduledTaskSessions,
} from './scheduled-task-session-groups';

describe('getScheduledTaskSessionGroup', () => {
  it('uses the task id and removes the generated run-time suffix', () => {
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'run-1',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
        displayName: 'Review PRs · 08-31 09:30',
      } as DaemonSessionSummary),
    ).toEqual({
      id: 'scheduled-task:task-1',
      label: 'Review PRs',
    });
  });

  it('falls back to the task id when the display name is missing or blank', () => {
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'run-1',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
      } as DaemonSessionSummary),
    ).toEqual({ id: 'scheduled-task:task-1', label: 'task-1' });
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'run-1',
        sourceType: 'default',
        sourceId: 'scheduled_task_run:task-1',
        displayName: '   ',
      } as DaemonSessionSummary),
    ).toEqual({ id: 'scheduled-task:task-1', label: 'task-1' });
  });

  it('does not group ordinary or malformed sessions', () => {
    const base = { sessionId: 'run-1', sourceType: 'default' };
    expect(
      getScheduledTaskSessionGroup(base as DaemonSessionSummary),
    ).toBeUndefined();
    expect(
      getScheduledTaskSessionGroup({
        ...base,
        sourceId: 'scheduled_task_run:',
      } as DaemonSessionSummary),
    ).toBeUndefined();
    expect(
      getScheduledTaskSessionGroup({
        ...base,
        sourceType: 'channel',
        sourceId: 'scheduled_task_run:task-1',
      } as DaemonSessionSummary),
    ).toBeUndefined();
  });

  it('groups a bound controller session under its task id', () => {
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'bound-1',
        sourceType: 'scheduled_task',
        sourceId: 'task-1',
        displayName: 'Hourly review',
      } as DaemonSessionSummary),
    ).toEqual({ id: 'scheduled-task:task-1', label: 'Hourly review' });
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'bound-1',
        sourceType: 'scheduled_task',
        sourceId: 'task-1',
      } as DaemonSessionSummary),
    ).toEqual({ id: 'scheduled-task:task-1', label: 'task-1' });
    expect(
      getScheduledTaskSessionGroup({
        sessionId: 'bound-1',
        sourceType: 'scheduled_task',
      } as DaemonSessionSummary),
    ).toBeUndefined();
  });
});

describe('getScheduledTaskRunTitle', () => {
  it('leaves only the run time when the header already shows the task', () => {
    const title = getScheduledTaskRunTitle(
      'Hourly review · 08-31 09:30',
      'Hourly review',
    );
    expect(title).toEqual({
      label: '08-31 09:30',
      srPrefix: 'Hourly review · ',
    });
  });

  it.each([
    ['a renamed run', 'Investigate flake', 'Hourly review'],
    ['a run from before a retitle', 'Old title · 08-31 09:30', 'New title'],
    ['a row outside a task group', 'Hourly review · 08-31 09:30', undefined],
  ])('shows the full name of %s', (_case, name, taskLabel) => {
    expect(getScheduledTaskRunTitle(name, taskLabel)).toEqual({ label: name });
  });
});

describe('partitionScheduledTaskSessions', () => {
  const run = (sessionId: string, displayName: string) =>
    ({
      sessionId,
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      displayName,
    }) as DaemonSessionSummary;
  const partition = (...sessions: DaemonSessionSummary[]) => {
    const { scheduledSections, otherSessions } =
      partitionScheduledTaskSessions(sessions);
    return {
      sections: scheduledSections.map(({ id, label, sessions: members }) => ({
        id,
        label,
        members: members.map((session) => session.sessionId),
      })),
      others: otherSessions.map((session) => session.sessionId),
    };
  };

  it('prefers the generated task title over a rename regardless of order', () => {
    const renamed = run('run-1', 'Investigate flake');
    const generated = run('run-2', 'Hourly review · 08-31 09:30');
    const section = { id: 'scheduled-task:task-1', label: 'Hourly review' };
    expect(partition(renamed, generated).sections).toEqual([
      { ...section, members: ['run-1', 'run-2'] },
    ]);
    expect(partition(generated, renamed).sections).toEqual([
      { ...section, members: ['run-2', 'run-1'] },
    ]);
  });

  it('treats a rename matching the suffix shape as a generated name', () => {
    // Pins the known limit documented above SCHEDULED_TASK_RUN_TIME_SUFFIX
    // in scheduled-task-session-groups.ts:
    // shape-based classification cannot tell such a rename from a generated
    // run name, so it outranks other renames and loses its suffix.
    const { sections } = partition(
      run('run-1', 'Investigate flake'),
      run('run-2', 'Follow-up · 08-31 09:30'),
    );
    expect(sections[0]?.label).toBe('Follow-up');
  });

  it('keeps the first rename as the label when no run carries the generated shape', () => {
    const { sections } = partition(
      run('run-1', 'First rename'),
      run('run-2', 'Second rename'),
    );
    expect(sections[0]?.label).toBe('First rename');
    expect(sections[0]?.members).toHaveLength(2);
  });

  it('lists a sub-session with the run that started it, in any order', () => {
    const child = {
      sessionId: 'child',
      displayName: 'Check one repository',
      sourceType: 'default',
      parentSessionId: 'run-1',
    } as DaemonSessionSummary;
    const own = {
      sessionId: 'own',
      displayName: 'Own',
    } as DaemonSessionSummary;
    const ownChild = {
      ...child,
      sessionId: 'own-child',
      parentSessionId: 'own',
    };
    expect(
      partition(child, own, ownChild, run('run-1', 'Review · 08-31 09:30')),
    ).toEqual({
      sections: [
        {
          id: 'scheduled-task:task-1',
          label: 'Review',
          members: ['run-1', 'child'],
        },
      ],
      others: ['own', 'own-child'],
    });
  });
});
