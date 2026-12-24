<script lang="ts">
  import { onMount } from "svelte";
  import favicon from "$lib/assets/favicon.svg";
  import { page } from "$app/state";
  import "../app.css";
  import { updateAvailable, applyUpdate, watchForUpdates } from "$lib/pwa";
  import { watchServerStatus } from "$lib/state/server-status";

  let { children } = $props();

  // Login gate: Melana is unusable signed-out. Session is the shared
  // .reold.top cookie from auth.reold.top. Children (and the
  // proxier wake-up) only run once /me confirms a session. A recent
  // successful check is cached so a network blip doesn't lock out a
  // signed-in user; a 401 always gates.
  let authState = $state<"checking" | "authed" | "anon">("checking");
  let GoogleSignin: any = $state(null);
  let DiscordSignin: any = $state(null);
  let authLoadFailed = $state(false);

  onMount(async () => {
    watchForUpdates();
    let mod: any;
    try {
      mod = await import("reold-shared");
    } catch {
      // Sign-in failed to load: say so with a way out instead of
      // leaving the checking spinner up forever.
      authLoadFailed = true;
      return;
    }
    GoogleSignin = mod.GoogleSignin;
    DiscordSignin = mod.DiscordSignin;
    mod.processAuthFromUrl();
    // Single auth state machine from reold-shared: unknown -> checking
    // spinner, signed-in -> unlock, signed-out -> gate. Offline hint
    // only rescues a previously signed-in user with no network.
    mod.authStatus.subscribe((status: string) => {
      if (status === "signed-in") {
        localStorage.setItem("melana-auth-ok", String(Date.now()));
        authState = "authed";
      } else if (status === "signed-out") {
        const hint = Number(localStorage.getItem("melana-auth-ok") || 0);
        const offlineHint =
          !navigator.onLine && Date.now() - hint < 30 * 24 * 3600 * 1000;
        if (!offlineHint) localStorage.removeItem("melana-auth-ok");
        authState = offlineHint ? "authed" : "anon";
      }
    });
    await mod.initAuth();
    if (authState === "authed") {
      // Wake the Render proxier while the user browses the catalog,
      // and watch its status: a cold start (measured 2026-12-24:
      // 14.79s first hit, 0.63s warm) shows the small "Server warming
      // up" badge near Browse until it answers. preconnect alone does
      // not start a spun-down instance.
      watchServerStatus();
    }
  });



  // Fallback per-route titles. Pages set their own <svelte:head> titles where
  // possible, but a page whose template uses two-way component bindings (e.g.
  // /browse's `bind:open` on the details sheet) is server-rendered inside
  // Svelte's "settled loop" on a copied renderer, which makes its title lose
  // Svelte's SSR title selection to this layout's. Providing the fallback here
  // keeps the <title> correct in SSR and prerendered HTML for every route.
  const fallbackTitle = $derived.by(() => {
    const path = page.url.pathname;
    if (path.startsWith("/browse")) return "Browse - Melana";
    if (path.startsWith("/settings")) return "Settings - Melana";
    if (path.startsWith("/watch")) return "Watch - Melana";
    return "Melana";
  });
</script>

<svelte:head>
  <link rel="icon" href={favicon} />
  <meta name="theme-color" content="#000000" />
  <meta
    name="theme-color"
    content="#000000"
    media="(prefers-color-scheme: dark)"
  />
  <meta name="color-scheme" content="dark" />
  <title>{fallbackTitle}</title>
</svelte:head>

{#if authState === "authed"}
  {@render children()}
{:else}
  <main
    class="flex min-h-dvh flex-col items-center justify-center bg-app-canvas px-6 text-center text-app-label"
  >
    <h1 class="text-6xl font-extrabold tracking-tight">Melana</h1>
    <p class="mt-3 max-w-sm text-app-secondary-label">
Sign in with your Reold account to watch.
    </p>
    <div class="mt-8">
      {#if authLoadFailed}
        <p class="text-sm text-app-secondary-label">Couldn't load sign-in.</p>
        <button
          type="button"
          class="mt-3 rounded-[10px] border border-apple-blue/40 bg-apple-blue/15 px-4 py-1.5 text-sm font-semibold text-apple-blue transition-colors hover:bg-apple-blue/25"
          onclick={() => location.reload()}
        >
          Reload
        </button>
      {:else if authState === "checking"}
        <span
          class="inline-block h-5 w-5 animate-spin rounded-full border-2 border-app-secondary-label border-t-transparent"
          aria-label="Checking sign-in"
        ></span>
      {:else if GoogleSignin && DiscordSignin}
        <div class="flex flex-col items-center gap-2">
          <GoogleSignin />
          <DiscordSignin />
        </div>
      {/if}
    </div>
  </main>
{/if}

{#if $updateAvailable}
  <div
    class="fixed inset-x-0 bottom-4 z-50 mx-auto flex w-fit items-center gap-3 rounded-full bg-app-surface px-4 py-2 text-sm text-app-label shadow-lg"
    role="status"
  >
    <span>Update available</span>
    <button
      class="font-semibold text-apple-blue"
      onclick={applyUpdate}
    >
      Reload
    </button>
    <button
      class="text-app-secondary-label"
      aria-label="Dismiss update"
      onclick={() => updateAvailable.set(false)}
    >
      Later
    </button>
  </div>
{/if}
