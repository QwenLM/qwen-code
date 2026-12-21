/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect } from 'vitest';
import { ToolsList } from './ToolsList.js';
import { type ToolDefinition } from '../../types.js';

const mockTools: ToolDefinition[] = [
  {
    name: 'test-tool-one',
    displayName: 'Test Tool One',
    description: 'This is the first test tool.',
  },
  {
    name: 'test-tool-two',
    displayName: 'Test Tool Two',
    description: `This is the second test tool.
  1. Tool descriptions support markdown formatting.
  2. **note** use this tool wisely and be sure to consider how this tool interacts with word wrap.
  3. **important** this tool is awesome.`,
  },
  {
    name: 'test-tool-three',
    displayName: 'Test Tool Three',
    description: 'This is the third test tool.',
  },
];

describe('<ToolsList />', () => {
  it('renders correctly with descriptions', () => {
    const { lastFrame } = render(
      <ToolsList tools={mockTools} showDescriptions={true} contentWidth={40} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  it('renders correctly without descriptions', () => {
    const { lastFrame } = render(
      <ToolsList
        tools={mockTools}
        showDescriptions={false}
        contentWidth={40}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  it('renders correctly with no tools', () => {
    const { lastFrame } = render(
      <ToolsList tools={[]} showDescriptions={true} contentWidth={40} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  it('explains both bridge tools when listing an on-demand tool', () => {
    const { lastFrame } = render(
      <ToolsList
        tools={[{ name: 'read_file', displayName: 'ReadFile', deferred: true }]}
        showDescriptions={false}
        contentWidth={80}
      />,
    );
    const frame = lastFrame() ?? '';
    const text = frame.replace(/\s+/g, ' ');
    expect(text).toContain('direct mode uses tool_search then tool_call');
    expect(text).toContain(
      'Code mode discovers deferred tools through ALL_TOOLS inside exec',
    );
    expect(text).not.toContain('Code mode uses tool_search');
    expect(text).toContain('permissions.deny');
    expect(text).toContain('--exclude-tools');
    expect(text).toContain('Restart Qwen Code');
  });

  it('marks fixed-only media-policy tools and leaves others unmarked', () => {
    const tools: ToolDefinition[] = [
      {
        name: 'omni_downsample_image',
        displayName: 'DownsampleImage',
        fixedOnly: true,
      },
      { name: 'read_file', displayName: 'ReadFile' },
    ];
    const { lastFrame } = render(
      <ToolsList tools={tools} showDescriptions={false} contentWidth={80} />,
    );
    const frame = lastFrame() ?? '';
    // The marker must be attached to the fixed-only tool's line only.
    const downsampleLine = frame
      .split('\n')
      .find((line) => line.includes('DownsampleImage'));
    expect(downsampleLine).toContain('[fixed-only');
    const readFileLine = frame
      .split('\n')
      .find((line) => line.includes('ReadFile'));
    expect(readFileLine).not.toContain('fixed-only');
  });
});
