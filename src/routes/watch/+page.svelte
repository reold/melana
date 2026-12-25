<script lang="ts">
  import { browser } from "$app/environment";
  import { afterNavigate, goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { page } from "$app/state";
  import {
    getStream,
    fastProxiedUrl,
    getCastPlaybackUrl,
    getCastSubtitleUrl,
    isProxiedStreamUrl,
    extractUpstreamUrl,
    type Stream,
    type GetStreamResult,
  } from "$lib/streaming/client";
  import {
    initCast,
    onCastStateChange,
    castMedia,
    stopCasting,
    type CastState,
  } from "$lib/streaming/cast";
  import { attachHls, type HlsAttachment, type HlsQuality, type HlsQualitySelection } from "$lib/streaming/hls";
  import Dropdown, { type DropdownOption } from "$lib/common/Dropdown.svelte";
  import ServerWarmingBadge from "$lib/common/ServerWarmingBadge.svelte";
  import { markServerOnline } from "$lib/state/server-status";
  import {
    closeTopOverlay,
    registerOverlay,
  } from "$lib/state/overlay-back";
  import { fetchMediaDetails, tmdbPosterUrl } from "$lib/tmdb/client";
  import type { MediaDetails, MediaSummary, MediaType } from "$lib/tmdb/types";
  import { parseSubtitles, type SubtitleCue } from "$lib/subtitles/parser";
  import {
    searchSubtitles,
    fetchSubtitleText,
    SUBTITLE_LANGUAGES,
    type OpenSubtitlesResult,
  } from "$lib/subtitles/opensubtitles";

  const searchParams = $derived(browser ? page.url.searchParams : new URLSearchParams());
  const typeParam = $derived(searchParams.get("type"));
  const idParam = $derived(Number(searchParams.get("id")));
  const titleParam = $derived(searchParams.get("title")?.trim() || "Untitled");
  const posterPath = $derived(searchParams.get("poster"));
  const mediaType = $derived<MediaType | null>(
    typeParam === "movie" || typeParam === "tv" ? typeParam : null,
  );
  const validRequest = $derived(Boolean(mediaType && Number.isSafeInteger(idParam) && idParam > 0));

  let details = $state<MediaDetails | null>(null);
  let detailsLoading = $state(true);
  let detailsAttempt = $state(0);
  let streamAttempt = $state(0);
  let season = $state(1);
  let episode = $state(1);
  let streamResult = $state<GetStreamResult | null>(null);
  // Selection keys on the stream's unique id, never its name: providers
  // return duplicate names (three "Hexa" streams) and each must be
  // selectable / failable independently.
  let selectedServerId = $state<string>("");

  const source = $derived.by<Stream | null>(() => {
    if (!streamResult || !selectedServerId) return null;
    return (
      streamResult.streams.find((s) => s.id === selectedServerId) ??
      streamResult.streams.find((s) => s.type !== "dash") ??
      null
    );
  });

  let loading = $state(false);
  // True while background merge-refetches may still add sources
  // (sparse first answer). Drives the "Finding more sources" loader;
  // cleared when the list fills or the last merge attempt finishes.
  let findingMoreSources = $state(false);
  let error = $state<string | null>(null);
  // Options that already failed for this title; on a fatal error we
  // advance to the next untried one instead of dead-ending. Reactive
  // (reassigned, not mutated) so the settings panel can mark failed
  // options "didn't load" the moment failover happens. Reset whenever
  // a fresh /sources result arrives.
  let failedServers = $state<Set<string>>(new Set());
  // Subtle human note after an automatic switch; cleared on manual pick.
  let switchedNotice = $state<string | null>(null);
  // Bumped to force a re-attach when retrying after every option failed
  // (reselecting the same id alone would not retrigger the effect).
  let playbackAttempt = $state(0);

  function handleFatalStreamError(message: string, forServerId?: string) {
    const current = source;
    // Ignore stale errors from an option we already switched away from.
    if (!current || (forServerId && forServerId !== current.id)) return;
    failedServers = new Set([...failedServers, current.id]);
    const next = streamResult?.streams.find(
      (s) => !failedServers.has(s.id) && s.type !== "dash",
    );
    if (next) {
      captureSwitchState();
      error = null;
      switchedNotice = "That option didn't load, so we switched to the next one.";
      selectedServerId = next.id;
    } else {
      switchedNotice = null;
      error = "None of the options could load this title. Check your connection and try again.";
    }
  }

  function selectServer(id: string) {
    if (failedServers.has(id) || id === selectedServerId) return;
    captureSwitchState();
    switchedNotice = null;
    error = null;
    selectedServerId = id;
  }

  function retryPlayback() {
    failedServers = new Set();
    switchedNotice = null;
    error = null;
    const first = streamResult?.streams.find((s) => s.type !== "dash");
    if (first) selectedServerId = first.id;
    playbackAttempt += 1;
  }

  // --- Human source labels -------------------------------------------------
  // Cleaned option name plus a plain hint (quality / subtitles). No
  // format or provider jargon: "Cinejoy Solara", hint "720p · Subtitles".
  function cleanSourceName(stream: Stream): string {
    const cleaned = stream.name
      .replace(/[_]+/g, " ")
      .replace(/\[([^\]]*)\]|\(([^)]*)\)/g, (_match, bracket, paren) => {
        const inner = String(bracket ?? paren ?? "").trim();
        // Keep human hints like "(Hindi)"; drop codec/format tags.
        return /^(hevc|h\.?26[45]|avc|aac|hls|mp4|dash|m3u8)$/i.test(inner)
          ? " "
          : ` ${inner} `;
      })
      .replace(/\b(hls|mp4|dash|m3u8|server|source|stream)\b/gi, " ")
      .replace(/\s+/g, " ")
      .replace(/^[\s\-–—·:|]+|[\s\-–—·:|]+$/g, "")
      .trim();
    return cleaned || "Playback option";
  }

  function sourceQualityHint(stream: Stream): string | null {
    const match = stream.name.match(/\b(2160|1440|1080|720|576|480|360)\s*p\b/i);
    if (match) return match[1] === "2160" ? "4K" : `${match[1]}p`;
    if (stream.is4k || /\b4k\b/i.test(stream.name)) return "4K";
    return null;
  }

  interface SourceChoice {
    stream: Stream;
    label: string;
    hint: string | null;
    failed: boolean;
    unsupported: boolean;
  }

  const sourceChoices = $derived.by((): SourceChoice[] => {
    const streams = streamResult?.streams ?? [];
    const firstPlayableId = streams.find((s) => s.type !== "dash")?.id;
    const seenLabels = new Map<string, number>();
    return streams.map((stream) => {
      const base = cleanSourceName(stream);
      const hints: string[] = [];
      const quality = sourceQualityHint(stream);
      if (quality && !base.toLowerCase().includes(quality.toLowerCase())) {
        hints.push(quality);
      }
      if (stream.tracks.length > 0) hints.push("Subtitles");
      if (stream.id === firstPlayableId && !failedServers.has(stream.id)) {
        hints.unshift("Recommended");
      }
      // Exact duplicates (same name, same hints) get a plain number so
      // the rows stay tellable apart; unique names never do.
      const key = `${base}\u0000${hints.join("·")}`;
      const count = (seenLabels.get(key) ?? 0) + 1;
      seenLabels.set(key, count);
      const total = streams.filter(
        (other) =>
          cleanSourceName(other) === base &&
          (sourceQualityHint(other) ?? "") === (quality ?? "") &&
          (other.tracks.length > 0) === (stream.tracks.length > 0),
      ).length;
      return {
        stream,
        label: total > 1 && count > 1 ? `${base} ${count}` : base,
        hint: hints.length > 0 ? hints.join(" · ") : null,
        failed: failedServers.has(stream.id),
        unsupported: stream.type === "dash",
      };
    });
  });

  const currentChoice = $derived(
    sourceChoices.find((choice) => choice.stream.id === source?.id) ?? null,
  );
  let video = $state<HTMLVideoElement | null>(null);
  let hlsAttachment: HlsAttachment | null = null;
  let hlsQualities = $state<HlsQuality[]>([]);
  // Start pinned to the lowest rendition. Auto is available explicitly in the UI.
  let selectedQuality = $state<HlsQualitySelection>(0);
  // Source-switch persistence: snapshot taken before switching option,
  // restored best-effort on the new option (position, play/pause, volume,
  // nearest quality rendition, subtitle language/off + delay).
  interface SwitchSnapshot { time:number; paused:boolean; volume:number; muted:boolean;
    qualityHeight:number|null; qualityAuto:boolean; subtitleLang:string|null; subtitleOff:boolean; delay:number }
  let pendingRestore: SwitchSnapshot | null = null;
  function captureSwitchState() {
    if (!video || video.currentTime < 1) { pendingRestore = null; return; }
    const q = selectedQuality === "auto" ? null : hlsQualities.find((x)=>x.id===selectedQuality);
    pendingRestore = { time: video.currentTime, paused: video.paused, volume: video.volume,
      muted: video.muted, qualityHeight: q?.height ?? null, qualityAuto: selectedQuality==="auto",
      subtitleLang: selectedTrack ? languageName(selectedTrack.label) : null,
      subtitleOff: !selectedTrack, delay: subtitleDelay };
  }
  function applyRestore(el: HTMLVideoElement) {
    const snap = pendingRestore; if (!snap) return;
    el.volume = snap.volume; el.muted = snap.muted;
    const seek = () => {
      if (snap.time > 2 && (!el.duration || snap.time < el.duration - 2)) {
        try { el.currentTime = snap.time; } catch {}
      }
      if (snap.paused) el.pause(); else void el.play().catch(()=>{});
    };
    if (el.readyState >= 1) seek();
    else el.addEventListener("loadedmetadata", seek, { once:true });
  }

  const seasons = $derived(
    (details?.seasons ?? []).filter((item) => item.seasonNumber > 0),
  );
  const selectedSeason = $derived(seasons.find((item) => item.seasonNumber === season));
  const episodeCount = $derived(Math.max(1, selectedSeason?.episodeCount ?? 1));
  const displayTitle = $derived(details?.title ?? titleParam);
  const displayPoster = $derived(
    details ? tmdbPosterUrl(details.posterPath, "w500") : tmdbPosterUrl(posterPath, "w500"),
  );

  // -------------------------------------------------------------------------
  // Subtitle system
  // -------------------------------------------------------------------------
  //
  // Two-level picker:
  //   From <source>  use <file>
  //
  // A "source" is either a stream server that ships embedded captions, or
  // OpenSubtitles. A "file" is a specific subtitle track offered by that
  // source. VidCore tracks are gathered from EVERY returned server (not just
  // the active playback server), so the user can pull captions from a server
  // that has them even while playing from another.

  type SubtitleSourceKind = "vidcore" | "opensubtitles";

  interface SubtitleSource {
    key: string;
    kind: SubtitleSourceKind;
    /** Display name shown in the source dropdown (e.g. "VidFast", "OpenSubtitles"). */
    label: string;
    /** For VidCore sources, the stream id this source is backed by. */
    serverId?: string;
  }

  interface UnifiedTrack {
    id: string;
    label: string;
    source: SubtitleSourceKind;
    /** Source key this track belongs to. */
    sourceKey: string;
    src: string;
    downloads?: number;
  }

  // Cues stored separately from tracks so mutations are reactive.
  let cuesMap = $state<Record<string, SubtitleCue[]>>({});

  // All embedded-caption tracks across every returned server, deduped and
  // keyed by server name so IDs stay stable across reactive updates.
  // Each track's `origin` is the per-stream origin required by the spadik
  // fast proxy (RefererOrigin). mp4 and hls streams both carry an origin.
  const vidcoreTracks = $derived.by((): UnifiedTrack[] => {
    const streams = streamResult?.streams ?? [];
    const seen = new Set<string>();
    const tracks: UnifiedTrack[] = [];
    for (const item of streams) {
      for (const track of item.tracks) {
        const src = fastProxiedUrl(track.url, item.origin);
        const label = track.lang || track.label || "Subtitle";
        const key = `${item.id}\u0000${label}\u0000${src}`;
        if (seen.has(key)) continue;
        seen.add(key);
        tracks.push({
          id: `vidcore:${item.id}:${tracks.length}`,
          label,
          source: "vidcore",
          sourceKey: `vidcore:${item.id}`,
          src,
        });
      }
    }
    return tracks;
  });

  // Subtitle sources listed in the "From" dropdown. Servers that actually ship
  // captions come first (in stream order), followed by OpenSubtitles.
  const subtitleSources = $derived.by((): SubtitleSource[] => {
    const serversWithTracks = new Map<string, SubtitleSource>();
    for (const item of streamResult?.streams ?? []) {
      if (item.tracks.length === 0) continue;
      const key = `vidcore:${item.id}`;
      if (!serversWithTracks.has(key)) {
        serversWithTracks.set(key, {
          key,
          kind: "vidcore",
          label: item.name,
          serverId: item.id,
        });
      }
    }
    const included = [...serversWithTracks.values()].map((s, index, all) => ({
      ...s,
      label:
        all.length > 1
          ? `Included subtitles ${index + 1}`
          : "Included subtitles",
    }));
    return [
      ...included,
      {
        key: "opensubtitles",
        kind: "opensubtitles",
        label: "Community subtitles",
      },
    ];
  });

  let selectedSubtitleSourceKey = $state<string>("");
  let selectedTrackId = $state<string | null>(null);
  let subtitleDelay = $state(0);
  // Set once per stream/source so the auto-pick doesn't re-fire after the user
  // manually chooses "Subtitles off" or a different source.
  let subtitleAutoSelected = $state(false);

  const selectedSubtitleSource = $derived(
    subtitleSources.find((s) => s.key === selectedSubtitleSourceKey) ?? null,
  );

  // Files offered by the currently selected source.
  const sourceTracks = $derived.by((): UnifiedTrack[] => {
    if (!selectedSubtitleSource) return [];
    if (selectedSubtitleSource.kind === "vidcore") {
      return vidcoreTracks.filter(
        (t) => t.sourceKey === selectedSubtitleSource.key,
      );
    }
    return osTracks;
  });

  // Flattened included-subtitle choices for the settings panel: one row
  // per language (Netflix-style), preferring the playing option's own
  // track when several options ship the same language. The old
  // two-level "From <source> use <file>" dropdowns are gone; picking a
  // row sets source + file together.
  // Human language name for a track label that may be a bare code
  // ("ar" -> "Arabic"); "und"/unknown becomes "Other", never shown raw.
  function languageName(label: string): string {
    const raw = label.trim();
    if (/^(und|zxx|mul|unknown)$/i.test(raw)) return "Other";
    if (/^[a-z]{2,3}(-[a-z0-9]+)?$/i.test(raw)) {
      try {
        return new Intl.DisplayNames(["en"], { type: "language" }).of(raw) ?? raw;
      } catch { return raw; }
    }
    return raw;
  }
  const preferredLangs = (() => {
    const langs = ["en"];
    if (typeof navigator !== "undefined")
      for (const l of navigator.languages ?? [navigator.language])
        langs.push(l.split("-")[0].toLowerCase());
    return [...new Set(langs)];
  })();

  const includedSubtitleChoices = $derived.by((): UnifiedTrack[] => {
    const activeId = source?.id;
    const ordered = [...vidcoreTracks].sort((a, b) => {
      const aActive = a.sourceKey === `vidcore:${activeId}` ? 0 : 1;
      const bActive = b.sourceKey === `vidcore:${activeId}` ? 0 : 1;
      return aActive - bActive;
    });
    const seen = new Set<string>();
    const choices: UnifiedTrack[] = [];
    for (const track of ordered) {
      const name = languageName(track.label);
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      choices.push({ ...track, label: name });
    }
    // Preferred languages first (English, then device), rest A-Z; "Other" last.
    const rank = (t: UnifiedTrack) => {
      if (t.label === "Other") return 99;
      const code = vidcoreTracks.find((v) => v.id === t.id)?.label.trim().toLowerCase().split("-")[0] ?? "";
      const i = preferredLangs.indexOf(code);
      const byName = preferredLangs.findIndex((c) => {
        try { return new Intl.DisplayNames(["en"], { type: "language" }).of(c) === t.label; } catch { return false; }
      });
      const r = i >= 0 ? i : byName;
      return r >= 0 ? r : 50;
    };
    return choices.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
  });

  function selectSubtitleTrack(track: UnifiedTrack | null) {
    if (!track) {
      selectedSubtitleSourceKey = "";
      selectedTrackId = null;
      osExpanded = false;
      return;
    }
    selectedSubtitleSourceKey = track.sourceKey;
    selectedTrackId = track.id;
    if (track.source !== "opensubtitles") osExpanded = false;
  }

  function openCommunitySubtitles() {
    selectedSubtitleSourceKey = "opensubtitles";
    osExpanded = true;
  }

  const selectedTrack = $derived(
    sourceTracks.find((t) => t.id === selectedTrackId) ?? null,
  );

  // All tracks the cue-loading effect may need to look up by id.
  const allTracks = $derived.by((): UnifiedTrack[] => [
    ...vidcoreTracks,
    ...osTracks,
  ]);

  function lookupTrack(id: string | null): UnifiedTrack | null {
    if (!id) return null;
    return allTracks.find((t) => t.id === id) ?? null;
  }

  // Pick the preferred default track for a source:
  //  - For the active playback server, honour the server's englishTrackIndex.
  //  - Otherwise pick the highest-downloaded file (OS) or simply the first.
  function preferredTrackForSource(key: string): UnifiedTrack | null {
    const src = subtitleSources.find((s) => s.key === key);
    if (!src) return null;

    if (src.kind === "vidcore" && src.serverId) {
      const serverItem = streamResult?.streams.find(
        (s) => s.id === src.serverId,
      );
      if (serverItem) {
        // Prefer English track if present (new unified spec has lang, old had englishTrackIndex)
        const tracksForServer = vidcoreTracks.filter((t) => t.sourceKey === key);
        const english =
          tracksForServer.find((trk) =>
            /^(en|eng|english)\b/i.test(trk.label.trim()),
          ) ?? null;
        if (english) return english;
        // Legacy: honour englishTrackIndex if present via serverItem (back-compat)
        const idx = (serverItem as any)?.englishTrackIndex ??
          (serverItem as any)?.result?.englishTrackIndex;
        if (typeof idx === "number" && idx >= 0) {
          const match = tracksForServer[idx];
          if (match) return match;
        }
      }
    }

    const tracks =
      src.kind === "vidcore"
        ? vidcoreTracks.filter((t) => t.sourceKey === key)
        : osTracks;
    if (tracks.length === 0) return null;
    return [...tracks].sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0))[0];
  }

  // OpenSubtitles state.
  let osLanguage = $state<string>("en");
  let osResults = $state<OpenSubtitlesResult[]>([]);
  let osTracks = $state<UnifiedTrack[]>([]);
  let osSearching = $state(false);
  let osError = $state<string | null>(null);
  let osExpanded = $state(false);
  let osHasSearched = $state(false);

  // The community-subtitles panel owns a history entry: Back collapses it
  // (keeping the chosen source and subtitles) before leaving the page.
  const osOverlay = registerOverlay("watch-opensubtitles", {
    open: () => (osExpanded = true),
    close: () => (osExpanded = false),
  });
  let osWasExpanded = false;
  $effect(() => {
    if (osExpanded === osWasExpanded) return;
    osWasExpanded = osExpanded;
    if (osExpanded) osOverlay.opened();
    else osOverlay.closed();
  });
  let osSearchController: AbortController | null = null;
  let osSearchRequestId = 0;

  function cancelOpenSubtitlesSearch() {
    osSearchRequestId += 1;
    osSearchController?.abort();
    osSearchController = null;
    osSearching = false;
  }

  // Settings panel (source + subtitles + quality in one place). Closed
  // by default — the summary line is all most viewers ever need — and
  // Back closes it like every other overlay.
  let settingsOpen = $state(false);
  let openSection = $state<"source" | "subtitles" | "quality" | null>(null);
  const settingsOverlay = registerOverlay("watch-settings", {
    open: () => (settingsOpen = true),
    close: () => (settingsOpen = false),
  });
  let settingsWasOpen = false;
  $effect(() => {
    if (settingsOpen === settingsWasOpen) return;
    settingsWasOpen = settingsOpen;
    if (settingsOpen) settingsOverlay.opened();
    else settingsOverlay.closed();
  });

  // Quality rows: Auto first, then renditions sharpest-first. Always
  // rendered (even before levels arrive / on native playback) so the
  // control never mysteriously disappears between options.
  const qualityChoices = $derived.by(() => {
    const sorted = [...hlsQualities].sort((a, b) => b.height - a.height);
    return sorted.map((quality, index) => ({
      quality,
      hint:
        sorted.length > 1 && index === 0
          ? "Sharpest"
          : sorted.length > 1 && index === sorted.length - 1
            ? "Uses least data"
            : null,
    }));
  });

  const currentQualityLabel = $derived.by(() => {
    if (selectedQuality === "auto") return "Auto quality";
    const match = hlsQualities.find((q) => q.id === selectedQuality);
    return match ? match.label : "Auto quality";
  });

  const settingsSummary = $derived.by(() => {
    if (loading) return "Finding the best option…";
    if (!currentChoice) return "Playback settings";
    const parts = [currentChoice.label];
    const n = sourceChoices.filter((c) => !c.unsupported && !c.failed).length;
    if (n > 0) parts.push(`${n} source${n === 1 ? "" : "s"}${findingMoreSources ? " · finding more" : ""}`);
    parts.push(
      selectedTrack ? `${languageName(selectedTrack.label)} subtitles` : "Subtitles off",
    );
    parts.push(currentQualityLabel);
    return parts.join(" · ");
  });

  const seasonOptions = $derived.by((): DropdownOption[] => {
    if (seasons.length === 0) return [{ label: "S1", value: "1" }];
    return seasons.map((item) => ({
      label: item.name || `S${item.seasonNumber}`,
      value: String(item.seasonNumber),
    }));
  });

  const episodeOptions = $derived.by((): DropdownOption[] =>
    Array.from({ length: episodeCount }, (_, i) => i + 1).map((n) => ({
      label: `E${n}`,
      value: String(n),
    })),
  );

  const languageOptions = $derived.by((): DropdownOption[] =>
    SUBTITLE_LANGUAGES.map((l) => ({ label: l.label, value: l.code })),
  );

  // Read cues from the reactive map — this is what triggers overlay updates
  const activeCues = $derived(cuesMap[selectedTrackId ?? ""] ?? []);

  // Load subtitle file when a track is selected (lazy loading). Looks the
  // track up by id across every source so a previously picked OS track still
  // resolves even while the "From" dropdown is showing another source.
  $effect(() => {
    const track = lookupTrack(selectedTrackId);
    if (!track) return;
    // Skip if this track has already been fetched — even when it parsed to
    // zero cues or failed. Guarding on "loaded, any result" (rather than
    // "has cues") is what stops an endless refetch loop for files that come
    // back empty.
    if (cuesMap[track.id] !== undefined) return;

    const controller = new AbortController();

    const storeCues = (text: string) => {
      if (controller.signal.aborted) return;
      cuesMap[track.id] = parseSubtitles(text);
    };
    const markAttempted = () => {
      // Record a fetch was attempted so the effect doesn't hot-loop retrying.
      if (!controller.signal.aborted) cuesMap[track.id] ??= [];
    };

    if (track.source === "vidcore") {
      void fetch(track.src, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.text();
        })
        .then((text) => storeCues(text))
        .catch(markAttempted);
    } else if (track.source === "opensubtitles") {
      const fileId = Number(track.src);
      if (!Number.isSafeInteger(fileId) || fileId <= 0) {
        markAttempted();
        return;
      }
      void fetchSubtitleText(fileId, controller.signal)
        .then((text) => storeCues(text))
        .catch(markAttempted);
    }

    return () => controller.abort();
  });

  // Reset subtitle state when the underlying stream source changes (new
  // server picked, or new TV episode loaded).
  $effect(() => {
    void source;
    cancelOpenSubtitlesSearch();
    osResults = [];
    osTracks = [];
    osError = null;
    osHasSearched = false;
    osExpanded = false;
    selectedSubtitleSourceKey = "";
    selectedTrackId = null;
    subtitleDelay = pendingRestore?.delay ?? 0;
    subtitleAutoSelected = false;
    cuesMap = {};

    return () => cancelOpenSubtitlesSearch();
  });

  // Once the stream result lands, auto-select a sensible default subtitle
  // source: prefer the active playback server when it ships captions (and
  // honour its englishTrackIndex), otherwise fall back to another server.
  // Runs at most once per stream source so the user's manual choice sticks.
  $effect(() => {
    if (!streamResult || subtitleAutoSelected) return;
    if (pendingRestore?.subtitleOff) { subtitleAutoSelected = true; return; }
    if (pendingRestore?.subtitleLang) {
      const match = includedSubtitleChoices.find(
        (t) => t.label.toLowerCase() === pendingRestore!.subtitleLang!.toLowerCase());
      if (match) { selectSubtitleTrack(match); subtitleAutoSelected = true; return; }
    }
    const active = streamResult.streams.find(
      (s) => s.id === selectedServerId,
    );
    // Preferred languages first (English, then device): the included
    // choices are already ordered that way, so take the head rather
    // than whatever track the active server listed first.
    const preferredIncluded = includedSubtitleChoices[0];
    if (preferredIncluded) {
      selectedSubtitleSourceKey = preferredIncluded.sourceKey;
      selectedTrackId = preferredIncluded.id;
      subtitleAutoSelected = true;
      return;
    }
    let chosen: SubtitleSource | null = null;
    if (active && active.tracks.length > 0) {
      chosen =
        subtitleSources.find(
          (s) => s.kind === "vidcore" && s.serverId === active.id,
        ) ?? null;
    }
    if (!chosen) {
      chosen = subtitleSources.find((s) => s.kind === "vidcore") ?? null;
    }
    if (chosen) {
      selectedSubtitleSourceKey = chosen.key;
      const preferred = preferredTrackForSource(chosen.key);
      selectedTrackId = preferred ? preferred.id : null;
    }
    subtitleAutoSelected = true;
  });

  // -------------------------------------------------------------------------
  // Subtitle injection into the player
  // -------------------------------------------------------------------------
  // Inject the selected subtitle file as a native text track on the <video>
  // element. Unlike the old DOM overlay this renders with the built-in player
  // controls (including fullscreen) and on lockscreen/Now Playing surfaces.
  let subtitleTextTrack: TextTrack | null = null;

  $effect(() => {
    const el = video;
    const cues = activeCues;
    if (!el) return;

    // Clear the previous injected track so cues never stack up.
    if (subtitleTextTrack) {
      try {
        while (subtitleTextTrack.cues && subtitleTextTrack.cues.length > 0) {
          subtitleTextTrack.removeCue(subtitleTextTrack.cues[0] as VTTCue);
        }
      } catch {}
      subtitleTextTrack.mode = "hidden";
      subtitleTextTrack = null;
    }

    if (!cues || cues.length === 0 || typeof VTTCue === "undefined") return;

    const track = el.addTextTrack(
      "subtitles",
      selectedTrack?.label ?? "Subtitles",
      "und",
    );
    subtitleTextTrack = track;
    track.mode = "showing";

    const shift = subtitleDelay || 0;
    for (const cue of cues) {
      try {
        track.addCue(
          new VTTCue(
            Math.max(0, cue.start + shift),
            Math.max(0, cue.end + shift),
            cue.text,
          ),
        );
      } catch {}
    }
  });

  // -------------------------------------------------------------------------
  // Media Session (Now Playing / lockscreen metadata)
  // -------------------------------------------------------------------------
  $effect(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;

    const artwork: MediaImage[] = [];
    const backdrop = details?.backdropPath ?? null;
    const backdropUrl = backdrop
      ? tmdbPosterUrl(backdrop, "w780")
      : null;
    if (backdropUrl) {
      artwork.push({ src: backdropUrl, sizes: "780x440", type: "image/jpeg" });
    }
    const posterUrl = displayPoster;
    if (posterUrl) {
      artwork.push({ src: posterUrl, sizes: "500x750", type: "image/jpeg" });
    }

    const year = details?.releaseDate?.slice(0, 4);
    const artist =
      (details?.creators?.length ?? 0) > 0
        ? (details?.creators ?? []).join(", ")
        : (details?.genres?.length ?? 0) > 0
          ? (details?.genres ?? []).join(" · ")
          : (year || "Melana");

    try {
      session.metadata = new MediaMetadata({
        title: displayTitle,
        artist,
        album:
          mediaType === "tv"
            ? `Season ${season} · Episode ${episode}${year ? ` · ${year}` : ""}`
            : (year || "Melana"),
        artwork,
      });
    } catch {}

    // Wire up lock-screen / hardware transport controls.
    const handlers: Partial<Record<MediaSessionAction, MediaSessionActionHandler>> = {
      play: () => void video?.play().catch(() => {}),
      pause: () => video?.pause(),
      seekbackward: () => {
        if (video) video.currentTime = Math.max(0, video.currentTime - 10);
      },
      seekforward: () => {
        if (video) {
          video.currentTime = Math.min(video.duration || 0, video.currentTime + 10);
        }
      },
    };
    for (const action of Object.keys(handlers) as MediaSessionAction[]) {
      const handler = handlers[action];
      if (handler) {
        try {
          session.setActionHandler(action, handler);
        } catch {}
      }
    }

    return () => {
      try {
        for (const action of Object.keys(handlers) as MediaSessionAction[]) {
          session.setActionHandler(action, null);
        }
      } catch {}
    };
  });

  // Keep Now Playing seek position in sync with playback.
  $effect(() => {
    const el = video;
    if (!el || !("mediaSession" in navigator)) return;
    const target: HTMLVideoElement = el;

    function updatePosition() {
      if (!Number.isFinite(target.duration) || target.duration <= 0) return;
      try {
        navigator.mediaSession.setPositionState?.({
          duration: target.duration,
          playbackRate: target.playbackRate,
          position: target.currentTime,
        });
      } catch {}
    }

    el.addEventListener("timeupdate", updatePosition);
    el.addEventListener("durationchange", updatePosition);
    return () => {
      el.removeEventListener("timeupdate", updatePosition);
      el.removeEventListener("durationchange", updatePosition);
    };
  });

  // -------------------------------------------------------------------------
  // Stream loading
  // -------------------------------------------------------------------------

  function mediaSummary(): MediaSummary | null {
    if (!mediaType || !validRequest) return null;
    return {
      id: idParam,
      mediaType,
      title: titleParam,
      posterPath,
      backdropPath: null,
      releaseDate: null,
      rating: null,
      voteCount: null,
      popularity: null,
      overview: "",
    };
  }

  $effect(() => {
    void detailsAttempt;
    const media = mediaSummary();
    if (!media || media.mediaType !== "tv") {
      details = null;
      detailsLoading = false;
      return;
    }

    const controller = new AbortController();
    detailsLoading = true;
    void fetchMediaDetails(media, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        details = result;
        const firstSeason = result.seasons.find((item) => item.seasonNumber > 0);
        if (firstSeason) season = firstSeason.seasonNumber;
      })
      .catch(() => {
        details = null;
      })
      .finally(() => {
        if (!controller.signal.aborted) detailsLoading = false;
      });

    return () => controller.abort();
  });

  $effect(() => {
    void streamAttempt;
    if (!mediaType || !validRequest) return;
    const controller = new AbortController();
    loading = true;
    findingMoreSources = false;
    error = null;
    switchedNotice = null;
    streamResult = null;
    selectedServerId = "";

    void getStream(mediaType, idParam, season, episode, controller.signal, titleParam)
      .then((result) => {
        if (controller.signal.aborted) return;
        // A /sources answer proves the server is awake; clear any
        // warming badge immediately.
        markServerOnline();
        streamResult = result;
        failedServers = new Set();
        // Auto best default: first playable option in server order.
        selectedServerId =
          result.streams.find((s) => s.type !== "dash")?.id ?? "";
        // Sparse result (<=1 source): refetch once in background and merge
        // new sources in. Existing stream objects keep identity, so the
        // playing source is not re-attached and position is preserved.
        {
          // Race-to-enough first answers can be sparse (Hexa-only
          // while MeowTV/Cinejoy still run); stragglers land in the
          // proxier cache incrementally. Merge repeatedly until the
          // list looks full, showing a loader meanwhile so a sparse
          // first answer never looks like the final list.
          const delays = [2500, 6000, 12000, 20000, 32000, 45000];
          if (result.streams.length < 4) findingMoreSources = true;
          delays.forEach((delay, i) => {
            setTimeout(() => {
              if (controller.signal.aborted) return;
              if ((streamResult?.streams.length ?? 0) >= 4) {
                findingMoreSources = false;
                return;
              }
              void getStream(mediaType, idParam, season, episode, controller.signal, titleParam)
                .then((again) => {
                  if (controller.signal.aborted || !streamResult) return;
                  const have = new Set(streamResult.streams.map((x) => x.url));
                  const fresh = again.streams.filter((x) => !have.has(x.url));
                  if (fresh.length) {
                    const base = streamResult.streams.length;
                    fresh.forEach((x, j) => (x.id = `stream-${base + j}`));
                    streamResult = { streams: [...streamResult.streams, ...fresh] };
                  }
                })
                .catch(() => {})
                .finally(() => {
                  if (controller.signal.aborted) return;
                  if ((streamResult?.streams.length ?? 0) >= 4 || i === delays.length - 1) {
                    findingMoreSources = false;
                  }
                });
            }, delay);
          });
        }
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          console.error("Could not load playback options", reason);
          error =
            "We couldn't load this title. Check your connection and try again.";
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) loading = false;
      });

    return () => controller.abort();
  });

  $effect(() => {
    const el = video;
    const src = source;
    void playbackAttempt; // retry-after-all-failed forces a re-attach
    if (!el || !src) return;

    // A new source has a new rendition list; begin conservatively again.
    // attachHls reports the real starting quality (lowest rendition on
    // hls.js, Auto on native playback) via onQualityChange.
    hlsQualities = [];
    selectedQuality = pendingRestore?.qualityAuto ? "auto" : selectedQuality;
    applyRestore(el);

    // mp4 streams are played natively – no hls.js needed.
    // The file is proxied through the fast edge (spadik) with the per-stream origin.
    if (src.type === "mp4") {
      hlsAttachment = null;
      let upstream = src.url;
      if (isProxiedStreamUrl(upstream)) {
        upstream = extractUpstreamUrl(upstream) || upstream;
      }
      const proxiedUrl = fastProxiedUrl(upstream, src.origin);
      el.src = proxiedUrl;
      el.load();

      let shouldAutoPlay = !pendingRestore?.paused;
      const tryPlay = () => {
        if (!shouldAutoPlay || !el.paused) return;
        void el.play().catch(() => {});
      };
      const stopAutoPlay = () => {
        shouldAutoPlay = false;
      };
      const onCanPlay = () => tryPlay();
      el.addEventListener("canplay", onCanPlay, { once: true });
      el.addEventListener("canplaythrough", onCanPlay, { once: true });
      el.addEventListener("play", stopAutoPlay, { once: true });
      el.addEventListener("pause", stopAutoPlay, { once: true });
      let mp4Settled = false;
      const onMp4Error = () => {
        if (mp4Settled) return;
        mp4Settled = true;
        handleFatalStreamError(
          "This option can't play in your browser. Try another playback option.",
          src.id,
        );
      };
      el.addEventListener("error", onMp4Error);
      // A hung file that never errors should not block failover forever.
      const mp4Watchdog = setTimeout(() => {
        if (el.readyState < 2) onMp4Error();
      }, 15_000);
      const clearMp4Watchdog = () => clearTimeout(mp4Watchdog);
      el.addEventListener("loadedmetadata", clearMp4Watchdog, { once: true });
      el.addEventListener("canplay", clearMp4Watchdog, { once: true });
      if (el.readyState >= 2) tryPlay();

      return () => {
        mp4Settled = true;
        clearMp4Watchdog();
        el.removeEventListener("error", onMp4Error);
        el.removeEventListener("loadedmetadata", clearMp4Watchdog);
        el.removeEventListener("canplay", clearMp4Watchdog);
        el.removeEventListener("canplay", onCanPlay);
        el.removeEventListener("canplaythrough", onCanPlay);
        el.removeEventListener("play", stopAutoPlay);
        el.removeEventListener("pause", stopAutoPlay);
        el.removeAttribute("src");
        el.load();
      };
    }

    if (src.type === "dash") {
      // Unsupported here: skip straight to the next playable option.
      handleFatalStreamError(
        "This option can't play in your browser. Try another playback option.",
        src.id,
      );
      return;
    }

    // HLS (m3u8) – use hls.js with origin-aware manifest proxy
    const attachment = attachHls(el, src.url, src.origin, {
      initialQuality: pendingRestore?.qualityAuto ? "auto" : "lowest",
      onQualitiesChange: (qualities) => {
        hlsQualities = qualities;
        // Nearest rendition to the pre-switch quality height.
        const want = pendingRestore?.qualityHeight;
        if (want && qualities.length) {
          const nearest = [...qualities].sort((a,b)=>Math.abs(a.height-want)-Math.abs(b.height-want))[0];
          if (nearest) { selectedQuality = nearest.id; hlsAttachment?.setQuality(nearest.id); }
          if (pendingRestore) pendingRestore.qualityHeight = null;
        }
      },
      onQualityChange: (quality) => {
        selectedQuality = quality;
      },
      onFatalError: (message) => handleFatalStreamError(message, src.id),
    });
    hlsAttachment = attachment;
    return () => {
      if (hlsAttachment === attachment) hlsAttachment = null;
      attachment?.destroy();
    };
  });

  // -------------------------------------------------------------------------
  // OpenSubtitles actions
  // -------------------------------------------------------------------------

  async function searchOpenSubtitles() {
    if (!mediaType || !validRequest || osSearching) return;

    const requestMediaType = mediaType;
    const requestId = idParam;
    const requestLanguage = osLanguage;
    const requestSeason = season;
    const requestEpisode = episode;
    const controller = new AbortController();
    const searchRequestId = ++osSearchRequestId;

    osSearchController = controller;
    osSearching = true;
    osError = null;
    osResults = [];
    osTracks = [];

    try {
      const results = await searchSubtitles(
        requestId,
        requestLanguage,
        requestMediaType,
        requestMediaType === "tv" ? requestSeason : undefined,
        requestMediaType === "tv" ? requestEpisode : undefined,
        controller.signal,
      );

      if (controller.signal.aborted || searchRequestId !== osSearchRequestId) return;
      osResults = results;
      osHasSearched = true;

      // Flatten every result's files into one list the "use <file>" dropdown
      // can show. Prefixing the release name gives users enough context to
      // pick a release-matching subtitle.
      const tracks: UnifiedTrack[] = [];
      for (const result of results) {
        const langLabel =
          SUBTITLE_LANGUAGES.find((l) => l.code === result.language)?.label ??
          result.language;
        for (const file of result.files) {
          tracks.push({
            id: `os:${result.id}:${file.id}`,
            label:
              results.length > 1
                ? `${langLabel} · ${truncateMiddle(result.release, 28)} · ${truncateMiddle(file.fileName, 32)}`
                : `${langLabel} · ${truncateMiddle(file.fileName, 48)}`,
            source: "opensubtitles",
            sourceKey: "opensubtitles",
            src: String(file.id),
            downloads: file.downloads,
          });
        }
      }
      tracks.sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0));
      osTracks = tracks;

      if (tracks.length > 0 && selectedSubtitleSourceKey === "opensubtitles") {
        selectedTrackId = tracks[0].id;
      }
    } catch (reason: unknown) {
      if (!controller.signal.aborted && searchRequestId === osSearchRequestId) {
        console.error("Subtitle search failed", reason);
        osError = "Subtitle search didn't work. Try again.";
      }
    } finally {
      if (searchRequestId === osSearchRequestId) {
        osSearchController = null;
        osSearching = false;
      }
    }
  }

  /** Truncate a long string from the middle with an ellipsis (macOS-style). */
  function truncateMiddle(value: string, maxLength: number): string {
    if (value.length <= maxLength) return value;
    const keep = Math.max(1, maxLength - 1); // reserve room for the ellipsis
    const left = Math.ceil(keep / 2);
    const right = Math.floor(keep / 2);
    return `${value.slice(0, left)}…${value.slice(value.length - right)}`;
  }

  // -------------------------------------------------------------------------
  // Delay controls
  // -------------------------------------------------------------------------

  function adjustDelay(delta: number) {
    subtitleDelay = Math.round((subtitleDelay + delta) * 100) / 100;
  }

  function resetDelay() {
    subtitleDelay = 0;
  }

  function formatDelay(seconds: number): string {
    const sign = seconds >= 0 ? "+" : "";
    return `${sign}${seconds.toFixed(2)}s`;
  }

  function selectQuality(value: string) {
    const quality: HlsQualitySelection = value === "auto" ? "auto" : Number(value);
    if (quality !== "auto" && (!Number.isInteger(quality) || quality < 0)) return;
    selectedQuality = quality;
    hlsAttachment?.setQuality(quality);
  }

  function selectSeason(value: number) {
    season = value;
    episode = 1;
  }

  // Stepping back through history (instead of pushing a fresh /browse entry)
  // is what lets Browse restore the exact list, sheet and scroll the user left.
  // Only safe when we know the previous entry is Browse.
  let cameFromBrowse = $state(false);
  afterNavigate((navigation) => {
    cameFromBrowse = navigation.from?.route.id === "/browse";
  });

  // -------------------------------------------------------------------------
  // Chromecast
  // -------------------------------------------------------------------------
  // Button renders only when the Cast sender SDK reports availability
  // (Chrome/Edge). iOS Safari has no sender API, so no button there.
  let castState = $state<CastState>("unavailable");
  let castError = $state<string | null>(null);

  $effect(() => {
    if (!browser) return;
    const unsubscribe = onCastStateChange((next) => (castState = next));
    void initCast();
    return unsubscribe;
  });

  async function toggleCast() {
    castError = null;
    if (castState === "casting") {
      const position = stopCasting();
      if (video && position !== null && Number.isFinite(position)) {
        video.currentTime = position;
        void video.play().catch(() => {});
      }
      return;
    }
    const src = source;
    if (!src || src.type === "dash") return;
    // Only WebVTT embedded tracks can go to the default receiver;
    // SRT / OpenSubtitles tracks stay local (see cast.ts header).
    const track = selectedTrack;
    const castSubtitleUrl =
      track && track.source === "vidcore" ? getCastSubtitleUrl(track.src) : null;
    const subtitleTrack =
      track && castSubtitleUrl
        ? { url: castSubtitleUrl, label: track.label }
        : null;
    try {
      await castMedia({
        url: getCastPlaybackUrl(src),
        contentType:
          src.type === "hls" ? "application/x-mpegURL" : "video/mp4",
        title: displayTitle,
        subtitle:
          mediaType === "tv" ? `Season ${season} · Episode ${episode}` : undefined,
        posterUrl: displayPoster,
        startTime: video?.currentTime ?? 0,
        subtitleTrack,
      });
      video?.pause();
    } catch (reason) {
      // User cancelling the device picker is not an error worth showing.
      const message = reason instanceof Error ? reason.message : String(reason);
      if (!/cancel/i.test(message)) {
        console.error("Casting failed", reason);
        castError = "Couldn't start casting. Try again.";
      }
    }
  }

  function leaveWatch() {
    // Like the browser Back button: dismiss an open menu/panel first.
    if (closeTopOverlay()) return;
    if (cameFromBrowse) {
      history.back();
      return;
    }
    // Deep-linked here: replace this entry so browser Back from Browse
    // does not return to Watch in a loop.
    void goto(resolve("/browse"), { replaceState: true });
  }
</script>

{#snippet choiceRow(label: string, hint: string | null, checked: boolean, disabled: boolean, onPick: () => void)}
  <button
    type="button"
    class="flex w-full items-center gap-2 rounded-[10px] px-2 py-2 text-left transition-colors hover:bg-app-surface-hover disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
    class:bg-app-surface-hover={checked}
    role="option"
    aria-selected={checked}
    aria-disabled={disabled}
    {disabled}
    onclick={onPick}
  >
    <span class="flex h-4 w-4 shrink-0 items-center justify-center">
      {#if checked}
        <svg class="h-3.5 w-3.5 text-apple-blue" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12" />
        </svg>
      {/if}
    </span>
    <span class="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>
    {#if hint}
      <span class="shrink-0 text-xs text-app-secondary-label">{hint}</span>
    {/if}
  </button>
{/snippet}

{#snippet chip(label: string, checked: boolean, onPick: () => void)}
  <button type="button" role="option" aria-selected={checked} onclick={onPick}
    class="rounded-full border px-3 py-1.5 text-sm font-medium transition-colors {checked ? 'border-apple-blue bg-apple-blue text-white' : 'border-app-separator bg-app-canvas/60 text-app-label hover:bg-app-surface-hover'}">{label}</button>
{/snippet}

{#snippet sectionHead(id: "source" | "subtitles" | "quality", title: string, value: string)}
  <button type="button" class="flex w-full items-center gap-3 py-2.5 text-left" aria-expanded={openSection === id}
    onclick={() => (openSection = openSection === id ? null : id)}>
    <span class="w-20 shrink-0 text-xs font-bold uppercase tracking-wide text-app-secondary-label">{title}</span>
    <span class="min-w-0 flex-1 truncate text-sm font-semibold">{value}</span>
    <svg class="h-3.5 w-3.5 shrink-0 text-app-secondary-label transition-transform duration-200" class:rotate-180={openSection === id} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9" /></svg>
  </button>
{/snippet}

<svelte:head>
  <title>{displayTitle} - Melana</title>
</svelte:head>

<main class="min-h-screen bg-app-canvas pb-10 text-app-label">
  {#if !validRequest}
    <div class="px-4 pt-[calc(env(safe-area-inset-top)+1rem)] sm:px-8">
      <div class="mx-auto max-w-6xl">
        <button
          type="button"
          class="mb-5 inline-flex items-center rounded-lg p-2 text-app-secondary-label hover:bg-apple-white/10 hover:text-app-label"
          onclick={leaveWatch}
          aria-label="Back to browse"
        >
          <svg class="h-6 w-6" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" aria-hidden="true">
            <path stroke-linecap="round" stroke-linejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
          </svg>
        </button>
        <section class="rounded-2xl border border-apple-red/50 bg-apple-red/10 p-6">
          <h1 class="text-xl font-bold">This link isn't valid</h1>
          <p class="mt-2 text-app-secondary-label">Choose a title from Browse and press Play to start watching.</p>
        </section>
      </div>
    </div>
  {:else}
    <!-- Full-width video player -->
    <div class="relative bg-black">
      <div class="relative aspect-video w-full bg-app-surface">
        {#if loading}
          <div class="flex h-full flex-col items-center justify-center gap-3 text-app-secondary-label" aria-live="polite">
            <span class="flex items-center gap-3">
              <span class="h-5 w-5 animate-spin rounded-full border-2 border-app-secondary-label border-t-transparent"></span>
              Finding your video…
            </span>
            <ServerWarmingBadge />
          </div>
        {:else if error}
          <div class="flex h-full flex-col items-center justify-center px-6 text-center">
            <p class="font-bold text-apple-red">Couldn't load this video</p>
            <p class="mt-2 max-w-md text-sm text-app-secondary-label">{error}</p>
            <button
              type="button"
              class="mt-4 rounded-[10px] border border-apple-blue/40 bg-apple-blue/15 px-4 py-1.5 text-sm font-semibold text-apple-blue transition-colors hover:bg-apple-blue/25"
              onclick={() =>
                streamResult ? retryPlayback() : (streamAttempt += 1)}
            >
              Try again
            </button>
          </div>
        {:else if source}
          <video
            bind:this={video}
            class="h-full w-full bg-black"
            controls
            playsinline
            crossorigin="anonymous"
            preload="auto"
            poster={displayPoster ?? undefined}
            aria-label={`Watch ${displayTitle}`}
          >
            Your browser can't play this video.
          </video>
        {/if}
      </div>
    </div>

    <!-- Controls below player -->
    <div class="px-4 pt-[calc(env(safe-area-inset-top)+1rem)] sm:px-8">
      <div class="mx-auto max-w-6xl">

        <!-- Title row -->
        <div class="mt-5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            class="inline-flex items-center rounded-lg p-2 text-app-secondary-label hover:bg-apple-white/10 hover:text-app-label"
            onclick={leaveWatch}
            aria-label="Back to browse"
          >
            <svg class="h-6 w-6" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" aria-hidden="true">
              <path stroke-linecap="round" stroke-linejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
            </svg>
          </button>
          <h1 class="text-2xl font-extrabold tracking-tight">{displayTitle}</h1>
          <ServerWarmingBadge />
          {#if castState !== "unavailable" && source && source.type !== "dash"}
            <button
              type="button"
              class="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm font-semibold {castState === 'casting' ? 'text-apple-blue' : 'text-app-secondary-label hover:bg-apple-white/10 hover:text-app-label'} disabled:opacity-50"
              onclick={toggleCast}
              disabled={castState === "connecting"}
              aria-label={castState === "casting" ? "Stop casting" : "Cast to device"}
              title={castState === "casting" ? "Stop casting" : "Cast to device"}
            >
              <svg class="h-6 w-6 shrink-0" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z"/></svg>
              {#if castState === "connecting"}Connecting…{:else if castState === "casting"}Casting{:else}Cast{/if}
            </button>
          {/if}
          {#if castError}
            <span class="text-xs text-apple-red">{castError}</span>
          {/if}
          {#if castState === "casting"}
            <span class="text-xs text-app-secondary-label">Changes here won't update the TV — stop casting to switch.</span>
          {/if}
          {#if source?.is4k}
            <span class="rounded-md bg-apple-green/15 px-2 py-0.5 text-xs font-bold uppercase tracking-wide text-apple-green">4K</span>
          {/if}
        </div>

        <!-- Season / Episode (TV only) -->
        {#if mediaType === "tv"}
          <div class="mt-4 flex flex-wrap items-center gap-2">
            {#if details}
              <Dropdown
                options={seasonOptions}
                value={String(season)}
                onChange={(v) => selectSeason(Number(v))}
                overlayId="watch-season"
              />
              <Dropdown
                options={episodeOptions}
                value={String(episode)}
                onChange={(v) => (episode = Number(v))}
                overlayId="watch-episode"
              />
            {:else if detailsLoading}
              <span class="text-xs text-app-secondary-label">Loading seasons…</span>
            {:else}
              <span class="text-xs text-app-secondary-label">Couldn't load seasons.</span>
              <button
                type="button"
                class="rounded-[10px] border border-apple-blue/40 bg-apple-blue/15 px-3 py-1 text-sm font-semibold text-apple-blue transition-colors hover:bg-apple-blue/25"
                onclick={() => (detailsAttempt += 1)}
              >
                Retry
              </button>
            {/if}
          </div>
        {/if}

        <!-- Playback settings: one panel for source, subtitles and
             quality. Closed it is a single summary line; the best
             option, subtitles and quality are already picked. -->
        <section class="mt-4 overflow-hidden rounded-2xl border border-app-separator bg-app-surface">
          <button
            type="button"
            class="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-app-surface-hover"
            onclick={() => (settingsOpen = !settingsOpen)}
            aria-expanded={settingsOpen}
          >
            <span class="min-w-0 flex-1">
              <span class="flex items-center gap-2 truncate text-sm font-semibold">
                {#if findingMoreSources}
                  <span class="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-apple-blue border-t-transparent" aria-hidden="true"></span>
                {/if}
                <span class="truncate">{settingsSummary}</span>
              </span>
              {#if switchedNotice}
                <span class="mt-0.5 block text-xs text-app-secondary-label">{switchedNotice}</span>
              {/if}
            </span>
            <span class="shrink-0 text-sm font-semibold text-apple-blue">
              {settingsOpen ? "Done" : "Change"}
            </span>
            <svg
              class="h-3.5 w-3.5 shrink-0 text-app-secondary-label transition-transform duration-200"
              class:rotate-180={settingsOpen}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="3"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>

          {#if settingsOpen}
            <div class="divide-y divide-app-separator border-t border-app-separator px-4 py-1">
              <!-- Source -->
              <div>
                {@render sectionHead("source", "Source", currentChoice?.label ?? "Finding options…")}
                {#if openSection === "source"}
                  <div class="max-h-56 overflow-y-auto pb-3" role="listbox" aria-label="Source">
                    {#each sourceChoices as choice (choice.stream.id)}
                      {@render choiceRow(
                        choice.label,
                        choice.failed ? "Didn't load" : choice.unsupported ? "Can't play here" : choice.hint,
                        source?.id === choice.stream.id,
                        choice.failed || choice.unsupported,
                        () => selectServer(choice.stream.id),
                      )}
                    {:else}
                      <p class="py-2 text-sm text-app-secondary-label">Finding options…</p>
                    {/each}
                    {#if findingMoreSources}
                      <div class="py-2" role="status" aria-live="polite" aria-label="Finding more sources">
                        <div class="flex items-center gap-2.5 py-1.5">
                          <span class="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-apple-blue border-t-transparent" aria-hidden="true"></span>
                          <span class="text-sm text-app-secondary-label">Finding more sources…</span>
                        </div>
                        <div class="animate-pulse space-y-2 pt-1" aria-hidden="true">
                          <div class="h-9 rounded-xl bg-app-surface-hover"></div>
                          <div class="h-9 w-4/5 rounded-xl bg-app-surface-hover"></div>
                        </div>
                      </div>
                    {/if}
                  </div>
                {/if}
              </div>

              <!-- Subtitles: language chips, preferred first -->
              <div>
                {@render sectionHead("subtitles", "Subtitles", selectedTrack ? languageName(selectedTrack.label) : "Off")}
                {#if openSection === "subtitles"}
                  <div class="max-h-56 overflow-y-auto pb-3">
                    <div class="flex flex-wrap gap-1.5" role="listbox" aria-label="Subtitles">
                      {@render chip("Off", !selectedTrack && selectedSubtitleSourceKey !== "opensubtitles", () => selectSubtitleTrack(null))}
                      {#each includedSubtitleChoices as track (track.id)}
                        {@render chip(track.label, selectedTrackId === track.id, () => selectSubtitleTrack(track))}
                      {/each}
                      {@render chip("More languages…", selectedSubtitleSourceKey === "opensubtitles", openCommunitySubtitles)}
                    </div>
                    {#if selectedTrack && cuesMap[selectedTrack.id] !== undefined && cuesMap[selectedTrack.id].length === 0}
                      <p class="mt-2 text-xs text-apple-red">Those subtitles couldn't load. Try another language.</p>
                    {/if}
            {#if selectedSubtitleSource?.kind === "opensubtitles" && osExpanded}
              <div class="mt-3 space-y-3 border-t border-app-separator pt-3">
                <div class="flex flex-wrap items-center gap-2">
                  <Dropdown
                    options={languageOptions}
                    value={osLanguage}
                    onChange={(code) => (osLanguage = code)}
                    overlayId="watch-subtitle-language"
                  />
                  <button
                    type="button"
                    class="inline-flex items-center gap-2 rounded-[10px] border border-apple-blue/40 bg-apple-blue/15 px-3 py-1 text-sm font-semibold text-apple-blue transition-colors hover:bg-apple-blue/25 disabled:opacity-50"
                    onclick={searchOpenSubtitles}
                    disabled={osSearching}
                  >
                    {#if osSearching}
                      <span class="h-4 w-4 animate-spin rounded-full border-2 border-apple-blue border-t-transparent"></span>
                    {/if}
                    {osSearching ? "Searching…" : osHasSearched ? "Search again" : "Search"}
                  </button>
                </div>
                {#if osError}
                  <p class="text-sm text-apple-red">{osError}</p>
                {:else if !osHasSearched && !osSearching}
                  <p class="text-xs text-app-secondary-label">
                    Pick a language and press Search to find community subtitles for{" "}
                    {mediaType === "tv" ? `S${season} E${episode}` : "this title"}.
                  </p>
                {:else if osHasSearched && !osSearching && osTracks.length === 0}
                  <p class="text-xs text-app-secondary-label">No subtitles found for that language.</p>
                {/if}
                {#if osTracks.length > 0}
                  <div class="max-h-56 overflow-y-auto" role="listbox" aria-label="Community subtitles">
                    {#each osTracks as track (track.id)}
                      {@render choiceRow(
                        track.label,
                        typeof track.downloads === "number"
                          ? `${track.downloads.toLocaleString()} downloads`
                          : null,
                        selectedTrackId === track.id,
                        false,
                        () => selectSubtitleTrack(track),
                      )}
                    {/each}
                  </div>
                {/if}
              </div>
            {/if}

            {#if selectedTrack && activeCues.length > 0}
              <div class="mt-3 flex items-center gap-2 border-t border-app-separator pt-3">
                <span class="text-sm font-medium text-app-secondary-label">Timing</span>
                <span class="flex-1"></span>
                <button
                  type="button"
                  class="inline-flex h-7 w-7 items-center justify-center rounded-md border border-app-separator text-app-secondary-label hover:bg-app-surface-hover hover:text-app-label"
                  onclick={() => adjustDelay(-0.25)}
                  aria-label="Subtitles 0.25s earlier"
                >
                  <svg class="h-3.5 w-3.5" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" aria-hidden="true">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M10.5 19.5 3 12m0 0 7.5-7.5M3 12h18" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="min-w-[4rem] rounded-md border border-app-separator px-2 py-1 text-center text-xs font-semibold tabular-nums text-app-secondary-label hover:text-app-label"
                  onclick={resetDelay}
                  title="Click to reset"
                >{formatDelay(subtitleDelay)}</button>
                <button
                  type="button"
                  class="inline-flex h-7 w-7 items-center justify-center rounded-md border border-app-separator text-app-secondary-label hover:bg-app-surface-hover hover:text-app-label"
                  onclick={() => adjustDelay(0.25)}
                  aria-label="Subtitles 0.25s later"
                >
                  <svg class="h-3.5 w-3.5" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" aria-hidden="true">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M13.5 4.5 21 12m0 0-7.5 7.5M21 12H3" />
                  </svg>
                </button>
              </div>
            {/if}
          </div>
                {/if}
              </div>

              <!-- Quality -->
              <div>
                {@render sectionHead("quality", "Quality", currentQualityLabel)}
                {#if openSection === "quality"}
                  <div class="pb-3">
                    {#if qualityChoices.length > 1}
                      <div class="flex flex-wrap gap-1.5" role="listbox" aria-label="Quality">
                        {@render chip("Auto", selectedQuality === "auto", () => selectQuality("auto"))}
                        {#each qualityChoices as { quality } (quality.id)}
                          {@render chip(quality.label, selectedQuality === quality.id, () => selectQuality(String(quality.id)))}
                        {/each}
                      </div>
                    {:else}
                      <p class="text-xs text-app-secondary-label">{qualityChoices.length === 1 ? `Only ${qualityChoices[0].quality.label} is available for this option.` : source?.type === "mp4" ? "Only one quality is available for this option." : "Quality adjusts automatically for this option."}</p>
                    {/if}
                  </div>
                {/if}
              </div>
            </div>
          {/if}
        </section>
      </div>
    </div>
  {/if}
</main>
