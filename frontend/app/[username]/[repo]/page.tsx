import RepoLayout from "@/components/repo-layout"
import { CtaBand } from "@/components/site/cta-band"
import { SiteShell } from "@/components/site/site-shell"
import { fetchRepoData, RepoNotFoundError } from "@/lib/github"
import { logger } from "@/lib/logger"
import { Metadata } from "next"
import { notFound } from "next/navigation"

interface RepoPageProps {
  params: Promise<{
    username: string
    repo: string
  }>
}

export async function generateMetadata({ params }: RepoPageProps): Promise<Metadata> {
  const { username, repo } = await params
  return {
    title: `${username}/${repo} - CodeAtlas`,
    description: `Repository intelligence for ${username}/${repo}, powered by CodeAtlas.`,
  }
}

export default async function RepoPage({ params }: RepoPageProps) {
  const { username, repo } = await params

  let repoData
  try {
    repoData = await fetchRepoData(username, repo)
  } catch (error) {
    if (error instanceof RepoNotFoundError) notFound()

    /*
     * Anything else — an expired token, GitHub throttling or unreachable — is
     * our failure, not a missing repository. Rendering it as a 404 told visitors
     * a repository they had just analysed did not exist, and hid the cause from
     * whoever was running the deployment.
     */
    logger.error(
      `Repository page failed for ${username}/${repo}: ${
        error instanceof Error ? error.message : "unknown"
      }`,
      { prefix: "GitHub" }
    )
    return (
      <SiteShell>
        <div className="pt-20 lg:pt-24">
          <CtaBand
            title={`Couldn't load ${username}/${repo} right now`}
            description="GitHub didn't respond as expected. The problem is on our side, not with the repository — please try again in a few minutes."
          />
        </div>
      </SiteShell>
    )
  }

  if (!repoData) notFound()

  return <RepoLayout repoData={repoData} username={username} repo={repo} />
}

