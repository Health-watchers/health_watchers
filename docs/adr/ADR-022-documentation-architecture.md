# ADR-022: Documentation Architecture and Canonical Ownership

- **Status:** Accepted
- **Date:** 2026-12-18
- **Issue:** #1863

## Context

The repository accumulated over 60 top-level Markdown files in `docs/`, alongside a Docusaurus site in `apps/docs/`, root-level policy files (`README.md`, `SECURITY.md`, `CONTRIBUTING.md`), and infrastructure docs (`k8s/SECRETS_MANAGEMENT.md`). Several topics were duplicated under different names (for example `TESTING_GUIDE.md` vs `TESTING_GUIDE_COMPLETE.md`, `ARCHITECTURE.md` vs `SYSTEM_ARCHITECTURE.md`, and overlapping performance guides), leaving contributors and operators unsure which document was authoritative.

## Decision

We adopt a strict single-source-of-truth boundary between `apps/docs/` and `docs/`:

1. **`apps/docs/` (Docusaurus)** is the canonical home for **end-user, clinic-staff, and published API module documentation** (published documentation site).
2. **`docs/`** is the canonical home for **internal engineering, architecture, operations, and compliance documentation**:
   - `docs/adr/` — Architecture Decision Records
   - `docs/runbooks/` — Operational incident and maintenance runbooks
   - `docs/diagrams/` — Mermaid architecture diagrams
   - Top-level `docs/*.md` — Single canonical reference per engineering/compliance topic (indexed in `docs/README.md`), plus auto-generated references (`docs/ENV_REFERENCE.md`).
3. **Root Markdown files** (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`) serve as standard GitHub repository entry points and link into `docs/` and `apps/docs/` rather than duplicating long-form guides.
4. **Redirect stubs:** When duplicate documents are merged, the superseded path is replaced with a short redirect stub linking to the canonical document so existing bookmarks and PR references do not break.
5. **Automated enforcement:** A dedicated GitHub Actions workflow (`.github/workflows/docs-lint.yml`) runs `lychee` for link checking and `markdownlint` for Markdown consistency on every PR that modifies documentation.

## Consequences

- Contributors have one obvious place to update each topic.
- `docs/README.md` serves as the complete index of all canonical engineering docs.
- Broken relative links and stale duplicate guides are caught automatically in CI.
