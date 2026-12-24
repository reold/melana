import { writable } from "svelte/store";

// True when a newer version is installed and waiting. The layout shows
// a small "Update available" banner; nothing reloads on its own, so a
// deploy never interrupts playback.
export const updateAvailable = writable(false);

let waitingWorker: ServiceWorker | null = null;
let reloading = false;

export function applyUpdate() {
  if (!waitingWorker) return;
  // The new worker activates, controllerchange fires, we reload once
  // into the fresh shell.
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
  waitingWorker.postMessage({ type: "SKIP_WAITING" });
}

// SvelteKit registers /service-worker.js automatically; this only
// watches that registration for updates.
export function watchForUpdates() {
  if (!("serviceWorker" in navigator)) return;
  void navigator.serviceWorker.ready.then((registration) => {
    const track = (worker: ServiceWorker | null) => {
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        // "installed" + an existing controller = an update is waiting
        // (first install has no controller and needs no banner).
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          waitingWorker = worker;
          updateAvailable.set(true);
        }
      });
    };
    if (registration.waiting && navigator.serviceWorker.controller) {
      waitingWorker = registration.waiting;
      updateAvailable.set(true);
    }
    registration.addEventListener("updatefound", () =>
      track(registration.installing),
    );
    const check = () => void registration.update().catch(() => {});
    setInterval(check, 60 * 60 * 1000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") check();
    });
  });
}
