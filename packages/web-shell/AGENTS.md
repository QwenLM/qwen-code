# Web Shell

These instructions apply to `packages/web-shell/**`. They supplement the
[repository AGENTS.md](../../AGENTS.md); its simplicity, design, self-audit,
visual-evidence, and PR requirements still apply. See [README.md](README.md) for
host integration APIs, browser support matrix, and feature reference.

## UX, Accessibility, and Visual Craft

Every user-visible Web Shell change should be designed and verified for
usability, accessibility, and restrained visual craft — not only engineering
correctness.

- **Usability across viewports and input modes**: Keep primary actions and
  decision-relevant status reachable without hover so touch and mobile devices
  work cleanly. Check both desktop and narrow/mobile layouts for clipping,
  overlapping controls, and crowded headers, toolbars, or popovers. Handle
  empty, loading, error, and disabled states, keyboard navigation and focus
  flow, accessible names (`aria-label` or native semantics), and readable
  contrast in both light and dark themes.
- **Scannability over icon-only compression**: Distinguish action triggers
  (which may be compact icon buttons) from factual summaries and decision cues.
  On desktop, factual summaries should be readable at a glance without hover
  (concise text or labeled icons) rather than hiding meaning behind icon-only
  rows; reserve tighter icon-only layouts for narrow mobile viewports when space
  requires it. Treat tooltips and expandable details as progressive enhancement,
  not a substitute for default readability.
- **Scope fit and minimal friction**: Keep session-level chrome focused on the
  current session; cross-session or global management belongs in global
  navigation or dedicated views, not session headers. Before adding a new entry
  point, confirm it does not duplicate an existing path and actually reduces
  steps; keep in-place decisions actionable without forcing external jumps when
  the data is available. Combine related drafts or suggestions in the same
  surface into one send flow rather than forcing consecutive sends.
- **Restrained craft (aligned with Simplicity First)**: Good visual taste here
  means clear information hierarchy, consistent spacing and alignment, stable
  numeric alignment (`tabular-nums` to avoid jitter), and reuse of existing
  primitives and semantic tokens — not decorative flourishes, extra badges, or
  rewriting unrelated stable components. Inspect real runtime screenshots
  (desktop, narrow/mobile, and light/dark when affected) against these checks
  before finishing.

## UI Implementation Conventions

- Prefer the shared primitives in `client/components/ui` when developing Web
  Shell UI. Do not duplicate an existing primitive or rewrite stable CSS Modules
  solely for consistency.
- If a required primitive is missing, run `npx shadcn@latest add <component>`
  from `packages/web-shell`, then review the generated diff. Do not let the CLI
  overwrite the existing global CSS, semantic tokens, CSS scoping, or
  portal-root integration. Keep generated components internal unless a public
  package API is explicitly required.
- Web Shell supports React 18 and React 19. Generated shadcn components often
  assume React 19 ref semantics, so wrappers that accept or receive refs —
  including Radix `asChild`, `Slot`, `Presence`, and portal children — must use
  `React.forwardRef` and pass the ref to the underlying DOM or Radix primitive.
  Add a regression test for any ref-sensitive component path.
- Use unprefixed Tailwind classes and shadcn semantic color tokens such as
  `background`, `primary`, and `muted`. The package build scopes generated CSS
  to the Web Shell root and portal root and prefixes global animations and CSS
  property registrations; changes must preserve that isolation from host-page
  styles.
- Components with portals — such as dialogs, popovers, dropdown menus, and
  tooltips — must use `useWebShellPortalRoot()` as the Radix portal container so
  themes, scoped CSS, and z-index variables continue to apply. Preserve existing
  `data-web-shell-*` attributes and public `--web-shell-*` CSS variables.

## Code Review

- Preserve React 18/19 `React.forwardRef` forwarding on ref-sensitive wrappers,
  `useWebShellPortalRoot()` portal scoping, host-page CSS isolation,
  `data-web-shell-*` attributes, and public `--web-shell-*` CSS variables.
- Treat broken reachability or usability as Critical: hover-only critical status
  or primary actions unreachable on touch, clipped or overlapping controls on
  desktop or narrow/mobile viewports, broken keyboard/focus flow, unreadable
  light/dark contrast, or chrome additions that crowd or block primary session
  workflows.
- Keep subjective visual polish preferences (micro-spacing tweaks, alternative
  wording or icon choices when already clear and consistent) as Suggestions
  rather than blocking a PR, and do not request rewriting unrelated stable CSS
  Modules solely for consistency.
