<script lang="ts">
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";

  // Replace, never push: Back from Browse must leave Melana, not land here
  // and bounce forward again. The layout auth gate renders this only once
  // signed in, so signed-out visitors just see the sign-in screen at /.
  onMount(() => {
    void goto(resolve("/browse"), { replaceState: true });
  });
</script>
