#!/usr/bin/env bun
/**
 * A real instance, end to end, as a new owner meets it: pack, run the packed create-tempra with
 * the answers as flags (which runs `tempra setup` against a real Cloudflare account), then check
 * the deployed instance (the app, sign-in behind Access, the owner, a page written and read back
 * through the API, MCP), run setup again (it must change nothing and still work), and destroy it.
 * The instance is destroyed whatever fails. Smoke (smoke.ts) is the same without an account.
 *
 * It creates and deletes a Worker, a D1 database, an R2 bucket, Queues, a KV namespace and an
 * Access application, all named tempra-e2e-<random>, in the account of CLOUDFLARE_ACCOUNT_ID with
 * CLOUDFLARE_API_TOKEN. Nobody signs in, so it takes no Zero Trust seat.
 *
 *   bun scripts/e2e.ts [--keep]      --keep leaves the instance and its folder for a look
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { visit } from "./visit.ts";

// A token as the Worker makes and stores one (worker/src/auth.ts): only its SHA-256 is kept.
const newTokenSecret = () =>
  `tempra_${[...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
const hashToken = (secret: string) => new Bun.CryptoHasher("sha256").update(secret).digest("hex");

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !apiToken) {
  console.error(
    "e2e deploys a real instance: it needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN.",
  );
  process.exit(1);
}

const instanceDir = join(import.meta.dirname, "..");
const keep = process.argv.includes("--keep");
const worker = `tempra-e2e-${crypto.randomUUID().slice(0, 8)}`;
const email = "e2e@example.com";
const tmp = mkdtempSync(join(tmpdir(), "tempra-e2e-"));
const folder = join(tmp, worker);
// CI, so nothing is asked and nothing waits on a terminal.
const env = { ...process.env, CF_SEND_TELEMETRY: "false", CI: "true" };
const started = Date.now();
const secs = (from: number) => `${Math.round((Date.now() - from) / 1000)} s`;

const step = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
  const at = Date.now();
  try {
    const result = await run();
    console.log(`PASS ${what} (${secs(at)})`);
    return result;
  } catch (e) {
    console.log(`FAIL ${what} (${secs(at)})`);
    throw e;
  }
};
const expect = (ok: unknown, what: string) => {
  if (!ok) throw new Error(what);
};

/** The account's API, for what an owner would otherwise do signed in: D1 rows. */
const cloudflare = async (path: string, body?: unknown) => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = (await r.json()) as { success: boolean; errors: unknown; result: unknown };
  if (!j.success) throw new Error(`${path}: ${JSON.stringify(j.errors)}`);
  return j.result;
};

/** `bun run <command>` in the instance folder; its output, and whether it exited 0. */
const tempra = async (...args: string[]) => {
  const r = await $`bun run ${args} < /dev/null`.cwd(folder).env(env).nothrow().quiet();
  return { ok: r.exitCode === 0, out: r.stdout.toString() + r.stderr.toString() };
};

let made = false;
let gone = false;
let failed = false;
try {
  const dist = join(tmp, "dist");
  const tarball = await step("pack the packages", async () => {
    await $`bun scripts/pack.ts --out ${dist}`.cwd(instanceDir).env(env).quiet();
    const found = readdirSync(dist).find((f) => /^tempra-instance-.+\.tgz$/.test(f));
    if (!found) throw new Error("pack made no @tempra/instance tarball");
    return join(dist, found);
  });

  // The one command an owner runs, its three questions answered by flags.
  made = true;
  await step(`bun create tempra ${worker}: folder, setup and deploy`, async () => {
    const r =
      await $`bun ${join(dist, "create-tempra", "index.js")} ${worker} --from ${tarball} --worker ${worker} --domain "" --email ${email} < /dev/null`
        .cwd(tmp)
        .env(env)
        .nothrow()
        .quiet();
    const out = r.stdout.toString() + r.stderr.toString();
    expect(r.exitCode === 0, `create-tempra exited ${r.exitCode}:\n${out}`);
    expect(/Open https:\/\/\S+ and sign in/.test(out), `setup did not end with the URL:\n${out}`);
  });

  const url = await step("status reports the instance", async () => {
    const { ok, out } = await tempra("status");
    expect(ok, `status failed:\n${out}`);
    for (const want of [
      `Worker     ${worker}`,
      `${worker}-accounts`,
      `${worker}-blobs`,
      email,
      "Cloudflare Access",
    ]) {
      expect(out.includes(want), `status did not say ${JSON.stringify(want)}:\n${out}`);
    }
    const found = /^URL\s+(https:\/\/\S+)/m.exec(out)?.[1];
    if (!found) throw new Error(`status gave no URL:\n${out}`);
    return found;
  });

  await step("the instance answers", async () => {
    // A new workers.dev hostname can take a little while to resolve everywhere, and for a moment
    // some requests still get Cloudflare's own 404 after the first 200: three in a row counts.
    let last = "";
    let good = 0;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await visit(`${url}/healthz`);
        good = r.ok ? good + 1 : 0;
        if (good === 3) return;
        last = `status ${r.status}`;
      } catch (e) {
        good = 0;
        last = (e as Error).message;
      }
      await Bun.sleep(good ? 1000 : 3000);
    }
    throw new Error(`${url}/healthz never answered 200: ${last}`);
  });

  // Signed out, the root leads to sign-in: followed by hand, it ends on a page of the instance
  // or at Cloudflare Access, never at an error. A new workers.dev host can still answer
  // Cloudflare's own 404 after /healthz came good, so a 404 is tried again from the root, as
  // the steps around it retry; anything else fails at once.
  await step("the root leads a signed-out visitor to sign-in", async () => {
    const walk = async (): Promise<"done" | string> => {
      let at = url;
      for (let hop = 0; hop < 6; hop++) {
        const r = await visit(at, { redirect: "manual" });
        if (r.status >= 300 && r.status < 400) {
          const to = new URL(r.headers.get("location") ?? "", at);
          if (to.hostname.endsWith(".cloudflareaccess.com")) return "done";
          expect(to.origin === new URL(url).origin, `${at} redirects off the instance, to ${to}`);
          at = to.toString();
          continue;
        }
        const html = await r.text();
        if (r.status === 404) return `${at} gave 404 without a page`;
        expect(r.ok && html.includes("<html"), `${at} gave ${r.status} without a page`);
        return "done";
      }
      throw new Error(`${url} redirects without end`);
    };
    let last = "";
    for (let i = 0; i < 20; i++) {
      last = await walk();
      if (last === "done") return;
      await Bun.sleep(3000);
    }
    throw new Error(last);
  });

  await step("sign-in is behind Cloudflare Access", async () => {
    let last = "";
    for (let i = 0; i < 20; i++) {
      const r = await visit(`${url}/sign-in/access`, { redirect: "manual" });
      const to = r.headers.get("location") ?? "";
      if (r.status === 302 && new URL(to).hostname.endsWith(".cloudflareaccess.com")) return;
      last = `${r.status} ${to}`;
      await Bun.sleep(3000);
    }
    throw new Error(`/sign-in/access did not redirect to Access: ${last}`);
  });

  await step("MCP refuses a call without a token", async () => {
    const r = await visit(`${url}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(r.status === 401, `POST /mcp without a token gave ${r.status}`);
  });

  // What the owner would do signed in (make a library and a token), written as rows: signing in
  // needs a PIN from a mailbox. The requests after it go through the deployed Worker.
  const dbs = (await cloudflare(`/d1/database?name=${worker}-accounts`)) as {
    name: string;
    uuid: string;
  }[];
  const db = dbs.find((d) => d.name === `${worker}-accounts`)?.uuid;
  const sql = async (query: string, params: unknown[] = []) => {
    const result = (await cloudflare(`/d1/database/${db}/query`, { sql: query, params })) as {
      results: Record<string, unknown>[];
    }[];
    return result[0]?.results ?? [];
  };
  const owner = await step("setup made the owner", async () => {
    expect(db, `no D1 database ${worker}-accounts`);
    const [row] = await sql("SELECT id, handle FROM users WHERE email = ?1", [email]);
    if (!row) throw new Error(`no account for ${email} in ${worker}-accounts`);
    return row as { id: string; handle: string };
  });

  const secret = newTokenSecret();
  const slug = "e2e";
  await step("a page is written and read back through the API", async () => {
    const lib = `lib_${crypto.randomUUID()}`;
    await sql(
      "INSERT INTO libraries (id, slug, owner, visibility, created, do_id, title) VALUES (?1, ?2, ?3, 'private', ?4, ?1, 'End to end')",
      [lib, slug, owner.id, new Date().toISOString()],
    );
    await sql(
      "INSERT INTO tokens (id, hash, library, actor, scope, created_by) VALUES (?1, ?2, ?3, 'agent:e2e', 'write', ?4)",
      [`tok_${crypto.randomUUID()}`, hashToken(secret), lib, owner.id],
    );
    const base = `${url}/api/v1/libraries/${owner.handle}/${slug}`;
    const auth = { Authorization: `Bearer ${secret}` };
    const page =
      "---\ntitle: Hello\ndescription: Written by the end-to-end test.\n---\n\nIt works.\n";
    const put = await visit(`${base}/files/hello.md`, {
      method: "PUT",
      headers: { ...auth, "Content-Type": "text/markdown" },
      body: page,
    });
    expect(put.ok, `PUT hello.md gave ${put.status}: ${(await put.text()).slice(0, 400)}`);
    const got = await visit(`${base}/files/hello.md`, { headers: auth });
    const text = await got.text();
    expect(
      got.ok && text.includes("It works."),
      `GET hello.md gave ${got.status}: ${text.slice(0, 400)}`,
    );
    const stranger = await visit(`${base}/files/hello.md`);
    expect(
      stranger.status === 401 || stranger.status === 404,
      `without a token the page gave ${stranger.status}`,
    );
  });

  await step("MCP lists its tools for the token", async () => {
    const r = await visit(`${url}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const text = await r.text();
    expect(r.ok && text.includes('"start"'), `tools/list gave ${r.status}: ${text.slice(0, 400)}`);
  });

  await step("setup again changes nothing and still ends at the URL", async () => {
    const { ok, out } = await tempra("setup", "--email", email);
    expect(ok, `the second setup failed:\n${out}`);
    expect(out.includes(`Open ${url}`), `the second setup did not end at ${url}:\n${out}`);
    const r = await visit(`${url}/healthz`);
    expect(r.ok, `after the second setup /healthz gave ${r.status}`);
  });

  if (!keep) {
    await step("destroy deletes all of it", async () => {
      const { ok, out } = await tempra("destroy", "--yes", worker);
      expect(ok, `destroy failed:\n${out}`);
      gone = true;
      const after = await tempra("destroy", "--dry-run");
      expect(
        after.out.includes(`Nothing of ${worker} is left`),
        `something is left:\n${after.out}`,
      );
    });
  }
  console.log(`\nAn instance was created, used and destroyed in ${secs(started)}.`);
} catch (e) {
  failed = true;
  console.error(`\n${(e as Error).message}`);
} finally {
  if (keep) {
    console.log(`Kept ${worker} and ${folder}: \`bun run destroy\` there deletes the instance.`);
  } else {
    if (made && !gone) {
      // Twice: destroy finds what a first run left.
      for (let i = 0; i < 2 && !gone; i++) {
        const { ok, out } = await tempra("destroy", "--yes", worker).catch((e) => ({
          ok: false,
          out: String(e),
        }));
        gone = ok;
        if (!ok && i === 1) {
          console.error(`${worker} was NOT fully deleted; delete what is left by hand:\n${out}`);
        }
      }
    }
    rmSync(tmp, { recursive: true, force: true });
  }
}
process.exit(failed ? 1 : 0);
