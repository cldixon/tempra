<script lang="ts">
  import { Button, Field } from "@tempra/design/components";
  import { api, field, post } from "../api";
  import ConfirmDialog from "../ConfirmDialog.svelte";
  import CopyField from "../CopyField.svelte";
  import { useConfirm } from "../confirm.svelte.ts";
  import { useAction, useLoad } from "../load.svelte.ts";
  import Status from "../Status.svelte";
  import { day } from "../ui";
  import { useScrollToHash, useTitle } from "../ui.svelte.ts";
  import {
    invitedWords,
    LIMIT_ROWS,
    LINK_WORDS,
    type LimitName,
    type LimitView,
    limitField,
    limitHint,
    limitSaved,
    limitValue,
    loadInstance,
    mailOn,
    SIGNIN_WORDS,
  } from "./instance";

  /**
   * The instance's settings (TEMPRA-323; tempra-dev service/instances.md, Owner settings), for
   * its owner alone: People (accounts, invitations, who may create libraries), Instance (sign-in,
   * the optional parts), Limits (@tempra's daily cap, libraries and tokens per person, storage
   * per library) and Activity.
   */
  useTitle(() => "Instance");
  const loaded = useLoad(() => "instance", loadInstance);
  const action = useAction();
  useScrollToHash(() => loaded.state === "ready");
  const c = useConfirm();
  let notice = $state<string | null>(null);
  /** A sign-in link to send someone (an invitation, or a new link), and whom it is for. */
  let shared = $state<{ who: string; link: string } | null>(null);
  /** Whom a confirmation is about, for its body. */
  let subject = $state("");
  const done = (text: string) => {
    notice = text;
    loaded.reload();
  };

  function invite(e: SubmitEvent & { currentTarget: HTMLFormElement }) {
    e.preventDefault();
    const form = e.currentTarget;
    const email = field(form, "email");
    void action.run(async () => {
      const r = await post<{ email: string; outcome: string; link?: string }>(
        "/api/v1/instance/invites",
        { email },
      );
      form.reset();
      shared = r.link ? { who: r.email, link: r.link } : null;
      done(invitedWords(r.email, r.outcome));
    });
  }
  /** A new sign-in link for someone with no passkey on their device (TEMPRA-327). */
  const newLink = (handle: string) =>
    action.run(async () => {
      const r = await post<{ link: string }>(
        `/api/v1/instance/people/${encodeURIComponent(handle)}/link`,
        {},
      );
      shared = { who: `@${handle}`, link: r.link };
      done(`A new sign-in link for @${handle} is below.`);
    });
  const setCreate = (handle: string, allowed: boolean) =>
    action.run(async () => {
      await post(
        `/api/v1/instance/people/${encodeURIComponent(handle)}`,
        { create_libraries: allowed },
        "PUT",
      );
      done(
        allowed ? `@${handle} may create libraries.` : `@${handle} may no longer create libraries.`,
      );
    });
  const remove = (handle: string) => {
    subject = handle;
    c.confirm({
      title: `Remove @${handle}?`,
      body: removeBody,
      action: "Remove",
      run: () =>
        action.run(async () => {
          await api(`/api/v1/instance/people/${encodeURIComponent(handle)}`, { method: "DELETE" });
          done(`Removed @${handle}.`);
        }),
    });
  };
  const uninvite = (email: string) => {
    subject = email;
    c.confirm({
      title: `Withdraw ${email}'s invitation?`,
      body: uninviteBody,
      action: "Withdraw",
      run: () =>
        action.run(async () => {
          await api(`/api/v1/instance/invites/${encodeURIComponent(email)}`, { method: "DELETE" });
          done(`${email} is no longer invited.`);
        }),
    });
  };
  function setCap(e: SubmitEvent & { currentTarget: HTMLFormElement }) {
    e.preventDefault();
    const raw = field(e.currentTarget, "daily_usd").trim();
    void action.run(async () => {
      const r = await post<{ daily_usd: number }>(
        "/api/v1/instance/agent",
        { daily_usd: raw === "" ? null : Number(raw) },
        "PUT",
      );
      done(`@tempra's daily cap is $${r.daily_usd}.`);
    });
  }
  /** One limit, from its own form: a number, or empty for no limit. */
  function setLimit(
    e: SubmitEvent & { currentTarget: HTMLFormElement },
    name: LimitName,
    label: string,
  ) {
    e.preventDefault();
    const value = limitValue(field(e.currentTarget, name));
    void action.run(async () => {
      const r = await post<Record<LimitName, LimitView>>(
        "/api/v1/instance/limits",
        { [name]: value },
        "PUT",
      );
      done(limitSaved(label, r[name]));
    });
  }
  const resetLimits = () =>
    action.run(async () => {
      await post(
        "/api/v1/instance/limits",
        { libraries: "default", tokens: "default", storage_mb: "default" },
        "PUT",
      );
      done("The limits are back to their defaults.");
    });
</script>

{#snippet removeBody()}
  <p>
    @{subject} is signed out everywhere, their tokens and connected agents stop working, and they
    leave every library shared with them. They cannot sign in again unless you invite them.
  </p>
{/snippet}

{#snippet uninviteBody()}
  <p>{subject} can no longer sign in here.</p>
{/snippet}

<h1>Instance</h1>
<ConfirmDialog asking={c} />
{#if notice}<div class="notice ok">{notice}</div>{/if}
{#if action.error}<div class="notice">{action.error}</div>{/if}
<Status loaded={loaded.current}>
  {#snippet children(d)}
    <h2 id="people">People</h2>
    <div class="table-wrap">
      <table class="list people">
        <thead>
          <tr>
            <th>Person</th>
            <th>Joined</th>
            <th>Creates libraries</th>
            <th>
              <span class="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {#each d.people.people as p (p.handle)}
            <tr>
              <td class="name">@{p.handle} <span class="small muted">{p.email}</span></td>
              <td class="when">{day(p.created)}</td>
              <td>
                <label>
                  <input
                    type="checkbox"
                    checked={p.create_libraries}
                    disabled={p.owner || action.busy}
                    onchange={(e) => {
                      // Shows what is saved until the reload says the change held.
                      const checked = e.currentTarget.checked;
                      e.currentTarget.checked = p.create_libraries;
                      void setCreate(p.handle, checked);
                    }}
                  /><span class="visually-hidden">@{p.handle} may create libraries</span>
                </label>
              </td>
              <td>
                {#if p.owner}Owner{:else}<Button disabled={action.busy} onclick={() => void newLink(p.handle)}>Sign-in link</Button>
                  <Button disabled={action.busy} onclick={() => remove(p.handle)}>Remove…</Button>{/if}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <h3>Invite</h3>
    {#if shared}
      <p>Send this link to {shared.who}. {LINK_WORDS}</p>
      <p><CopyField value={shared.link} label={`the sign-in link for ${shared.who}`} /></p>
    {/if}
    <form class="field-action" onsubmit={invite}>
      <Field label="Email"><input type="email" name="email" autocomplete="off" required /></Field>
      <Button variant="primary" type="submit" disabled={action.busy}>Invite</Button>
    </form>
    <p class="small muted">
      An invited person can sign in, and works in the libraries shared with them. Creating libraries
      is off until you turn it on.
    </p>
    <p class="small muted">
      Each invitation gives you a link to send{mailOn(d.parts) ? ", and mails it too" : ""}. Someone
      with no passkey on a device can sign in again with a new link: Sign-in link, beside their name.
    </p>
    {#if d.people.invited.length > 0}
      <h3>Invited</h3>
      <ul class="invited">
        {#each d.people.invited as i (i.email)}
          <li>
            {i.email}, invited {day(i.invited)}
            <Button disabled={action.busy} onclick={() => uninvite(i.email)}>Withdraw…</Button>
          </li>
        {/each}
      </ul>
    {/if}

    <h2 id="instance">Instance</h2>
    <p>Sign-in: {SIGNIN_WORDS[d.instance.signin]}</p>
    <p>
      @tempra: {d.instance.agent.on ? "on" : "off, no Anthropic API key is set"}
    </p>
    {#if d.parts}
      <h3>Optional parts</h3>
      <ul class="parts">
        {#each d.parts as part (part.id)}
          <li>
            {part.label}: {part.on ? "on" : "off"}
            {#if part.detail}<span class="small muted">{part.detail}</span>{/if}
          </li>
        {/each}
      </ul>
    {/if}

    <h2 id="limits">Limits</h2>
    <p class="small muted">
      They apply to everyone here, you included, and guard against a runaway agent running up
      your Cloudflare and Anthropic bills.
    </p>
    <form class="field-action" onsubmit={setCap}>
      <Field
        label="@tempra's daily cap, US dollars"
        hint="Caps what @tempra spends on your Anthropic key in a day. Empty goes back to the default."
        ><input type="number" name="daily_usd" min="0" step="1" defaultValue={String(d.instance.agent.daily_usd)} /></Field
      >
      <Button type="submit" disabled={action.busy}>Change</Button>
    </form>
    {#each LIMIT_ROWS as row (row.name)}
      {@const l = d.instance.limits[row.name]}
      <form class="field-action" onsubmit={(e) => setLimit(e, row.name, row.label)}>
        <Field label={row.label} hint={limitHint(row.guards, l)}
          ><input
            type="number"
            name={row.name}
            min="1"
            step="1"
            placeholder="No limit"
            defaultValue={limitField(l)}
          /></Field
        >
        <Button type="submit" disabled={action.busy}>Change</Button>
      </form>
    {/each}
    {#if LIMIT_ROWS.some((row) => d.instance.limits[row.name].set)}
      <p><Button disabled={action.busy} onclick={resetLimits}>Back to the defaults</Button></p>
    {/if}

    {#if d.activity}
      {@const a = d.activity}
      <h2 id="activity">Activity</h2>
      <p>{a.accounts} {a.accounts === 1 ? "person" : "people"} and {a.libraries} {a.libraries === 1 ? "library" : "libraries"}.</p>
      <div class="table-wrap">
        <table class="list activity">
          <thead>
            <tr>
              <th>Seen</th>
              <th>Last day</th>
              <th>Last 7 days</th>
              <th>Last 30 days</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>People</td>
              <td>{a.people.day}</td>
              <td>{a.people.week}</td>
              <td>{a.people.month}</td>
            </tr>
            <tr>
              <td>Agents</td>
              <td>{a.agents.day}</td>
              <td>{a.agents.week}</td>
              <td>{a.agents.month}</td>
            </tr>
          </tbody>
        </table>
      </div>
    {/if}
  {/snippet}
</Status>
