/** What every page of the site shares: the name, where the code is, and the one command. */

export const SITE_NAME = "Tempra";

/** The repository: the code, the licence (MIT) and where to report a problem. */
export const REPO = "https://github.com/cldixon/tempra";

/** The one command that makes an instance (create-tempra; the README's "Deploy your own"). */
export const CREATE = "bun create tempra my-tempra";

/** The pages a search engine should know, as the sitemap lists them (no trailing slash). */
export const PAGES = ["/", "/docs"] as const;

/** When the docs last changed, shown in their byline. */
export const DOCS_UPDATED = { iso: "2026-12-12", text: "12 December 2026" } as const;
