<script lang="ts">
  import { onMount } from "svelte";
  import favicon from "$lib/assets/favicon.svg";
  import { page } from "$app/state";
  import "../app.css";

  let { children } = $props();

  // Login gate: Melana is unusable signed-out. Session is the shared
  // .reold.top cookie from auth.reold.top. Children (and the
  // proxier wake-up) only run once /me confirms a session. A recent
  // successful check is cached so a network blip doesn't lock out a
  // signed-in user; a 401 always gates.
  let authState = $state<"checking" | "authed" | "anon">("checking");
  let GoogleSignin: any = $state(null);
  let DiscordSignin: any = $state(null);

  onMount(async () => {
    const mod = await import("reold-shared");
    GoogleSignin = mod.GoogleSignin;
    DiscordSignin = mod.DiscordSignin;
    mod.processAuthFromUrl();
    // Popup sign-in fills the shared store; unlock when it does.
    mod.currentUser.subscribe((u: unknown) => {
      if (u && authState === "anon") {
        localStorage.setItem("melana-auth-ok", String(Date.now()));
        authState = "authed";
      }
    });
    try {
      const res = await fetch("https://auth.reold.top/me", {
        credentials: "include",
      });
      if (res.ok) {
        localStorage.setItem("melana-auth-ok", String(Date.now()));
        await mod.initAuth();
        authState = "authed";
      } else {
        localStorage.removeItem("melana-auth-ok");
        authState = "anon";
      }
    } catch {
      const hint = Number(localStorage.getItem("melana-auth-ok") || 0);
      authState = Date.now() - hint < 30 * 24 * 3600 * 1000 ? "authed" : "anon";
    }
    if (authState === "authed") {
      // Wake the Render proxier while the user browses the catalog.
      // Cold start measured 2026-12-24: 14.79s first hit, 0.63s warm.
      // preconnect alone does not start a spun-down instance.
      const origin =
        import.meta.env.PUBLIC_STREAM_PROXY_ORIGIN ||
        "https://melana-rs.onrender.com";
      fetch(`${origin}/`, { mode: "no-cors" }).catch(() => {});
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
      Sign in with your Reold account to watch. One Reold account, across
      all Reold apps.
    </p>
    <div class="mt-8">
      {#if authState === "checking"}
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
