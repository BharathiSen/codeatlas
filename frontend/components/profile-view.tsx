"use client"

import { useState } from "react"
import Image from "next/image"
import Link from "next/link"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Input } from "@/components/ui/input"
import { Search, Star, GitFork, MapPin, Link as LinkIcon, Calendar } from "lucide-react"
import type { fetchUserProfile } from "@/lib/github"

type UserData = Awaited<ReturnType<typeof fetchUserProfile>>

interface ProfileViewProps extends UserData {
  username: string
}

/*
 * Rendered on the server and again in the browser, so the date must not depend
 * on either one's locale or time zone, or hydration sees two different strings.
 */
const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })

/** A GitHub user's profile and public repositories, each one a link into the workspace. */
export function ProfileView({ username, profile, repositories }: ProfileViewProps) {
  const [searchQuery, setSearchQuery] = useState("")

  const filteredRepos = repositories.filter(repo =>
    repo.name.toLowerCase().includes(searchQuery.toLowerCase())
  )

  return (
    <div className="px-6 py-10 lg:px-8">
      <div className="max-w-7xl mx-auto">
        {/* Profile Header */}
        <div className="flex flex-col md:flex-row gap-6 items-start mb-8">
          <div className="relative group">
            <div className="absolute -inset-0.5 bg-gradient-to-r from-primary to-accent-2 rounded-full opacity-75 group-hover:opacity-100 transition duration-200 blur"></div>
            <Image
              src={profile.avatar_url}
              alt={profile.name ? `${profile.name}'s avatar` : `@${profile.login}'s avatar`}
              width={160}
              height={160}
              unoptimized
              className="relative w-32 h-32 md:w-40 md:h-40 rounded-full border-4 border-border"
            />
          </div>
          <div className="flex-1 space-y-4">
            <div>
              <h1 className="text-3xl font-bold text-foreground">{profile.name ?? profile.login}</h1>
              <p className="text-lg text-primary">@{profile.login}</p>
            </div>
            {profile.bio && (
              <p className="text-muted-foreground">{profile.bio}</p>
            )}
            <div className="flex flex-wrap gap-4 text-sm text-muted-foreground">
              {profile.location && (
                <div className="flex items-center gap-1">
                  <MapPin className="w-4 h-4" />
                  {profile.location}
                </div>
              )}
              {profile.blog && (
                <div className="flex items-center gap-1">
                  <LinkIcon className="w-4 h-4" />
                  <a href={profile.blog} target="_blank" rel="noopener noreferrer" className="text-primary hover:text-primary">
                    {profile.blog}
                  </a>
                </div>
              )}
              <div className="flex items-center gap-1">
                <Calendar className="w-4 h-4" />
                Joined {formatDate(profile.created_at)}
              </div>
            </div>
          </div>
        </div>

        {/* Stats Cards */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-8">
          <Card className="bg-card border-border">
            <CardHeader className="pb-2">
              <CardTitle className="text-muted-foreground text-sm">Repositories</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-foreground">{profile.public_repos}</div>
            </CardContent>
          </Card>
          <Card className="bg-card border-border">
            <CardHeader className="pb-2">
              <CardTitle className="text-muted-foreground text-sm">Followers</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-foreground">{profile.followers}</div>
            </CardContent>
          </Card>
          <Card className="bg-card border-border">
            <CardHeader className="pb-2">
              <CardTitle className="text-muted-foreground text-sm">Following</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="text-2xl font-bold text-foreground">{profile.following}</div>
            </CardContent>
          </Card>
        </div>

        {/* Repository Section */}
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
            <h2 className="text-xl font-semibold text-foreground">Repositories</h2>
            <div className="relative w-full sm:w-64">
              <Search className="absolute left-3 top-1/2 transform -translate-y-1/2 text-muted-foreground w-4 h-4" />
              <Input
                placeholder="Search repositories..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9 bg-card border-border focus-visible:ring-ring"
              />
            </div>
          </div>

          <ScrollArea className="h-[600px] pr-4">
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {filteredRepos.map((repo) => (
                <Card key={repo.id} className="bg-card border-border hover:border-primary/50 transition-colors">
                  <CardHeader>
                    <CardTitle className="flex items-start justify-between">
                      <Link
                        href={`/${username}/${repo.name}`}
                        className="text-primary hover:text-primary hover:underline"
                      >
                        {repo.name}
                      </Link>
                      <div className="flex items-center gap-3 text-sm text-muted-foreground">
                        <div className="flex items-center gap-1">
                          <Star className="w-4 h-4" />
                          {repo.stargazers_count}
                        </div>
                        <div className="flex items-center gap-1">
                          <GitFork className="w-4 h-4" />
                          {repo.forks_count}
                        </div>
                      </div>
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    {repo.description && (
                      <p className="text-sm text-muted-foreground">{repo.description}</p>
                    )}
                    <div className="flex items-center gap-2 text-sm">
                      {repo.language && (
                        <span className="text-muted-foreground">{repo.language}</span>
                      )}
                      {repo.updated_at && (
                        <span className="text-faint">
                          Updated {formatDate(repo.updated_at)}
                        </span>
                      )}
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          </ScrollArea>
        </div>
      </div>
    </div>
  )
}