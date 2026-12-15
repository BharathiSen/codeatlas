"use client"

import Link from "next/link"
import { usePathname, useSearchParams } from "next/navigation"
import { ChevronDown, Github, LogOut } from "lucide-react"
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"

const buttonClass = (compact: boolean) =>
  cn(
    "flex items-center gap-2 rounded-md border border-border text-[13px] font-medium text-muted-foreground transition-colors hover:border-primary/45 hover:text-foreground",
    compact ? "w-full justify-center px-4 py-2.5" : "px-3 py-1.5"
  )

/** Opens the sign-in page, which returns the visitor to the page they were on. */
export function SignInLink({
  compact = false,
  narrow = false,
}: {
  compact?: boolean
  /** Icon only from `lg` to `xl`, where the workspace chat pane is narrowest. */
  narrow?: boolean
}) {
  const pathname = usePathname()
  // The query too: in the workspace it names the open file (?file=…&lines=…).
  const query = useSearchParams()?.toString()
  const returnTo = query ? `${pathname}?${query}` : pathname
  const href =
    pathname && pathname !== "/" && pathname !== "/signin"
      ? `/signin?callbackUrl=${encodeURIComponent(returnTo)}`
      : "/signin"
  return (
    <Link href={href} aria-label="Sign in" title="Sign in" className={buttonClass(compact)}>
      <Github className="h-3.5 w-3.5" aria-hidden="true" />
      <span className={cn("whitespace-nowrap", narrow && "lg:hidden xl:inline")}>Sign in</span>
    </Link>
  )
}

interface AccountMenuProps {
  name: string
  image?: string | null
  /** Server action; passed in because this is a client component. */
  signOutAction: () => Promise<void>
  compact?: boolean
  /** Avatar only on the trigger; the name still shows inside the menu. */
  hideName?: boolean
}

function UserAvatar({ name, image }: Pick<AccountMenuProps, "name" | "image">) {
  return (
    <Avatar className="h-5 w-5">
      {image && <AvatarImage src={image} alt="" />}
      <AvatarFallback className="text-[10px]">{name.slice(0, 1).toUpperCase()}</AvatarFallback>
    </Avatar>
  )
}

/**
 * The signed-in state. Signing out used to be the same one-tap button that
 * showed the name, so tapping your own name signed you out; it is now a
 * deliberate menu item.
 */
export function AccountMenu({ name, image, signOutAction, compact = false, hideName = false }: AccountMenuProps) {
  if (compact) {
    // The mobile sheet has room to show both, and a menu inside a sheet is fiddly to tap.
    return (
      <div className="flex w-full flex-col gap-2">
        <div className="flex items-center justify-center gap-2 text-[13px] text-foreground">
          <UserAvatar name={name} image={image} />
          <span className="truncate">{name}</span>
        </div>
        <form action={signOutAction}>
          <button type="submit" className={buttonClass(true)}>
            <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            Sign out
          </button>
        </form>
      </div>
    )
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={buttonClass(false)} aria-label={`Account: ${name}`}>
        <UserAvatar name={name} image={image} />
        {!hideName && <span className="max-w-[12ch] truncate">{name}</span>}
        <ChevronDown className="h-3 w-3" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="font-normal">
          <span className="block text-[11px] text-muted-foreground">Signed in as</span>
          <span className="block truncate text-sm text-foreground">{name}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <form action={signOutAction} className="w-full">
            <button type="submit" className="flex w-full items-center gap-2">
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              Sign out
            </button>
          </form>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
