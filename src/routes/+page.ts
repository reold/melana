// No load redirect: the prerendered redirect page SvelteKit emits uses
// location.href, which pushes an entry — Back from /browse then lands on /
// and bounces forward again (back-trap). +page.svelte replaces instead.
