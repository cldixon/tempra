import type { ActivityCounts } from "./accounts";
import type { Deps } from "./app";
import { mailKey } from "./mail-queue";
import { renderMail } from "./mail-template";
import { INVITATION_DAYS } from "./session";
import { EMAIL } from "./signin";

/**
 * What the instance's owner does from the app's instance settings (TEMPRA-323, tempra-dev
 * `service/instances.md`): inviting people by email, and the activity numbers. The routes are
 * the owner's alone, with a session (app.ts, `/api/v1/instance/…`). Free of Worker APIs.
 */

/** What the invitation mail came to: queued, failed to queue, or no mail on this instance. */
export type MailOutcome = "sent" | "mail_failed" | "no_mail";

/** What an invite did, for the page after it. */
export type Outcome = "invited" | "already" | "bad_email" | "mail_failed" | "no_mail";

/**
 * An invitation link (TEMPRA-287, TEMPRA-327): a sign-in link of its own kind (single use,
 * INVITATION_DAYS long, no code; `Sessions.createInvitationLink`) that signs the email in and then
 * offers a passkey. The owner copies it from the Instance page; where there is mail it is mailed
 * too. Also how the owner gives someone with an account a new way in.
 */
export async function invitationLink(
  d: Pick<Deps, "sessions">,
  email: string,
  origin: string,
): Promise<string> {
  return `${origin}/sign-in/link?t=${await d.sessions.createInvitationLink(email)}`;
}

/**
 * The invitation mail, "You're in" (TEMPRA-287): the link as one button, in the one mail
 * template. Queued (TEMPRA-89), once a day per email (its dedupe key), so a repeated click never
 * mails twice.
 */
export async function sendInvitation(
  d: Pick<Deps, "outbox">,
  email: string,
  link: string,
  origin: string,
  opts: { now?: Date } = {},
): Promise<MailOutcome> {
  if (!d.outbox) return "no_mail";
  try {
    await d.outbox.send({
      key: mailKey("instance-invite", email, (opts.now ?? new Date()).toISOString().slice(0, 10)),
      kind: "invitation",
      account: email,
      to: email,
      subject: "You're in: Tempra",
      ...invitationMail(link, origin),
    });
    return "sent";
  } catch (e) {
    console.error(JSON.stringify({ mail_not_queued: "invitation", error: String(e) }));
    return "mail_failed";
  }
}

/** The invitation's words: one button that signs in, and what to do once it has lapsed. */
export function invitationMail(link: string, origin: string) {
  return renderMail({
    headline: "You're in",
    line: "You're invited to Tempra. The button signs you in.",
    button: { label: "Sign in to Tempra", href: link },
    foot: `Works once, within ${INVITATION_DAYS} days. After that, sign in with this email at ${new URL(origin).host}.`,
  });
}

const DAY = 86_400_000;

export function instanceOps(d: Pick<Deps, "accounts" | "outbox" | "sessions">, origin: string) {
  return {
    /**
     * Invites an email and makes its invitation link, for the owner to copy, mailed where there is
     * mail; an email invited before gets a new link, and is not mailed again.
     */
    async invite(raw: string): Promise<{ outcome: Outcome; link?: string }> {
      const email = raw.trim().toLowerCase();
      if (!EMAIL.test(email) || email.length > 254) return { outcome: "bad_email" };
      const { added } = await d.accounts.inviteEmail(email);
      const link = await invitationLink(d, email, origin);
      if (!added) return { outcome: "already", link };
      const mailed = await sendInvitation(d, email, link, origin);
      return { outcome: mailed === "sent" ? "invited" : mailed, link };
    },

    /** A new sign-in link for someone with an account, for the owner to send them. */
    signInLink: (email: string) => invitationLink(d, email, origin),

    async activity(now = Date.now()): Promise<ActivityCounts> {
      const ago = (days: number) => new Date(now - days * DAY).toISOString();
      return d.accounts.activityCounts({ day: ago(1), week: ago(7), month: ago(30) });
    },
  };
}
