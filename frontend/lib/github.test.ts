import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/*
 * A shape-valid classic token. The format check runs before any network call,
 * so a malformed fixture would fail for the wrong reason.
 */
const TOKEN = `ghp_${"a".repeat(36)}`

const api = {
  rateLimit: { get: vi.fn() },
  users: { getAuthenticated: vi.fn() },
  repos: { get: vi.fn(), getContent: vi.fn() },
}

vi.mock("@octokit/rest", () => ({
  // A function, not an arrow: github.ts constructs it with `new`.
  Octokit: vi.fn(function Octokit() {
    return api
  }),
}))

function notFound() {
  return Object.assign(new Error("Not Found - https://docs.github.com/rest"), { status: 404 })
}

function badCredentials() {
  return Object.assign(new Error("Bad credentials"), { status: 401 })
}

/*
 * github.ts keeps its client, token validation and caches at module scope, so
 * every test gets a fresh copy of the module rather than inheriting another
 * test's state.
 */
async function loadGithub() {
  vi.resetModules()
  return import("./github")
}

beforeEach(() => {
  vi.useFakeTimers()
  process.env.GITHUB_TOKEN = TOKEN
  api.rateLimit.get.mockResolvedValue({ data: { rate: { remaining: 5000, reset: 0 } } })
  api.users.getAuthenticated.mockResolvedValue({ data: { login: "codeatlas-bot" } })
  api.repos.get.mockResolvedValue({
    data: {
      name: "cors",
      owner: { login: "expressjs" },
      description: null,
      stargazers_count: 1,
      forks_count: 1,
      language: "JavaScript",
    },
  })
  api.repos.getContent.mockResolvedValue({ data: [] })
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

/** Run an operation to completion while its validation back-off sleeps elapse. */
async function settle<T>(operation: Promise<T>): Promise<T> {
  const outcome = operation.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
  await vi.runAllTimersAsync()
  const result = await outcome
  if ("error" in result) throw result.error
  return result.value
}

describe("fetchRepoData", () => {
  it("keeps GITHUB_TOKEN intact when token validation fails", async () => {
    const { fetchRepoData } = await loadGithub()
    api.users.getAuthenticated.mockRejectedValue(badCredentials())

    await expect(settle(fetchRepoData("expressjs", "cors"))).rejects.toThrow()

    // Node coerces `process.env.X = undefined` to the string "undefined", which
    // fails the format check on every later call until the process restarts.
    expect(process.env.GITHUB_TOKEN).toBe(TOKEN)
  })

  it("recovers on the next call after a transient validation failure", async () => {
    const { fetchRepoData } = await loadGithub()
    api.users.getAuthenticated.mockRejectedValue(new Error("socket hang up"))

    await expect(settle(fetchRepoData("expressjs", "cors"))).rejects.toThrow()

    api.users.getAuthenticated.mockResolvedValue({ data: { login: "codeatlas-bot" } })
    await expect(settle(fetchRepoData("expressjs", "cors"))).resolves.toMatchObject({
      name: "cors",
      owner: "expressjs",
    })
  })

  it("does not cache a failed lookup", async () => {
    const { fetchRepoData } = await loadGithub()
    api.repos.get.mockRejectedValueOnce(new Error("Service Unavailable"))

    await expect(settle(fetchRepoData("expressjs", "cors"))).rejects.toThrow()
    await expect(settle(fetchRepoData("expressjs", "cors"))).resolves.toMatchObject({
      name: "cors",
    })
    expect(api.repos.get).toHaveBeenCalledTimes(2)
  })

  it("reports a missing repository as RepoNotFoundError", async () => {
    const { fetchRepoData, RepoNotFoundError } = await loadGithub()
    api.repos.get.mockRejectedValue(notFound())

    await expect(settle(fetchRepoData("expressjs", "missing"))).rejects.toBeInstanceOf(
      RepoNotFoundError
    )
  })

  it("does not report an authentication failure as RepoNotFoundError", async () => {
    const { fetchRepoData, RepoNotFoundError } = await loadGithub()
    api.users.getAuthenticated.mockRejectedValue(badCredentials())

    const error = await settle(fetchRepoData("expressjs", "cors")).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(RepoNotFoundError)
  })
})
