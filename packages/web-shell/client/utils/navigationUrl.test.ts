import { describe, expect, it } from 'vitest';
import { buildSessionLink, readNavigationUrl } from './navigationUrl';

describe('buildSessionLink', () => {
  const page = new URL(
    'https://user:pass@example.org/app/session/old?workspace=old&token=private&other=1#secret',
  );
  it('links to the row without forwarding user info, query or fragment', () => {
    const target = { sessionId: 'a/b', workspaceId: 'other workspace' };
    const link = buildSessionLink(page, target, '/app');
    expect(link).toBe(
      'https://example.org/app/session/a%2Fb?workspace=other+workspace',
    );
    expect(readNavigationUrl(new URL(link!), '/app')).toEqual({
      page: 'chat',
      ...target,
    });
  });
  it('keeps standalone sessions out of the active workspace', () => {
    expect(
      buildSessionLink(page, { sessionId: 'a', context: 'standalone' }, ''),
    ).toBe('https://example.org/session/a?context=standalone');
  });
  it('supports unscoped primary links only when explicitly opted in', () => {
    expect(buildSessionLink(page, { sessionId: 'a' }, '/app')).toBeUndefined();
    expect(
      buildSessionLink(page, { sessionId: 'a' }, '/app', {
        allowUnscopedPrimary: true,
      }),
    ).toBe('https://example.org/app/session/a');
  });
  it('rejects ambiguous, non-http and non-round-tripping targets', () => {
    const target = { sessionId: 'a', workspaceId: 'w' };
    expect(buildSessionLink(page, { sessionId: 'a' }, '')).toBeUndefined();
    expect(
      buildSessionLink(new URL('file:///tmp/index.html'), target, ''),
    ).toBeUndefined();
    expect(
      buildSessionLink(page, { ...target, sessionId: '..' }, ''),
    ).toBeUndefined();
    expect(
      buildSessionLink(new URL('?daemon=remote', page), target, ''),
    ).toBeUndefined();
    expect(
      buildSessionLink(
        page,
        { sessionId: 'a', workspaceId: 'w', context: 'live' },
        '/app',
      ),
    ).toBeUndefined();
    expect(
      buildSessionLink(
        page,
        { sessionId: 'a', workspaceId: 'w', context: 'standalone' },
        '/app',
      ),
    ).toBeUndefined();
  });
});
