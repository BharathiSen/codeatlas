import { AccountMenu, SignInLink } from "@/components/site/account-menu"
import { cookies } from "next/headers"
import { auth, signOut } from "@/lib/auth"
import { RETURNING_COOKIE } from "@/lib/session-expiry"

/**
 * Sign-in / account control.
 *
 * A server component: it reads the session directly and hands a server action to
 * the client menu, so no session provider or client-side fetch is needed, and the navbar renders
 * the correct state on the first paint rather than flickering from signed-out to
 * signed-in.
 *
 * Signing in is optional everywhere — it buys a private request budget instead of
 * the shared anonymous one, and nothing in the product is gated behind it.
 *
 * This used to return `null` unless `isAuthConfigured()` saw both GitHub
 * credentials, so an unconfigured deployment would not offer a button that could
 * only fail. That gate was removed: its failure mode is that the control vanishes
 * with no signal anywhere — no error, no log, no empty state — which is
 * indistinguishable from the feature never having been built, and it cost a long
 * production debugging session to find. A button that errors when clicked is
 * worse UX than one that works; a button that silently does not exist is worse
 * than both, because nobody can tell it is missing on purpose.
 *
 * The equivalent check still guards `/api/auth/*` in that route handler, which is
 * where it actually matters — an unconfigured deployment answers 404 there rather
 * than 500.
 */
export async function AuthControl({
  compact = false,
  inWorkspace = false,
}: {
  compact?: boolean
  /** The repository workspace's chat header, where there is room for the avatar but not the name. */
  inWorkspace?: boolean
}) {
  const session = await auth()

  if (session?.user) {
    return (
      <AccountMenu
        name={session.user.name ?? "Signed in"}
        image={session.user.image}
        compact={compact}
        hideName={inWorkspace}
        signOutAction={async () => {
          "use server"
          // Signing out on purpose is not an expiry: no sign-in prompt next visit.
          ;(await cookies()).delete(RETURNING_COOKIE)
          await signOut({ redirectTo: "/" })
        }}
      />
    )
  }

  // A link to the sign-in page rather than a direct GitHub redirect (see lib/auth.ts `pages`).
  return <SignInLink compact={compact} narrow={inWorkspace} />
}
