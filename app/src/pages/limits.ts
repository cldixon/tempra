/*
 * The account page's Limits section (tempra-dev service/limits): what the person uses against
 * the instance's limits, which its owner sets on the Instance page.
 */

/** GET /api/v1/account/limits: a limit the owner removed is null. */
export interface AccountLimits {
  /** Whether the person is the instance's owner, who sets the limits. */
  owner: boolean;
  usage: { libraries: number; tokens: number };
  limits: { libraries: number | null; tokens: number | null; storage_mb: number | null };
}

/** One use against its limit: "3 of 10", or the count alone where there is no limit. */
const against = (used: number, limit: number | null) =>
  limit === null ? `${used}, no limit` : `${used} of ${limit}`;

/** Who sets the limits, said to the owner or to anyone else. */
export const whoSets = (owner: boolean) =>
  owner
    ? "These are this instance's limits, the same for everyone: you change them on the Instance page."
    : "These are this instance's limits, the same for everyone: its owner sets them.";

/** The section's lines, in people's words. */
export function limitLines(a: AccountLimits): string[] {
  return [
    `Libraries: ${against(a.usage.libraries, a.limits.libraries)}.`,
    `Active tokens: ${against(a.usage.tokens, a.limits.tokens)}.`,
    a.limits.storage_mb === null
      ? "Storage: no limit per library."
      : `Storage: up to ${a.limits.storage_mb} MB per library.`,
  ];
}
