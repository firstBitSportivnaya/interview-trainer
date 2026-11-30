# Domain docs

How an agent reads this repository's domain documentation before changing code.

## Before exploring, read these

- **`GLOSSARY.md`** at the repo root: the vocabulary this repository uses. Names of domain concepts in issues, tests and proposals come from here.
- **`docs/adr/`**: read the whole directory, not a fixed list. Every decision is a numbered file there, and a new decision gets the next number. Start with the ones that touch the area you are about to change.

This repository is single-context: there is no `GLOSSARY-MAP.md` and no per-context `src/<context>/docs/adr/`. If a file above is missing, proceed silently and do not suggest creating it.

## File structure

```
/
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-session-reads-approved-dossier.md
│   ├── 0002-preparation-log-separate-from-facts.md
│   ├── …
│   └── 0019-session-waits-for-review.md
└── src/
```

`docs/adr/` is the only ADR directory. The numbering continues as decisions are made, so read the directory instead of trusting a list copied elsewhere.

## Use the glossary's vocabulary

When output names a domain concept (an issue title, a test name, a proposal), use the term defined in `GLOSSARY.md`. Do not drift to the words its «избегать» list rules out, for example «дело» instead of «проект».

If a concept is missing from the glossary, either it is invented language or a real gap. A real gap is recorded in `GLOSSARY.md` or as an ADR, not in a passing comment.

## Flag ADR conflicts

If output contradicts an existing ADR, surface it explicitly rather than silently overriding:

> _Contradicts ADR-0001 (a session reads the approved dossier it was opened with), but worth reopening because…_
