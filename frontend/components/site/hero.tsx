import Link from "next/link"
import { CommandBar } from "@/components/site/command-bar"
import { HEADLINE_RECALL5, RETRIEVAL_BENCHMARK } from "@/lib/site-content"

export function Hero() {
  return (
    <section className="mx-auto max-w-[900px] px-6 pb-16 pt-20 text-center lg:px-8 lg:pb-24 lg:pt-28">
      <div className="mb-7 inline-flex items-center gap-2 rounded-full border border-primary/30 bg-primary/[0.08] px-3 py-1.5">
        <span
          aria-hidden="true"
          className="h-1.5 w-1.5 flex-none rounded-full bg-primary animate-ca-pulse"
        />
        <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-primary">
          Retrieval-augmented answers for any GitHub repository
        </span>
      </div>

      <h1 className="m-0 mb-5 font-head text-[clamp(40px,7vw,68px)] font-extrabold leading-[1.02] tracking-[-0.035em] text-foreground">
        Every codebase
        <br />
        <span className="bg-gradient-to-r from-[#a78bfa] via-[#8b5cf6] to-[#7c3aed] bg-clip-text text-transparent">
          has a map.
        </span>
      </h1>

      <p className="mx-auto m-0 mb-9 max-w-[560px] text-base leading-relaxed text-muted-foreground">
        CodeAtlas indexes an entire repository, retrieves the functions that answer your question,
        and replies from the source itself — with every excerpt it used one click away.
      </p>

      <CommandBar />

      {/* The claim a reader should leave with, and where it is proven. */}
      <p className="m-0 mt-6 font-mono text-xs text-muted-foreground">
        <Link href="/features" className="underline-offset-4 hover:text-primary hover:underline">
          {HEADLINE_RECALL5}% recall@5 on a {RETRIEVAL_BENCHMARK.questions}-question benchmark
        </Link>
        <span className="text-faint"> · </span>
        95–98% fewer prompt tokens than whole-repository context
      </p>
    </section>
  )
}
