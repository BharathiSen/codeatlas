import type { MetadataRoute } from "next"
import { EXAMPLE_REPOS } from "@/lib/site-content"
import { siteUrl } from "@/lib/site-url"

/**
 * The site's own pages plus the example repositories the landing page offers.
 * Arbitrary repositories are not listed: any public repository is a valid URL,
 * so there is no finite set to enumerate.
 */
export default function sitemap(): MetadataRoute.Sitemap {
  const base = siteUrl()
  const pages = ["/", "/features", "/docs", "/stats", ...EXAMPLE_REPOS.map((repo) => `/${repo}`)]
  return pages.map((path) => ({ url: new URL(path, base).toString() }))
}
