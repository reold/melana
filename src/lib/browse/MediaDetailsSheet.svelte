<script module lang="ts">
  /** Exported so callers can persist and validate a restored sheet height. */
  export const COMPACT_SNAP_POINT = 0.58;
  export const EXPANDED_SNAP_POINT = 0.94;
</script>

<script lang="ts">
  import Drawer from "@harshmandan/svaul";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { fetchMediaDetails, tmdbPosterSrcSet, tmdbPosterUrl } from "$lib/tmdb/client";
  import type { MediaDetails, MediaSummary } from "$lib/tmdb/types";
  import { onMount } from "svelte";
  import { fade, fly } from "svelte/transition";
  import { cubicOut } from "svelte/easing";
  import { pullStart, pullMove, pullEnd, dragStart, dragMove, dragEnd, type PullState, type DragState } from "./sheet-pull";

  interface Props {
    item: MediaSummary | null;
    open?: boolean;
    /** Bindable so the sheet's height can be captured and restored. */
    activeSnapPoint?: number | string;
    onPlay?: (item: MediaDetails | MediaSummary) => void;
  }

  let isDesktop = $state(false);

  onMount(() => {
    const media = window.matchMedia("(min-width: 768px)");
    isDesktop = media.matches;
    const listener = (e: MediaQueryListEvent) => {
      isDesktop = e.matches;
    };
    media.addEventListener("change", listener);
    return () => media.removeEventListener("change", listener);
  });

  const compactSnapPoint = COMPACT_SNAP_POINT;
  const expandedSnapPoint = EXPANDED_SNAP_POINT;

  let {
    item,
    open = $bindable(false),
    activeSnapPoint = $bindable(compactSnapPoint),
    onPlay = () => {},
  }: Props = $props();

  let details = $state<MediaDetails | null>(null);
  let loading = $state(false);
  let error = $state<string | null>(null);
  const isExpanded = $derived(activeSnapPoint === expandedSnapPoint);

  let loadGeneration = 0;
  let loadAttempt = $state(0);

  $effect(() => {
    void loadAttempt;
    const generation = ++loadGeneration;
    if (!open || !item) {
      details = null;
      loading = false;
      error = null;
      return;
    }

    const controller = new AbortController();
    const selectedKey = `${item.mediaType}:${item.id}`;
    loading = true;
    error = null;
    details = null;

    void fetchMediaDetails(item, controller.signal)
      .then((result) => {
        if (
          generation === loadGeneration &&
          !controller.signal.aborted &&
          `${item.mediaType}:${item.id}` === selectedKey
        ) {
          details = result;
        }
      })
      .catch((reason: unknown) => {
        if (generation === loadGeneration && !controller.signal.aborted) {
          error = "Could not load the full title information.";
          console.error("TMDB details request failed", reason);
        }
      })
      .finally(() => {
        if (generation === loadGeneration && !controller.signal.aborted)
          loading = false;
      });

    return () => controller.abort();
  });

  const shown = $derived(details ?? item);
  const year = $derived(shown?.releaseDate?.slice(0, 4) ?? "—");
  const poster = $derived(
    shown ? tmdbPosterUrl(shown.posterPath, "w342") : null,
  );
  const posterSrcSet = $derived(
    shown ? tmdbPosterSrcSet(shown.posterPath) : "",
  );
  const rating = $derived(
    shown?.rating === null || !shown ? null : shown.rating.toFixed(1),
  );

  // Escape closes the sheet. The mobile drawer handles its own gestures;
  // the desktop side drawer had no keyboard close at all. Setting `open`
  // false is enough — the owner consumes the sheet's history entry.
  $effect(() => {
    if (!open) return;
    function handleKeydown(event: KeyboardEvent) {
      if (event.key === "Escape") open = false;
    }
    window.addEventListener("keydown", handleKeydown);
    return () => window.removeEventListener("keydown", handleKeydown);
  });

  // Body drag for the sheet. The scroll container is
  // data-svaul-drawer-no-drag so svaul never captures touches (removing
  // that flag broke inner scrolling); this action owns vertical drags:
  // - Compact snap (~half height): dragging the body up expands,
  //   dragging down dismisses — same as dragging the header. Inner
  //   scrolling starts once expanded, like native sheets.
  // - Expanded: inner scroll wins; only a deliberate pull-down at
  //   scrollTop 0 engages, drags the sheet, and closes past the
  //   threshold/flick.
  // Horizontal gestures (cast carousel) are never claimed.
  function sheetDrag(node: HTMLElement) {
    let pull: PullState | null = null;
    let drag: DragState | null = null;
    let expandedAtStart = false;
    let drawer: HTMLElement | null = null;
    let baseTransform = "";
    let suppressClick = false;
    const applyDrag = (dy: number) => {
      if (!drawer) return;
      // Don't drag above the expanded snap point.
      const minDy = -(expandedSnapPoint - compactSnapPoint) * window.innerHeight;
      const clamped = Math.max(minDy, dy);
      drawer.style.transition = "none";
      drawer.style.transform = `${baseTransform} translate3d(0, ${clamped}px, 0)`;
    };
    const snapBack = () => {
      if (!drawer) return;
      drawer.style.transition = "transform 240ms cubic-bezier(0.32, 0.72, 0, 1)";
      drawer.style.transform = baseTransform;
    };
    const onStart = (e: TouchEvent) => {
      const t = e.touches[0];
      expandedAtStart = isExpanded;
      drawer = node.closest<HTMLElement>("[data-svaul-drawer]");
      baseTransform = drawer?.style.transform ?? "";
      pull = expandedAtStart ? pullStart(t.clientX, t.clientY, node.scrollTop, e.timeStamp) : null;
      drag = expandedAtStart ? null : dragStart(t.clientX, t.clientY, e.timeStamp);
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (drag) {
        if (dragMove(drag, t.clientX, t.clientY, e.timeStamp) !== "drag") return;
        e.preventDefault();
        suppressClick = true;
        applyDrag(drag.dy);
      } else if (pull) {
        if (pullMove(pull, t.clientX, t.clientY, node.scrollTop, e.timeStamp) !== "pull") return;
        e.preventDefault();
        suppressClick = true;
        applyDrag(pull.dy);
      }
    };
    const onEnd = () => {
      if (drag) {
        const verdict = dragEnd(drag);
        drag = null;
        if (verdict === "expand") {
          // svaul transitions from the live inline transform to the
          // expanded snap offset when the bound point changes.
          activeSnapPoint = expandedSnapPoint;
        } else if (verdict === "close") {
          open = false;
        } else snapBack();
      } else if (pull) {
        const verdict = pullEnd(pull);
        pull = null;
        if (verdict === "close") open = false;
        else snapBack();
      }
      if (suppressClick) setTimeout(() => (suppressClick = false), 350);
    };
    // A drag that started on a button must not fire its click on release.
    const onClick = (e: MouseEvent) => {
      if (!suppressClick) return;
      e.preventDefault();
      e.stopPropagation();
      suppressClick = false;
    };
    node.addEventListener("touchstart", onStart, { passive: true });
    node.addEventListener("touchmove", onMove, { passive: false });
    node.addEventListener("touchend", onEnd, { passive: true });
    node.addEventListener("touchcancel", onEnd, { passive: true });
    node.addEventListener("click", onClick, true);
    return { destroy() {
      node.removeEventListener("touchstart", onStart);
      node.removeEventListener("touchmove", onMove);
      node.removeEventListener("touchend", onEnd);
      node.removeEventListener("touchcancel", onEnd);
      node.removeEventListener("click", onClick, true);
    }};
  }

  // Backdrop fade synced to the sheet's live position: opacity and
  // blur track how open the sheet is (full at the compact snap point,
  // gone when closed), so open, close and every drag — header or
  // body — fade the backdrop in step instead of snapping it off when
  // the drawer unmounts. Runs for the overlay's whole lifetime, which
  // includes the close animation.
  function backdropSync(node: HTMLElement) {
    let raf = 0;
    const tick = () => {
      const drawer = document.querySelector<HTMLElement>("[data-svaul-drawer]");
      let factor = 0;
      if (drawer && window.innerHeight > 0) {
        const openness = 1 - drawer.getBoundingClientRect().top / window.innerHeight;
        factor = Math.min(1, Math.max(0, openness / compactSnapPoint));
      }
      node.style.transition = "none";
      node.style.opacity = String(factor);
      const blur = `blur(${(4 * factor).toFixed(2)}px)`;
      node.style.backdropFilter = blur;
      node.style.setProperty("-webkit-backdrop-filter", blur);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return { destroy() { cancelAnimationFrame(raf); } };
  }

  function watchTitle() {
    if (!shown) return;
    const query = new URLSearchParams({
      type: shown.mediaType,
      id: String(shown.id),
      title: shown.title,
    });
    if (shown.posterPath) query.set("poster", shown.posterPath);
    void goto(`${resolve("/watch")}?${query}`);
    onPlay(shown);
  }
</script>

{#if isDesktop}
  {#if open && shown}
    <!-- Desktop Side Drawer Backdrop -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div
      role="presentation"
      class="fixed inset-0 z-40 bg-black/60 backdrop-blur-sm"
      onclick={() => open = false}
      transition:fade={{ duration: 200 }}
    ></div>

    <!-- Desktop Side Drawer Content -->
    <div
      class="fixed right-0 top-0 bottom-0 z-50 flex h-full w-[460px] max-w-full flex-col border-l border-app-separator bg-app-surface text-app-label shadow-2xl"
      transition:fly={{ x: 460, duration: 300, easing: cubicOut }}
    >
      <div class="flex items-center justify-between px-6 pb-4 pt-6 border-b border-app-separator">
        <span
          class="text-xs font-semibold uppercase tracking-[0.16em] text-app-secondary-label"
          >Title details</span
        >
        <button
          type="button"
          class="rounded-full p-2 text-app-secondary-label hover:bg-apple-white/10 hover:text-app-label"
          onclick={() => open = false}
          aria-label="Close details"
        >
          <svg
            class="h-5 w-5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto px-6 py-6 no-scrollbar">
        <div class="flex gap-4">
          <div
            class="h-44 w-32 shrink-0 overflow-hidden rounded-[10px] bg-app-surface-hover shadow-md"
          >
            {#if poster}
              <img
                src={poster}
                srcset={posterSrcSet}
                sizes="128px"
                alt={shown.title}
                class="h-full w-full object-cover"
                decoding="async"
              />
            {/if}
          </div>
          <div class="min-w-0 pt-1">
            <p
              class="text-xs font-semibold uppercase tracking-wide text-apple-green"
            >
              {shown.mediaType === "tv" ? "TV show" : "Movie"}
            </p>
            <h2 class="mt-1 text-2xl font-extrabold leading-tight">
              {shown.title}
            </h2>
            <p class="mt-2 text-sm font-semibold text-app-secondary-label">
              {year}
              {#if details?.runtime}
                · {details.runtime} min{/if}
              {#if details?.numberOfSeasons}
                · {details.numberOfSeasons} season{details.numberOfSeasons === 1
                  ? ""
                  : "s"}{/if}
            </p>
            {#if rating}
              <p class="mt-2 inline-flex items-center gap-1 text-sm font-bold">
                {rating}<span class="text-apple-yellow">★</span>
                {#if details?.voteCount}<span
                    class="font-medium text-app-secondary-label"
                    >({details.voteCount.toLocaleString()})</span
                  >{/if}
              </p>
            {/if}
          </div>
        </div>

        <section class="mt-6">
          <h3 class="text-sm font-bold">Overview</h3>
          <p class="mt-2 text-sm leading-6 text-app-secondary-label">
            {shown.overview || "No overview is available for this title yet."}
          </p>
        </section>

        {#if details?.genres.length}
          <div class="mt-5 flex flex-wrap gap-2">
            {#each details.genres as genre}
              <span
                class="rounded-[5px] border border-app-separator bg-apple-white/5 px-2.5 py-1 text-xs font-semibold text-app-secondary-label"
                >{genre}</span
              >
            {/each}
          </div>
        {/if}

        {#if details?.tagline}
          <p
            class="mt-5 text-sm font-semibold italic text-app-secondary-label"
          >
            “{details.tagline}”
          </p>
        {/if}

        {#if loading}
          <div class="mt-6 space-y-2" aria-label="Loading title details">
            <div
              class="h-4 w-24 animate-pulse rounded bg-apple-white/10"
            ></div>
            <div
              class="h-16 animate-pulse rounded-[10px] bg-apple-white/10"
            ></div>
          </div>
        {:else if error}
          <p class="mt-5 text-sm text-apple-red">{error}</p>
          <button
            type="button"
            class="mt-3 rounded-[10px] border border-apple-blue/40 bg-apple-blue/15 px-4 py-1.5 text-sm font-semibold text-apple-blue transition-colors hover:bg-apple-blue/25"
            onclick={() => (loadAttempt += 1)}
          >
            Try again
          </button>
        {:else if details}
          <div
            class="mt-6 grid grid-cols-2 gap-3 border-y border-app-separator py-4 text-sm"
          >
            {#if details.status}<div>
                <p class="text-app-secondary-label">Status</p>
                <p class="mt-1 font-semibold">{details.status}</p>
              </div>{/if}
            {#if details.originalLanguage}<div>
                <p class="text-app-secondary-label">Language</p>
                <p class="mt-1 font-semibold">{details.originalLanguage}</p>
              </div>{/if}
            {#if details.numberOfEpisodes}<div>
                <p class="text-app-secondary-label">Episodes</p>
                <p class="mt-1 font-semibold">{details.numberOfEpisodes}</p>
              </div>{/if}
            {#if details.networks.length}<div>
                <p class="text-app-secondary-label">Networks</p>
                <p class="mt-1 font-semibold">
                  {details.networks.join(", ")}
                </p>
              </div>{/if}
            {#if details.creators.length}<div class="col-span-2">
                <p class="text-app-secondary-label">Created by</p>
                <p class="mt-1 font-semibold">
                  {details.creators.join(", ")}
                </p>
              </div>{/if}
          </div>

          {#if details.seasons.length}
            <section class="mt-6">
              <h3 class="text-sm font-bold">Seasons</h3>
              <div class="mt-3 space-y-2">
                {#each details.seasons.filter((season) => season.seasonNumber > 0) as season (season.seasonNumber)}
                  <div
                    class="flex items-center justify-between rounded-[10px] bg-apple-white/5 px-3 py-2.5 text-sm"
                  >
                    <span class="font-semibold"
                      >{season.name || `Season ${season.seasonNumber}`}</span
                    >
                    {#if season.episodeCount}<span
                        class="text-app-secondary-label"
                        >{season.episodeCount} episodes</span
                      >{/if}
                  </div>
                {/each}
              </div>
            </section>
          {/if}

          {#if details.cast.length}
            <section class="mt-6">
              <h3 class="text-sm font-bold">Cast</h3>
              <div class="no-scrollbar -mx-6 mt-3 flex gap-3 overflow-x-auto px-6 pb-1">
                {#each details.cast as person (person.id)}
                  <div class="w-20 shrink-0">
                    <div
                      class="aspect-square overflow-hidden rounded-full bg-app-surface-hover"
                    >
                      {#if person.profilePath}
                        <img
                          src={tmdbPosterUrl(person.profilePath, "w185")}
                          alt={person.name}
                          class="h-full w-full object-cover"
                          loading="lazy"
                          decoding="async"
                        />
                      {:else}
                        <div
                          class="flex h-full items-center justify-center text-lg font-bold text-app-secondary-label"
                        >
                          {person.name.slice(0, 1)}
                        </div>
                      {/if}
                    </div>
                    <p class="mt-2 truncate text-xs font-semibold">
                      {person.name}
                    </p>
                    {#if person.character}<p
                        class="truncate text-xs text-app-secondary-label"
                      >
                        {person.character}
                      </p>{/if}
                  </div>
                {/each}
              </div>
            </section>
          {/if}
        {/if}
      </div>

      <div
        class="border-t border-app-separator bg-app-surface px-6 py-4 shadow-[0_-12px_24px_rgb(0_0_0_/_0.28)]"
      >
        <button
          type="button"
          class="flex h-12 w-full items-center justify-center gap-2 rounded-[10px] bg-apple-green text-base font-extrabold text-apple-black transition-transform active:scale-[0.98] hover:scale-[1.01]"
          onclick={watchTitle}
        >
          <svg
            class="h-5 w-5"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
            ><path
              d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.78-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14Z"
            /></svg
          >
          Play
        </button>
      </div>
    </div>
  {/if}
{:else}
  <Drawer
    bind:open
    snapPoints={[compactSnapPoint, expandedSnapPoint]}
    bind:activeSnapPoint
    repositionInputs
    scaleBackground
    setBackgroundColorOnScale
    backgroundColor="#000000"
    class="flex h-dvh min-h-0 max-h-dvh flex-col overflow-hidden rounded-t-[24px] border border-app-separator bg-app-surface text-app-label shadow-2xl"
  >
    {#snippet overlay(props)}
      <div {...props} use:backdropSync class="sheet-backdrop fixed inset-0"></div>
    {/snippet}

    {#snippet handle(props)}
      <div
        {...props}
        class="flex h-8 w-full items-center justify-center bg-transparent"
        aria-label="Drag to resize details"
      >
        <span class="h-1.5 w-11 rounded-full bg-apple-light-gray-3/80"></span>
      </div>
    {/snippet}

    {#snippet header({ close })}
      <div class="flex items-center justify-between px-5 pb-3 pt-0">
        <span
          class="text-xs font-semibold uppercase tracking-[0.16em] text-app-secondary-label"
          >Title details</span
        >
        <button
          type="button"
          class="rounded-full p-2 text-app-secondary-label hover:bg-apple-white/10 hover:text-app-label"
          onclick={close}
          aria-label="Close details"
        >
          <svg
            class="h-5 w-5"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.5"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
    {/snippet}

    <!-- data-svaul-drawer-no-drag: svaul must not capture body touches.
         sheetDrag owns vertical body drags: at the compact snap point
         the body drags the sheet (touch-pan-x leaves vertical moves to
         JS while the cast carousel still scrolls horizontally); once
         expanded, native inner scroll takes over (touch-pan-y) except
         pull-to-close at the very top. -->
    <div
      data-svaul-drawer-no-drag
      use:sheetDrag
      class="min-h-0 flex-1 overflow-y-auto overscroll-contain {isExpanded ? 'touch-pan-y' : 'touch-pan-x'}"
    >
      {#if shown}
        <div class="px-5 pb-6">
          <div class="flex gap-4">
            <div
              class="h-36 w-24 shrink-0 overflow-hidden rounded-[10px] bg-app-surface-hover"
            >
              {#if poster}
                <img
                  src={poster}
                  srcset={posterSrcSet}
                  sizes="96px"
                  alt={shown.title}
                  class="h-full w-full object-cover"
                  decoding="async"
                />
              {/if}
            </div>
            <div class="min-w-0 pt-1">
              <p
                class="text-xs font-semibold uppercase tracking-wide text-apple-green"
              >
                {shown.mediaType === "tv" ? "TV show" : "Movie"}
              </p>
              <h2 class="mt-1 text-2xl font-extrabold leading-tight">
                {shown.title}
              </h2>
              <p class="mt-2 text-sm font-semibold text-app-secondary-label">
                {year}
                {#if isExpanded && details?.runtime}
                  · {details.runtime} min{/if}
                {#if isExpanded && details?.numberOfSeasons}
                  · {details.numberOfSeasons} season{details.numberOfSeasons === 1
                    ? ""
                    : "s"}{/if}
              </p>
              {#if rating}
                <p class="mt-2 inline-flex items-center gap-1 text-sm font-bold">
                  {rating}<span class="text-apple-yellow">★</span>
                  {#if isExpanded && details?.voteCount}<span
                      class="font-medium text-app-secondary-label"
                      >({details.voteCount.toLocaleString()})</span
                    >{/if}
                </p>
              {/if}
            </div>
          </div>

          <section class="mt-5">
            <h3 class="text-sm font-bold">Overview</h3>
            <p class="mt-2 text-sm leading-6 text-app-secondary-label">
              {shown.overview || "No overview is available for this title yet."}
            </p>
          </section>

          {#if isExpanded}
            {#if details?.genres.length}
              <div class="mt-5 flex flex-wrap gap-2">
                {#each details.genres as genre}
                  <span
                    class="rounded-[5px] border border-app-separator bg-apple-white/5 px-2.5 py-1 text-xs font-semibold text-app-secondary-label"
                    >{genre}</span
                  >
                {/each}
              </div>
            {/if}

            {#if details?.tagline}
              <p
                class="mt-5 text-sm font-semibold italic text-app-secondary-label"
              >
                “{details.tagline}”
              </p>
            {/if}

            {#if loading}
              <div class="mt-6 space-y-2" aria-label="Loading title details">
                <div
                  class="h-4 w-24 animate-pulse rounded bg-apple-white/10"
                ></div>
                <div
                  class="h-16 animate-pulse rounded-[10px] bg-apple-white/10"
                ></div>
              </div>
            {:else if error}
              <p class="mt-5 text-sm text-apple-red">{error}</p>
              <button
                type="button"
                class="mt-3 rounded-[10px] border border-apple-blue/40 bg-apple-blue/15 px-4 py-1.5 text-sm font-semibold text-apple-blue transition-colors hover:bg-apple-blue/25"
                onclick={() => (loadAttempt += 1)}
              >
                Try again
              </button>
            {:else if details}
              <div
                class="mt-6 grid grid-cols-2 gap-3 border-y border-app-separator py-4 text-sm"
              >
                {#if details.status}<div>
                    <p class="text-app-secondary-label">Status</p>
                    <p class="mt-1 font-semibold">{details.status}</p>
                  </div>{/if}
                {#if details.originalLanguage}<div>
                    <p class="text-app-secondary-label">Language</p>
                    <p class="mt-1 font-semibold">{details.originalLanguage}</p>
                  </div>{/if}
                {#if details.numberOfEpisodes}<div>
                    <p class="text-app-secondary-label">Episodes</p>
                    <p class="mt-1 font-semibold">{details.numberOfEpisodes}</p>
                  </div>{/if}
                {#if details.networks.length}<div>
                    <p class="text-app-secondary-label">Networks</p>
                    <p class="mt-1 font-semibold">
                      {details.networks.join(", ")}
                    </p>
                  </div>{/if}
                {#if details.creators.length}<div class="col-span-2">
                    <p class="text-app-secondary-label">Created by</p>
                    <p class="mt-1 font-semibold">
                      {details.creators.join(", ")}
                    </p>
                  </div>{/if}
              </div>

              {#if details.seasons.length}
                <section class="mt-6">
                  <h3 class="text-sm font-bold">Seasons</h3>
                  <div class="mt-3 space-y-2">
                    {#each details.seasons.filter((season) => season.seasonNumber > 0) as season (season.seasonNumber)}
                      <div
                        class="flex items-center justify-between rounded-[10px] bg-apple-white/5 px-3 py-2.5 text-sm"
                      >
                        <span class="font-semibold"
                          >{season.name || `Season ${season.seasonNumber}`}</span
                        >
                        {#if season.episodeCount}<span
                            class="text-app-secondary-label"
                            >{season.episodeCount} episodes</span
                          >{/if}
                      </div>
                    {/each}
                  </div>
                </section>
              {/if}

              {#if details.cast.length}
                <section class="mt-6">
                  <h3 class="text-sm font-bold">Cast</h3>
                  <div class="no-scrollbar -mx-5 mt-3 flex gap-3 overflow-x-auto px-5 pb-1">
                    {#each details.cast as person (person.id)}
                      <div class="w-20 shrink-0">
                        <div
                          class="aspect-square overflow-hidden rounded-full bg-app-surface-hover"
                        >
                          {#if person.profilePath}
                            <img
                              src={tmdbPosterUrl(person.profilePath, "w185")}
                              alt={person.name}
                              class="h-full w-full object-cover"
                              loading="lazy"
                          decoding="async"
                            />
                          {:else}
                            <div
                              class="flex h-full items-center justify-center text-lg font-bold text-app-secondary-label"
                            >
                              {person.name.slice(0, 1)}
                            </div>
                          {/if}
                        </div>
                        <p class="mt-2 truncate text-xs font-semibold">
                          {person.name}
                        </p>
                        {#if person.character}<p
                            class="truncate text-xs text-app-secondary-label"
                          >
                            {person.character}
                          </p>{/if}
                      </div>
                    {/each}
                  </div>
                </section>
              {/if}
            {/if}
          {/if}
        </div>
      {/if}
    </div>
    {#snippet footer()}
      <div
        class="safe-footer z-20 border-t border-app-separator bg-app-surface px-5 pt-3 pb-16 shadow-[0_-12px_24px_rgb(0_0_0_/_0.28)]"
      >
        <button
          type="button"
          class="flex h-12 w-full items-center justify-center gap-2 rounded-[10px] bg-apple-green text-base font-extrabold text-apple-black transition-transform active:scale-[0.98]"
          onclick={watchTitle}
        >
          <svg
            class="h-5 w-5"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
            ><path
              d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.78-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14Z"
            /></svg
          >
          Play
        </button>
      </div>
    {/snippet}
  </Drawer>
{/if}

<style>
  .no-scrollbar {
    scrollbar-width: none;
  }
  .no-scrollbar::-webkit-scrollbar {
    display: none;
  }

  /* Dim + blur are driven per-frame by backdropSync from the sheet's
     live position; start invisible so there's no flash before it runs. */
  .sheet-backdrop {
    background: rgb(0 0 0 / 0.7);
    opacity: 0;
  }

  .safe-footer {
    padding-bottom: calc(4rem + env(safe-area-inset-bottom));
  }
</style>
