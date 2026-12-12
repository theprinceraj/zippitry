# ADR-0001: Build Zippitry as an AI-run software factory

Date: 2026-12-12 · Status: accepted

## Context

Zippitry will be built and maintained mostly by AI coding agents, with one human owner. AI agents work well on small, well-specified tasks and drift on large, vague ones; the owner's review time is the scarcest resource.

## Decision

- **Source of truth in the repo.** `docs/SPEC.md` (product + tech), `CLAUDE.md` (rules), `GLOSSARY.md` (vocabulary), `docs/adr/` (decisions). Nothing an agent needs lives only in chat.
- **Work intake is GitHub issues** with acceptance criteria, grouped into small milestones (SPEC §11) and tracked on a GitHub Project board.
- **Agents run in local Claude Code sessions only.** No AI runs inside GitHub Actions.
- **The owner approves and merges every PR.** `main` is protected: PR required, CI must pass.
- **Environments:** a Workers preview per PR, `main` auto-deploys to staging, production deploys from a release tag with manual approval. Each environment has its own D1.
- **Small PRs:** one issue per PR, aiming under ~400 changed lines.

## Consequences

- More, smaller milestones and issues; slower per-feature throughput, fewer regressions.
- CI and tests are the main defence against agent mistakes, so tests are part of every issue's definition of done.
- Changing any of the decisions above needs a new ADR.
