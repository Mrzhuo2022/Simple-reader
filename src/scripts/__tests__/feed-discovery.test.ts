import { discoverFeeds } from "../utils"
import { TextDecoder } from "node:util"

const originalFetch = globalThis.fetch

function mockResponse(mime: string, content: string, url = "") {
    // The response doubles supply only the fields the decoder and fetcher use.
    const data = Uint8Array.from(content, char => char.charCodeAt(0))
    globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        url,
        headers: { has: () => true, get: () => mime },
        arrayBuffer: async () => data.buffer,
    })
}

beforeAll(() => {
    Object.assign(globalThis, { TextDecoder })
    // jsdom's AbortSignal predates AbortSignal.any.
    if (!AbortSignal.any)
        Object.assign(AbortSignal, { any: (signals: AbortSignal[]) => signals[0] })
})
afterEach(() => {
    globalThis.fetch = originalFetch
})

it("resolves alternate RSS and Atom links against the redirected page and deduplicates them", async () => {
    mockResponse(
        "text/html",
        `<!doctype html><head><base href="/blog/">
        <link rel="ALTERNATE" type="application/rss+xml" href="feed.xml" title="News">
        <link rel="alternate" type="application/rss+xml" href="feed.xml#duplicate">
        <link rel="alternate" type="application/atom+xml" href="/atom" title="Posts">
        <link rel="alternate" type="application/rss+xml" href="file:///secret">
        <link rel="alternate" type="application/rss+xml" href="https://user:password@example.test/rss">
        </head>`,
        "https://redirected.test/path"
    )
    await expect(
        discoverFeeds("https://example.test", new AbortController().signal)
    ).resolves.toEqual([
        { url: "https://redirected.test/blog/feed.xml", title: "News" },
        { url: "https://redirected.test/atom", title: "Posts" },
    ])
    expect(fetch).toHaveBeenCalledTimes(1)
})

it("previews a directly pasted feed with the most recent entries first", async () => {
    const url = "https://example.test/feed?token=example"
    mockResponse(
        "application/rss+xml",
        `<rss version="2.0"><channel><title>News</title>
        <item><title>Old</title><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate></item>
        <item><title>New</title><pubDate>Fri, 02 Jan 2026 00:00:00 GMT</pubDate></item>
        </channel></rss>`
    )
    await expect(discoverFeeds(url, new AbortController().signal)).resolves.toEqual([
        { url, title: "News", articles: ["New", "Old"] },
    ])
})
