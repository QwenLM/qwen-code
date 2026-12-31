/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import {
  useHistory,
  boundHistoryWindow,
  prepareHistoryForCheckpoint,
  MAX_HISTORY_TURNS,
  MAX_HISTORY_ITEMS,
  MAX_SESSION_USER_MESSAGES,
  UI_COMPACT_CLEARED_MESSAGE,
  UI_COMPACT_CLEARED_IMAGE_MESSAGE,
} from './useHistoryManager.js';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import type {
  HistoryItem,
  HistoryItemWithoutId,
  HistoryItemToolGroup,
} from '../types.js';
import { ToolCallStatus } from '../types.js';
import { SUPERSEDED_FINDINGS_MESSAGE } from '../utils/findings-coalescing.js';

const { debugLoggerMock } = vi.hoisted(() => ({
  debugLoggerMock: {
    isEnabled: vi.fn().mockReturnValue(true),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => debugLoggerMock,
}));

describe('useHistoryManager', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should initialize with an empty history', () => {
    const { result } = renderHook(() => useHistory());
    expect(result.current.history).toEqual([]);
  });

  it('keeps the owner of the displayed transcript until it is replaced', () => {
    const { result, rerender } = renderHook(
      (sessionId: string) => useHistory(sessionId),
      { initialProps: 'old' },
    );
    act(() => {
      result.current.loadHistory([{ id: 1, type: 'gemini', text: 'Old' }]);
    });
    rerender('incoming');
    expect(result.current.sessionId).toBe('old');
    expect(result.current.history).toEqual([
      { id: 1, type: 'gemini', text: 'Old' },
    ]);

    act(() => result.current.clearItems());
    expect(result.current.sessionId).toBe('old');
    act(() => {
      result.current.loadHistory(
        [{ id: 1, type: 'gemini', text: 'Resumed' }],
        'resumed',
      );
    });
    expect(result.current.sessionId).toBe('resumed');
    expect(result.current.history).toEqual([
      { id: 1, type: 'gemini', text: 'Resumed' },
    ]);

    act(() => result.current.clearItems('cleared'));
    expect(result.current.sessionId).toBe('cleared');
    expect(result.current.history).toEqual([]);
  });

  it('should add an item to history with a unique ID', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'Hello',
    };

    act(() => {
      result.current.addItem(itemData, timestamp);
    });

    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toEqual(
      expect.objectContaining({
        ...itemData,
        id: expect.any(Number),
      }),
    );
    // Basic check that ID incorporates timestamp
    expect(result.current.history[0].id).toBeGreaterThanOrEqual(timestamp);
  });

  it('mints strictly increasing ids when callers pass out-of-order base timestamps', () => {
    const { result } = renderHook(() => useHistory());

    // Notification-turn shape from use-llm-stream.ts: the turn's items reuse
    // the timestamp captured at submitQuery entry, while the notification
    // display item is minted mid-turn from onRequestStarted with a fresh
    // Date.now() base. When the ms gap between the two bases equals the
    // counter delta between the two mints, base + counter repeats and the
    // transcript renders two items under one React key.
    const turnBase = 1_700_000_000_000;
    const ids: number[] = [];
    act(() => {
      // Notification item minted first, 3ms after the turn's base.
      ids.push(
        result.current.addItem(
          { type: 'notification', text: 'background task done' },
          turnBase + 3,
        ),
      );
      // Then the turn's own items, still on the entry timestamp.
      ids.push(
        result.current.addItem({ type: 'user', text: 'turn' }, turnBase),
      );
      ids.push(
        result.current.addItem({ type: 'gemini', text: 'reply' }, turnBase),
      );
      ids.push(
        result.current.addItem(
          { type: 'gemini_content', text: 'reply continued' },
          turnBase,
        ),
      );
    });

    expect(result.current.history).toHaveLength(4);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it('keeps minting ids above the loaded range after loadHistory', () => {
    const { result } = renderHook(() => useHistory());
    const loaded = [
      { id: 5001, type: 'user', text: 'restored' },
      { id: 5003, type: 'gemini', text: 'restored reply' },
    ] as HistoryItem[];

    let minted = 0;
    act(() => {
      result.current.loadHistory(loaded);
    });
    act(() => {
      minted = result.current.addItem({ type: 'user', text: 'fresh' }, 1000);
    });

    expect(minted).toBeGreaterThan(5003);
  });

  it('resets the id floor in clearItems so post-clear ids restart from the base', () => {
    const { result } = renderHook(() => useHistory());
    act(() => {
      result.current.addItem({ type: 'user', text: 'a' }, 5000);
      result.current.addItem({ type: 'user', text: 'b' }, 9000);
    });
    act(() => {
      result.current.clearItems();
    });

    let minted = 0;
    act(() => {
      minted = result.current.addItem({ type: 'user', text: 'c' }, 1000);
    });

    // With a stale floor this would mint 9003 (lastId + 1); after the reset
    // the id is base + counter again.
    expect(minted).toBe(1001);
  });

  it('replaces earlier findings displays when a new report_findings group commits', () => {
    // A delivered findings list REPLACES the session's earlier one: the
    // previous group's display collapses to the marker at commit time, so
    // every re-render surface shows only the latest list.
    const { result } = renderHook(() => useHistory());
    const findingsGroup = (id: string, outcome?: 'fixed') => ({
      type: 'tool_group' as const,
      tools: [
        {
          callId: id,
          name: 'ReportFindings',
          description: 'Report 1 finding',
          status: ToolCallStatus.Success,
          confirmationDetails: undefined,
          resultDisplay: {
            type: 'findings_list' as const,
            findings: [
              {
                id: 'R1-1',
                severity: 'Critical' as const,
                file: 'src/foo.ts',
                summary: 's',
                shortSummary: 's',
                failureScenario: 'f',
                ...(outcome ? { outcome } : {}),
              },
            ],
          },
        },
      ],
    });

    act(() => {
      result.current.addItem(findingsGroup('call-1'), Date.now());
    });
    act(() => {
      result.current.addItem(findingsGroup('call-2', 'fixed'), Date.now());
    });

    expect(result.current.history).toHaveLength(2);
    const [first, second] = result.current.history as HistoryItemToolGroup[];
    expect(first.tools[0].resultDisplay).toBe(SUPERSEDED_FINDINGS_MESSAGE);
    const latest = second.tools[0].resultDisplay as {
      type: string;
      findings: Array<{ outcome?: string }>;
    };
    expect(latest.type).toBe('findings_list');
    expect(latest.findings[0].outcome).toBe('fixed');
  });

  it('should generate unique IDs for items added with the same base timestamp', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData1: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'First',
    };
    const itemData2: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini
      text: 'Second',
    };

    let id1!: number;
    let id2!: number;

    act(() => {
      id1 = result.current.addItem(itemData1, timestamp);
      id2 = result.current.addItem(itemData2, timestamp);
    });

    expect(result.current.history).toHaveLength(2);
    expect(id1).not.toEqual(id2);
    expect(result.current.history[0].id).toEqual(id1);
    expect(result.current.history[1].id).toEqual(id2);
    // IDs should be sequential based on the counter
    expect(id2).toBeGreaterThan(id1);
  });

  it('should update an existing history item', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const initialItem: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini
      text: 'Initial content',
    };
    let itemId!: number;

    act(() => {
      itemId = result.current.addItem(initialItem, timestamp);
    });

    const updatedText = 'Updated content';
    act(() => {
      result.current.updateItem(itemId, { text: updatedText });
    });

    expect(result.current.history).toHaveLength(1);
    expect(result.current.history[0]).toEqual({
      ...initialItem,
      id: itemId,
      text: updatedText,
    });
  });

  it('should not change history if updateHistoryItem is called with a nonexistent ID', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'Hello',
    };

    act(() => {
      result.current.addItem(itemData, timestamp);
    });

    const originalHistory = [...result.current.history]; // Clone before update attempt
    const originalHistoryRef = result.current.history;

    act(() => {
      result.current.updateItem(99999, { text: 'Should not apply' }); // Nonexistent ID
    });

    expect(result.current.history).toEqual(originalHistory);
    expect(result.current.history).toBe(originalHistoryRef);
    expect(debugLoggerMock.debug).toHaveBeenCalledWith(
      'Skipped history update; item 99999 was not found.',
    );
  });

  it('should clear the history', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData1: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'First',
    };
    const itemData2: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini
      text: 'Second',
    };

    act(() => {
      result.current.addItem(itemData1, timestamp);
      result.current.addItem(itemData2, timestamp);
    });

    expect(result.current.history).toHaveLength(2);

    act(() => {
      result.current.clearItems();
    });

    expect(result.current.history).toEqual([]);
  });

  it('should not add consecutive duplicate user messages', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData1: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'Duplicate message',
    };
    const itemData2: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'Duplicate message',
    };
    const itemData3: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini
      text: 'Gemini response',
    };
    const itemData4: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'Another user message',
    };

    act(() => {
      result.current.addItem(itemData1, timestamp);
      result.current.addItem(itemData2, timestamp + 1); // Same text, different timestamp
      result.current.addItem(itemData3, timestamp + 2);
      result.current.addItem(itemData4, timestamp + 3);
    });

    expect(result.current.history).toHaveLength(3);
    expect(result.current.history[0].text).toBe('Duplicate message');
    expect(result.current.history[1].text).toBe('Gemini response');
    expect(result.current.history[2].text).toBe('Another user message');
  });

  it('keeps distinct paste bodies behind identical consecutive placeholders', () => {
    const { result } = renderHook(() => useHistory());
    const placeholder = '[Pasted Content 1200 chars]';
    const first = 'PASTE_ALPHA '.padEnd(1200, 'a');
    const second = 'PASTE_BETA '.padEnd(1200, 'b');
    act(() => {
      for (const recallText of [first, second, second]) {
        result.current.addItem(
          { type: 'user', text: placeholder, recallText },
          Date.now(),
        );
      }
    });
    expect(result.current.history).toHaveLength(2);
    expect(result.current.history).toEqual([
      expect.objectContaining({ text: placeholder, recallText: first }),
      expect.objectContaining({ text: placeholder, recallText: second }),
    ]);
  });

  it('should add duplicate user messages if they are not consecutive', () => {
    const { result } = renderHook(() => useHistory());
    const timestamp = Date.now();
    const itemData1: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'Message 1',
    };
    const itemData2: HistoryItemWithoutId = {
      type: 'gemini', // Replaced HistoryItemType.Gemini
      text: 'Gemini response',
    };
    const itemData3: HistoryItemWithoutId = {
      type: 'user', // Replaced HistoryItemType.User
      text: 'Message 1', // Duplicate text, but not consecutive
    };

    act(() => {
      result.current.addItem(itemData1, timestamp);
      result.current.addItem(itemData2, timestamp + 1);
      result.current.addItem(itemData3, timestamp + 2);
    });

    expect(result.current.history).toHaveLength(3);
    expect(result.current.history[0].text).toBe('Message 1');
    expect(result.current.history[1].text).toBe('Gemini response');
    expect(result.current.history[2].text).toBe('Message 1');
  });

  describe('compactOldItems', () => {
    function addThoughts(
      result: { current: UseHistoryManagerReturn },
      count: number,
      baseTimestamp: number,
    ) {
      for (let i = 0; i < count; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'gemini_thought_content',
              text: `thought-${i}`,
            } as HistoryItemWithoutId,
            baseTimestamp + i,
          );
        });
      }
    }

    it('should keep the most recent 20 thought items and drop older ones', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      addThoughts(result, 30, ts);

      expect(result.current.history).toHaveLength(30);

      act(() => {
        result.current.compactOldItems();
      });

      expect(result.current.history).toHaveLength(20);
      // The kept items should be the NEWEST (thought-10 through thought-29)
      expect(result.current.history[0]).toEqual(
        expect.objectContaining({ text: 'thought-10' }),
      );
      expect(result.current.history[19]).toEqual(
        expect.objectContaining({ text: 'thought-29' }),
      );
    });

    it('should not remove thoughts when total <= 20', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      addThoughts(result, 15, ts);
      expect(result.current.history).toHaveLength(15);

      act(() => {
        result.current.compactOldItems();
      });

      expect(result.current.history).toHaveLength(15);
    });

    it('should clear string resultDisplay on old tool_group items', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 25 tool_groups so the first ones fall outside keep-recent-20
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: 'some file content here',
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // First 5 (oldest) should be compacted
      const tool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      // Last 20 (newest) should be untouched
      const recentTool = (
        result.current.history[24] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(recentTool.resultDisplay).toBe('some file content here');
    });

    it('should also clear detailedDisplay when clearing an old tool result (Ctrl+O privacy)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 25 collapsible tool_groups carrying the raw functionResponse text
      // in `detailedDisplay` (the Ctrl+O full-detail source). The first ones
      // fall outside keep-recent-20 and must be compacted.
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: 'some file content here',
                  detailedDisplay: 'full secret file content here',
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // Oldest compacted tool: both resultDisplay AND detailedDisplay cleared,
      // so reopening Ctrl+O cannot re-surface the cleared output.
      const tool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(tool.detailedDisplay).toBeUndefined();
      // Newest tool untouched: still has both fields.
      const recentTool = (
        result.current.history[24] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(recentTool.resultDisplay).toBe('some file content here');
      expect(recentTool.detailedDisplay).toBe('full secret file content here');
    });

    it('also drops the carried superseded findings display when compacting (Ctrl+O privacy)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();
      const findingsGroup = (callId: string) => ({
        type: 'tool_group' as const,
        tools: [
          {
            callId,
            name: 'report_findings',
            description: 'Report findings',
            status: ToolCallStatus.Success,
            confirmationDetails: undefined,
            resultDisplay: {
              type: 'findings_list' as const,
              findings: [
                {
                  id: 'R1-1',
                  severity: 'Critical' as const,
                  file: 'src/foo.ts',
                  summary: 's',
                  shortSummary: 's',
                  failureScenario: 'f',
                },
              ],
            },
          },
        ],
      });

      act(() => {
        result.current.addItem(findingsGroup('call-1'), ts);
      });
      act(() => {
        result.current.addItem(findingsGroup('call-2'), ts + 1);
      });
      // The second report superseded the first; the first tool now carries
      // the marker plus the original display for rewind recovery.
      const superseded = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(superseded.resultDisplay).toBe(SUPERSEDED_FINDINGS_MESSAGE);
      expect(superseded.supersededFindingsDisplay).toBeDefined();

      for (let i = 0; i < 24; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: `plain-${i}`,
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + 2 + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const compacted = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(compacted.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(compacted.supersededFindingsDisplay).toBeUndefined();
    });

    it('clears image payloads from old tool results', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'screenshot',
                  description: '',
                  resultDisplay: undefined,
                  images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
                  omittedImageCount: 2,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const oldestTool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(oldestTool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(oldestTool.images).toBeUndefined();
      expect(oldestTool.omittedImageCount).toBeUndefined();

      const recentTool = (
        result.current.history[24] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(recentTool.images).toHaveLength(1);
      expect(recentTool.omittedImageCount).toBe(2);
    });

    it('clears old assistant image payloads while keeping recent images', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: i === 0 ? 'gemini' : 'gemini_content',
              text: i === 0 ? 'Generated chart' : '',
              images: [{ data: `aW1hZ2Ut${i}`, mimeType: 'image/png' }],
              omittedImageCount: 2,
            },
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const oldestItem = result.current.history[0];
      expect(oldestItem).toMatchObject({
        type: 'gemini',
        text: `Generated chart\n\n${UI_COMPACT_CLEARED_IMAGE_MESSAGE}`,
      });
      expect(
        oldestItem.type === 'gemini' ? oldestItem.images : undefined,
      ).toBeUndefined();
      expect(
        oldestItem.type === 'gemini' ? oldestItem.omittedImageCount : undefined,
      ).toBeUndefined();

      const recentItem = result.current.history[24];
      expect(
        recentItem.type === 'gemini_content' ? recentItem.images : undefined,
      ).toHaveLength(1);
      expect(
        recentItem.type === 'gemini_content'
          ? recentItem.omittedImageCount
          : undefined,
      ).toBe(2);
    });

    it('compacts old assistant image overflow markers without payloads', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'gemini_content',
              text: '',
              omittedImageCount: 2,
            },
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const oldestItem = result.current.history[0];
      expect(oldestItem).toMatchObject({
        type: 'gemini_content',
        text: UI_COMPACT_CLEARED_IMAGE_MESSAGE,
      });
      expect(
        oldestItem.type === 'gemini_content'
          ? oldestItem.omittedImageCount
          : undefined,
      ).toBeUndefined();

      const recentItem = result.current.history[24];
      expect(
        recentItem.type === 'gemini_content'
          ? recentItem.omittedImageCount
          : undefined,
      ).toBe(2);
    });

    it('clears a tool that carries detailedDisplay but no resultDisplay (defensive)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Degenerate shape: detailedDisplay set with resultDisplay null. Both the
      // compaction trigger AND the clear must cover it so the raw transcript
      // detail can't survive compaction, even though the live/resume paths
      // don't currently produce this shape.
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: undefined,
                  detailedDisplay: 'full secret file content here',
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      const tool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(tool.detailedDisplay).toBeUndefined();
    });

    it('should blank fileDiff object on old tool_group items', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 25 tool_groups so the first ones fall outside keep-recent-20
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'edit',
                  description: '',
                  resultDisplay: {
                    fileDiff: '--- a/foo\n+++ b/foo\n@@ -1 +1 @@',
                    originalContent: 'old',
                    newContent: 'new',
                  },
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // First (oldest) should be replaced with cleared message
      const tool = (
        result.current.history[0] as unknown as HistoryItemToolGroup
      ).tools[0];
      expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
    });

    it('should return same reference for empty history', () => {
      const { result } = renderHook(() => useHistory());

      const before = result.current.history;
      act(() => {
        result.current.compactOldItems();
      });
      const after = result.current.history;

      expect(after).toBe(before);
    });

    it('should keep the most recent 20 tool_group items un-compacted', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 30 tool_groups with string resultDisplay
      for (let i = 0; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // First 10 (oldest) should be compacted
      for (let i = 0; i < 10; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }
      // Last 20 (newest) should be untouched
      for (let i = 10; i < 30; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(`content-${i}`);
      }
    });

    it('should handle mixed-type history (interleaved thoughts + tool_groups)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add interleaved thoughts and tool_groups
      for (let i = 0; i < 30; i++) {
        act(() => {
          // Add thought
          result.current.addItem(
            {
              type: 'gemini_thought_content',
              text: `thought-${i}`,
            } as HistoryItemWithoutId,
            ts + i * 2,
          );
          // Add tool_group
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i * 2 + 1,
          );
        });
      }

      expect(result.current.history).toHaveLength(60);

      act(() => {
        result.current.compactOldItems();
      });

      // compactOldItems keeps most recent 20 of each type
      // With 30 thoughts: removes 10 oldest
      // With 30 tool_groups: compacts 10 oldest (replaces resultDisplay)
      const remainingThoughts = result.current.history.filter(
        (item) =>
          item.type === 'gemini_thought' ||
          item.type === 'gemini_thought_content',
      );
      const remainingToolGroups = result.current.history.filter(
        (item) => item.type === 'tool_group',
      );

      // 10 thoughts removed, 20 kept
      expect(remainingThoughts).toHaveLength(20);
      // All 30 tool_groups kept (but 10 have resultDisplay replaced)
      expect(remainingToolGroups).toHaveLength(30);

      // The kept thoughts should be the newest ones
      expect(remainingThoughts[0]).toEqual(
        expect.objectContaining({ text: 'thought-10' }),
      );

      // First 10 tool_groups should have resultDisplay compacted
      for (let i = 0; i < 10; i++) {
        const tool = (remainingToolGroups[i] as unknown as HistoryItemToolGroup)
          .tools[0];
        expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }

      // Last 20 tool_groups should be untouched
      for (let i = 10; i < 30; i++) {
        const tool = (remainingToolGroups[i] as unknown as HistoryItemToolGroup)
          .tools[0];
        expect(tool.resultDisplay).toBe(`content-${i}`);
      }
    });

    it('should compact gemini_thought type (not just gemini_thought_content)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 30 gemini_thought items
      for (let i = 0; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'gemini_thought',
              text: `thought-${i}`,
            } as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      expect(result.current.history).toHaveLength(30);

      act(() => {
        result.current.compactOldItems();
      });

      // Should keep only 20
      expect(result.current.history).toHaveLength(20);
      expect(result.current.history[0]).toEqual(
        expect.objectContaining({ text: 'thought-10' }),
      );
    });

    it('should compact non-string resultDisplay types (TodoResultDisplay, AnsiOutputDisplay)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add tool_groups with various resultDisplay types
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'tool',
                  description: '',
                  resultDisplay:
                    i % 3 === 0
                      ? { type: 'todo', items: ['item1'] } // TodoResultDisplay
                      : i % 3 === 1
                        ? { ansiOutput: '\x1b[31mred\x1b[0m' } // AnsiOutputDisplay
                        : { type: 'task_execution', result: 'data' }, // AgentResultDisplay
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // First 5 (oldest) should be compacted
      for (let i = 0; i < 5; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }

      // Last 20 (newest) should be untouched
      for (let i = 5; i < 25; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).not.toBe(UI_COMPACT_CLEARED_MESSAGE);
      }
    });

    it('should not compact tool_groups with null resultDisplay', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add 25 tool_groups with null resultDisplay
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'tool',
                  description: '',
                  resultDisplay: null,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      const before = result.current.history;

      act(() => {
        result.current.compactOldItems();
      });

      // Should not compact since all resultDisplay are null
      expect(result.current.history).toBe(before);
    });

    it('should not compact non-compactable types (Retry, Notification)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // Add various non-compactable types
      const nonCompactableTypes = ['retry', 'notification', 'user', 'gemini'];

      for (let i = 0; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: nonCompactableTypes[
                i % nonCompactableTypes.length
              ] as HistoryItemWithoutId['type'],
              text: `item-${i}`,
            } as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      const before = result.current.history;

      act(() => {
        result.current.compactOldItems();
      });

      // Should not compact non-compactable types
      expect(result.current.history).toBe(before);
    });

    it('should not re-compact already-compacted tool groups (idempotent)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // 15 already-compacted + 15 fresh tool_groups = 30 total
      for (let i = 0; i < 15; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: UI_COMPACT_CLEARED_MESSAGE,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }
      for (let i = 15; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // totalToolGroupsWithOutput = 15 (only fresh ones), toolGroupsToCompact = 0
      // → no additional compaction, all 30 items kept
      expect(result.current.history).toHaveLength(30);

      // Already-compacted items should still be the cleared message
      for (let i = 0; i < 15; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }

      // Fresh items should remain untouched
      for (let i = 15; i < 30; i++) {
        const tool = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools[0];
        expect(tool.resultDisplay).toBe(`content-${i}`);
      }

      // Second call should be a no-op (same reference)
      const before = result.current.history;
      act(() => {
        result.current.compactOldItems();
      });
      expect(result.current.history).toBe(before);
    });

    it('should handle all tool groups already compacted', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      for (let i = 0; i < 30; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: String(i),
                  name: 'read_file',
                  description: '',
                  resultDisplay: UI_COMPACT_CLEARED_MESSAGE,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      const before = result.current.history;

      act(() => {
        result.current.compactOldItems();
      });

      // totalToolGroupsWithOutput = 0, nothing to compact
      expect(result.current.history).toBe(before);
    });

    it('should handle tool group with mixed output (some tools real, some cleared)', () => {
      const { result } = renderHook(() => useHistory());
      const ts = Date.now();

      // 25 tool_groups, each with 2 tools: one with output, one cleared
      for (let i = 0; i < 25; i++) {
        act(() => {
          result.current.addItem(
            {
              type: 'tool_group',
              tools: [
                {
                  callId: `${i}-a`,
                  name: 'read_file',
                  description: '',
                  resultDisplay: `content-${i}`,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
                {
                  callId: `${i}-b`,
                  name: 'edit',
                  description: '',
                  resultDisplay: UI_COMPACT_CLEARED_MESSAGE,
                  status: ToolCallStatus.Success,
                  confirmationDetails: undefined,
                },
              ],
            } as unknown as HistoryItemWithoutId,
            ts + i,
          );
        });
      }

      act(() => {
        result.current.compactOldItems();
      });

      // totalToolGroupsWithOutput = 25 (hasOldOutput is true because tool[0] has real output)
      // toolGroupsToCompact = max(0, 25 - 20) = 5
      // First 5 should be compacted: both tools get resultDisplay replaced
      for (let i = 0; i < 5; i++) {
        const tools = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools;
        expect(tools[0].resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
        expect(tools[1].resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }

      // Last 20 should be untouched
      for (let i = 5; i < 25; i++) {
        const tools = (
          result.current.history[i] as unknown as HistoryItemToolGroup
        ).tools;
        expect(tools[0].resultDisplay).toBe(`content-${i}`);
        expect(tools[1].resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      }
    });
  });

  describe('loadHistory message-ID reconciliation', () => {
    it('keeps addItem IDs out of the restored ID window', () => {
      // buildResumedHistoryItems stamps restored items with Date.now() + i
      // (i = 1..N) at load time. On --resume the scheduled-tasks startup
      // banner is the first unconditional addItem(Date.now()) after the
      // restore, so without reconciliation its ID (Date.now() + ++counter,
      // counter never advanced by loadHistory) lands inside the restored
      // range whenever the banner renders within N-1 ms — two <Static>
      // children then share one React key.
      const { result } = renderHook(() => useHistory());
      const restoreBase = Date.now();
      const restoredCount = 50;
      const restoredItems: HistoryItem[] = Array.from(
        { length: restoredCount },
        (_, i) => ({
          type: 'user' as const,
          text: `restored-${i}`,
          id: restoreBase + i + 1,
        }),
      );

      act(() => {
        result.current.loadHistory(restoredItems);
      });

      let bannerId = -1;
      act(() => {
        bannerId = result.current.addItem(
          { type: 'warning', text: '1 active scheduled task.' },
          Date.now(),
        );
      });

      // The banner ID must clear the whole restored window, not just the
      // current timestamp, so no restored item shares its React key.
      expect(bannerId).toBeGreaterThan(restoreBase + restoredCount);
      expect(restoredItems.some((item) => item.id === bannerId)).toBe(false);
    });
  });

  describe('bounded history window (issue #2128)', () => {
    it('preserves reference identity when history is within turn and item bounds', () => {
      const items: HistoryItem[] = [
        { id: 1, type: 'info', text: 'startup banner' },
        { id: 2, type: 'user', text: 'turn 1' },
        { id: 3, type: 'gemini', text: 'reply 1' },
        { id: 4, type: 'user', text: 'turn 2' },
        { id: 5, type: 'gemini', text: 'reply 2' },
      ];
      expect(boundHistoryWindow(items, 2, 10)).toBe(items);
    });

    it('evicts oldest complete turns on turn boundaries while ignoring steer items', () => {
      const items: HistoryItem[] = [
        { id: 1, type: 'info', text: 'startup' },
        { id: 2, type: 'user', text: 'turn 1' },
        { id: 3, type: 'gemini', text: 'reply 1' },
        { id: 4, type: 'user', text: 'turn 2' },
        { id: 5, type: 'user', text: 'mid-turn steer', sentToModel: false },
        { id: 6, type: 'gemini', text: 'reply 2' },
        { id: 7, type: 'user', text: 'turn 3' },
        { id: 8, type: 'gemini', text: 'reply 3' },
      ];

      const bounded = boundHistoryWindow(items, 2, 100);
      expect(bounded.map((item) => item.id)).toEqual([4, 5, 6, 7, 8]);
    });

    it('enforces the hard item cap even inside a single long turn', () => {
      const items: HistoryItem[] = [
        { id: 1, type: 'user', text: 'only turn' },
        ...Array.from({ length: 10 }, (_, i) => ({
          id: i + 2,
          type: 'gemini_content' as const,
          text: `chunk ${i}`,
        })),
      ];

      const bounded = boundHistoryWindow(items, 200, 5);
      expect(bounded).toHaveLength(5);
      expect(bounded.map((item) => item.id)).toEqual([7, 8, 9, 10, 11]);
    });

    it('bounds history during addItem and loadHistory in useHistory', () => {
      const { result } = renderHook(() => useHistory());
      const baseTs = 1_700_000_000_000;

      act(() => {
        for (let turn = 0; turn < MAX_HISTORY_TURNS + 15; turn++) {
          result.current.addItem(
            { type: 'user', text: `prompt-${turn}` },
            baseTs + turn * 10,
          );
          result.current.addItem(
            { type: 'gemini', text: `reply-${turn}` },
            baseTs + turn * 10 + 1,
          );
        }
      });

      const retainedUserTurns = result.current.history.filter(
        (item) => item.type === 'user' && item.sentToModel !== false,
      );
      expect(retainedUserTurns).toHaveLength(MAX_HISTORY_TURNS);
      expect(retainedUserTurns[0]?.text).toBe('prompt-15');
      expect(retainedUserTurns.at(-1)?.text).toBe(
        `prompt-${MAX_HISTORY_TURNS + 14}`,
      );

      // Single giant turn exceeding MAX_HISTORY_ITEMS
      act(() => {
        result.current.clearItems();
        result.current.addItem({ type: 'user', text: 'giant turn' }, baseTs);
        for (let i = 0; i < MAX_HISTORY_ITEMS + 50; i++) {
          result.current.addItem(
            { type: 'gemini_content', text: `c-${i}` },
            baseTs + i + 1,
          );
        }
      });

      expect(result.current.history).toHaveLength(MAX_HISTORY_ITEMS);
      expect(result.current.history.at(-1)?.text).toBe(
        `c-${MAX_HISTORY_ITEMS + 49}`,
      );

      // loadHistory also bounds large resumed histories and preserves ID monotonicity
      const oversized: HistoryItem[] = Array.from(
        { length: MAX_HISTORY_ITEMS + 25 },
        (_, i) => ({
          id: 90_000 + i,
          type: 'info' as const,
          text: `loaded-${i}`,
        }),
      );
      act(() => {
        result.current.loadHistory(oversized);
      });
      expect(result.current.history).toHaveLength(MAX_HISTORY_ITEMS);
      expect(result.current.history[0]?.id).toBe(90_025);

      let nextId = -1;
      act(() => {
        nextId = result.current.addItem({ type: 'info', text: 'after' }, 1);
      });
      expect(nextId).toBeGreaterThan(90_000 + MAX_HISTORY_ITEMS + 24);
    });

    it('maintains sessionUserMessages incrementally without changing reference on non-user updates', () => {
      const { result } = renderHook(() => useHistory());
      const ts = 1_700_000_000_000;

      act(() => {
        result.current.addItem({ type: 'user', text: 'first prompt' }, ts);
      });
      expect(result.current.sessionUserMessages).toEqual(['first prompt']);
      const refAfterFirstUser = result.current.sessionUserMessages;

      act(() => {
        result.current.addItem({ type: 'gemini', text: 'assistant reply' }, ts);
        result.current.addItem(
          { type: 'user', text: 'steer', sentToModel: false },
          ts,
        );
        result.current.addItem({ type: 'info', text: 'status' }, ts);
      });

      // Exact same reference: no O(n) re-derivation on non-user history mutations.
      expect(result.current.sessionUserMessages).toBe(refAfterFirstUser);

      // updateItem on non-user item preserves reference; on user item updates it.
      const geminiId = result.current.history.find(
        (item) => item.type === 'gemini',
      )!.id;
      act(() => {
        result.current.updateItem(geminiId, { text: 'updated reply' });
      });
      expect(result.current.sessionUserMessages).toBe(refAfterFirstUser);

      let secondUserId = -1;
      act(() => {
        secondUserId = result.current.addItem(
          { type: 'user', text: 'displayed', recallText: 'raw recall' },
          ts,
        );
      });
      expect(result.current.sessionUserMessages).toEqual([
        'first prompt',
        'raw recall',
      ]);

      // truncateToItem removes truncated user prompts.
      act(() => {
        result.current.truncateToItem(secondUserId);
      });
      expect(result.current.sessionUserMessages).toEqual(['first prompt']);

      // Caps at MAX_SESSION_USER_MESSAGES.
      act(() => {
        result.current.clearItems();
        for (let i = 0; i < MAX_SESSION_USER_MESSAGES + 10; i++) {
          result.current.addItem({ type: 'user', text: `msg-${i}` }, ts + i);
        }
      });
      expect(result.current.sessionUserMessages).toHaveLength(
        MAX_SESSION_USER_MESSAGES,
      );
      expect(result.current.sessionUserMessages?.[0]).toBe('msg-10');
    });

    it('keeps evicted prompts recallable across truncation and prompt edits', () => {
      const { result } = renderHook(() => useHistory());
      const ts = 1_700_000_000_000;
      const totalTurns = MAX_HISTORY_TURNS + 5;

      act(() => {
        for (let turn = 0; turn < totalTurns; turn++) {
          result.current.addItem(
            { type: 'user', text: `prompt-${turn}` },
            ts + turn * 10,
          );
        }
      });

      // The 5 oldest turns left the resident window but stay recallable.
      expect(result.current.history).toHaveLength(MAX_HISTORY_TURNS);
      expect(result.current.sessionUserMessages).toHaveLength(totalTurns);
      expect(result.current.sessionUserMessages?.[0]).toBe('prompt-0');

      // Cancelling the newest prompt must drop only that prompt, not the
      // evicted prefix that has nothing to do with the truncation.
      act(() => {
        result.current.truncateToItem(result.current.history.at(-1)!.id);
      });
      expect(result.current.sessionUserMessages).toHaveLength(totalTurns - 1);
      expect(result.current.sessionUserMessages?.[0]).toBe('prompt-0');
      expect(result.current.sessionUserMessages?.at(-1)).toBe(
        `prompt-${totalTurns - 2}`,
      );

      // Editing a resident prompt rebuilds recall without losing the prefix.
      act(() => {
        result.current.updateItem(result.current.history.at(-1)!.id, {
          text: 'edited prompt',
        });
      });
      expect(result.current.sessionUserMessages).toHaveLength(totalTurns - 1);
      expect(result.current.sessionUserMessages?.[0]).toBe('prompt-0');
      expect(result.current.sessionUserMessages?.at(-1)).toBe('edited prompt');
    });

    it('keeps prompts beyond the resident window recallable when resuming', () => {
      const { result } = renderHook(() => useHistory());
      const totalTurns = MAX_HISTORY_TURNS + 30;
      const resumed: HistoryItem[] = Array.from(
        { length: totalTurns },
        (_, i) => ({
          id: i + 1,
          type: 'user' as const,
          text: `resumed-${i}`,
        }),
      );

      act(() => {
        result.current.loadHistory(resumed);
      });

      expect(result.current.history).toHaveLength(MAX_HISTORY_TURNS);
      expect(result.current.sessionUserMessages).toHaveLength(totalTurns);
      expect(result.current.sessionUserMessages?.[0]).toBe('resumed-0');
    });

    it('prepareHistoryForCheckpoint bounds and compacts older heavy tool payloads', () => {
      const history: HistoryItem[] = Array.from({ length: 25 }, (_, i) => ({
        id: i + 1,
        type: 'tool_group' as const,
        tools: [
          {
            callId: `call-${i}`,
            name: 'read_file',
            description: '',
            resultDisplay: `big-payload-${i}`,
            detailedDisplay: `detailed-${i}`,
            status: ToolCallStatus.Success,
            confirmationDetails: undefined,
          },
        ],
      })) as unknown as HistoryItem[];

      const snapshot = prepareHistoryForCheckpoint(history);
      expect(snapshot).toHaveLength(25);
      const oldestTool = (snapshot[0] as HistoryItemToolGroup).tools[0]!;
      const newestTool = (snapshot[24] as HistoryItemToolGroup).tools[0]!;
      expect(oldestTool.resultDisplay).toBe(UI_COMPACT_CLEARED_MESSAGE);
      expect(oldestTool.detailedDisplay).toBeUndefined();
      expect(newestTool.resultDisplay).toBe('big-payload-24');
      expect(newestTool.detailedDisplay).toBe('detailed-24');
    });
  });
});
