## 2026-12-25 — Finding-more-sources loader

- Sparse first /sources answers (Hexa-only while stragglers run) looked
  final. Watch page now shows a spinner + skeleton rows + "Finding more
  sources…" in the Source list (and a spinner + "finding more" in the
  closed summary) until merge-refetches fill the list (>=4) or the last
  attempt (~45s) finishes. Merge cadence denser: 2.5/6/12/20/32/45s.
  Loader is real state, never shown when first answer is already full.

## 2026-12-25 — Chromecast black-screen fix

- Cast loaded then dropped to black screen/blue icon. Verified on
  Ramayana via MeowTV + Cinejoy Solara: H.264/AAC-LC TS segments,
  CORS fine, but segments disguised as image/png|jpeg / audio/ogg on
  extensionless spadik URLs — receiver rejects, hls.js doesn't care.
- Cast now uses `getCastPlaybackUrl` (main proxy, cast mode:
  .m3u8/.ts/.mp4 paths, corrected video/MP2T), sender probes manifest
  and sets hlsSegmentFormat TS vs FMP4, subtitles re-routed via
  /proxy.vtt (old .vtt regex never matched proxied track URLs, so no
  subtitle track was ever cast). Proxier change in melana-proxier-rs.
- Physical Chromecast retest needed; HEVC sources still fail on
  pre-Ultra devices.

## 2026-12-24 — Server warming badge

- Owner asked for a small warning icon + "Server warming up" near
  Browse while the proxier cold-starts, gone once online. Shared
  status store (`src/lib/state/server-status.ts`): layout starts a
  monitored health probe after the login gate (replacing the blind
  no-cors wake ping); badge (`ServerWarmingBadge.svelte`, amber
  triangle pill) appears only if the probe is pending >1.2s or fails
  once — warm loads (~0.5s) never flash it — retries across the wake
  window, then "Server unreachable" with quiet 30s re-probes until it
  answers; offline shows "You're offline" and re-probes on reconnect.
  Returning to a stale tab (>5min) re-probes quietly. Same badge in
  Browse header (next to the title), Watch title row + under
  "Finding your video…", and Settings Server card header; a
  successful Settings check or /sources answer clears it instantly.
  Owner-requested copy, like the Server stats card exception.

## 2026-12-24 — Server card wake retries

- Settings Server card showed "Couldn't check the server right now"
  on cold start: proxier health (root `/`, CORS `*`) measured ~12s
  waking vs ~0.5s warm, and the card fetched exactly once, so a
  refused/502 first request during wake/deploy failed the card even
  though the server came up seconds later. `loadProxyStatus` now
  retries across a ~37s wake window (0/2/5/10/20s, abort-aware) and
  says "Waking the server…" meanwhile; error only after all attempts.

## 2026-12-24 — Compact playback panel

- Source/Subtitles/Quality are collapsed summary rows expanding on tap
  (one open at a time, capped scroll). Subtitle languages are human
  names via Intl.DisplayNames (ar=Arabic), chips, preferred first
  (English + device), und renamed Other/last, no repeated Included.

## 2026-12-24 — Sheet scroll regression fix

- Removing data-svaul-drawer-no-drag (933b353) let svaul capture all
  touches and broke inner sheet scrolling. Restored no-drag; pull-to-
  close is now custom (sheet-pull.ts): engages only at scrollTop 0 on
  a deliberate downward pull, drags drawer, closes past threshold/
  flick, otherwise native scroll always wins.

## 2026-12-24 — Server stats card (visual, compact)

- Settings Server card restored at owner request: proxier health
  (online/warming, proxy pool dots, speed bar, cache fill + segment/
  manifest split, activity pulses + throttled share, host dots with
  cooling in amber) as small visual tiles, no visible numbers; exact
  values only in title/aria. This is the one exception to the
  human-copy rule below — owner wants dev info graspable at a glance.

# Melana — Context

## 2026-12-24 — fast failover, unified playback settings, sheet drag

- Fast failover (`src/lib/streaming/hls.ts`): dead first options
  (verified live: Cinejoy Light manifest 404, Nebula/MeowTV 302 via
  proxy) used to burn hls.js manifest retries/timeouts plus two
  `startLoad` recovery retries before advancing. Now manifest/level
  playlists get one attempt (8s TTFB / 12s load, load policies, no
  retries) and any manifest/level/audio load or parse failure before
  playback starts advances immediately; fatal network errors before
  first frame also advance at once. Fragment loads keep quick retries
  (2 error / 1 timeout) and mid-playback drops keep bounded recovery.
  Native iOS HLS and MP4 gained 15s startup watchdogs (hung playlist /
  file with no error event). No manifest preflight: it would double
  proxy traffic for the same signal. Streams carry a unique `id`
  (`client.ts`); selection, subtitle sources and failed-option
  tracking key on it, so duplicate names (Hexa HLS + MP4) fail over
  independently. Stale errors from a switched-away option are ignored.
- Unified playback settings (watch page): the Option-N server dropdown
  and From/use subtitle dropdowns are replaced by one panel — a
  summary line ("Cinejoy Solara · English subtitles · 720p", Change)
  expanding to grouped Source / Subtitles / Quality sections with
  checkmark rows (Netflix/Apple TV pattern), Back closes it. Source
  labels are cleaned names with human hints (Recommended, 720p,
  Subtitles; language kept, codec/format tags dropped); failed
  options are disabled and marked "didn't load"; auto-failover shows
  a subtle "switched to the next one" note; all-failed offers Try
  again. Subtitles flatten to one row per included language plus
  community search and timing. Auto best default unchanged (first
  playable option, subtitles auto-picked).
- Quality restored everywhere: Auto + renditions always shown.
  hls.js levels as before (starts on lowest rendition); native iOS
  HLS now parses the proxied master manifest's variants and selecting
  one loads that variant playlist through the manifest proxy,
  preserving position (Auto = master playlist / browser ABR).
  Labels classify by width (letterboxed 800-high = 1080p), duplicate
  heights deduped. Single-rendition options (e.g. Cinejoy Polaris
  media playlist, MP4s) show Auto only with a plain note.
- Details sheet: removed `data-svaul-drawer-no-drag` from the expanded
  mobile sheet content. svaul's engine is direction-aware: content
  scrolls normally, pull-down at scrollTop 0 drags the sheet with the
  finger, slow release snaps back/to compact, flick dismisses.


SvelteKit 2 + Svelte 5 + Tailwind 4 frontend for Melana (movie/TV discovery
via TMDB, HLS playback via melana-rs proxier + spadik fast proxy).
Build: `PUBLIC_TMDB_API_KEY=<key> bun run build` (adapter-static).
Check: `bun run check`.

## 2026-12-24 — installable PWA

- `static/manifest.webmanifest`: Melana, standalone, start `/browse/`,
  scope `/`, black theme/background, icons 72–512 + maskable 192/512 +
  apple-touch 180 in `static/icons/` (brand bolt on black, regenerate
  with `scripts/generate-icons.py`). iOS meta in `src/app.html`.
- `src/service-worker.ts` (SvelteKit auto-registers): precaches app
  shell (build + static files) versioned; navigations network-first
  with offline shell fallback; same-origin assets cache-first; TMDB
  posters stale-while-revalidate (capped 300). Never intercepts
  non-GET, range, media (.m3u8/.ts/.mp4/.vtt…), or cross-origin other
  than TMDB images — auth/proxier/fast-proxy/TMDB API untouched, so
  HLS + login gate behave exactly as before.
- Updates wait: `src/lib/pwa.ts` + layout banner ("Update available /
  Reload / Later"); new worker activates only on user tap
  (SKIP_WAITING), never mid-watch. Checks hourly + on visibility.

## 2026-12-24 — promoted from melana-beta

- This codebase (formerly reold/melana-beta) is now reold/melana main,
  deployed at https://melana.reold.top/ (BASE_PATH empty, subdomain root; formerly reold.github.io/melana).
- Old melana preserved on branch `archive/old-melana` in this repo.
- Settings page repo link updated to reold/melana. Storage key
  `melana:view-state` unchanged. Contour texture inlined as data URI
  (connector snapshot push cannot carry binary files).

## 2026-12-23 — performance quick wins

- `src/app.html`: preconnect + dns-prefetch for image.tmdb.org,
  api.themoviedb.org, melana-rs.onrender.com, spadik.vercel.app
  (proxy origins were already preconnected; TMDB origins were not).
- TMDB posters: shared `tmdbPosterSrcSet()` helper in
  `src/lib/tmdb/client.ts` (w185/w342/w500/w780). Poster grid already had
  srcset; now uses the helper + `decoding="async"`. Details sheet poster
  dropped w500 → w342 base with srcset (`sizes` 128px desktop / 96px
  mobile, matching rendered width); cast profiles stay w185 + lazy/async.
- Verified: build passes, svelte-check 0 errors/warnings.

## 2026-12-23 — Chromecast button (watch page)

- Feasible because playback URLs are already public HTTPS proxy URLs
  (HLS manifest via melana-rs with segments rewritten to spadik; mp4 /
  subtitles via spadik) and both proxies send
  `Access-Control-Allow-Origin: *` (verified by curl). A Cast receiver
  fetches the same URL the browser plays; no server change needed.
- `src/lib/streaming/cast.ts`: lazy-loads Google Cast CAF sender SDK,
  Default Media Receiver (CC1AD845). Button in watch title row renders
  only when SDK reports availability (Chrome/Edge desktop + Android);
  hidden on iOS Safari (no sender API — AirPlay is separate/native).
  Casts current stream at local position with title/poster metadata,
  pauses local video; stop-casting resumes local at receiver position.
  Basic play/pause/seek helpers exported for future UI.
- Limits: only WebVTT embedded subtitle tracks are sent to receiver
  (SRT skipped, OpenSubtitles has no public URL, subtitle delay does
  not apply on receiver). Receiver startup inherits proxy latency /
  Render free-tier spin-down. DASH sources show no cast button.
- Verified: `PUBLIC_TMDB_API_KEY=dummy bun run build` passes;
  svelte-check 0 errors/warnings. Not tested against a physical
  Chromecast from this VM.

## 2026-12-23 — Stale daily catalog injector: root cause + fix
- Symptom: baked browse prefill very old. Live GH Pages `Last-Modified:
  Sat, 10 Oct 2026`; last repo push before 2026-12-23 was 2026-08-10.
- Root cause: GitHub auto-disables scheduled workflows in public repos
  after 60 days without repository activity. Daily cron rebuild ran
  until ~2026-10-09/10, then silently stopped; baked prefill froze.
  Client never refetched page 1: `hydrate(prefill)` makes the following
  `setFilters` a no-op, so stale data was shown indefinitely.
- Fix: `CatalogState.revalidate()` background-refreshes page 1 after
  prefill hydration (keeps baked items on failure, skips after
  pagination). Prefill build failure now logs a warning in Actions
  instead of silent swallow.
- Still needed from owner: re-enable the scheduled workflow in GitHub
  Actions UI if it shows disabled (pushes today may have re-enabled
  activity; schedule disablement is per-workflow). Even if cron dies
  again, revalidate keeps catalog fresh at runtime.


## 2026-12-24 — Custom domain melana.reold.top
- Aadhi bought reold.top (Porkbun); DNS CNAME melana -> reold.github.io.
- BASE_PATH emptied for subdomain root; static/CNAME added.
- Note: GitHub Actions publishing ignores CNAME files — custom domain
  must also be set in repo Settings > Pages (PAT API PUT returns 403).

## Auth gate (2026-12-24)
Melana is gated behind Reold Google sign-in: `src/routes/+layout.svelte` checks `https://auth.reold.top/me` with the shared `.reold.top` session cookie and renders only a sign-in screen signed-out (children/proxier wake-up run only authed; 30-day localStorage hint covers network blips, 401 always gates). GoogleSignin from reold-shared (pinned in package.json), also in Settings > Account. Client-side gate only — proxier API is not auth-enforced.

## 2026-12-24 — Back navigation + human-level copy

- Overlays own history entries (`src/lib/state/overlay-back.ts`, stack in
  `page.state.overlayStack`, view-state token preserved): details sheet,
  mobile search, every Dropdown menu, and the community-subtitles panel.
  Back closes the topmost overlay only; UI closes consume the entry
  (deferred 250ms so a same-beat overlay swap reuses it; navigating away in
  the window rewrites the entry so nothing resurrects). Closing the sheet
  rewrites the browse restore snapshot closed. Desktop sheet + mobile
  search gained Escape. Watch/Settings Back buttons close an open
  menu/panel first; deep-link fallback to /browse now replaces the entry
  (no Watch↔Browse back loop). Root / no longer uses the prerendered
  `location.href` redirect (back-trap): `+page.svelte` goto-replaces to
  /browse, and the layout auth gate renders it only signed-in.
- Copy rule (standing, also in AGENTS.md): user-facing strings are
  human-level, high-level only — no developer info in the UI (no proxy/
  server/provider names, cache/pool/latency stats, commit hashes/messages,
  raw error codes or upstream messages). Settings Server stats → Playback
  Ready/Unavailable; Version → About "last updated …"; playback choices are
  "Option N", subtitle sources "Included/Community subtitles"; all errors
  are plain human sentences (detail goes to console).

## 2026-12-24 — Fake/no-op UI audit fixes

Full control-by-control audit (every button/toggle/setting traced to a
real effect). Fixed: watch error "Try again" now always shows and
refetches when the stream lookup itself failed; subtitle auto-pick
takes the preferred-language head of the included choices (English
matcher accepts lang codes like "en"); subtitle chips that load empty
say so and Timing hides until cues exist; season/episode dropdowns
wait for real details with an error + Retry instead of fake S1/E1;
single-file quality note says "Only one quality is available for this
option."; summary source count counts playable options only; desktop
clear-search refocuses the desktop box; floating search button shows
an active dot while a query filters results; while casting, a note
says changes here won't update the TV; sign-in load failure shows
"Couldn't load sign-in." + Reload in gate and Settings instead of an
endless spinner; Settings About copy no longer claims an update check
("Checking…" / "Couldn't check right now."); details-sheet error
gained Try again (desktop + mobile). Quality Auto stays always shown
(owner design). Known dead code left in place: SubtitleOverlay.svelte,
castPlay/Pause/Seek + clearCatalogMemoryCache unused exports, Dropdown
disabled-option and browse onSelect/onPlay props never passed.

## Watch speed + source-switch persistence (2026-12-24)
app.html inline wake ping to proxier before bundle loads; merge-refetch
always after 5s (proxier returns race-to-enough, fuller list from cache).
Source switch (manual + auto-failover) snapshots position, play/pause,
volume/mute, quality height (nearest rendition on new source, Auto stays
Auto), subtitle language/off + delay, restored best-effort.

## Sheet body drag + backdrop fade (2026-12-24)
Details sheet at the compact snap point: the body now drags the sheet
(up expands, down dismisses) instead of only the header — body is
touch-pan-x at compact so vertical moves reach sheetDrag while the
cast carousel still scrolls horizontally; expanded keeps native inner
scroll (touch-pan-y) with pull-to-close only at scrollTop 0. Gesture
decisions live in sheet-pull.ts (drag*/pull*), click after an engaged
drag is suppressed. Backdrop dim/blur are driven per-frame
(backdropSync) from the sheet's live position — full at compact, zero
closed — so open/close/header-drag/body-drag all fade in step; before,
svaul kept the snap overlay at opacity 1 through close and the blur
vanished instantly on unmount.

## Cast startup warm (2026-12-25)
castMedia probes manifest + prefetches 3 segments around start
position in parallel with device picker, warming proxier cache;
previously probe ran after session started, serialising picker ->
500KB manifest -> first segment on blue-icon screen. Segment format
probe unchanged (fMP4 vs TS). Proxier companion: body-sniff mime
override for rotating segment disguises (cast mid-playback death).
