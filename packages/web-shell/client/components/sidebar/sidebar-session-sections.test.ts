import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { buildSessionSections } from './sidebar-session-sections';

const session = (
  sessionId: string,
  extra: Partial<DaemonSessionSummary> = {},
) =>
  ({
    sessionId,
    displayName: sessionId,
    sourceType: 'default',
    ...extra,
  }) as DaemonSessionSummary;
const run = session('run', { sourceId: 'scheduled_task_run:task-1' });

function sections(
  sessions: DaemonSessionSummary[],
  groups: Array<{ id: string; name: string; color: 'blue' }> = [],
) {
  return buildSessionSections(sessions, {
    groups: groups as never,
    organizationEnabled: true,
    colorLabel: (color) => color,
    ungroupedLabel: 'Ungrouped',
  }).map(({ id, hideHeader }) => (hideHeader ? `${id} (no header)` : id));
}

describe('buildSessionSections', () => {
  it('lists own sessions without a header, before scheduled tasks', () => {
    expect(sections([run, session('own')])).toEqual([
      'recent (no header)',
      'scheduled-task:task-1',
    ]);
  });

  it('keeps the Ungrouped header once a color or named group exists', () => {
    expect(
      sections([run, session('own'), session('red', { color: 'red' })]),
    ).toEqual(['color:red', 'recent', 'scheduled-task:task-1']);
    expect(
      sections(
        [run, session('own')],
        [{ id: 'g', name: 'Empty group', color: 'blue' }],
      ),
    ).toEqual(['group:g', 'recent', 'scheduled-task:task-1']);
  });

  it.each([
    ['color', { color: 'red' as const }, 'color:red'],
    ['named group', { groupId: 'g' }, 'group:g'],
  ])(
    'lists a sub-session with a run placed in a %s, unless it has its own place',
    (_kind, place, sectionId) => {
      const child = session('child', { parentSessionId: 'run' });
      const placedChild = session('placed-child', {
        parentSessionId: 'run',
        color: 'green',
      });
      const parent = session('parent', place);
      const ownChild = session('own-child', { parentSessionId: 'parent' });
      const members = Object.fromEntries(
        buildSessionSections(
          [child, placedChild, ownChild, { ...run, ...place }, parent],
          {
            groups: [{ id: 'g', name: 'Group', color: 'blue' }] as never,
            organizationEnabled: true,
            colorLabel: (color) => color,
            ungroupedLabel: 'Ungrouped',
          },
        ).map(({ id, sessions }) => [id, sessions.map((s) => s.sessionId)]),
      );
      expect(members[sectionId]).toEqual(['run', 'parent', 'child']);
      expect(members['color:green']).toEqual(['placed-child']);
      expect(members['recent']).toEqual(['own-child']);
    },
  );

  it('needs no sections when there is nothing to tell apart', () => {
    expect(sections([session('own')])).toEqual([]);
  });
});
