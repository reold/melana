# Melana — agent notes

Read CONTEXT.md first: architecture, deploy, and dated change log live there.

## Standing rules

- **User-facing copy is human-level, high-level only.** Never expose
  developer-level information in the UI: no internals or architecture
  explanations, no proxy/format jargon (cleaned playback-option names
  with human hints are the one exception, per 2026-12-24), no cache/pool/ (except the Settings Server visual stats card, owner-requested 2026-12-24: dots/bars, no visible numbers),
  latency stats, no commit hashes/messages, no raw error codes or upstream
  error text. Errors are plain human sentences ("Couldn't load this
  title. Try again."); technical detail goes to the console and to
  CONTEXT.md/code comments, never to the screen. Audit every new string
  against this before shipping.
- **Back closes overlays, not pages.** Sheets, menus, search and panels
  register with `src/lib/state/overlay-back.ts` and own a history entry;
  page-level Back buttons call `closeTopOverlay()` before leaving.
  Deep-link fallbacks replace their entry instead of pushing.
- Repos stay self-documenting: record what/when/why in CONTEXT.md in the
  same commit as the change.
