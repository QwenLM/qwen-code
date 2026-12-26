# Keep the Ctrl-S hint within the history viewport

[English](viewport-hint.md) | [简体中文](viewport-hint.zh-CN.md)

## Problem

In terminal buffer mode, the history list uses all available rows. When a mounted item reports hidden lines, the Ctrl-S hint adds a sibling row and can force Ink to repaint the terminal.

## Layout and constraints

Read the hint condition inside the existing overflow provider. When the hint is visible, give the list one fewer row. In a one-row viewport, keep the content and suppress the hint. Expanded content and frames without a hint retain their full height.

Use the original height for the virtualization window. Shrinking the mounted range can remove the very item reporting overflow, causing the hint to repeatedly disappear and return. Scrolling, clipping and the scrollbar still use the visible height. The static history path is unchanged.

## Verification

Run the MainContent, ScrollableList and VirtualizedList component tests. Move a truncated item through a 12-item history with an eight-row viewport. Verify the frame never exceeds eight rows. Resize to one and two rows, toggle Ctrl-S and check that the last item stays visible without an update loop. A component test measures row counts and cannot establish a terminal emulator's repaint rate.
