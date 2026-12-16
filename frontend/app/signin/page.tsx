import type { Metadata } from "next"
import Link from "next/link"
import { redirect } from "next/navigation"
import { Check, Github } from "lucide-react"
import { SiteShell } from "@/components/site/site-shell"
import { LogoMark } from "@/components/site/logo-mark"
import { auth, safeReturnPath, signIn } from "@/lib/auth"

export const metadata: Metadata = { title: "Sign in" }

/** Auth.js error codes, as a visitor should read them. */
const ERRORS: Record<string, string> = {
  AccessDenied: "GitHub sign-in was cancelled. You can try again, or carry on without an account.",
  Configuration: "Sign-in is not set up correctly on this deployment. Please try again later.",
  Verification: "That sign-in link has expired. Please start again.",
}

const BENEFITS = [
  "Your own daily question budget, instead of the shared one",
  "Conversations saved and reopenable from any device",
  "Read-only: CodeAtlas asks GitHub for your public profile, nothing else",
]

/**
 * The sign-in step. Signing in is optional — mapping a repository and asking
 * questions work without it, under the shared anonymous limit — so this page
 * says what an account adds and always offers the way back.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ callbackUrl?: string; error?: string; expired?: string }>
}) {
  const { callbackUrl, error, expired } = await searchParams
  const returnTo = safeReturnPath(callbackUrl)

  const session = await auth()
  if (session?.user) redirect(returnTo)

  const message = error ? ERRORS[error] ?? "Sign-in didn't complete. Please try again." : null

  return (
    <SiteShell withFooter={false}>
      <section className="mx-auto flex min-h-[calc(100vh-64px)] max-w-[440px] flex-col justify-center px-6 py-16">
        <div className="rounded-2xl border border-white/20 bg-[radial-gradient(circle_at_50%_0%,hsl(var(--primary)/0.08),transparent_60%)] bg-background/80 px-8 py-10 backdrop-blur-sm">
          <div className="mb-6 flex justify-center">
            <LogoMark />
          </div>
          <h1 className="m-0 mb-2 text-center font-head text-2xl font-bold tracking-[-0.02em] text-foreground">
            Sign in to CodeAtlas
          </h1>
          <p className="m-0 mb-6 text-center text-sm text-muted-foreground">
            Use your GitHub account — GitHub will ask which one. There is nothing to sign
            up for: your first sign-in creates your account, and a session lasts an hour.
          </p>

          {!message && expired && (
            <p role="status" className="mb-5 rounded-md border border-primary/40 bg-primary/10 px-3 py-2 text-[13px] text-foreground">
              Your session ended — sessions last an hour. Sign in again, or carry on without an account.
            </p>
          )}

          {message && (
            <p role="alert" className="mb-5 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-[13px] text-foreground">
              {message}
            </p>
          )}

          <ul className="mb-7 space-y-2.5">
            {BENEFITS.map((benefit) => (
              <li key={benefit} className="flex gap-2.5 text-[13px] text-muted-foreground">
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                {benefit}
              </li>
            ))}
          </ul>

          <form
            action={async () => {
              "use server"
              /*
               * `prompt=select_account` makes GitHub show its account picker even
               * when the browser is already signed in to github.com, so another
               * account can be chosen — without it GitHub signs straight back in
               * as whoever it last saw.
               */
              await signIn("github", { redirectTo: returnTo }, { prompt: "select_account" })
            }}
          >
            <button
              type="submit"
              className="flex w-full items-center justify-center gap-2.5 rounded-lg bg-primary px-6 py-3 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90"
            >
              <Github className="h-4 w-4" aria-hidden="true" />
              Continue with GitHub
            </button>
          </form>

          <Link
            href={returnTo}
            className="mt-3 block w-full rounded-lg border border-white/20 px-6 py-3 text-center text-sm text-foreground transition-colors hover:border-primary/60"
          >
            Continue without signing in
          </Link>
          <p className="m-0 mt-4 text-center text-[12px] text-muted-foreground">
            Without an account you can still map repositories and ask questions, within a
            shared daily limit.
          </p>
        </div>
      </section>
    </SiteShell>
  )
}
