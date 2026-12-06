import type { Metadata } from "next"
import { StatusPage } from "@/components/site/status-page"

export const metadata: Metadata = {
  title: "Not found - CodeAtlas",
}

/**
 * Every `notFound()` and unknown URL lands here, including a repository that
 * does not exist or is not public (D-50) — so the copy covers both.
 */
export default function NotFound() {
  return (
    <StatusPage
      title="This isn't on the map"
      description="The page or repository you asked for doesn't exist, or isn't public. Check the owner/name, or map another repository."
    />
  )
}
