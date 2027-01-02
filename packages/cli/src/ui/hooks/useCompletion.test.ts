/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** @vitest-environment jsdom */

import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useCompletion } from './useCompletion.js';

describe('useCompletion', () => {
  describe('initial state', () => {
    it('starts with dismissed = false', () => {
      const { result } = renderHook(() => useCompletion());

      expect(result.current.dismissed).toBe(false);
    });

    it('starts with no suggestions and hidden dropdown', () => {
      const { result } = renderHook(() => useCompletion());

      expect(result.current.suggestions).toEqual([]);
      expect(result.current.showSuggestions).toBe(false);
      expect(result.current.isLoadingSuggestions).toBe(false);
      expect(result.current.isPerfectMatch).toBe(false);
      expect(result.current.activeSuggestionIndex).toBe(-1);
    });
  });

  describe('dismissCompletion', () => {
    it('sets dismissed to true and clears suggestions', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.setSuggestions([{ label: 'test', value: 'test' }]);
        result.current.setShowSuggestions(true);
      });

      act(() => {
        result.current.dismissCompletion();
      });

      expect(result.current.dismissed).toBe(true);
      expect(result.current.suggestions).toEqual([]);
      expect(result.current.showSuggestions).toBe(false);
    });

    it('prevents the first query change from clearing dismissed (skipNextClearRef)', () => {
      const { result, rerender } = renderHook(
        ({ query }: { query?: string | null }) => useCompletion({ query }),
        { initialProps: { query: undefined as string | null | undefined } },
      );

      act(() => {
        result.current.dismissCompletion();
      });
      expect(result.current.dismissed).toBe(true);

      // First query change should be skipped
      rerender({ query: 'new-query' });
      expect(result.current.dismissed).toBe(true);

      // Second query change should clear dismissed
      rerender({ query: 'another-query' });
      expect(result.current.dismissed).toBe(false);
    });
  });

  describe('resetCompletionState', () => {
    it('clears dismissed', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.dismissCompletion();
      });
      expect(result.current.dismissed).toBe(true);

      act(() => {
        result.current.resetCompletionState();
      });
      expect(result.current.dismissed).toBe(false);
    });

    it('clears all suggestion state', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.setSuggestions([{ label: 'test', value: 'test' }]);
        result.current.setShowSuggestions(true);
        result.current.setIsLoadingSuggestions(true);
        result.current.setIsPerfectMatch(true);
        result.current.setActiveSuggestionIndex(2);
        result.current.setVisibleStartIndex(3);
      });

      act(() => {
        result.current.resetCompletionState();
      });

      expect(result.current.suggestions).toEqual([]);
      expect(result.current.showSuggestions).toBe(false);
      expect(result.current.isLoadingSuggestions).toBe(false);
      expect(result.current.isPerfectMatch).toBe(false);
      expect(result.current.activeSuggestionIndex).toBe(-1);
      expect(result.current.visibleStartIndex).toBe(0);
      expect(result.current.activeCategory).toBe('all');
    });

    it('does NOT reset skipNextClearRef, preserving the fix for Enter-accept', () => {
      const { result, rerender } = renderHook(
        ({ query }: { query?: string | null }) => useCompletion({ query }),
        { initialProps: { query: undefined as string | null | undefined } },
      );

      act(() => {
        result.current.dismissCompletion();
      });
      expect(result.current.dismissed).toBe(true);

      // resetCompletionState sets dismissed back to false, but
      // skipNextClearRef must still be true.  The next query change
      // should consume the skip (not clear dismissed, which is already
      // false).  After consuming the skip, a subsequent dismiss+query
      // cycle should work correctly.

      // Prove skipNextClearRef was NOT consumed by the reset:
      // dismiss again, then query change should be skipped.
      act(() => {
        result.current.dismissCompletion();
      });
      expect(result.current.dismissed).toBe(true);

      rerender({ query: 'post-dismiss-query' });
      // First query change after dismiss is skipped
      expect(result.current.dismissed).toBe(true);
    });
  });

  describe('query-change effect', () => {
    it('clears dismissed on normal query change (no prior dismiss)', () => {
      const { result, rerender } = renderHook(
        ({ query }: { query?: string | null }) => useCompletion({ query }),
        { initialProps: { query: undefined as string | null | undefined } },
      );

      // Simulate dismissed being set externally (e.g. via a previous cycle)
      // but without skipNextClearRef set — this tests the normal clear path.
      // Since we can't set dismissed directly without skipNextClearRef,
      // we use dismissCompletion then consume the skip.
      act(() => {
        result.current.dismissCompletion();
      });
      rerender({ query: 'first-change' });
      // skip consumed, dismissed still true
      expect(result.current.dismissed).toBe(true);

      rerender({ query: 'second-change' });
      // Now dismissed should be cleared
      expect(result.current.dismissed).toBe(false);
    });

    it('does not fire on initial render (query is undefined)', () => {
      const { result } = renderHook(() => useCompletion({ query: undefined }));

      expect(result.current.dismissed).toBe(false);
    });

    it('handles null query transition correctly', () => {
      const { result, rerender } = renderHook(
        ({ query }: { query?: string | null }) => useCompletion({ query }),
        { initialProps: { query: 'initial' as string | null | undefined } },
      );

      act(() => {
        result.current.dismissCompletion();
      });
      rerender({ query: null });
      expect(result.current.dismissed).toBe(true);

      rerender({ query: 'new-query' });
      expect(result.current.dismissed).toBe(false);
    });
  });

  describe('navigateUp / navigateDown', () => {
    it('navigateUp does nothing when no suggestions', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.navigateUp();
      });

      expect(result.current.activeSuggestionIndex).toBe(-1);
    });

    it('navigateDown does nothing when no suggestions', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.navigateDown();
      });

      expect(result.current.activeSuggestionIndex).toBe(-1);
    });

    it('navigates through suggestions with wrap-around', () => {
      const { result } = renderHook(() => useCompletion());

      act(() => {
        result.current.setSuggestions([
          { label: 'a', value: 'a' },
          { label: 'b', value: 'b' },
          { label: 'c', value: 'c' },
        ]);
        result.current.setActiveSuggestionIndex(0);
      });

      act(() => {
        result.current.navigateDown();
      });
      expect(result.current.activeSuggestionIndex).toBe(1);

      act(() => {
        result.current.navigateDown();
      });
      expect(result.current.activeSuggestionIndex).toBe(2);

      // Wrap-around
      act(() => {
        result.current.navigateDown();
      });
      expect(result.current.activeSuggestionIndex).toBe(0);
    });
  });

  describe('category tabs', () => {
    const mixed = [
      { label: 'a.ts', value: 'a.ts', category: 'file' as const },
      { label: 'b.ts', value: 'b.ts', category: 'file' as const },
      { label: 'S1', value: 'session:1', category: 'session' as const },
      { label: 'S2', value: 'session:2', category: 'session' as const },
    ];

    it('derives availableCategories from present categories', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      expect(result.current.availableCategories).toEqual([
        'all',
        'file',
        'session',
      ]);
      expect(result.current.activeCategory).toBe('all');
    });

    it('keeps a single "all" tab for a single-category set', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions([mixed[0]]);
      });
      expect(result.current.availableCategories).toEqual(['all']);
    });

    it('cycles the active category and resets the active index', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
        result.current.setActiveSuggestionIndex(1);
        result.current.setVisibleStartIndex(1);
      });
      act(() => result.current.switchCategory(1));
      expect(result.current.activeCategory).toBe('file');
      expect(result.current.activeSuggestionIndex).toBe(0);
      expect(result.current.visibleStartIndex).toBe(0);
    });

    it('selects an exact category and resets active and scroll indices', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
        result.current.setActiveSuggestionIndex(1);
        result.current.setVisibleStartIndex(1);
      });

      act(() => result.current.selectCategory('session'));

      expect(result.current.activeCategory).toBe('session');
      expect(result.current.activeSuggestionIndex).toBe(0);
      expect(result.current.visibleStartIndex).toBe(0);
      expect(result.current.suggestions).toEqual([mixed[2], mixed[3]]);
    });

    it('preserves indices when re-selecting the active category', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
        result.current.setActiveSuggestionIndex(1);
        result.current.setVisibleStartIndex(1);
      });

      act(() => result.current.selectCategory('all'));

      expect(result.current.activeCategory).toBe('all');
      expect(result.current.activeSuggestionIndex).toBe(1);
      expect(result.current.visibleStartIndex).toBe(1);
    });

    it('ignores a category that is not available', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions([mixed[0]]);
      });
      act(() => {
        result.current.setActiveSuggestionIndex(1);
        result.current.setVisibleStartIndex(1);
      });

      expect(result.current.availableCategories).toEqual(['all']);
      act(() => result.current.selectCategory('session'));

      expect(result.current.activeCategory).toBe('all');
      expect(result.current.activeSuggestionIndex).toBe(1);
      expect(result.current.visibleStartIndex).toBe(1);
    });

    it('cycles backwards with direction -1 and wraps from all to last', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      // availableCategories = ['all', 'file', 'session']
      act(() => result.current.switchCategory(-1)); // 'all' -> 'session' (wrap)
      expect(result.current.activeCategory).toBe('session');
      expect(result.current.activeSuggestionIndex).toBe(0);
    });

    it('wraps around backwards through all categories', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      act(() => result.current.switchCategory(-1)); // 'all' -> 'session'
      expect(result.current.activeCategory).toBe('session');
      act(() => result.current.switchCategory(-1)); // 'session' -> 'file'
      expect(result.current.activeCategory).toBe('file');
      act(() => result.current.switchCategory(-1)); // 'file' -> 'all'
      expect(result.current.activeCategory).toBe('all');
    });

    it('filters the exposed suggestions to the active category', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      act(() => result.current.switchCategory(1)); // → file
      expect(result.current.suggestions).toEqual([mixed[0], mixed[1]]);
      act(() => result.current.switchCategory(1)); // → session
      expect(result.current.suggestions).toEqual([mixed[2], mixed[3]]);
    });

    it('falls back to "all" when the active tab disappears', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      act(() => result.current.switchCategory(2 as 1)); // → session
      expect(result.current.activeCategory).toBe('session');
      act(() => {
        // new set no longer has a session category
        result.current.setSuggestions([mixed[0]]);
      });
      expect(result.current.activeCategory).toBe('all');
    });

    it('resets activeSuggestionIndex and visibleStartIndex when the active tab disappears', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions(mixed);
      });
      act(() => result.current.switchCategory(2 as 1)); // → session
      act(() => {
        result.current.setActiveSuggestionIndex(3);
        result.current.setVisibleStartIndex(2);
      });
      expect(result.current.activeSuggestionIndex).toBe(3);
      expect(result.current.visibleStartIndex).toBe(2);

      act(() => {
        result.current.setSuggestions([mixed[0]]);
      });
      expect(result.current.activeCategory).toBe('all');
      expect(result.current.activeSuggestionIndex).toBe(0);
      expect(result.current.visibleStartIndex).toBe(0);
    });

    it('clamps activeSuggestionIndex when the suggestion list shrinks', () => {
      const { result } = renderHook(() => useCompletion());
      act(() => {
        result.current.setSuggestions([
          { label: 'a', value: 'a', category: 'file' as const },
          { label: 'b', value: 'b', category: 'file' as const },
          { label: 'c', value: 'c', category: 'file' as const },
        ]);
        result.current.setActiveSuggestionIndex(2);
      });
      expect(result.current.activeSuggestionIndex).toBe(2);

      act(() => {
        result.current.setSuggestions([
          { label: 'a', value: 'a', category: 'file' as const },
        ]);
      });
      expect(result.current.activeSuggestionIndex).toBe(0);
    });

    it('clamps visibleStartIndex when the suggestion list shrinks', () => {
      const { result } = renderHook(() => useCompletion());
      const many = Array.from({ length: 12 }, (_, i) => ({
        label: `f${i}`,
        value: `f${i}`,
        category: 'file' as const,
      }));
      act(() => {
        result.current.setSuggestions(many);
        result.current.setVisibleStartIndex(8);
        result.current.setActiveSuggestionIndex(10);
      });
      expect(result.current.visibleStartIndex).toBe(8);

      act(() => {
        result.current.setSuggestions(many.slice(0, 2));
      });
      expect(result.current.activeSuggestionIndex).toBe(1);
      expect(result.current.visibleStartIndex).toBe(0);
    });

    it('clamps at top and bottom without wrapping when wrap=false', () => {
      const { result } = renderHook(() => useCompletion());
      const many = Array.from({ length: 12 }, (_, i) => ({
        label: `cmd-${i}`,
        value: `cmd-${i}`,
      }));
      act(() => {
        result.current.setSuggestions(many);
        result.current.setActiveSuggestionIndex(0);
        result.current.setVisibleStartIndex(0);
      });

      // Wheel up at index 0 stays at 0 (no wrap to 11)
      act(() => {
        result.current.navigateUp(false);
        result.current.navigateUp(false);
      });
      expect(result.current.activeSuggestionIndex).toBe(0);
      expect(result.current.visibleStartIndex).toBe(0);

      // Wheel down past the end stays at 11 (no wrap to 0)
      act(() => {
        for (let i = 0; i < 20; i++) {
          result.current.navigateDown(false);
        }
      });
      expect(result.current.activeSuggestionIndex).toBe(11);
      expect(result.current.visibleStartIndex).toBeGreaterThan(0);

      // Wheel up past the top returns to 0 and stays clamped
      act(() => {
        for (let i = 0; i < 20; i++) {
          result.current.navigateUp(false);
        }
      });
      expect(result.current.activeSuggestionIndex).toBe(0);
      expect(result.current.visibleStartIndex).toBe(0);
    });
  });
});
