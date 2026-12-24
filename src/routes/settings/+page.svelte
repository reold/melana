<script lang="ts">
  import { browser } from "$app/environment";
  import { afterNavigate, goto } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { onMount } from "svelte";
  import ContourTexture from "$lib/assets/contour-texture";
  import { proxyOrigin } from "$lib/streaming/client";
  import { closeTopOverlay } from "$lib/state/overlay-back";
  import ServerWarmingBadge from "$lib/common/ServerWarmingBadge.svelte";
  import { markServerOnline, noteServerWarming } from "$lib/state/server-status";

  // Sign-in components are client-only (reold-shared touches localStorage at import
  // time) so lazy-load it in onMount to keep prerender pure. initAuth()
  // discovers the shared .reold.top session cookie via auth.reold.top/me.
  let GoogleSignin: any = $state(null);
  let DiscordSignin: any = $state(null);
  let signinLoadFailed = $state(false);
  onMount(async () => {
    let mod: any;
    try {
      mod = await import("reold-shared");
    } catch {
      signinLoadFailed = true;
      return;
    }
    GoogleSignin = mod.GoogleSignin;
    DiscordSignin = mod.DiscordSignin;
    mod.processAuthFromUrl();
    void mod.initAuth();
  });

  interface CommitInfo {
    sha: string;
    htmlUrl: string;
    message: string;
    authorName: string | null;
    authorDate: string | null;
    authorLogin: string | null;
    authorAvatarUrl: string | null;
  }

  interface ProxyStatus {
    status: string | null;
    service: string | null;
    cache: {
      currentBytes: number;
      maxBytes: number;
      utilizationPercent: number;
      segmentEntries: number;
      manifestEntries: number;
    };
    inflightFetches: number;
    hostsTracked: number;
    hostsCoolingDown: number;
    upstreamRequests: number;
    upstreamThrottled: number;
    proxyPool: {
      state: string | null;
      total: number;
      healthy: number;
      bestLatencyMs: number | null;
    };
  }

  const REPO = "reold/melana";
  const GITHUB_API = "https://api.github.com";

  let commits = $state<CommitInfo[]>([]);
  let loading = $state(true);
  let error = $state<string | null>(null);

  let proxyStatus = $state<ProxyStatus | null>(null);
  let proxyLoading = $state(true);
  let proxyWaking = $state(false);
  let proxyError = $state<string | null>(null);
  let proxyController: AbortController | null = null;

  // Live fetch from the public GitHub API (no token required). Runs only in
  // the browser so the page still renders (with a loading state) during SSR.
  $effect(() => {
    if (!browser) return;
    const controller = new AbortController();
    loading = true;
    error = null;

    void (async () => {
      try {
        const headers = { Accept: "application/vnd.github+json" };
        const [repoResponse, commitsResponse] = await Promise.all([
          fetch(`${GITHUB_API}/repos/${REPO}`, {
            signal: controller.signal,
            headers,
          }),
          fetch(`${GITHUB_API}/repos/${REPO}/commits?per_page=1`, {
            signal: controller.signal,
            headers,
          }),
        ]);

        if (!repoResponse.ok || !commitsResponse.ok) {
          throw new Error("update check failed");
        }

        const commitData = await commitsResponse.json();
        if (!Array.isArray(commitData)) {
          throw new Error("update check failed");
        }

        commits = commitData.map((raw: any) => ({
          sha: typeof raw.sha === "string" ? raw.sha : "",
          htmlUrl:
            typeof raw.html_url === "string"
              ? raw.html_url
              : `https://github.com/${REPO}/commit/${
                  typeof raw.sha === "string" ? raw.sha : ""
                }`,
          message:
            typeof raw.commit?.message === "string"
              ? raw.commit.message
              : "No commit message",
          authorName:
            typeof raw.commit?.author?.name === "string"
              ? raw.commit.author.name
              : null,
          authorDate:
            typeof raw.commit?.author?.date === "string"
              ? raw.commit.author.date
              : null,
          authorLogin:
            typeof raw.author?.login === "string" ? raw.author.login : null,
          authorAvatarUrl:
            typeof raw.author?.avatar_url === "string"
              ? raw.author.avatar_url
              : null,
        }));
      } catch (reason) {
        if (controller.signal.aborted) return;
        console.error("Update check failed", reason);
        error = "Couldn't check right now.";
      } finally {
        if (!controller.signal.aborted) loading = false;
      }
    })();

    return () => controller.abort();
  });

  // Status of the melana-rs stream proxy, served at the proxy root.
  async function loadProxyStatus() {
    proxyController?.abort();
    const controller = new AbortController();
    proxyController = controller;
    proxyLoading = true;
    proxyWaking = false;
    proxyError = null;

    try {
      // The server sleeps when idle and can refuse/502 the first
      // request(s) while waking (measured ~12s cold vs ~0.5s warm).
      // Retry across a wake window instead of failing on attempt one.
      let raw: any = null;
      let lastReason: unknown = null;
      for (const delayMs of [0, 2000, 5000, 10000, 20000]) {
        if (delayMs) {
          proxyWaking = true;
          noteServerWarming();
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, delayMs);
            controller.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          });
          if (controller.signal.aborted) return;
        }
        try {
          const response = await fetch(proxyOrigin, {
            signal: controller.signal,
            headers: { Accept: "application/json" },
          });
          if (!response.ok) {
            throw new Error("server check failed");
          }
          raw = await response.json();
          break;
        } catch (reason) {
          if (controller.signal.aborted) return;
          lastReason = reason;
        }
      }
      if (raw == null) throw lastReason ?? new Error("server check failed");
      markServerOnline();

      const num = (value: any): number =>
        typeof value === "number" && Number.isFinite(value) ? value : 0;

      proxyStatus = {
        status: typeof raw.status === "string" ? raw.status : null,
        service: typeof raw.service === "string" ? raw.service : null,
        cache: {
          currentBytes: num(raw.cache?.current_bytes),
          maxBytes: num(raw.cache?.max_bytes),
          utilizationPercent: num(raw.cache?.utilization_percent),
          segmentEntries: num(raw.cache?.segment_entries),
          manifestEntries: num(raw.cache?.manifest_entries),
        },
        inflightFetches: num(raw.inflight_fetches),
        hostsTracked: num(raw.hosts_tracked),
        hostsCoolingDown: num(raw.hosts_cooling_down),
        upstreamRequests: num(raw.upstream_requests),
        upstreamThrottled: num(raw.upstream_throttled),
        proxyPool: {
          state:
            typeof raw.proxy_pool?.state === "string"
              ? raw.proxy_pool.state
              : null,
          total: num(raw.proxy_pool?.total),
          healthy: num(raw.proxy_pool?.healthy),
          bestLatencyMs:
            typeof raw.proxy_pool?.best_latency_ms === "number"
              ? raw.proxy_pool.best_latency_ms
              : null,
        },
      };
    } catch (reason) {
      if (controller.signal.aborted) return;
      console.error("Server check failed", reason);
      proxyError = "Couldn't check the server right now.";
    } finally {
      if (!controller.signal.aborted) {
        proxyLoading = false;
        proxyWaking = false;
      }
    }
  }

  $effect(() => {
    if (!browser) return;
    void loadProxyStatus();
    return () => proxyController?.abort();
  });




  // Stepping back through history (instead of pushing a fresh /browse entry)
  // is what lets Browse restore the exact list, sheet and scroll the user
  // left. Only safe when we know the previous entry is Browse.
  let cameFromBrowse = $state(false);
  afterNavigate((navigation) => {
    cameFromBrowse = navigation.from?.route.id === "/browse";
  });

  function leaveToBrowse() {
    // Like the browser Back button: dismiss an open menu/panel first.
    if (closeTopOverlay()) return;
    if (cameFromBrowse) {
      history.back();
      return;
    }
    // Deep-linked here: replace this entry so browser Back from Browse
    // does not return to Settings in a loop.
    void goto(resolve("/browse"), { replaceState: true });
  }




  // Compact visual scales for the Server card: shapes instead of numbers.
  const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
  // Latency bar fills as it gets faster (log scale, 100ms full, 5s empty).
  const latencyFill = (ms: number | null) =>
    ms == null ? 0 : clamp01(1 - Math.log10(Math.max(ms, 100) / 100) / Math.log10(50));
  const latencyWord = (ms: number | null) =>
    ms == null ? "—" : ms < 500 ? "Fast" : ms < 1500 ? "Okay" : "Slow";
  const dots = (n: number, cap = 12) => Array.from({ length: Math.min(n, cap) }, (_, i) => i);

  function timeAgo(iso: string): string {
    const diffMs = new Date(iso).getTime() - Date.now();
    const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
    const units: [Intl.RelativeTimeFormatUnit, number][] = [
      ["year", 31_536_000],
      ["month", 2_592_000],
      ["week", 604_800],
      ["day", 86_400],
      ["hour", 3_600],
      ["minute", 60],
      ["second", 1],
    ];
    for (const [unit, seconds] of units) {
      const value = diffMs / 1000 / seconds;
      if (Math.abs(value) >= 1 || unit === "second") {
        return rtf.format(Math.round(value), unit);
      }
    }
    return "just now";
  }
</script>

<svelte:head>
  <title>Settings - Melana</title>
</svelte:head>

<main class="min-h-screen bg-app-canvas text-app-label">
  <!-- Header, matching the Browse page -->
  <header class="relative overflow-hidden px-5 pb-4 pt-10">
    <div
      class="pointer-events-none absolute inset-0 mask-cover mask-center bg-linear-to-b from-apple-aqua from-80% to-black opacity-25"
      style="mask-image: url({ContourTexture});"
    ></div>
    <div class="texture-fade" aria-hidden="true"></div>
    <div class="relative z-10 max-w-7xl mx-auto flex items-center gap-1">
      <button
        type="button"
        class="inline-flex items-center rounded-lg p-2 text-app-secondary-label hover:bg-apple-white/10 hover:text-app-label"
        onclick={leaveToBrowse}
        aria-label="Back to browse"
      >
        <svg class="h-6 w-6" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M15.75 19.5 8.25 12l7.5-7.5" />
        </svg>
      </button>
      <h1 class="text-5xl font-extrabold leading-none tracking-tight">
        Settings
      </h1>
    </div>
  </header>

  <div class="max-w-7xl mx-auto px-5 pb-10">
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <!-- Account: shared Reold sign-in (.reold.top cookie SSO) -->
      <section class="rounded-2xl border border-app-separator bg-app-surface p-4">
        <div class="flex items-center gap-2 px-1 pb-3">
          <h2 class="text-lg font-bold">Account</h2>
        </div>
        <div class="rounded-xl border border-app-separator bg-app-canvas/60 p-4">
          {#if GoogleSignin && DiscordSignin}
            <div class="flex flex-col items-start gap-2">
              <GoogleSignin />
              <DiscordSignin />
            </div>
          {:else if signinLoadFailed}
            <p class="text-sm text-app-secondary-label">Couldn't load sign-in.</p>
            <button
              type="button"
              class="mt-3 rounded-[10px] border border-apple-blue/40 bg-apple-blue/15 px-4 py-1.5 text-sm font-semibold text-apple-blue transition-colors hover:bg-apple-blue/25"
              onclick={() => location.reload()}
            >
              Reload
            </button>
          {:else}
            <p class="text-sm text-app-secondary-label">Loading sign-in…</p>
          {/if}
        </div>
      </section>
      <!-- Server: live proxier health as compact visuals (dots/bars),
           no visible numbers. Owner-requested exception to the human-copy
           rule — see CONTEXT.md. Exact values live in title/aria only. -->
      <section class="rounded-2xl border border-app-separator bg-app-surface p-4">
        <div class="flex items-center gap-2 px-1 pb-3">
          <h2 class="text-lg font-bold">Server</h2>
          <ServerWarmingBadge />
          {#if proxyStatus}
            {@const online = proxyStatus.status === "online"}
            <span class="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide {online ? 'bg-apple-green/15 text-apple-green' : 'bg-apple-red/15 text-apple-red'}">
              <span class="h-1.5 w-1.5 rounded-full {online ? 'bg-apple-green' : 'bg-apple-red'}" aria-hidden="true"></span>
              {online ? "Online" : "Offline"}
            </span>
            {#if proxyStatus.proxyPool.state && proxyStatus.proxyPool.state !== "ready"}
              <span class="rounded-full bg-apple-yellow/15 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide text-apple-yellow">Warming up</span>
            {/if}
          {/if}
          <button type="button" onclick={() => void loadProxyStatus()} disabled={proxyLoading} aria-label="Refresh server status" title="Refresh" class="ml-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-app-separator bg-app-surface text-app-secondary-label transition-colors hover:bg-app-surface-hover hover:text-app-label disabled:opacity-50">
            <svg class="h-3.5 w-3.5 {proxyLoading ? 'animate-spin' : ''}" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.993 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182m0-4.991v4.99" /></svg>
          </button>
        </div>

        {#if proxyLoading && !proxyStatus}
          <div class="flex items-center gap-3 px-1 py-4 text-sm text-app-secondary-label" aria-live="polite">
            <span class="h-4 w-4 animate-spin rounded-full border-2 border-app-secondary-label border-t-transparent"></span>
            {proxyWaking ? "Waking the server…" : "Checking server…"}
          </div>
        {:else if proxyError && !proxyStatus}
          <p class="px-1 py-4 text-sm text-apple-red">{proxyError}</p>
        {:else if proxyStatus}
          {@const st = proxyStatus}
          {@const pool = st.proxyPool}
          {@const cacheFrac = clamp01(st.cache.utilizationPercent / 100)}
          {@const entries = st.cache.segmentEntries + st.cache.manifestEntries}
          {@const segFrac = entries ? st.cache.segmentEntries / entries : 0}
          {@const throttleFrac = st.upstreamRequests ? clamp01(st.upstreamThrottled / st.upstreamRequests) : 0}
          <div class="grid grid-cols-2 gap-2">
            <!-- Proxies: one dot each, healthy lit -->
            <div class="rounded-xl border border-app-separator bg-app-canvas/60 px-3 py-2.5" title="{pool.healthy} of {pool.total} proxies healthy" role="img" aria-label="{pool.healthy} of {pool.total} proxies healthy">
              <p class="text-[11px] font-semibold uppercase tracking-wide text-app-secondary-label">Proxies</p>
              <div class="mt-1.5 flex flex-wrap items-center gap-1" aria-hidden="true">
                {#each dots(pool.total) as i}
                  <span class="h-2 w-2 rounded-full {i < pool.healthy ? 'bg-apple-green' : 'bg-apple-red/50'}"></span>
                {:else}
                  <span class="text-xs text-app-secondary-label">None</span>
                {/each}
              </div>
            </div>
            <!-- Speed: bar fills as best latency drops -->
            <div class="rounded-xl border border-app-separator bg-app-canvas/60 px-3 py-2.5" title="Best latency {pool.bestLatencyMs ?? '—'} ms" role="img" aria-label="Connection speed {latencyWord(pool.bestLatencyMs)}">
              <p class="flex items-baseline justify-between text-[11px] font-semibold uppercase tracking-wide text-app-secondary-label">Speed <span class="normal-case tracking-normal text-app-label">{latencyWord(pool.bestLatencyMs)}</span></p>
              <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-app-canvas" aria-hidden="true">
                <div class="h-full rounded-full bg-apple-aqua transition-all duration-500" style="width: {Math.max(latencyFill(pool.bestLatencyMs) * 100, 3)}%"></div>
              </div>
            </div>
            <!-- Cache: fill bar + segment/manifest split -->
            <div class="rounded-xl border border-app-separator bg-app-canvas/60 px-3 py-2.5" title="Cache {st.cache.utilizationPercent.toFixed(2)}% · {st.cache.segmentEntries} segments · {st.cache.manifestEntries} manifests" role="img" aria-label="Cache {cacheFrac < 0.5 ? 'mostly empty' : cacheFrac < 0.85 ? 'filling' : 'nearly full'}">
              <p class="text-[11px] font-semibold uppercase tracking-wide text-app-secondary-label">Cache</p>
              <div class="mt-2 h-1.5 overflow-hidden rounded-full bg-app-canvas" aria-hidden="true">
                <div class="h-full rounded-full {cacheFrac > 0.85 ? 'bg-apple-red' : 'bg-apple-aqua'} transition-all duration-500" style="width: {Math.max(cacheFrac * 100, 2)}%"></div>
              </div>
              <div class="mt-1 flex h-1 overflow-hidden rounded-full bg-apple-purple/50" aria-hidden="true">
                <div class="h-full bg-apple-blue" style="width: {segFrac * 100}%"></div>
              </div>
            </div>
            <!-- Activity: in-flight pulses, throttled share in red -->
            <div class="rounded-xl border border-app-separator bg-app-canvas/60 px-3 py-2.5" title="{st.inflightFetches} in flight · {st.upstreamRequests} upstream · {st.upstreamThrottled} throttled" role="img" aria-label="{st.inflightFetches} requests in flight">
              <p class="text-[11px] font-semibold uppercase tracking-wide text-app-secondary-label">Activity</p>
              <div class="mt-1.5 flex items-center gap-1" aria-hidden="true">
                {#each dots(st.inflightFetches, 8) as _}
                  <span class="h-2 w-2 animate-pulse rounded-full bg-apple-blue"></span>
                {:else}
                  <span class="h-2 w-2 rounded-full bg-app-secondary-label/40"></span>
                  <span class="text-xs text-app-secondary-label">Idle</span>
                {/each}
              </div>
              <div class="mt-1.5 flex h-1 overflow-hidden rounded-full bg-apple-green/60" aria-hidden="true">
                <div class="ml-auto h-full bg-apple-red" style="width: {throttleFrac * 100}%"></div>
              </div>
            </div>
            <!-- Hosts: dots, cooling ones amber; spans full width, slim -->
            <div class="col-span-2 flex items-center gap-3 rounded-xl border border-app-separator bg-app-canvas/60 px-3 py-2" title="{st.hostsTracked} hosts tracked · {st.hostsCoolingDown} cooling down" role="img" aria-label="{st.hostsTracked} hosts, {st.hostsCoolingDown} cooling down">
              <p class="text-[11px] font-semibold uppercase tracking-wide text-app-secondary-label">Hosts</p>
              <div class="flex flex-wrap items-center gap-1" aria-hidden="true">
                {#each dots(st.hostsTracked) as i}
                  <span class="h-2 w-2 rounded-full {i < st.hostsCoolingDown ? 'bg-apple-yellow' : 'bg-apple-green/80'}"></span>
                {:else}
                  <span class="text-xs text-app-secondary-label">None yet</span>
                {/each}
              </div>
              {#if st.service}<span class="ml-auto truncate text-[11px] text-app-secondary-label">{st.service}</span>{/if}
            </div>
          </div>
        {/if}
      </section>

      <!-- About: when Melana last changed, nothing more. Commit messages,
           hashes and repo details are developer info (CONTEXT.md). -->
      <section class="rounded-2xl border border-app-separator bg-app-surface p-4">
        <div class="flex items-center gap-2 px-1 pb-3">
          <h2 class="text-lg font-bold">About</h2>
        </div>

        {#if loading}
          <div
            class="flex items-center gap-3 px-1 py-6 text-sm text-app-secondary-label"
            aria-live="polite"
          >
            <span
              class="h-4 w-4 animate-spin rounded-full border-2 border-app-secondary-label border-t-transparent"
            ></span>
            Checking…
          </div>
        {:else if error}
          <p class="px-1 py-6 text-sm text-app-secondary-label">{error}</p>
        {:else if commits.length > 0}
          {@const latestDate = commits[0].authorDate}
          {#if latestDate}
            <p class="px-1 py-2 text-sm text-app-secondary-label">
              Melana was last updated
              <time datetime={latestDate}>{timeAgo(latestDate)}</time>.
            </p>
          {/if}
        {/if}
      </section>

    </div>
  </div>
</main>

<style>
  .texture-fade {
    pointer-events: none;
    position: absolute;
    inset: auto 0 0;
    height: 62%;
    background: linear-gradient(
      to bottom,
      transparent 5%,
      rgb(0 0 0 / 0.28) 48%,
      #000 100%
    );
  }
</style>
