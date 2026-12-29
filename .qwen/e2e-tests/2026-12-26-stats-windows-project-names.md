# Project names in the /stats Activity tab on Windows

From `packages/cli` in a built checkout, run the following in PowerShell before and after the change. It renders the real Activity tab with synthetic records without using a model or reading session history.

```powershell
@'
import React from 'react';
import { renderToString } from 'ink';
import { stripVTControlCharacters } from 'node:util';
import { ActivityTab } from './dist/src/ui/components/StatsActivityTab.js';

const projects = ['beta', 'alpha'].map((name, i) => ({
  path: 'D:\\workspaces\\shared-parent\\' + name,
  totalTokens: i ? 45 : 77, sessionCount: 1, totalDurationMs: 55000,
}));
const data = {
  report: { projects, models: {}, sessionCount: 2, totalDurationMs: 110000 },
  tokensPerDay: [], heatmap: {}, currentStreak: 0, longestStreak: 0,
};
const frame = renderToString(React.createElement(ActivityTab, {
  data, bodyWidth: 94, chartMonthOffset: 0, range: 'all',
}), { columns: 100 });
console.log(stripVTControlCharacters(frame).trimEnd().split('\n').slice(-4).join('\n'));
'@ | node --input-type=module -
```

Before the fix, both project labels show the same parent prefix. After the fix, expect `beta` with 77 tokens above `alpha` with 45 tokens. Both rows still have one session.

Repeat with `path: i ? 'D:/b/app' : 'D:/a/app',`. Expect `a\app` above `b\app` with the same counts. Replace `a` and `b` with `team-frontend-001` and `team-frontend-002`, then swap the paths. The labels should retain `001` and `002` and swap rows with their projects.

Try `path: i ? '/work/project-alpha-2026-02' : '/work/project-alpha-2026-01',` and check that the labels end in `-01` and `-02`. With `path: i ? '/two/team space/ui' : '/one/team\nspace/ui',`, expect exactly two project rows, `one/team space/ui` and `two/team space/ui`.

Run `npx vitest run src/ui/components/StatsActivityTab.test.tsx` for the mixed-separator, root, five-row, Unicode width and collision checks.
