import { browser } from "$app/environment";
import { beforeNavigate, pushState, replaceState } from "$app/navigation";
import { page } from "$app/state";
import { onDestroy, untrack } from "svelte";

/**
 * Overlay back-stack: sheets, menus and panels as history entries.
 * ----------------------------------------------------------------------------
 * Every open overlay (details sheet, mobile search panel, dropdown menu,
 * OpenSubtitles panel) owns one shallow-routing history entry, so the
 * browser/Android Back button closes the topmost overlay instead of leaving
 * the page. The stack of open overlay ids lives in `page.state.overlayStack`;
 * each entry carries the full stack, and the view-state token is preserved by
 * spreading the existing state, so browse restore keeps working across
 * overlay entries.
 *
 * Owners keep their boolean (`open`) as the source of truth for rendering and
 * mirror transitions into this module:
 *
 *   const overlay = registerOverlay("browse-details", {
 *     open: () => (detailsOpen = true),   // Back/Forward landed on its entry
 *     close: () => (detailsOpen = false), // Back popped its entry
 *   });
 *   $effect(() => { detailsOpen ? overlay.opened() : overlay.closed(); });
 *   (skipping the effect's initial run — see callers)
 *
 * Closing from the UI consumes the entry with `history.back()`, deferred a
 * beat: if another overlay opens in that window (tapping a second dropdown,
 * picking OpenSubtitles from the subtitle menu) it swaps into the same entry
 * instead of racing the traversal. If the user instead navigates away in the
 * window, the entry is rewritten without the overlay so Back does not
 * resurrect it. An overlay closed while another sits on top (selecting a
 * different subtitle source closes the panel under the menu) is removed from
 * the current entry and marked dead; landing on its old entry later skips
 * straight past it in the direction of travel.
 *
 * Forward after a UI close reopens the overlay — that is the entry the user
 * is returning to, same as any page.
 */

const STACK_KEY = "overlayStack";
/** How long a UI close waits before consuming its entry (swap window). */
const CONSUME_DELAY_MS = 250;

interface OverlayHandlers {
  open: () => void;
  close: () => void;
}

export interface OverlayHandle {
  /** The overlay just became visible (UI action or restored state). */
  opened(): void;
  /** The overlay just became hidden through the UI (not via Back). */
  closed(): void;
  /** True when the current history entry already carries this overlay. */
  readonly inHistory: boolean;
}

const handlers = new Map<string, OverlayHandlers>();
/** Ids whose boolean is currently true. */
const openIds = new Set<string>();
/** Ids removed out from under a newer entry; their old entries are skipped. */
const deadIds = new Set<string>();
let pendingConsume: { id: string; timer: ReturnType<typeof setTimeout> } | null =
  null;
let lastStack: string[] = [];
let initialised = false;

function currentStack(): string[] {
  if (!browser) return [];
  const raw = untrack(() => page.state?.[STACK_KEY]);
  return Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === "string")
    : [];
}

function writeStack(stack: string[], mode: "push" | "replace") {
  const state = { ...untrack(() => page.state), [STACK_KEY]: stack };
  if (mode === "push") pushState("", state);
  else replaceState("", state);
  lastStack = stack;
}

function cancelPendingConsume() {
  if (pendingConsume) clearTimeout(pendingConsume.timer);
  pendingConsume = null;
}

/** Reconcile open booleans with the entry Back/Forward just landed on. */
function reconcile() {
  const desired = currentStack();
  const direction =
    desired.length < lastStack.length
      ? -1
      : desired.length > lastStack.length
        ? 1
        : 0;
  lastStack = desired;

  // Landed on an entry whose overlay was already closed from under a newer
  // one: keep travelling the same way instead of resurrecting it. Unknown
  // ids (a sheet entry reached from Watch, before Browse remounts) are left
  // alone — the owner adopts the entry when it registers.
  if (direction !== 0 && desired.some((id) => deadIds.has(id))) {
    if (direction < 0) history.back();
    else history.forward();
    return;
  }

  for (const [id, handler] of handlers) {
    if (desired.includes(id) && !openIds.has(id)) {
      openIds.add(id);
      handler.open();
    } else if (!desired.includes(id) && openIds.has(id)) {
      openIds.delete(id);
      handler.close();
    }
  }
}

function ensureInitialised() {
  if (initialised || !browser) return;
  initialised = true;
  lastStack = currentStack();

  window.addEventListener("popstate", () => {
    // Let SvelteKit's own popstate handling update page.state first.
    queueMicrotask(reconcile);
  });

  // Navigating away while a UI close is still waiting to consume its entry:
  // rewrite the entry without the overlay so coming Back does not reopen it.
  // (A popstate navigation is the consumption itself — leave it alone.)
  beforeNavigate((navigation) => {
    if (!pendingConsume || navigation.type === "popstate") return;
    const { id } = pendingConsume;
    cancelPendingConsume();
    deadIds.add(id);
    const stack = currentStack();
    if (stack.includes(id)) {
      writeStack(
        stack.filter((entry) => entry !== id),
        "replace",
      );
    }
  });
}

/**
 * Registers an overlay under a stable id. Must be called during component
 * initialisation; unregisters on destroy. Ids are stable per role
 * ("browse-details", "watch-season", …) so an entry reached after the owner
 * remounted (sheet entry via Back from Watch) is adopted, not duplicated.
 */
export function registerOverlay(
  id: string,
  overlayHandlers: OverlayHandlers,
): OverlayHandle {
  ensureInitialised();
  handlers.set(id, overlayHandlers);
  onDestroy(() => {
    if (handlers.get(id) === overlayHandlers) handlers.delete(id);
    openIds.delete(id);
  });

  return {
    get inHistory() {
      return currentStack().includes(id);
    },

    opened() {
      if (!browser) return;
      openIds.add(id);
      deadIds.delete(id);
      if (pendingConsume?.id === id) cancelPendingConsume();

      const stack = currentStack();
      if (stack.includes(id)) {
        lastStack = stack;
        return;
      }
      // Another overlay closed a beat ago and its entry is still on top:
      // take its place instead of pushing (and racing its history.back()).
      if (pendingConsume && stack[stack.length - 1] === pendingConsume.id) {
        cancelPendingConsume();
        writeStack([...stack.slice(0, -1), id], "replace");
        return;
      }
      writeStack([...stack, id], "push");
    },

    closed() {
      if (!browser) return;
      openIds.delete(id);

      const stack = currentStack();
      if (!stack.includes(id)) return; // Back already popped it.

      if (stack[stack.length - 1] !== id) {
        // Closed from under a newer overlay: scrub this entry and skip the
        // older entry that still names it when travel reaches it.
        deadIds.add(id);
        writeStack(
          stack.filter((entry) => entry !== id),
          "replace",
        );
        return;
      }

      if (pendingConsume?.id === id) return;
      cancelPendingConsume();
      const timer = setTimeout(() => {
        if (pendingConsume?.id !== id) return;
        pendingConsume = null;
        // Only consume if the entry is still on top and still closed —
        // the user may have pressed Back or reopened it in the window.
        const now = currentStack();
        if (now[now.length - 1] === id && !openIds.has(id)) history.back();
      }, CONSUME_DELAY_MS);
      pendingConsume = { id, timer };
    },
  };
}

/**
 * Closes the topmost open overlay, if any. Page-level Back buttons call this
 * first so they behave like the browser Back button: dismiss the menu/panel,
 * leave the page only when nothing is open.
 */
export function closeTopOverlay(): boolean {
  if (!browser) return false;
  const stack = currentStack();
  const top = stack[stack.length - 1];
  if (!top || !openIds.has(top)) return false;
  const handler = handlers.get(top);
  if (!handler) return false;
  handler.close();
  return true;
}
