import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionGroupPresetColor,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  partitionSessionsByColor,
  SESSION_GROUP_COLORS,
} from './sessionColorGroups';

function makeSession(
  sessionId: string,
  color?: DaemonSessionGroupPresetColor | null,
): DaemonSessionSummary {
  return { sessionId, workspaceCwd: '/tmp/project', color };
}

describe('partitionSessionsByColor', () => {
  it('returns non-empty color sections in palette order', () => {
    const blue = makeSession('blue', 'blue');
    const red = makeSession('red', 'red');
    const secondBlue = makeSession('second-blue', 'blue');
    const plain = makeSession('plain');

    const result = partitionSessionsByColor(
      [blue, plain, red, secondBlue],
      true,
    );

    expect(SESSION_GROUP_COLORS).toEqual([
      'red',
      'orange',
      'yellow',
      'green',
      'blue',
      'purple',
    ]);
    expect(
      result.colorSections.map((section) => ({
        id: section.id,
        sessionIds: section.sessions.map((session) => session.sessionId),
      })),
    ).toEqual([
      { id: 'color:red', sessionIds: ['red'] },
      { id: 'color:blue', sessionIds: ['blue', 'second-blue'] },
    ]);
    expect(result.remainingSessions).toEqual([plain]);
  });

  it('keeps every session in original order when organization is disabled', () => {
    const sessions = [
      makeSession('blue', 'blue'),
      makeSession('plain'),
      makeSession('red', 'red'),
    ];

    const result = partitionSessionsByColor(sessions, false);

    expect(result.colorSections).toEqual([]);
    expect(result.remainingSessions).toEqual(sessions);
  });

  it('leaves unknown runtime colors in the remaining sessions', () => {
    const malformed = {
      ...makeSession('malformed'),
      color: 'not-a-preset',
    } as DaemonSessionSummary;

    const result = partitionSessionsByColor([malformed], true);

    expect(result.colorSections).toEqual([]);
    expect(result.remainingSessions).toEqual([malformed]);
  });
});
