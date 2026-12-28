# Skill listing budget

[English](skill-listing-budget.md) | [简体中文](skill-listing-budget.zh-CN.md)

The startup list repeats usage examples available on invocation. The runtime's 8,000-character simplification threshold does not shorten bundled or single-line descriptions. Keep task triggers, language cues and permission boundaries in `description`; leave invocation details to argument hints and skill bodies. The shorter text also appears in skill browsers. Discovery, permissions and rendering stay unchanged.

CI measures the full XML before trimming with the real parser and renderer. The limits are 3,750 characters for bundled skills, 4,440 for project skills and 8,300 combined (`MAX_SKILL_LISTING_CHARS`), including the joining newline. The bundled budget was revised from 3,550 when the first-party `autofix-ci` skill joined the listing (measured 3,745 characters with all bundled skills active). Both catalogs exclude manual-only skills. Only the project budget excludes locally generated directories starting with `auto-skill-` or `learned-skill-`. These checks do not limit user or extension skills.

CI checks bundled names against directory names and tests keyword searches for `verify-pr` and `codegraph`. Manually compare both catalogs before and after edits and check that the model distinguishes code review from behavioral verification. Keyword matches alone do not guarantee model recall.
