import { describe, expect, test } from "bun:test";
import type { TokenInfo } from "../src/auth";
import { LIMITS, StorageLimit } from "../src/limits";
import { ORIGIN, setup, UI } from "./harness";

type S = ReturnType<typeof setup>;

/** JSON to the API as the signed-in owner, from the app's pages. */
function post(s: S, path: string, body: unknown) {
  return s.app.request(path, {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const md = (body: string) => `---\ntype: Note\n---\n${body}\n`;

describe("limits (v2 spec: Limits, abuse and metering)", () => {
  test("libraries per account, everywhere one can be created", async () => {
    const s = setup();
    for (let n = 2; n <= 10; n++) {
      expect((await post(s, "/api/v1/libraries", { slug: `lib-${n}` })).status).toBe(201);
    }
    const eleventh = await post(s, "/api/v1/libraries", { slug: "lib-11" });
    expect(eleventh.status).toBe(403);
    expect(await eleventh.text()).toContain("limit of 10 libraries");
    const rest = await s.anon.request("/api/v1/libraries", {
      method: "POST",
      headers: { Authorization: "Bearer human", "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "lib-11" }),
    });
    expect(rest.status).toBe(403);
    expect(((await rest.json()) as { code: string }).code).toBe("library_limit");

    // The account page shows both; the caps are the instance's constants (TEMPRA-244).
    const account = (await (await s.app.request("/api/v1/account")).json()) as {
      usage: { libraries: number };
      limits: { libraries: number };
    };
    expect(account.usage.libraries).toBe(10);
    expect(account.limits.libraries).toBe(LIMITS.libraries);
  });

  test("active tokens per account; revoked ones do not count", async () => {
    const s = setup();
    const mint = () =>
      post(s, "/api/v1/tokens", { library: "demo", actor: "claude-code/a", scope: "write" });
    const active = (await s.accounts.tokens("user_1")).length;
    for (let n = active; n < LIMITS.tokens; n++) expect((await mint()).status).toBe(201);
    const second = await mint();
    expect(second.status).toBe(403);
    expect(await second.text()).toContain(`limit of ${LIMITS.tokens} active tokens`);
    const id = (await s.accounts.tokens("user_1"))[0]?.id ?? "";
    await s.accounts.revokeToken(id, "user_1");
    expect((await mint()).status).toBe(201);
  });

  test("storage per library: writes stop at the limit, reads go on", async () => {
    const s = setup();
    const put = (path: string, body: string | Uint8Array, type = "text/markdown") =>
      s.req(`/files/${path}`, { method: "PUT", headers: { "Content-Type": type }, body });
    expect((await put("a.md", md("first"))).status).toBe(200);
    expect((await put("pic.bin", new Uint8Array(2048), "application/octet-stream")).status).toBe(
      200,
    );
    s.limits.storageBytes = 1024;
    const over = await put("b.md", md("second"));
    expect(over.status).toBe(507);
    expect(((await over.json()) as { code: string }).code).toBe("storage_full");
    const read = await s.req("/files/a.md");
    expect(read.status).toBe(200);
    // Deletes and moves still go through, so a full library can be cleared.
    const del = await s.req("/files/a.md", {
      method: "DELETE",
      headers: { "If-Match": read.headers.get("ETag") ?? "" },
    });
    expect(del.status).toBeLessThan(300);
  });

  test("rate limits: 429 from REST and MCP, writes counted per account", async () => {
    const s = setup();
    const seen: string[] = [];
    let allowWrites = true;
    s.deps.rateLimit = async (kind, key) => {
      seen.push(`${kind}:${key}`);
      return kind === "request" || allowWrites;
    };
    const put = () =>
      s.req("/files/a.md", {
        method: "PUT",
        headers: { "Content-Type": "text/markdown" },
        body: md("x"),
      });
    expect((await put()).status).toBe(200);
    expect(seen).toContain("write:owner");
    allowWrites = false;
    const limited = await put();
    expect(limited.status).toBe(429);
    expect((await s.req("/tree")).status).toBe(200);

    const mcp = (method: string, params: unknown) =>
      s.anon.request("/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer writer",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    expect(
      (await mcp("tools/call", { name: "write", arguments: { path: "b.md", content: md("y") } }))
        .status,
    ).toBe(429);
    expect((await mcp("tools/call", { name: "read", arguments: { path: "a.md" } })).status).toBe(
      200,
    );
  });

  test("metering: a data point per request and per write", async () => {
    const s = setup();
    await s.req("/files/a.md", {
      method: "PUT",
      headers: { "Content-Type": "text/markdown" },
      body: md("x"),
    });
    await s.req("/tree");
    // What each request cost its library is a data point of its own (TEMPRA-228, below).
    const counted = () => s.usage.filter((e) => e.kind !== "cost");
    expect(counted()).toEqual([
      { kind: "request", account: "owner", library: "lib-1" },
      { kind: "write", account: "owner", library: "lib-1" },
      { kind: "request", account: "owner", library: "lib-1" },
    ]);
    // People in the web UI are not limited per token, and a page is not metered; the library's
    // API answers its shell carries (TEMPRA-175: the tree and the agents) are, one data point
    // each, as the app's own calls for them would have been.
    await s.app.request(`${UI}/`);
    expect(counted().slice(3)).toEqual(
      Array(2).fill({ kind: "request", account: "owner", library: "lib-1" }),
    );
  });

  test("metering: what each request and tool call cost its library (TEMPRA-228)", async () => {
    const s = setup();
    const put = await s.req("/files/a.md", {
      method: "PUT",
      headers: { "Content-Type": "text/markdown", "X-Tempra-Cost": "1" },
      body: md("searchable words"),
    });
    expect(put.status).toBe(200);
    const costs = s.usage.filter((e) => e.kind === "cost");
    expect(costs.map((e) => [e.op, e.account, e.library])).toEqual([
      ["PUT /files/*", "owner", "lib-1"],
    ]);
    const c = costs[0]?.cost;
    expect(c?.calls).toBeGreaterThan(0);
    expect(c?.rowsWritten).toBeGreaterThan(0);
    // The search index's rows are told apart: a new page adds its fts row and its rowid.
    expect(c?.ftsRowsWritten).toBeGreaterThanOrEqual(2);
    // Asked for, the answer carries it, each DO call by its operation.
    const header = JSON.parse(put.headers.get("X-Tempra-Cost") ?? "null");
    expect(header.rows_written).toBe(c?.rowsWritten);
    expect(header.ops.map((o: { op: string }) => o.op)).toContain("write");
    // Not asked for, it does not.
    const tree = await s.req("/tree");
    expect(tree.headers.get("X-Tempra-Cost")).toBeNull();

    const mcp = (name: string, args: unknown) =>
      s.anon.request("/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer writer",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "X-Tempra-Cost": "1",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
    const edit = await mcp("edit", {
      path: "a.md",
      edits: [{ old: "searchable", new: "findable" }],
    });
    const cost = JSON.parse(edit.headers.get("X-Tempra-Cost") ?? "null");
    expect(cost.ops.map((o: { op: string }) => o.op)).toContain("edit");
    expect(cost.fts_rows_written).toBeGreaterThan(0);
    expect(s.usage.filter((e) => e.kind === "cost").at(-1)?.op).toBe("mcp:edit");
  });
});

/** Sets the instance's limits as its owner, from the Instance page. */
async function setLimits(s: S, body: unknown) {
  const r = await s.app.request("/api/v1/instance/limits", {
    method: "PUT",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(r.status).toBe(200);
}

interface AccountLimits {
  owner: boolean;
  usage: { libraries: number; tokens: number };
  limits: { libraries: number | null; tokens: number | null; storage_mb: number | null };
}

describe("the owner's limits (service/limits)", () => {
  test("the migration leaves every limit at its default", async () => {
    const s = setup();
    const cols = s.db
      .query("SELECT name, \"notnull\" AS nn, dflt_value AS d FROM pragma_table_info('instance')")
      .all() as { name: string; nn: number; d: unknown }[];
    for (const name of ["library_limit", "token_limit", "storage_limit_mb"]) {
      expect(cols.find((c) => c.name === name)).toEqual({ name, nn: 0, d: null });
    }
    expect((await s.accounts.instance()).limits).toEqual({
      libraries: null,
      tokens: null,
      storageMb: null,
    });
    // An instance whose row does not exist yet (unclaimed) has them too.
    const fresh = setup({ unclaimed: true });
    expect((await fresh.accounts.instance()).limits.libraries).toBeNull();
  });

  test("libraries per person, from the setting, for the owner and everyone else", async () => {
    const s = setup();
    await setLimits(s, { libraries: 2 });
    expect((await post(s, "/api/v1/libraries", { slug: "two" })).status).toBe(201);
    const third = await post(s, "/api/v1/libraries", { slug: "three" });
    expect(third.status).toBe(403);
    const err = (await third.json()) as { code: string; error: string };
    expect(err.code).toBe("library_limit");
    // It names the limit, and the owner is told they can change it.
    expect(err.error).toContain("this instance's limit of 2 libraries per person");
    expect(err.error).toContain("Instance page");
    // Anyone else is told to ask the owner, as an agent's create_library would be.
    const other = await s.stranger();
    const theirs = await other.app.request("/api/v1/libraries", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "more" }),
    });
    // They have one library already (the harness's), so one more is the second of two.
    expect(theirs.status).toBe(201);
    const again = await other.app.request("/api/v1/libraries", {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "more-2" }),
    });
    expect(again.status).toBe(403);
    expect(((await again.json()) as { error: string }).error).toContain(
      "ask the instance's owner to raise it",
    );
  });

  test("no library limit: past the default", async () => {
    const s = setup();
    await setLimits(s, { libraries: null });
    for (let n = 2; n <= LIMITS.libraries + 2; n++) {
      expect((await post(s, "/api/v1/libraries", { slug: `lib-${n}` })).status).toBe(201);
    }
    const mine = (await (await s.app.request("/api/v1/account/limits")).json()) as AccountLimits;
    expect(mine).toEqual({
      owner: true,
      usage: { libraries: LIMITS.libraries + 2, tokens: mine.usage.tokens },
      limits: { libraries: null, tokens: LIMITS.tokens, storage_mb: 100 },
    });
  });

  test("active tokens per person, from the setting, and with no limit", async () => {
    const s = setup();
    const mint = () =>
      post(s, "/api/v1/tokens", { library: "demo", actor: "claude-code/a", scope: "write" });
    const active = (await s.accounts.usage("user_1")).tokens;
    await setLimits(s, { tokens: active + 1 });
    expect((await mint()).status).toBe(201);
    const over = await mint();
    expect(over.status).toBe(403);
    expect(await over.text()).toContain(`limit of ${active + 1} active tokens per person`);
    await setLimits(s, { tokens: null });
    for (let n = 0; n < 3; n++) expect((await mint()).status).toBe(201);
    await setLimits(s, { tokens: "default" });
    const limits = (await (await s.app.request("/api/v1/account/limits")).json()) as AccountLimits;
    expect(limits.limits.tokens).toBe(LIMITS.tokens);
    expect(limits.usage.tokens).toBe(active + 4);
  });

  test("storage per library, from the setting, and with no limit", async () => {
    const s = setup();
    const put = (path: string, body: string | Uint8Array, type = "text/markdown") =>
      s.req(`/files/${path}`, { method: "PUT", headers: { "Content-Type": type }, body });
    expect((await put("a.md", md("first"))).status).toBe(200);
    // Smaller than the library already is: the next write that grows it is refused.
    await setLimits(s, { storage_mb: 1 });
    expect(
      (await put("big.bin", new Uint8Array(1_100_000), "application/octet-stream")).status,
    ).toBe(200);
    const over = await put("b.md", md("second"));
    expect(over.status).toBe(507);
    const err = (await over.json()) as { code: string; error: string };
    expect(err.code).toBe("storage_full");
    expect(err.error).toContain("storage limit of 1 MB");
    expect(err.error).toContain("instance's owner");
    await setLimits(s, { storage_mb: null });
    expect((await put("b.md", md("second"))).status).toBe(200);
    // Back to the default, the deployment's LIBRARY_STORAGE_MB.
    await setLimits(s, { storage_mb: "default" });
    Object.assign(s.env, { LIBRARY_STORAGE_MB: "1" });
    expect((await put("c.md", md("third"))).status).toBe(507);
  });

  test("the Library DO's storage limit: read at most once a minute, the default when unread", async () => {
    let now = 0;
    let stored: number | null = null;
    let reads = 0;
    let fail = false;
    const limit = new StorageLimit(
      async () => {
        reads++;
        if (fail) throw new Error("D1 down");
        return stored;
      },
      () => 100,
      60_000,
      () => now,
    );
    expect(await limit.bytes()).toBe(100 * 1048576);
    stored = 5;
    expect(await limit.bytes()).toBe(100 * 1048576);
    expect(reads).toBe(1);
    now = 60_000;
    expect(await limit.bytes()).toBe(5 * 1048576);
    stored = 0;
    now = 120_000;
    expect(await limit.bytes()).toBeUndefined();
    // A failed read keeps the last value rather than refusing writes.
    fail = true;
    now = 180_000;
    expect(await limit.bytes()).toBeUndefined();
    const cold = new StorageLimit(
      async () => {
        throw new Error("D1 down");
      },
      () => 100,
    );
    expect(await cold.bytes()).toBe(100 * 1048576);
  });
});

describe("grants approved before A1 (no owner handle in their props)", () => {
  test("rate limits and metering fall back to the library id", async () => {
    const s = setup();
    const keys: string[] = [];
    s.deps.rateLimit = async (kind, key) => {
      keys.push(`${kind}:${key}`);
      return true;
    };
    const { TOKENS } = await import("./harness");
    const writer = TOKENS.writer as TokenInfo;
    const old = { ...writer, library: { ...writer.library, owner: "" } };
    const { admit, tokenAdmission } = await import("../src/usage");
    await admit(s.deps, tokenAdmission(old), true);
    expect(keys).toContain("write:lib-1");
    expect(s.usage.at(-1)).toMatchObject({ kind: "write", account: "lib-1" });
  });
});
