/**
 * `bun run seed`: creates a local user (dev@localhost, handle dev), library and write token in the
 * local D1 and prints the token. Sign in to the UI as dev@localhost (DEV_SIGNIN=1 shows the link). Stands in for token management until the UI arrives (spec: Deployment, Local development).
 * The seeded account claims the instance when nobody has (TEMPRA-244), so it is the owner; with
 * --no-claim it does not, and the instance waits at /claim for its setup code (the gate does this).
 * With --remote it writes to the deployed D1 instead.
 *
 *   bun run seed [--slug dev] [--actor claude-code/local] [--scope write] [--prefix notes]
 *                [--email dev@localhost] [--persist-to .wrangler/state] [--remote] [--json]
 *                [--no-claim]
 *   bun run seed --drop-actors github-actions/preview,github-actions/smoke [--remote]
 *                                         deletes the seeded account's tokens with those actors
 *
 * Local runs use the state `cf dev` uses (worker/.wrangler/state) unless --persist-to says otherwise.
 */
import { parseArgs } from "node:util";
import { hashToken, newTokenSecret } from "../src/auth";
import { applyMigrations, type CfOptions, d1Sql } from "./cf";

export interface SeedOptions {
  slug?: string;
  actor?: string;
  human?: string;
  /** The seeded account's email (default dev@localhost); previews use the operator's. */
  email?: string;
  scope?: "read" | "write";
  prefix?: string | null;
  persistTo?: string;
  /** Write to the deployed D1 instead of the local one. */
  remote?: boolean;
  /** Make the seeded account the instance's owner if it has none (default true). */
  claim?: boolean;
}

export interface Seeded {
  token: string;
  /** The owner's handle: the library's path is {owner}/{slug}. */
  owner: string;
  slug: string;
  library_id: string;
  actor: string;
  scope: string;
}

function where(opts: SeedOptions): CfOptions {
  return opts.remote ? {} : { local: true, persistTo: opts.persistTo };
}

const q = (s: string | null | undefined) => (s == null ? "NULL" : `'${s.replace(/'/g, "''")}'`);

export async function seed(opts: SeedOptions = {}): Promise<Seeded> {
  const slug = opts.slug ?? "dev";
  const actor = opts.actor ?? "claude-code/local";
  const human = opts.human ?? "human:dev";
  const handle = human.slice("human:".length);
  const scope = opts.scope ?? "write";
  const email = opts.email ?? "dev@localhost";
  const now = new Date().toISOString();
  await applyMigrations(where(opts));

  const secret = newTokenSecret();
  const libraryId = `lib_${crypto.randomUUID()}`;
  const sql = [
    `INSERT OR IGNORE INTO users (id, email, actor, handle, created) VALUES ('user_dev', ${q(email)}, ${q(human)}, ${q(handle)}, ${q(now)});`,
    `INSERT OR IGNORE INTO libraries (id, slug, owner, visibility, created, do_id) VALUES (${q(libraryId)}, ${q(slug)}, 'user_dev', 'private', ${q(now)}, ${q(libraryId)});`,
    `INSERT OR IGNORE INTO tokens (id, hash, library, actor, scope, prefix, created_by) VALUES (${q(`tok_${crypto.randomUUID()}`)}, ${q(hashToken(secret))}, (SELECT id FROM libraries WHERE owner = 'user_dev' AND slug = ${q(slug)}), ${q(actor)}, ${q(scope)}, ${q(opts.prefix ?? null)}, 'user_dev');`,
    // The instance's owner, unless someone already is (TEMPRA-244).
    ...(opts.claim === false
      ? []
      : [
          `INSERT INTO instance (id, owner, claimed) VALUES (1, 'user_dev', ${q(now)}) ON CONFLICT (id) DO UPDATE SET owner = 'user_dev', claimed = ${q(now)} WHERE instance.owner IS NULL;`,
        ]),
  ].join(" ");
  await d1Sql(sql, where(opts));
  const rows = await d1Sql(
    `SELECT l.id, u.handle FROM libraries l JOIN users u ON u.id = l.owner
     WHERE l.owner = 'user_dev' AND l.slug = ${q(slug)}`,
    where(opts),
  );
  const id = (rows[0]?.[0] as string | undefined) ?? libraryId;
  const owner = (rows[0]?.[1] as string | undefined) ?? handle;
  return { token: secret, owner, slug, library_id: id, actor, scope };
}

/**
 * Deletes the seeded account's tokens with these actors: a preview's setup tokens, once seeding
 * and the smoke flow are done, so its Agents page lists only what a person made.
 */
export async function dropTokens(actors: string[], opts: SeedOptions = {}): Promise<void> {
  if (actors.length === 0) return;
  await d1Sql(
    `DELETE FROM tokens WHERE created_by = 'user_dev' AND actor IN (${actors.map(q).join(", ")});`,
    where(opts),
  );
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      slug: { type: "string" },
      actor: { type: "string" },
      scope: { type: "string" },
      prefix: { type: "string" },
      "persist-to": { type: "string" },
      remote: { type: "boolean" },
      email: { type: "string" },
      json: { type: "boolean" },
      "drop-actors": { type: "string" },
      "no-claim": { type: "boolean" },
    },
  });
  if (values["drop-actors"] !== undefined) {
    const actors = values["drop-actors"].split(",").filter(Boolean);
    await dropTokens(actors, { remote: values.remote, persistTo: values["persist-to"] });
    console.log(`Deleted the tokens of ${actors.join(", ")}.`);
    process.exit(0);
  }
  const s = await seed({
    slug: values.slug,
    actor: values.actor,
    scope: values.scope === "read" ? "read" : "write",
    prefix: values.prefix ?? null,
    persistTo: values["persist-to"],
    remote: values.remote,
    email: values.email,
    claim: !values["no-claim"],
  });
  if (values.json) console.log(JSON.stringify(s));
  else {
    console.log(`Library: ${s.owner}/${s.slug} (${s.library_id})`);
    console.log(`Actor:   ${s.actor} (${s.scope})`);
    console.log(`Token:   ${s.token}`);
    if (!values.remote) {
      console.log("\nTry it with `bun run dev` running:");
      console.log(
        `  curl -H 'Authorization: Bearer ${s.token}' http://localhost:8787/api/v1/libraries/${s.owner}/${s.slug}/tree`,
      );
    }
  }
}
