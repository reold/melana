import { writable } from "svelte/store";
import { proxyOrigin } from "$lib/streaming/client";

// Shared playback-server status, shown as a small warning badge near
// Browse (and in the Watch title row / Settings Server card) while the
// server is cold-starting. The server sleeps when idle: first hit
// measured ~12-15s cold vs ~0.5s warm (2026-12-24), so a slow or
// refused first probe means "warming up", not broken.
//
// "unknown" and "online" render nothing. Warming only appears once a
// probe has been pending >1.2s or has failed once, so a warm server
// never flashes the badge on load.
export type ServerStatus = "unknown" | "warming" | "online" | "unreachable" | "offline";

export const serverStatus = writable<ServerStatus>("unknown");

let started = false;
let probing = false;
let lastOnlineAt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

const SHOW_WARMING_AFTER_MS = 1200;
const ATTEMPT_DELAYS_MS = [0, 2000, 5000, 10000, 20000];
const ATTEMPT_TIMEOUT_MS = 25000;
// Returning to a tab left open while the server went back to sleep:
// re-probe quietly (badge only if actually slow again).
const STALE_AFTER_MS = 5 * 60 * 1000;

function setOnline() {
  lastOnlineAt = Date.now();
  serverStatus.set("online");
}

/** Any successful server round-trip (Settings check, /sources) proves it. */
export function markServerOnline() {
  setOnline();
}

/** A caller (Settings refresh) already knows the server is waking. */
export function noteServerWarming() {
  serverStatus.update((s) => (s === "online" ? s : "warming"));
}

async function probe() {
  if (probing) return;
  if (!navigator.onLine) {
    serverStatus.set("offline");
    return;
  }
  probing = true;
  // Slow probe = cold start. Show the badge only past the threshold so
  // warm loads (~0.5s) never flash it.
  const slowTimer = setTimeout(() => {
    serverStatus.update((s) => (s === "online" ? "warming" : s === "unknown" ? "warming" : s));
  }, SHOW_WARMING_AFTER_MS);
  try {
    for (const delayMs of ATTEMPT_DELAYS_MS) {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      if (!navigator.onLine) {
        serverStatus.set("offline");
        return;
      }
      try {
        const response = await fetch(proxyOrigin, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error("server check failed");
        setOnline();
        return;
      } catch {
        // Refused/502 while waking: that is the warming state, keep
        // retrying across the wake window instead of erroring.
        serverStatus.set("warming");
      }
    }
    serverStatus.set("unreachable");
    // Self-heal: keep checking quietly until it answers, so the badge
    // clears on its own when the server comes back.
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void probe(), 30000);
  } finally {
    clearTimeout(slowTimer);
    probing = false;
  }
}

/**
 * Start watching server status. Called once from the layout after the
 * login gate confirms a session; also serves as the wake-up ping.
 */
export function watchServerStatus() {
  if (started) return;
  started = true;
  void probe();
  document.addEventListener("visibilitychange", () => {
    if (
      document.visibilityState === "visible" &&
      Date.now() - lastOnlineAt > STALE_AFTER_MS
    ) {
      void probe();
    }
  });
  window.addEventListener("online", () => void probe());
  window.addEventListener("offline", () => serverStatus.set("offline"));
}
