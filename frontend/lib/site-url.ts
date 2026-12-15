/*
 * This deployment's public origin, for anything that needs absolute URLs: link
 * previews (og:image), robots.txt and the sitemap. A missing or malformed value
 * must not take every page down with an `Invalid URL` at module load.
 */
export function siteUrl(): URL {
  try {
    return new URL(process.env.NEXT_PUBLIC_APP_URL ?? "")
  } catch {
    return new URL("http://localhost:3001")
  }
}
