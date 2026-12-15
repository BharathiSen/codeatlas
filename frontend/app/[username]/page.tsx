import { notFound } from "next/navigation"
import { ProfileView } from "@/components/profile-view"
import { SiteShell } from "@/components/site/site-shell"
import { StatusPage } from "@/components/site/status-page"
import { fetchUserProfile } from "@/lib/github"
import { isValidRepoSegment } from "@/lib/api-response"
import { logger } from "@/lib/logger"

/*
 * Server-rendered so an unknown user is a real 404 with the site's not-found
 * page. The profile used to load in the browser through /api/github-user, so a
 * missing user answered 200 with one bare line of text and no way around the site.
 */
export default async function UserProfilePage({
  params,
}: {
  params: Promise<{ username: string }>
}) {
  const { username } = await params
  if (!isValidRepoSegment(username)) notFound()

  let data
  try {
    data = await fetchUserProfile(username)
  } catch (error) {
    const status = (error as { status?: number })?.status
    if (status === 404) notFound()

    logger.error(
      `Profile lookup failed for ${username}: ${error instanceof Error ? error.message : "unknown"}`,
      { prefix: "GitHub" }
    )
    return (
      <StatusPage
        title={`Couldn't load ${username} right now`}
        description={
          status === 403 || status === 429
            ? "GitHub is rate-limiting requests right now. Please try again in a few minutes."
            : "GitHub didn't respond as expected. The problem is on our side — please try again in a few minutes."
        }
      />
    )
  }

  return (
    <SiteShell>
      <ProfileView username={username} {...data} />
    </SiteShell>
  )
}
