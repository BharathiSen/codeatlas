import type { MetadataRoute } from "next"
import { siteUrl } from "@/lib/site-url"

/*
 * Without this file `/robots.txt` matched the `[username]` route and rendered a
 * "Loading profile…" page for a GitHub user called "robots.txt".
 */
export default function robots(): MetadataRoute.Robots {
  return {
    // The API spends quota and has nothing worth indexing.
    rules: { userAgent: "*", allow: "/", disallow: ["/api/"] },
    sitemap: new URL("/sitemap.xml", siteUrl()).toString(),
  }
}
