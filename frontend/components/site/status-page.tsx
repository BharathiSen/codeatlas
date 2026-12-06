import { SiteShell } from "@/components/site/site-shell"
import { CtaBand } from "@/components/site/cta-band"

interface StatusPageProps {
  title: string
  description: string
}

/**
 * A full page that explains why the visitor is not where they meant to be — a
 * missing page, or a repository that could not be loaded — and offers the two
 * ways forward the rest of the site uses: map a repository, or read the docs.
 */
export function StatusPage({ title, description }: StatusPageProps) {
  return (
    <SiteShell>
      <div className="pt-20 lg:pt-24">
        <CtaBand title={title} description={description} />
      </div>
    </SiteShell>
  )
}
