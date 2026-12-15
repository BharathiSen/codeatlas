import type { Metadata } from "next"

/*
 * The profile page is a client component and cannot export metadata, so every
 * profile shared the site's generic title. A repository page sets its own,
 * which takes precedence over this one.
 */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ username: string }>
}): Promise<Metadata> {
  const { username } = await params
  return {
    title: `${username} - CodeAtlas`,
    description: `Public repositories of ${username}, ready to map with CodeAtlas.`,
  }
}

export default function UsernameLayout({ children }: { children: React.ReactNode }) {
  return children
}
