# Repo cleanup list

Measured 2026-12-22: working tree ~756 MB, git pack ~226 MB, 3,445 tracked
files. Clone time and recruiter first impressions suffer. Nothing below has
been deleted yet except where noted; large folders need an explicit decision
because some assets may still be referenced by the live site.

## Biggest folders (working tree)

| Path | Size | Suggested action |
| --- | --- | --- |
| `public/menu-assets/` | 178 MB | Move menu photos to Supabase Storage / CDN, keep only referenced files |
| `menu_assets/` | 111 MB | Source originals: move out of git (Drive/Storage), gitignore |
| `refined_svgs/` | 71 MB | Design sources: move out of git, keep exported SVGs only |
| `page_svgs/` | 61 MB | Same as above |
| `public/svgs/` | 56 MB | Audit references; most pages likely need a small subset |
| `public/images/` | 27 MB | Compress/resize, move originals out |
| `figma_svgs/` | 11 MB | Design sources: move out of git |
| `NewLogo.svg`, `NewLogo.vector.svg`, `NewLogo.png` | ~4.6 MB | Keep one optimized logo; sources out of git |

History note: deleting files in a new commit shrinks the working tree but not
the 226 MB pack. Shrinking history needs a rewrite (git filter-repo) and a
force-push; do that only as a deliberate, announced step.

## Duplicate / stray trees

- `supabase info/` (108 KB) duplicates `supabase/` (schema, migrations,
  functions, scripts). Confirm nothing deploys from it, then delete the copy.
- `.agent-skills/`, `.claude/`, `.claude-design/` are local tooling folders,
  not app code. They are now gitignored for new files; untrack the committed
  copies with `git rm -r --cached` when ready.
- `freellmapi/` is an empty directory; `generated/`, `plans/`, `data/` look
  like working scratch. Confirm and remove or gitignore.
- `UploadToGithubViaApi.json` at root is an upload shortcut template; keep it
  out of the repo root or document why it exists.
- `scripts/` has ~80 one-off scripts (image conversion, audits, browser
  tests). Keep the test scripts CI uses; archive the rest under
  `scripts/archive/` or remove.

## Already done in this pass

- Removed `CLAUDE.md` (assistant-instruction file, not product docs).
- Removed `server/webhook.js`: a broken, unauthenticated payment-webhook
  draft (syntax errors, uninstalled dependencies, tables that do not exist).
  Recoverable from git history if ever needed.
- `.gitignore` now covers `.agent-skills/`, `.claude/`, `.claude-design/`,
  and local PIN/secret files under `supabase/`.
