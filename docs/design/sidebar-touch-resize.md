# Touch resizing for the Web Shell sidebar

[English](sidebar-touch-resize.md) | [简体中文](sidebar-touch-resize.zh-CN.md)

## Problem

The sidebar clips its 6px separator. A finger has little room to hit it and cannot rely on hover.

## Design

In `WebShellSidebar.tsx` and `WebShellSidebar.module.css`, place a touch target beside the clipped sidebar. On `(any-pointer: coarse)` devices, center a 4 × 36px grip in a 44 × 64px target across the divider. Highlight it during a drag. Limit the extra hit area to the center so the rest of the list remains scrollable. Hide it in compact, drawer and collapsed layouts.

Reuse the separator's pointer handler. Only the initiating pointer can move, finish or cancel the drag. Keep mouse behavior, RTL direction, width limits and storage. No daemon or settings changes.

## Acceptance

Check both sides of the grip in touch layouts. Verify live resizing, persistence, cancellation and second-pointer isolation. Check mouse resizing and drawer exclusion. Confirm that nearby actions remain usable.
