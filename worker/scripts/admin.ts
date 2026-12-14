/**
 * `bun run admin`: the instance owner's actions on the account database from a terminal (v2 spec:
 * Tenancy, Admin; TEMPRA-244), until the app's owner settings (TEMPRA-323). Local D1 by default
 * (the state `cf dev` uses); --remote for the deployed one.
 *
 *   bun run admin transfer --library <owner>/<slug> --to <email> [--remote]
 *       Gives a library to another account (which must have signed in once). Its ledger and
 *       exports stay as they are; tokens act for whoever minted them, so the old owner's stop
 *       working unless they are made a member (share). The new owner stops being a member.
 *   bun run admin share --library <owner>/<slug> --to <email> --role read|write [--remote]
 *   bun run admin unshare --library <owner>/<slug> --to <email> [--remote]
 *       Makes an account a member of a library, changes its role, or ends the membership
 *       (tempra-dev: v2/sharing), without an invitation.
 *   bun run admin suspend --email <email> [--undo] [--remote]
 *       Refuses the account's sessions and tokens without deleting anything.
 *   bun run admin users [--remote]
 *       Lists accounts with their handles and libraries.
 *   bun run admin owner [--remote]                       Who claimed the instance, and when.
 *   bun run admin allow --email <email> [--undo] [--remote]
 *       Lets an invited person create libraries of their own (the owner always may), or stops it.
 *   bun run admin agent [--usd <dollars>] [--reset] [--remote]
 *       Shows or sets @tempra's daily cap for the whole instance (default 5); @tempra answers only
 *       where ANTHROPIC_API_KEY is set.
 *   bun run admin invite --email <email> [--remote]      Lets an email sign in (nothing is mailed).
 *   bun run admin uninvite --email <email> [--remote]    Withdraws it (an account it made stays).
 *   bun run admin invites [--remote]                     The invite list, newest first.
 *   bun run admin rename --email <email> --handle <handle> [--remote]
 *       Gives an account a new handle, reserved ones included (v2 spec: Handles): an official
 *       account, or reclaiming one that impersonates. The old handle is held for the account.
 */
import { parseArgs } from "node:util";
import { DEFAULT_AGENT_DAILY_USD } from "../src/accounts";
import { checkHandle, HANDLE_HOLD_DAYS } from "../src/handles";
import { type CfOptions, d1Sql } from "./cf";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    library: { type: "string" },
    to: { type: "string" },
    email: { type: "string" },
    handle: { type: "string" },
    undo: { type: "boolean" },
    usd: { type: "string" },
    reset: { type: "boolean" },
    role: { type: "string" },
    remote: { type: "boolean" },
  },
});
const where: CfOptions = values.remote ? {} : { local: true };
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

async function one(sql: string): Promise<unknown[] | undefined> {
  return (await d1Sql(sql, where))[0];
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

switch (positionals[0]) {
  case "transfer": {
    const [owner, slug] = (values.library ?? "").split("/");
    if (!owner || !slug || !values.to)
      fail("Usage: transfer --library <owner>/<slug> --to <email>");
    const lib = await one(
      `SELECT l.id FROM libraries l JOIN users u ON u.id = l.owner WHERE u.handle = ${q(owner)} AND l.slug = ${q(slug)}`,
    );
    if (!lib) fail(`No library ${owner}/${slug}.`);
    const to = await one(
      `SELECT id, handle FROM users WHERE email = ${q(values.to.toLowerCase())}`,
    );
    if (!to) fail(`No account for ${values.to}; they sign in once first.`);
    const clash = await one(
      `SELECT 1 FROM libraries WHERE owner = ${q(String(to[0]))} AND slug = ${q(slug)}`,
    );
    if (clash) fail(`${to[1]} already has a library named ${slug}.`);
    // The new owner is no longer a member of their own library.
    await d1Sql(
      `UPDATE libraries SET owner = ${q(String(to[0]))} WHERE id = ${q(String(lib[0]))};
       DELETE FROM library_members WHERE library = ${q(String(lib[0]))} AND user = ${q(String(to[0]))};`,
      where,
    );
    console.log(`${owner}/${slug} is now ${to[1]}/${slug}.`);
    break;
  }
  case "share":
  case "unshare": {
    const share = positionals[0] === "share";
    const [owner, slug] = (values.library ?? "").split("/");
    if (!owner || !slug || !values.to || (share && !["read", "write"].includes(values.role ?? "")))
      fail(
        share
          ? "Usage: share --library <owner>/<slug> --to <email> --role read|write"
          : "Usage: unshare --library <owner>/<slug> --to <email>",
      );
    const lib = await one(
      `SELECT l.id, l.owner FROM libraries l JOIN users u ON u.id = l.owner WHERE u.handle = ${q(owner)} AND l.slug = ${q(slug)}`,
    );
    if (!lib) fail(`No library ${owner}/${slug}.`);
    const to = await one(
      `SELECT id, handle FROM users WHERE email = ${q(values.to.toLowerCase())}`,
    );
    if (!to) fail(`No account for ${values.to}; they sign in once first.`);
    if (to[0] === lib[1]) fail(`${to[1]} owns ${owner}/${slug}.`);
    if (share) {
      await d1Sql(
        `INSERT INTO library_members (library, user, role, granted_by, created)
         VALUES (${q(String(lib[0]))}, ${q(String(to[0]))}, ${q(String(values.role))}, ${q(String(lib[1]))}, ${q(new Date().toISOString())})
         ON CONFLICT (library, user) DO UPDATE SET role = excluded.role`,
        where,
      );
      console.log(`${to[1]} has ${values.role} access to ${owner}/${slug}.`);
    } else {
      await d1Sql(
        `DELETE FROM library_members WHERE library = ${q(String(lib[0]))} AND user = ${q(String(to[0]))}`,
        where,
      );
      console.log(`${to[1]} no longer has ${owner}/${slug}.`);
    }
    break;
  }
  case "suspend": {
    if (!values.email) fail("Usage: suspend --email <email> [--undo]");
    const value = values.undo ? "NULL" : q(new Date().toISOString());
    const user = await one(`SELECT id FROM users WHERE email = ${q(values.email.toLowerCase())}`);
    if (!user) fail(`No account for ${values.email}.`);
    await d1Sql(`UPDATE users SET suspended = ${value} WHERE id = ${q(String(user[0]))}`, where);
    if (!values.undo) await d1Sql(`DELETE FROM sessions WHERE user = ${q(String(user[0]))}`, where);
    console.log(`${values.email} ${values.undo ? "restored" : "suspended"}.`);
    break;
  }
  case "owner": {
    const row = await one(
      "SELECT u.handle, u.email, i.claimed FROM instance i JOIN users u ON u.id = i.owner WHERE i.id = 1",
    );
    console.log(row ? `${row[0]}  ${row[1]}  claimed ${row[2]}` : "Not claimed yet: open /claim.");
    break;
  }
  case "allow": {
    if (!values.email) fail("Usage: allow --email <email> [--undo]");
    const user = await one(`SELECT id FROM users WHERE email = ${q(values.email.toLowerCase())}`);
    if (!user) fail(`No account for ${values.email}; invite them first.`);
    await d1Sql(
      `UPDATE users SET may_create_libraries = ${values.undo ? 0 : 1} WHERE id = ${q(String(user[0]))}`,
      where,
    );
    console.log(
      `${values.email} ${values.undo ? "may no longer create" : "may create"} libraries.`,
    );
    break;
  }
  case "agent": {
    if (values.reset) {
      await d1Sql(
        `INSERT INTO instance (id, agent_daily_usd) VALUES (1, NULL)
         ON CONFLICT (id) DO UPDATE SET agent_daily_usd = NULL`,
        where,
      );
    } else if (values.usd !== undefined) {
      if (!/^\d+$/.test(values.usd)) fail("Usage: agent [--usd <whole dollars>] [--reset]");
      const usd = Number(values.usd);
      await d1Sql(
        `INSERT INTO instance (id, agent_daily_usd) VALUES (1, ${usd})
         ON CONFLICT (id) DO UPDATE SET agent_daily_usd = ${usd}`,
        where,
      );
    }
    const row = await one("SELECT agent_daily_usd FROM instance WHERE id = 1");
    const usd = row?.[0] ?? null;
    console.log(
      `@tempra's daily cap: $${usd ?? DEFAULT_AGENT_DAILY_USD}${usd === null ? " (the default)" : ""}. It answers only where ANTHROPIC_API_KEY is set.`,
    );
    break;
  }
  case "invite":
  case "uninvite": {
    if (!values.email) fail(`Usage: ${positionals[0]} --email <email>`);
    const email = values.email.trim().toLowerCase();
    if (positionals[0] === "invite") {
      await d1Sql(
        `INSERT OR IGNORE INTO invites (email, created) VALUES (${q(email)}, ${q(new Date().toISOString())})`,
        where,
      );
      console.log(`${email} may sign in; nothing was emailed, so tell them the address.`);
    } else {
      await d1Sql(`DELETE FROM invites WHERE email = ${q(email)}`, where);
      console.log(`${email} is no longer invited (an account they made stays).`);
    }
    break;
  }
  case "invites": {
    for (const [email, created] of await d1Sql(
      "SELECT email, created FROM invites ORDER BY created DESC",
      where,
    )) {
      console.log(`${created}  ${email}`);
    }
    break;
  }
  case "rename": {
    if (!values.email || !values.handle) fail("Usage: rename --email <email> --handle <handle>");
    const handle = checkHandle(values.handle, { reserved: "allow" });
    const user = await one(
      `SELECT id, handle FROM users WHERE email = ${q(values.email.toLowerCase())}`,
    );
    if (!user) fail(`No account for ${values.email}.`);
    const [id, old] = [String(user[0]), String(user[1])];
    if (old === handle) fail(`${values.email} already has the handle ${handle}.`);
    const cutoff = new Date(Date.now() - HANDLE_HOLD_DAYS * 86_400_000).toISOString();
    const other = await one(
      `SELECT 'live' FROM users WHERE handle = ${q(handle)} AND id != ${q(id)}
       UNION ALL SELECT 'held' FROM handle_holds
       WHERE handle = ${q(handle)} AND user != ${q(id)} AND released > ${q(cutoff)}`,
    );
    // An impersonating account is renamed first, then its handle given here: the hold is cleared.
    if (other?.[0] === "live") fail(`Another account has ${handle}; rename it first.`);
    await d1Sql(
      `UPDATE users SET handle = ${q(handle)}, actor = ${q(`human:${handle}`)} WHERE id = ${q(id)};
       INSERT OR REPLACE INTO handle_holds (handle, user, released)
         VALUES (${q(old)}, ${q(id)}, ${q(new Date().toISOString())});
       DELETE FROM handle_holds WHERE handle = ${q(handle)};`,
      where,
    );
    console.log(
      `${old} is now ${handle}${other ? " (its hold on another account was cleared)" : ""}.`,
    );
    break;
  }
  case "users": {
    const rows = await d1Sql(
      `SELECT u.handle, u.email, u.suspended, u.may_create_libraries,
              EXISTS (SELECT 1 FROM instance i WHERE i.id = 1 AND i.owner = u.id),
              group_concat(l.slug, ', ')
       FROM users u LEFT JOIN libraries l ON l.owner = u.id GROUP BY u.id ORDER BY u.handle`,
      where,
    );
    for (const [handle, email, suspended, may, owner, libs] of rows) {
      const notes = [
        owner ? "owner" : may ? "creates libraries" : "",
        suspended ? "suspended" : "",
      ].filter(Boolean);
      console.log(
        `${handle}  ${email}${notes.length ? `  (${notes.join(", ")})` : ""}  ${libs ?? ""}`,
      );
    }
    break;
  }
  default:
    fail(
      "Commands: transfer, share, unshare, suspend, users, owner, allow, agent, invite, uninvite, invites, rename (see scripts/admin.ts).",
    );
}
