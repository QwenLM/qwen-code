# Skill listing budget

[English](skill-listing-budget.md) | [简体中文](skill-listing-budget.zh-CN.md)

The startup list repeats usage examples available on invocation. The runtime's 8,000-character simplification threshold does not shorten bundled or single-line descriptions. Keep task triggers, language cues and permission boundaries in `description`; leave invocation details to argument hints and skill bodies. The shorter text also appears in skill browsers. Discovery, permissions and rendering stay unchanged.

Test both source catalogs with the real parser and full XML renderer before trimming. Exclude manual-only skills and reserve separate budgets for bundled and project entries, including room for the joining newline. These are repository checks, not limits on user or extension skills. Check that both catalogs retain their names and distinguish code review from behavioral verification. Size checks alone cannot guarantee model recall.
