/**
 * `tempra mail`: mail as an optional part an owner turns on with one command (tempra-dev
 * `service/instances.md`, Required and optional parts). An instance without it sends nothing:
 * invitations are links the owner passes on, and notifications stay in the bell.
 *
 * `mail setup` onboards the sending domain for Cloudflare Email Sending through cf (the
 * dashboard's "Onboard Domain": `email-sending subdomains create`, which adds the records on the
 * `cf-bounce` name and `_dmarc` when there is none), makes sure those DNS records are in place
 * (`dns status`, then `dns fix`), creates the mail Queue, saves `mail.from` in
 * tempra.config.json and deploys, so the Worker binds EMAIL, MAIL_QUEUE and the 5-minute cron.
 * It checks first and says plainly what it cannot do. Safe to run again.
 */
import { configPath as settingsPath } from "../../worker/config.ts";
import { permissionError } from "../../worker/scripts/access-app.ts";
import { cfReason, ensureQueuesNamed } from "../../worker/scripts/cf-run.ts";
import { emailOk, normalizeEmail } from "../../worker/src/claim-owner.ts";
import {
  CliError,
  type Ctx,
  deploy,
  deployment,
  findZone,
  inCi,
  takeFlags,
  USAGE,
} from "./commands.ts";
import { readSettings, writeSettings } from "./settings.ts";

/** Where an owner onboards a sending domain by hand. */
export const EMAIL_SENDING_PAGE = "https://dash.cloudflare.com/?to=/:account/email-service/sending";

/** A sending domain as `email-sending subdomains list` answers. */
interface Sending {
  id?: string;
  tag?: string;
  name: string;
  enabled?: boolean;
}

/** `email-sending subdomains dns status`: the records it wants, and whether they are in place. */
interface DnsStatus {
  status?: string;
  errors?: unknown[];
  records?: { name: string; type: string; content: string }[];
}

/** The address mail comes from when none is given: `noreply@mail.<the instance's domain>`. */
export const defaultFrom = (host: string) => `noreply@mail.${host}`;

export async function mail(ctx: Ctx, args: string[]): Promise<number> {
  const { flags, rest } = takeFlags(args, ["from", "signin"]);
  const [sub] = rest;
  if (sub === "off") return await mailOff(ctx);
  if (sub !== "setup") throw new CliError(`Unknown: mail ${sub ?? ""}\n\n${USAGE}`);
  return await mailSetup(ctx, flags, rest.includes("--dry-run"));
}

async function mailSetup(
  ctx: Ctx,
  flags: Record<string, string>,
  dryRun: boolean,
): Promise<number> {
  const d = deployment(ctx);
  const signin = flags.signin?.trim();
  if (signin !== undefined && signin !== "email" && signin !== "access") {
    throw new CliError(`--signin is "email" or "access", not ${JSON.stringify(signin)}.`);
  }
  if (!d.host) {
    throw new CliError(
      `${d.name} is on workers.dev, so it cannot send mail: Cloudflare sends only from a domain on a zone in your account, and the links in mail need the instance's own address, which workers.dev does not give the Worker. Move it to a domain first (\`bun run setup --domain docs.example.com\`), then run \`bun run mail setup\`.\nWithout mail, invite people from Instance in the app and send them the instance's address yourself: they sign in there with the email you invited.`,
    );
  }
  const from = normalizeEmail(flags.from || d.mailFrom || defaultFrom(d.host));
  if (!emailOk(from) || !/@[a-z0-9.-]+\.[a-z]{2,}$/.test(from)) {
    throw new CliError(`Not an address to send from: ${from}`);
  }
  const domain = from.slice(from.indexOf("@") + 1);

  // Check first: the zone, and what Email Sending already has.
  ctx.log(`Checking mail from ${from}`);
  const zone = await findZone(ctx, domain);
  if (!zone) {
    throw new CliError(
      `Nothing was changed. ${domain} is not on a zone in this Cloudflare account, and Cloudflare sends only from those. Send from an address on one of your zones: \`bun run mail setup --from noreply@mail.<your zone>\`.`,
    );
  }
  if (zone.status && zone.status !== "active") {
    throw new CliError(
      `Nothing was changed. The zone ${zone.name} is ${zone.status}: finish moving its nameservers to Cloudflare, then run \`bun run mail setup\` again.`,
    );
  }
  let sending: Sending | undefined;
  try {
    sending = sendingDomains(
      await ctx.cf(["email-sending", "subdomains", "list", "-z", zone.id]),
    ).find((s) => s.name === domain);
  } catch (e) {
    if (permissionError(e)) throw new CliError(refused(e));
    // Listed again once it is made.
  }
  const ready =
    sending?.enabled !== false && sending ? await dnsReady(ctx, zone.id, sending) : false;

  const plan = [
    ...(sending && sending.enabled !== false
      ? ready
        ? []
        : [`add the missing Email Sending DNS records for ${domain}`]
      : [
          `onboard ${domain} for Cloudflare Email Sending (adds MX and SPF on cf-bounce.${domain}, DKIM on cf-bounce._domainkey.${domain}, and DMARC on _dmarc.${domain} when it has none)`,
        ]),
    `create the Queue ${d.mailQueue}`,
    `save "mail": { "from": "${from}" }${signin && signin !== d.signin ? ` and "signin": "${signin}"` : ""} in tempra.config.json`,
    `deploy ${d.name}, which then mails invitations, notifications${(signin ?? d.signin) === "email" ? " and sign-in links" : ""}`,
  ];
  ctx.log(`\n${dryRun ? "Would" : "About to"}:\n${plan.map((p) => `  - ${p}`).join("\n")}\n`);
  if (dryRun) return 0;

  // The sending domain.
  if (!sending || sending.enabled === false) {
    try {
      const made = sendingDomains(
        `[${await ctx.cf(["email-sending", "subdomains", "create", "--name", domain, "-z", zone.id])}]`,
      )[0];
      sending = made?.id || made?.tag ? made : undefined;
    } catch (e) {
      if (permissionError(e)) throw new CliError(refused(e));
      throw new CliError(
        `Cloudflare did not onboard ${domain} for Email Sending (${cfReason(e)}). Onboard it in the dashboard: ${EMAIL_SENDING_PAGE}, Onboard Domain, choose ${domain}. Then run \`bun run mail setup\` again.`,
      );
    }
    sending ??= sendingDomains(
      await ctx.cf(["email-sending", "subdomains", "list", "-z", zone.id]),
    ).find((s) => s.name === domain);
    if (!sending) throw new CliError(`Onboarded ${domain}, but cannot find it to check its DNS.`);
    ctx.log(`Onboarded ${domain} for Email Sending.`);
  }

  // Its DNS records: put in place, then checked.
  if (!(await dnsReady(ctx, zone.id, sending))) {
    try {
      await ctx.cf([
        "email-sending",
        "subdomains",
        "dns",
        "fix",
        sendingId(sending),
        "-z",
        zone.id,
      ]);
    } catch (e) {
      throw new CliError(
        `Cloudflare could not add ${domain}'s mail records (${cfReason(e)}). It refuses when the name already has another MX, SPF, DKIM or DMARC record: remove those in the zone's DNS (https://dash.cloudflare.com/?to=/:account/${zone.name}/dns/records), or send from another name with \`--from noreply@<another name>\`, then run \`bun run mail setup\` again.`,
      );
    }
    if (!(await dnsReady(ctx, zone.id, sending))) {
      ctx.log(
        `${domain}'s records are added; Cloudflare may take a few minutes to see them. Mail sent before then is retried.`,
      );
    }
  }

  await ensureQueuesNamed([d.mailQueue], ctx.cf);

  const path = settingsPath(ctx.dir, ctx.env);
  const file = readSettings(path);
  if (!file) {
    throw new CliError(
      `No ${path} to save mail in. Set TEMPRA_MAIL_FROM=${from} where you deploy, then deploy.`,
    );
  }
  writeSettings(path, { ...file, mail: { from }, ...(signin && { signin }) });
  ctx.log(`Saved mail in ${path}.`);
  if (ctx.env.TEMPRA_MAIL_FROM !== undefined && ctx.env.TEMPRA_MAIL_FROM !== from) {
    ctx.log("TEMPRA_MAIL_FROM is set here and overrides the file: unset it, or set it to this.");
  }

  const code = await deploy(ctx, []);
  if (code !== 0) return code;
  const nowSignin = signin ?? d.signin;
  ctx.log(
    `\nMail is on: ${d.name} sends from ${from}. On Workers Free, Cloudflare delivers only to addresses verified in your account; Workers Paid delivers to anyone.${
      nowSignin === "email"
        ? "\nPeople sign in with a link mailed to them (Cloudflare Access is no longer used for sign-in)."
        : "\nSign-in stays Cloudflare Access. `bun run mail setup --signin email` would sign people in with mailed links instead, which takes none of Zero Trust's seats."
    }`,
  );
  if (!inCi(ctx.env)) ctx.log("Commit tempra.config.json, so deploys from CI keep mail on.");
  return 0;
}

/** `mail off`: the file's `mail` removed, then a deploy, which unbinds EMAIL and its cron. */
async function mailOff(ctx: Ctx): Promise<number> {
  const d = deployment(ctx);
  if (d.signin === "email") {
    throw new CliError(
      `${d.name} signs people in with mailed links, so without mail nobody could sign in. Switch sign-in back first: \`bun run access setup\`, then set "signin": "access" in tempra.config.json.`,
    );
  }
  const path = settingsPath(ctx.dir, ctx.env);
  const file = readSettings(path);
  if (!file?.mail) {
    ctx.log(`${d.name} sends no mail; nothing to turn off.`);
    return 0;
  }
  const { mail: _off, ...rest } = file;
  writeSettings(path, rest);
  ctx.log(
    `Removed mail from ${path}. The sending domain, its DNS records and the Queue ${d.mailQueue} stay; \`bun run destroy\` deletes the Queue with the rest.`,
  );
  return await deploy(ctx, []);
}

function sendingDomains(out: string): Sending[] {
  const parsed = JSON.parse(out) as unknown;
  const list = Array.isArray(parsed)
    ? parsed
    : ((parsed as { result?: unknown[] } | null)?.result ?? []);
  return (list as Sending[]).filter((s) => s && typeof s.name === "string");
}

const sendingId = (s: Sending) => s.id ?? s.tag ?? "";

/** Whether the sending domain's records are all in place, by `dns status`. */
async function dnsReady(ctx: Ctx, zoneId: string, s: Sending): Promise<boolean> {
  try {
    const st = JSON.parse(
      await ctx.cf(["email-sending", "subdomains", "dns", "status", sendingId(s), "-z", zoneId]),
    ) as DnsStatus;
    return st.status === "ready" && (st.errors ?? []).length === 0;
  } catch {
    return false;
  }
}

function refused(e: unknown): string {
  return `Cloudflare refused Email Sending (${cfReason(e)}). Sign in again with \`bunx cf auth login --force\`, or give CLOUDFLARE_API_TOKEN edit access to Email Sending on the zone.`;
}
