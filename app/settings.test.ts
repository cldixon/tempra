import { afterEach, describe, expect, test } from "bun:test";
import AccountMenu from "./src/AccountMenu.svelte";
import AccountSettingsSidebar from "./src/AccountSettingsSidebar.svelte";
import { cache } from "./src/api";
import Account from "./src/pages/Account.svelte";
import AccountLimits from "./src/pages/AccountLimits.svelte";
import { chosenLibrary } from "./src/pages/account";
import ConnectSteps from "./src/pages/ConnectSteps.svelte";
import Instance from "./src/pages/Instance.svelte";
import Invitations from "./src/pages/Invitations.svelte";
import { invitedWords, limitValue, mailOn } from "./src/pages/instance";
import { slugFrom } from "./src/pages/libraries";
import { limitLines } from "./src/pages/limits";
import Members from "./src/pages/Members.svelte";
import { exportLabel, memberInvitedWords, restoreTime, versionAt } from "./src/pages/manage";
import Welcome from "./src/pages/Welcome.svelte";
import { Urls } from "./src/urls";
import { draw, settle } from "./test/dom";

/** Answers the app's API calls from a table of paths, as the server would. */
function serve(answers: Record<string, unknown>) {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost/");
    const body = answers[url.pathname];
    if (body === undefined) return new Response('{"error":"not found"}', { status: 404 });
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

const text = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ").trim();

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
  document.body.innerHTML = "";
});

describe("slugFrom", () => {
  test("a name becomes an address", () => {
    expect(slugFrom("Gate Notes & Plans")).toBe("gate-notes-plans");
    expect(slugFrom("  Café  ")).toBe("cafe");
    expect(slugFrom("--Hello--")).toBe("hello");
    expect(slugFrom("")).toBe("");
  });
  test("at most 63 characters, never ending in a dash", () => {
    const s = slugFrom(`${"a".repeat(62)} b`);
    expect(s.length).toBeLessThanOrEqual(63);
    expect(s.endsWith("-")).toBe(false);
  });
});

describe("the pages' pure parts", () => {
  test("New token picks ?library= by owner/slug or the person's own slug", () => {
    const me = { handle: "ann", email: "a@x", actor: "human:ann" };
    expect(chosenLibrary(["notes", "bob/plans"], null, me)).toBe("notes");
    expect(chosenLibrary(["notes", "bob/plans"], "bob/plans", me)).toBe("bob/plans");
    expect(chosenLibrary(["notes", "work"], "ann/work", me)).toBe("work");
    expect(chosenLibrary(["notes"], "cat/other", me)).toBe("notes");
  });
  test("exports and restores read as times", () => {
    expect(exportLabel("2026-09-30")).toBe("Sep 30");
    expect(exportLabel("2026-09-30-pre-restore-180211042")).toMatch(/, before a restore$/);
    expect(restoreTime("20260930T180211042Z")).toBe("2026-09-30T18:02:11Z");
  });
  test("a version is numbered among the content events", () => {
    const events = [
      { seq: 1, ts: "a", op: "write" },
      { seq: 2, ts: "b", op: "verify" },
      { seq: 4, ts: "c", op: "write" },
      { seq: 6, ts: "d", op: "comment" },
    ];
    expect(versionAt(events, 5)).toEqual({ n: 2, ts: "c" });
    expect(versionAt(events, 3)).toEqual({ n: 1, ts: "a" });
    expect(versionAt(events, 0)).toBeNull();
  });
});

describe("drawn", () => {
  test("Connect steps name the library and link New token to it", () => {
    const { host } = draw(ConnectSteps, { slug: "notes", library: "ann/notes" });
    expect(text(host)).toContain("When asked, choose All libraries, or select notes. ");
    expect(host.querySelector("a")?.getAttribute("href")).toBe(
      "/agents?new=token&library=ann%2Fnotes",
    );
  });

  test("first run asks for a handle and a library, with hints", () => {
    const { host } = draw(Welcome, {
      me: { handle: "ann", email: "a@x", actor: "human:ann" },
    });
    expect(host.querySelector("h1")?.textContent).toBe("Welcome");
    const handle = host.querySelector<HTMLInputElement>('input[name="handle"]');
    expect(handle?.value).toBe("ann");
    expect(host.querySelector('input[name="library"]')?.getAttribute("pattern")).toBe(
      "[a-z0-9][a-z0-9\\-]{0,62}",
    );
    expect(host.querySelector("label:has(input[name=starter])")?.textContent).toBe(
      " Add a guide page",
    );
    const library = host.querySelector('input[name="library"]') as Element;
    const hint = host.querySelector(`#${library.getAttribute("aria-describedby")}`) as Element;
    expect(text(hint)).toBe("The last part of its address. Lowercase letters, digits and -.");
  });

  test("first run for someone who may not create libraries: a handle, no library (TEMPRA-244)", () => {
    const { host } = draw(Welcome, {
      me: { handle: "ann", email: "a@x", actor: "human:ann", create_libraries: false },
    });
    expect(host.querySelector('input[name="handle"]')).not.toBeNull();
    expect(host.querySelector('input[name="library"]')).toBeNull();
    expect(host.querySelector('input[name="starter"]')).toBeNull();
    expect(host.querySelector('button[type="submit"]')?.textContent).toBe("Save");
    expect(host.querySelector('a[href="/invitations"]')).not.toBeNull();
  });

  test("an invitation reads as who invited, the library and the access", async () => {
    restore = serve({
      "/api/v1/invitations": {
        invitations: [
          {
            id: "i1",
            owner: "bob",
            slug: "plans",
            title: "Q4 plans",
            role: "write",
            handle: "bob",
            expires: "2026-11-30T00:00:00Z",
          },
        ],
      },
    });
    const { host } = draw(Invitations, {});
    await settle(10);
    // The library by libraryLabel (its title, the owner after it), its tile by the title.
    expect(host.querySelector(".invitation-library")?.textContent).toBe("Q4 plans (@bob)");
    expect(host.querySelector(".invitation .lib-tile.shared")?.textContent).toBe("Q");
    expect(host.querySelector(".invitation-from")?.textContent).toBe("@bob invited you");
    expect(host.querySelector(".invitation-access")?.textContent).toStartWith(
      "Can read and write · open until ",
    );
    const buttons = [...host.querySelectorAll(".invitation-actions button")].map(
      (b) => b.textContent,
    );
    expect(buttons).toEqual(["Accept", "Decline"]);
  });

  test("no invitations: one quiet line", async () => {
    cache.drop("invitations"); // the test before loaded one
    restore = serve({ "/api/v1/invitations": { invitations: [] } });
    const { host } = draw(Invitations, {});
    await settle(10);
    expect(host.querySelector(".view-empty")?.textContent).toBe("No invitations");
    expect(host.querySelector(".invitations")).toBeNull();
  });

  test("Members: the owner's view, and a changed access waiting for its confirmation", async () => {
    restore = serve({
      "/api/v1/libraries/ann/notes/members": {
        owner: "ann",
        role: "owner",
        members: [{ handle: "bob", role: "read", created: "2026-10-01T00:00:00Z" }],
        invitations: [{ id: "v1", handle: "cat", role: "write", expires: "2026-11-30T00:00:00Z" }],
      },
      "/api/v1/libraries/ann/notes/agents": { contributors: [] },
      "/api/v1/libraries": { libraries: [] },
    });
    const { host } = draw(Members, { urls: new Urls("ann", "notes"), me: "ann" });
    await settle(10);
    const names = [...host.querySelectorAll("td.name")].map((t) => t.textContent);
    expect(names).toEqual(["@ann", "@bob"]);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Access for @bob"]');
    expect(select?.value).toBe("read");
    expect(text(host.querySelector("li") as Element)).toBe(
      "@cat, read and write, open until Nov 30 Withdraw…",
    );
    expect(host.querySelector("h3 + p.muted")?.textContent).toBe("Nobody yet.");
    // Changing the access asks first; the select keeps showing the saved access meanwhile.
    if (!select) throw new Error("no select");
    select.value = "write";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(select.value).toBe("read");
    const dialog = document.querySelector("dialog");
    expect(dialog?.querySelector("h2")?.textContent).toBe("Change @bob's access?");
    expect(text(dialog?.querySelector(".confirm-body") as Element)).toBe(
      "@bob and their agents will read and write here, from their next request.",
    );
    // Mail on (no `mail: false`): nothing about sending the address by hand.
    expect(text(host)).not.toContain("sends no email");
    expect(host.querySelector(".copy-field")).toBeNull();
  });

  test("Members on an instance with no mail: where invitations wait, and the address to send", async () => {
    cache.drop(`members ${new Urls("ann", "notes").base}`);
    restore = serve({
      "/api/v1/libraries/ann/notes/members": {
        owner: "ann",
        role: "owner",
        members: [],
        invitations: [],
        mail: false,
      },
      "/api/v1/libraries/ann/notes/agents": { contributors: [] },
      "/api/v1/libraries": { libraries: [] },
    });
    const { host } = draw(Members, { urls: new Urls("ann", "notes"), me: "ann" });
    await settle(10);
    expect(text(host)).toContain(
      "This Tempra sends no email, so an invitation waits in the person's notifications until they next sign in.",
    );
    expect(host.querySelector(".copy-field code")?.textContent).toBe(`${location.origin}/`);
  });

  test("what Members says after an invitation, with mail and without", () => {
    expect(memberInvitedWords({ sent: "invited", handle: "bob" }, true)).toBe(
      "Invited @bob. They accept it from their notifications.",
    );
    expect(memberInvitedWords({ sent: "invited", handle: "bob" }, false)).toBe(
      "Invited @bob. This Tempra sends no email: they see the invitation in their notifications when they next sign in.",
    );
    expect(memberInvitedWords({ sent: "if_account" }, true)).toBe(
      "If that address has a Tempra account, they will get the invitation.",
    );
    expect(memberInvitedWords({ sent: "if_account" }, false)).toContain("sends no email");
  });
});

describe("the Account page and mail (TEMPRA-245)", () => {
  const ACCOUNT = {
    email: "ann@example.com",
    handle: "ann",
    name: null,
    actor: "human:ann",
    theme: "system",
    sessions: [],
    passkeys: [],
    usage: { libraries: 1, tokens: 0 },
    limits: { libraries: 10, tokens: 20 },
  };

  test("with mail: the email changes, the switch is there; a member may delete the account", async () => {
    cache.drop("account");
    cache.drop("mail-prefs");
    restore = serve({
      "/api/v1/account": { ...ACCOUNT, mail: true, owner: false },
      "/api/v1/account/notifications": { email: true },
    });
    const { host } = draw(Account, { done: null });
    await settle(10);
    expect(host.querySelector('input[name="email"]')).not.toBeNull();
    expect(text(host)).toContain("Email me mentions and replies");
    expect(text(host)).toContain("Invitations are always emailed.");
    expect(host.querySelector('input[name="confirm"]')).not.toBeNull();
    expect(text(host)).not.toContain("bun run destroy");
  });

  test("without mail, as the instance's owner: no email change, no switch, no account deletion", async () => {
    cache.drop("account");
    cache.drop("mail-prefs");
    restore = serve({ "/api/v1/account": { ...ACCOUNT, mail: false, owner: true } });
    const { host } = draw(Account, { done: null });
    await settle(10);
    expect(host.querySelector('input[name="email"]')).toBeNull();
    expect(host.querySelector("#account-email")?.textContent).toBe("ann@example.com");
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    expect(text(host)).not.toContain("Invitations are always emailed.");
    expect(text(host)).toContain(
      "This Tempra sends no email, so mentions, replies and invitations show only in Notifications, the bell at the top.",
    );
    expect(host.querySelector('input[name="confirm"]')).toBeNull();
    expect(text(host)).toContain(
      "You own this Tempra, so your account stays as long as it does. To delete the whole instance, run bun run destroy in its folder.",
    );
  });
});

describe("the Account page's passkeys (TEMPRA-327)", () => {
  const ACCOUNT = {
    email: "bob@example.com",
    handle: "bob",
    name: null,
    actor: "human:bob",
    theme: "system",
    sessions: [],
    usage: { libraries: 0, tokens: 0 },
    limits: { libraries: 10, tokens: 20 },
    mail: false,
    owner: false,
  };

  test("none yet: a word on what one is, and a link to add one", async () => {
    cache.drop("account");
    restore = serve({ "/api/v1/account": { ...ACCOUNT, passkeys: [] } });
    const { host } = draw(Account, { done: null });
    await settle(10);
    expect(host.querySelector("h2#passkeys")?.textContent).toBe("Passkeys");
    expect(host.querySelector("#passkeys + p")?.textContent?.trim()).toContain(
      "A passkey signs you in without a link",
    );
    const add = [...host.querySelectorAll("a.button")].find(
      (a) => a.textContent === "Add a passkey",
    );
    expect(add?.getAttribute("href")).toBe("/sign-in/passkey/new?next=%2Faccount%23passkeys");
  });

  test("each passkey with when it was added and used; removing one asks first", async () => {
    cache.drop("account");
    restore = serve({
      "/api/v1/account": {
        ...ACCOUNT,
        passkeys: [
          { id: "k1", name: "iCloud Keychain", created: "2026-12-01T00:00:00Z", last_used: null },
        ],
      },
    });
    const { host } = draw(Account, { done: null });
    await settle(10);
    const row = [...host.querySelectorAll("table.list tbody tr")].find((tr) =>
      text(tr).includes("iCloud Keychain"),
    );
    expect(row).toBeDefined();
    expect(text(row as Element)).toContain("never");
    const remove = [...(row as Element).querySelectorAll("button")].find(
      (b) => b.textContent === "Remove…",
    );
    remove?.click();
    await settle();
    const dialog = document.querySelector("dialog");
    expect(dialog?.querySelector("h2")?.textContent).toBe("Remove this passkey?");
    expect(text(dialog as Element)).toContain("It no longer signs you in here.");
  });
});

describe("the account's Limits section", () => {
  test("usage against the instance's limits, or the usage alone with no limit", async () => {
    cache.drop("account-limits");
    restore = serve({
      "/api/v1/account/limits": {
        owner: false,
        usage: { libraries: 3, tokens: 2 },
        limits: { libraries: 10, tokens: null, storage_mb: 100 },
      },
    });
    const { host } = draw(AccountLimits, {});
    await settle(10);
    expect(text(host)).toBe(
      "Libraries: 3 of 10. Active tokens: 2, no limit. Storage: up to 100 MB per library. These are this instance's limits, the same for everyone: its owner sets them.",
    );
    expect(text(host)).not.toMatch(/plan|quota|upgrade|contact/i);
    expect(
      limitLines({
        owner: true,
        usage: { libraries: 0, tokens: 0 },
        limits: { libraries: null, tokens: 50, storage_mb: null },
      }),
    ).toEqual([
      "Libraries: 0, no limit.",
      "Active tokens: 0 of 50.",
      "Storage: no limit per library.",
    ]);
  });
});

describe("the instance's settings (TEMPRA-323)", () => {
  const INSTANCE = {
    "/api/v1/instance": {
      signin: "email",
      agent: { on: true, daily_usd: 5 },
      limits: {
        libraries: { value: 10, default: 10, set: false },
        tokens: { value: null, default: 50, set: true },
        storage_mb: { value: 500, default: 100, set: true },
      },
    },
    "/api/v1/instance/people": {
      people: [
        {
          handle: "ann",
          email: "ann@example.com",
          created: "2026-10-01T00:00:00Z",
          owner: true,
          create_libraries: true,
        },
        {
          handle: "bob",
          email: "bob@example.com",
          created: "2026-11-02T00:00:00Z",
          owner: false,
          create_libraries: false,
        },
      ],
      invited: [{ email: "cat@example.com", invited: "2026-11-20T00:00:00Z" }],
    },
    "/api/v1/instance/activity": {
      accounts: 2,
      libraries: 3,
      people: { day: 1, week: 2, month: 2 },
      agents: { day: 0, week: 1, month: 4 },
    },
  };

  test("People, Instance with its parts, and Activity", async () => {
    cache.drop("instance");
    restore = serve({
      ...INSTANCE,
      "/api/v1/instance/parts": {
        parts: [
          { id: "email", on: false, label: "Email", detail: "Invitations are links you copy." },
          { id: "usage", on: true, label: "Analytics Engine", detail: "" },
        ],
      },
    });
    const { host } = draw(Instance, {});
    await settle(10);
    expect([...host.querySelectorAll("h2")].map((h) => h.textContent)).toEqual([
      "People",
      "Instance",
      "Limits",
      "Activity",
    ]);
    const names = [...host.querySelectorAll("table.people td.name")].map(text);
    expect(names).toEqual(["@ann ann@example.com", "@bob bob@example.com"]);
    const boxes = [...host.querySelectorAll<HTMLInputElement>("table.people input[type=checkbox]")];
    // The owner always may, and the switch says so without being one to flip.
    expect(boxes.map((b) => [b.checked, b.disabled])).toEqual([
      [true, true],
      [false, false],
    ]);
    const rows = [...host.querySelectorAll("table.people tbody tr")].map(text);
    expect(rows[0]).toContain("Owner");
    expect(rows[1]).toContain("Remove…");
    expect(text(host.querySelector("ul.invited li") as Element)).toBe(
      "cat@example.com, invited Nov 20 Withdraw…",
    );
    expect([...host.querySelectorAll("ul.parts li")].map(text)).toEqual([
      "Email: off Invitations are links you copy.",
      "Analytics Engine: on",
    ]);
    expect(host.querySelector<HTMLInputElement>('input[name="daily_usd"]')?.value).toBe("5");
    // No mail: invitations are links the owner sends; no link shows until one is made.
    expect(text(host)).toContain("Each invitation gives you a link to send.");
    expect(host.querySelector(".copy-field")).toBeNull();
    expect(rows[1]).toContain("Sign-in link");
    const cells = (tr: Element) => [...tr.querySelectorAll("td")].map(text).join(" ");
    expect([...host.querySelectorAll("table.activity tbody tr")].map(cells)).toEqual([
      "People 1 2 2",
      "Agents 0 1 4",
    ]);
    // Removing someone asks first, and says what it ends.
    const remove = [...host.querySelectorAll("button")].find((b) => b.textContent === "Remove…");
    remove?.click();
    await settle();
    const dialog = document.querySelector("dialog");
    expect(dialog?.querySelector("h2")?.textContent).toBe("Remove @bob?");
    expect(text(dialog?.querySelector(".confirm-body") as Element)).toContain(
      "They cannot sign in again unless you invite them.",
    );
  });

  test("with mail on, the link is mailed too", async () => {
    cache.drop("instance");
    restore = serve({
      ...INSTANCE,
      "/api/v1/instance/parts": {
        parts: [{ id: "email", on: true, label: "Email", detail: "Invitations are mailed." }],
      },
    });
    const { host } = draw(Instance, {});
    await settle(10);
    expect(text(host)).toContain("Each invitation gives you a link to send, and mails it too.");
    expect(host.querySelector(".copy-field")).toBeNull();
  });

  test("after an invitation, the words say whether the link went out by mail", () => {
    expect(invitedWords("a@b.co", "no_mail")).toBe("Invited a@b.co. Send them the link below.");
    expect(invitedWords("a@b.co", "mail_failed")).toBe(
      "Invited a@b.co, but the email did not go out. Send them the link below.",
    );
    expect(invitedWords("a@b.co", "invited")).toContain("They have an email");
    expect(invitedWords("a@b.co", "already")).toContain("a new link");
    expect(mailOn(null)).toBe(false);
  });

  test("no parts route (404): left out; Activity is there without Analytics Engine", async () => {
    cache.drop("instance");
    restore = serve({
      ...INSTANCE,
      "/api/v1/instance": {
        ...INSTANCE["/api/v1/instance"],
        signin: "access",
        agent: { on: false, daily_usd: 5 },
      },
    });
    const { host } = draw(Instance, {});
    await settle(10);
    expect([...host.querySelectorAll("h2")].map((h) => h.textContent)).toEqual([
      "People",
      "Instance",
      "Limits",
      "Activity",
    ]);
    expect(host.querySelector("ul.parts")).toBeNull();
    expect(host.querySelector("table.activity")).not.toBeNull();
    expect(text(host)).toContain("Sign-in: Cloudflare Access");
    expect(text(host)).toContain("@tempra: off");
  });

  test("Limits: the cap and the three limits, each with what it guards against", async () => {
    cache.drop("instance");
    const sent: unknown[] = [];
    restore = serve({
      ...INSTANCE,
      "/api/v1/instance/parts": { parts: [] },
    });
    const served = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") {
        sent.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            ...INSTANCE["/api/v1/instance"].limits,
            libraries: { value: null, default: 10, set: true },
          }),
          { headers: { "Content-Type": "application/json" } },
        );
      }
      return served(input, init);
    }) as typeof fetch;
    const { host } = draw(Instance, {});
    await settle(10);
    const input = (name: string) => host.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    // In force: a number, or empty (placeholder "No limit") where there is none.
    expect(["daily_usd", "libraries", "tokens", "storage_mb"].map((n) => input(n)?.value)).toEqual([
      "5",
      "10",
      "",
      "500",
    ]);
    expect(input("tokens")?.placeholder).toBe("No limit");
    const hints = [...host.querySelectorAll(".field-hint")].map(text);
    expect(hints).toContain(
      "Keeps a runaway agent from making library after library. Default 10; empty for no limit.",
    );
    expect(hints).toContain(
      "Keeps a runaway agent from filling the storage you pay for. Default 100; empty for no limit.",
    );
    expect(text(host)).toContain("They apply to everyone here, you included");
    // Clearing a field and saving removes that limit.
    const libraries = input("libraries") as HTMLInputElement;
    libraries.value = "";
    libraries.form?.requestSubmit();
    await settle(10);
    expect(sent).toEqual([{ libraries: null }]);
    expect(text(host)).toContain("Libraries per person: no limit.");
    // Some are set: the defaults are a click away.
    const reset = [...host.querySelectorAll("button")].find(
      (b) => b.textContent === "Back to the defaults",
    );
    reset?.click();
    await settle(10);
    expect(sent.at(-1)).toEqual({ libraries: "default", tokens: "default", storage_mb: "default" });
    expect(limitValue(" 25 ")).toBe(25);
    expect(limitValue("")).toBeNull();
    globalThis.fetch = served;
  });

  test("offered to the instance's owner alone: the avatar's menu and the settings' sidebar", async () => {
    const me = { handle: "bob", email: "bob@example.com", actor: "human:bob" };
    const links = (host: Element) =>
      [...host.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    const menu = async (owner: boolean) => {
      document.body.innerHTML = "";
      draw(AccountMenu, { me: { ...me, owner } });
      document.querySelector<HTMLButtonElement>("button.avatar")?.click();
      await settle();
      return links(document.body);
    };
    expect(await menu(false)).toContain("/agents");
    expect(await menu(false)).not.toContain("/instance");
    expect(await menu(true)).toContain("/instance");
    expect(links(draw(AccountSettingsSidebar, { page: "account" }).host)).not.toContain(
      "/instance",
    );
    expect(links(draw(AccountSettingsSidebar, { page: "instance", owner: true }).host)).toContain(
      "/instance",
    );
  });
});
