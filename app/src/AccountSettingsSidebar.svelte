<script lang="ts">
  import type { AccountPage } from "./frame";
  import NavRow from "./NavRow.svelte";
  import { ACCOUNT_SETTINGS, INSTANCE_SETTINGS } from "./sidebar";

  /**
   * The account settings' sidebar: back to the libraries, then each page; the instance's
   * settings for its owner.
   */
  let { page, owner = false }: { page: AccountPage; owner?: boolean } = $props();
  const pages = $derived(owner ? [...ACCOUNT_SETTINGS, INSTANCE_SETTINGS] : ACCOUNT_SETTINGS);
</script>

<nav class="nav" aria-label="Settings">
  <NavRow href="/" icon="previous" label="Back to libraries" className="back" />
  {#each pages as [key, href, label] (key)}
    <NavRow {href} current={page === key} {label} />
  {/each}
</nav>
