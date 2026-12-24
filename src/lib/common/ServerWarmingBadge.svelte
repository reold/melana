<script lang="ts">
  import { serverStatus } from "$lib/state/server-status";

  // Small warning pill shown only while the playback server is
  // cold-starting (or unreachable/offline); renders nothing when the
  // server is online or not yet checked, so warm loads stay clean.
  const label = $derived(
    $serverStatus === "warming"
      ? "Server warming up"
      : $serverStatus === "unreachable"
        ? "Server unreachable"
        : $serverStatus === "offline"
          ? "You're offline"
          : null,
  );
</script>

{#if label}
  <span
    class="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-apple-yellow/30 bg-apple-yellow/15 px-2.5 py-1 text-xs font-semibold text-apple-yellow"
    role="status"
    aria-live="polite"
    title={$serverStatus === "warming"
      ? "Playback may take a moment while the server starts."
      : label}
  >
    <svg
      class="h-3.5 w-3.5 shrink-0 motion-safe:animate-pulse"
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        d="M1 21h22L12 2 1 21zm12-3h-2v-2h2v2zm0-4h-2v-4h2v4z"
      />
    </svg>
    {label}
  </span>
{/if}
