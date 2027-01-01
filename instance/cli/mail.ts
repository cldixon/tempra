/**
 * The mail an instance sends, which is how people sign in (tempra-dev `service/accounts.md`):
 * Cloudflare Email Sending, onboarded through cf for a domain on one of the account's zones (the
 * dashboard's "Onboard Domain": `email-sending subdomains create`, which adds the records on the
 * `cf-bounce` name and `_dmarc` when there is none), with those DNS records in place (`dns status`,
 * then `dns fix`) and the address saved as `mail.from` in tempra.config.json, so the Worker binds
 * EMAIL, MAIL_QUEUE and the 5-minute cron. `tempra setup` does it with the rest; `tempra mail setup`
 * does it alone, to correct it or to change the address. Safe to run again.
 */
import { type Deployment, configPath as settingsPath } from "../../worker/config.ts";
import { permissionError } from "../../worker/scripts/cf-api.ts";
import { cfReason } from "../../worker/scripts/cf-run.ts";
import { emailOk, normalizeEmail } from "../../worker/src/claim-owner.ts";
import { CliError, type Ctx, deploy, deployment, findZone, takeFlags, USAGE } from "./commands.ts";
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

/** What the sending domain has and what it needs (`planMail`), for `applyMail` to do. */
export interface MailPlan {
  from: string;
  domain: string;
  zone: { id: string; name: string };
  /** The domain as Email Sending has it; undefined when it is not onboarded, or is disabled. */
  sending: Sending | undefined;
  /** What `applyMail` will change in Cloudflare, for the owner to read first. */
  todo: string[];
}

/**
 * The address mail comes from: `given` (`--from`), else the settings', else `defaultFrom` the
 * instance's domain; undefined for an instance with no domain.
 */
export function senderFor(d: Deployment, given?: string): string | undefined {
  const raw = given || d.mailFrom || (d.host ? defaultFrom(d.host) : "");
  if (!raw) return undefined;
  const from = normalizeEmail(raw);
  if (!emailOk(from) || !/@[a-z0-9.-]+\.[a-z]{2,}$/.test(from)) {
    throw new CliError(`Not an address to send from: ${from}`);
  }
  return from;
}

/** Reads what sending from this address needs; a string is the gap that stops it, with its fix. */
export async function planMail(ctx: Ctx, from: string): Promise<MailPlan | string> {
  const domain = from.slice(from.indexOf("@") + 1);
  const zone = await findZone(ctx, domain);
  if (!zone) {
    return `Mail cannot come from ${from}: ${domain} is not on a zone in this Cloudflare account, and Cloudflare sends only from those. Send from an address on one of your zones with \`--from noreply@mail.<your zone>\`.`;
  }
  if (zone.status && zone.status !== "active") {
    return `The zone ${zone.name}, which mail is sent from, is ${zone.status}: finish moving its nameservers to Cloudflare, then run this again.`;
  }
  let sending: Sending | undefined;
  try {
    sending = await findSending(ctx, zone.id, domain);
  } catch (e) {
    if (permissionError(e)) return refused(e);
    // Listed again once it is made.
  }
  if (sending?.enabled === false) sending = undefined;
  const todo = !sending
    ? [
        `onboard ${domain} for Cloudflare Email Sending (adds MX and SPF on cf-bounce.${domain}, DKIM on cf-bounce._domainkey.${domain}, and DMARC on _dmarc.${domain} when it has none)`,
      ]
    : (await dnsReady(ctx, zone.id, sending))
      ? []
      : [`add the missing Email Sending DNS records for ${domain}`];
  return { from, domain, zone, sending, todo };
}

/** Onboards the sending domain, puts its DNS records in place and saves the address. */
export async function applyMail(ctx: Ctx, d: Deployment, plan: MailPlan): Promise<void> {
  const { from, domain, zone } = plan;
  let { sending } = plan;
  if (!sending) {
    try {
      const made = sendingDomains(
        `[${await ctx.cf(["email-sending", "subdomains", "create", "--name", domain, "-z", zone.id])}]`,
      )[0];
      sending = made?.id || made?.tag ? made : undefined;
    } catch (e) {
      if (permissionError(e)) throw new CliError(refused(e));
      throw new CliError(
        `Cloudflare did not onboard ${domain} for Email Sending (${cfReason(e)}). Onboard it in the dashboard: ${EMAIL_SENDING_PAGE}, Onboard Domain, choose ${domain}. Then run \`bun run setup\` again.`,
      );
    }
    sending ??= await findSending(ctx, zone.id, domain);
    if (!sending) throw new CliError(`Onboarded ${domain}, but cannot find it to check its DNS.`);
    ctx.log(`Onboarded ${domain} for Email Sending.`);
  }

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
        `Cloudflare could not add ${domain}'s mail records (${cfReason(e)}). It refuses when the name already has another MX, SPF, DKIM or DMARC record: remove those in the zone's DNS (https://dash.cloudflare.com/?to=/:account/${zone.name}/dns/records), or send from another name with \`--from noreply@<another name>\`, then run \`bun run setup\` again.`,
      );
    }
    if (!(await dnsReady(ctx, zone.id, sending))) {
      ctx.log(
        `${domain}'s records are added; Cloudflare may take a few minutes to see them, and sign-in mail may not arrive until then.`,
      );
    }
  }
  saveFrom(ctx, d, from);
}

/** Saves the address as `mail.from`, and drops what an older version kept for Cloudflare Access. */
function saveFrom(ctx: Ctx, d: Deployment, from: string): void {
  const path = settingsPath(ctx.dir, ctx.env);
  const overridden = ctx.env.TEMPRA_MAIL_FROM;
  if (overridden !== undefined && overridden.trim() !== from) {
    throw new CliError(
      `TEMPRA_MAIL_FROM is set here and overrides ${path}: unset it, or set it to ${from}, then run this again.`,
    );
  }
  const file = readSettings(path);
  if (!file) {
    if (overridden !== undefined) return;
    throw new CliError(
      `No ${path} to save the sending address in. Set TEMPRA_MAIL_FROM=${from} where you deploy, then deploy.`,
    );
  }
  const {
    signin: _s,
    access,
    ...rest
  } = file as typeof file & { signin?: unknown; access?: unknown };
  if (file.mail?.from !== from || "signin" in file || "access" in file) {
    writeSettings(path, { ...rest, mail: { from } });
    ctx.log(
      `Saved the sending address, ${from}, in ${path}. Commit it, so deploys from CI use it.`,
    );
  }
  if (access) ctx.log(accessNote(d));
}

/** What an owner whose instance signed in through Cloudflare Access is told, once it does not. */
export const accessNote = (d: Deployment) =>
  `Everyone now signs in by email. The Cloudflare Access application for ${d.host}/sign-in/access is no longer used: delete it under Access, Applications at https://one.dash.cloudflare.com/.`;

export async function mail(ctx: Ctx, args: string[]): Promise<number> {
  const { flags, rest } = takeFlags(args, ["from"]);
  const [sub] = rest;
  if (sub === "off") {
    throw new CliError("Mail cannot be turned off: it is how people sign in.");
  }
  if (sub !== "setup") throw new CliError(`Unknown: mail ${sub ?? ""}\n\n${USAGE}`);
  const d = deployment(ctx);
  const from = senderFor(d, flags.from);
  if (!d.host || !from) {
    throw new CliError(
      `${d.name} has no domain, and Cloudflare sends only from a domain in your account. Give it one, which sets up mail too: \`bun run setup --domain docs.example.com\`.`,
    );
  }
  ctx.log(`Checking mail from ${from}`);
  const plan = await planMail(ctx, from);
  if (typeof plan === "string") throw new CliError(`Nothing was changed. ${plan}`);
  const dryRun = rest.includes("--dry-run");
  const todo = [
    ...plan.todo,
    ...(from === d.mailFrom ? [] : [`save "mail": { "from": "${from}" } in tempra.config.json`]),
    `deploy ${d.name}, which then mails sign-in links, invitations and notifications`,
  ];
  ctx.log(`\n${dryRun ? "Would" : "About to"}:\n${todo.map((p) => `  - ${p}`).join("\n")}\n`);
  if (dryRun) return 0;
  await applyMail(ctx, d, plan);
  const code = await deploy(ctx, []);
  if (code === 0) ctx.log(`\n${d.name} sends mail from ${from}, and people sign in with it.`);
  return code;
}

/** A zone's sending domain of this name, or undefined. */
async function findSending(ctx: Ctx, zoneId: string, name: string): Promise<Sending | undefined> {
  const out = await ctx.cf(["email-sending", "subdomains", "list", "-z", zoneId]);
  return sendingDomains(out).find((s) => s.name === name);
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
