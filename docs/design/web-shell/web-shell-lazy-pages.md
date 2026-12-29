# Load Web Shell pages on demand

[English](web-shell-lazy-pages.md) | [简体中文](web-shell-lazy-pages.zh-CN.md)

## Problem and scope

Opening an ordinary local chat downloads the management pages, the Managed session UI, both overviews, daemon status and split view. The production build of `0e31c3f4e8` loads 8,350,891 bytes of JavaScript before any of those pages is visited. Reduce that cost while keeping the composer, chat state and navigation available. Compression, message rendering and file previews are separate work.

## Design

- In `client/App.tsx`, use dynamic imports at existing page selection points. Split all paths to a page, including the plugin tabs and the connections section that shares the daemon status module. Keep shared chat dependencies eager.
- Defer the Managed UI in both the standalone application and the package entry. Keep the dedicated managed host entry direct. A configured provider still mounts the session UI immediately so its sidebar stays in sync.
- Keep loading and failure feedback inside the selected surface. In `ShadowDomBoundary`, apply plugin styles and move keyboard focus when the content mounts, after its code and styles arrive. Leave the surrounding navigation and the hidden chat mounted.

## Tradeoffs and acceptance

A first visit may wait for another request. Subsequent visits reuse the loaded modules. A failed import should leave the rest of the shell usable. The library keeps its existing CSS injection and public props.

Compare all JavaScript and CSS requested by a fresh local chat in production, including preloads. Aim to reduce initial JavaScript by 20%. Check navigation, keyboard focus, draft retention, split restoration and both Managed modes. Verify that the package ships its lazy chunks and the managed host stays independent of daemon pages.
