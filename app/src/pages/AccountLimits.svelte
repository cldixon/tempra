<script lang="ts">
  import { api } from "../api";
  import { useLoad } from "../load.svelte.ts";
  import Status from "../Status.svelte";
  import { type AccountLimits, limitLines, whoSets } from "./limits";

  /**
   * The account page's Limits section (tempra-dev service/limits): what the person uses against
   * this instance's limits, the same for everyone; its owner sets them on the Instance page.
   */
  const loaded = useLoad(
    () => "account-limits",
    () => api<AccountLimits>("/api/v1/account/limits"),
  );
</script>

<Status loaded={loaded.current}>
  {#snippet children(a)}
    <p>
      {#each limitLines(a) as line, i (i)}{i > 0 ? " " : ""}{line}{/each}
    </p>
    <p class="small muted">{whoSets(a.owner)}</p>
  {/snippet}
</Status>
