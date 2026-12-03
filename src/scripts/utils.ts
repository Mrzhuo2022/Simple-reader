import intl from "react-intl-universal"
import { ThunkAction, ThunkDispatch } from "redux-thunk"
import { AnyAction } from "redux"
import { RootState } from "./reducer"
import Parser from "rss-parser"
import { SearchEngines } from "../schema-types"

export enum ActionStatus {
    Request,
    Success,
    Failure,
    Intermediate,
}

export type AppThunk<ReturnType = void> = ThunkAction<ReturnType, RootState, unknown, AnyAction>

export type AppDispatch = ThunkDispatch<RootState, undefined, AnyAction>

export async function mapWithConcurrency<T, R>(
    values: readonly T[],
    concurrency: number,
    run: (value: T) => Promise<R>
): Promise<PromiseSettledResult<R>[]> {
    const results: PromiseSettledResult<R>[] = new Array(values.length)
    let nextIndex = 0
    const worker = async () => {
        while (nextIndex < values.length) {
            const index = nextIndex++
            try {
                results[index] = { status: "fulfilled", value: await run(values[index]) }
            } catch (reason) {
                results[index] = { status: "rejected", reason }
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, worker))
    return results
}

const rssParser = new Parser({
    customFields: {
        item: [
            "thumb",
            "image",
            ["content:encoded", "fullContent"],
            ["media:content", "mediaContent", { keepArray: true }],
            // iTunes/podcast cover art. rss-parser already folds these into
            // item.itunes.image, but declaring them as custom fields keeps the
            // raw node available and makes the type explicit for downstream
            // consumers that prefer the attribute form.
            ["itunes:image", "itunesImage", { keepArray: true }],
        ],
    },
})
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type extractGeneric<Type> = Type extends Parser<infer _U, infer U> ? U : never

/**
 * Item as produced by rss-parser. Podcast feeds carry their cover image under
 * the iTunes namespace; both the rss-parser-builtin (`itunes.image`, a string
 * URL) and the raw custom field (`itunesImage`, an array of attribute nodes)
 * forms are exposed so callers can fall back between them.
 */
export type MyParserItem = extractGeneric<typeof rssParser> &
    Parser.Item & {
        itunes?: { image?: string }
        itunesImage?: Array<{ $?: { href?: string } }>
        // rss-parser emits this for Atom entries but omits it from Parser.Item.
        author?: string
        // Atom <id>; rss-parser maps RSS <guid> to item.guid but leaves the
        // Atom identity out of Parser.Item as well.
        id?: string
    }

/**
 * Match a user-configured shortcut string ("Ctrl+K", "Cmd+Shift+F") against
 * an input event. The normalized event shape covers both DOM KeyboardEvent
 * (ctrlKey/metaKey/…) and Electron.Input, whose modifier fields are named
 * control/meta/alt/shift — callers adapt with the mapping they need, so the
 * parsing itself lives in exactly one place.
 */
export function matchShortcut(
    shortcut: string | undefined,
    ev: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }
): boolean {
    if (!shortcut) return false
    const parts = shortcut.toLowerCase().split("+")
    const key = parts[parts.length - 1]
    const needCtrl = parts.includes("ctrl") || parts.includes("control")
    const needMeta = parts.includes("meta") || parts.includes("command") || parts.includes("cmd")
    const needAlt = parts.includes("alt")
    const needShift = parts.includes("shift")

    if (ev.key.toLowerCase() !== key) return false
    return (
        !!ev.ctrlKey === needCtrl &&
        !!ev.metaKey === needMeta &&
        !!ev.altKey === needAlt &&
        !!ev.shiftKey === needShift
    )
}

/**
 * Whether a key pressed inside the article webview has to be treated as the
 * user typing. In webpage mode the webview is a real site with its own
 * inputs, so an unmodified key press there — "h" in a search box, an arrow
 * key while reading — must not act as a shortcut. What cannot be typed still
 * counts as a shortcut: keys held with Ctrl/Alt/Meta, and function keys.
 * Shift alone does not count as a modifier (it types uppercase).
 */
export function isTypingInWebpage(
    input: { key: string; control: boolean; meta: boolean; alt: boolean },
    loadWebpage: boolean
): boolean {
    if (!loadWebpage) return false
    if (input.control || input.meta || input.alt) return false
    return !/^F([1-9]|1[0-2])$/.test(input.key)
}

const CHARSET_RE = /charset=([^()<>@,;:"/[\]?.=\s]*)/i
const XML_ENCODING_RE = /^<\?xml.+encoding="(.+?)".*?\?>/i
export async function decodeFetchResponse(response: Response, isHTML = false) {
    const buffer = await response.arrayBuffer()
    let ctype = response.headers.has("content-type") && response.headers.get("content-type")
    let charset = ctype && CHARSET_RE.test(ctype) ? CHARSET_RE.exec(ctype)[1] : undefined
    let content = new TextDecoder(charset).decode(buffer)
    if (charset === undefined) {
        if (isHTML) {
            const dom = domParser.parseFromString(content, "text/html")
            charset = dom.querySelector("meta[charset]")?.getAttribute("charset")?.toLowerCase()
            if (!charset) {
                ctype = dom
                    .querySelector("meta[http-equiv='Content-Type']")
                    ?.getAttribute("content")
                charset = ctype && CHARSET_RE.test(ctype) && CHARSET_RE.exec(ctype)[1].toLowerCase()
            }
        } else {
            charset =
                XML_ENCODING_RE.test(content) && XML_ENCODING_RE.exec(content)[1].toLowerCase()
        }
        if (charset && charset !== "utf-8" && charset !== "utf8") {
            content = new TextDecoder(charset).decode(buffer)
        }
    }
    return content
}

export type FeedFailure = { kind: "network" | "http" | "parse" | "unknown"; status?: number }

export class FeedFetchError extends Error {
    constructor(message: string, readonly failure: FeedFailure) {
        super(message)
    }
}

async function fetchFeedResponse(url: string, signal: AbortSignal) {
    let result: Response
    try {
        result = await fetch(url, { credentials: "omit", signal })
    } catch {
        throw new FeedFetchError(intl.get("log.networkError"), { kind: "network" })
    }
    if (!result.ok) {
        throw new FeedFetchError(result.status + " " + result.statusText, {
            kind: "http",
            status: result.status,
        })
    }
    return result
}

export async function parseRSS(url: string, signal = AbortSignal.timeout(30000)) {
    const result = await fetchFeedResponse(url, signal)
    try {
        return await rssParser.parseString(await decodeFetchResponse(result))
    } catch {
        throw new FeedFetchError(intl.get("log.parseError"), { kind: "parse" })
    }
}

export type FeedCandidate = { url: string; title: string; articles?: string[] }

function feedPreview(feed: Awaited<ReturnType<typeof parseRSS>>, url: string): FeedCandidate {
    const dated = feed.items.map(item => ({
        title: typeof item.title === "string" ? htmlDecode(item.title).trim() : "",
        date: Date.parse(item.isoDate ?? item.pubDate ?? "") || 0,
    }))
    return {
        url,
        title: typeof feed.title === "string" ? htmlDecode(feed.title).trim() : "",
        articles: dated.sort((a, b) => b.date - a.date).slice(0, 3)
            .map(item => item.title || intl.get("nav.untitled")),
    }
}

export async function previewFeed(candidate: FeedCandidate, signal: AbortSignal) {
    const feed = await parseRSS(candidate.url, AbortSignal.any([signal, AbortSignal.timeout(15000)]))
    return feedPreview(feed, candidate.url)
}

export async function discoverFeeds(url: string, signal: AbortSignal): Promise<FeedCandidate[]> {
    if (!urlTest(url)) throw new Error(intl.get("sources.badUrl"))
    const response = await fetchFeedResponse(url, AbortSignal.any([signal, AbortSignal.timeout(15000)]))
    const finalUrl = response.url || url
    const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
    const html = mime === "text/html" || mime === "application/xhtml+xml"
    const content = await decodeFetchResponse(response, html)
    try {
        const feed = await rssParser.parseString(content)
        // Keep the supplied feed URL, including token query parameters used by private feeds.
        return [feedPreview(feed, url)]
    } catch {
        // A website can advertise one or more feeds in its head.
    }
    const document = domParser.parseFromString(content, "text/html")
    const base = document.querySelector("head base[href]")?.getAttribute("href")
    let baseUrl = finalUrl
    if (base) {
        try {
            const resolved = new URL(base, finalUrl).href
            if (urlTest(resolved)) baseUrl = resolved
        } catch {
            // Use the response URL when the page declares an invalid base.
        }
    }
    const formats = new Set(["application/rss+xml", "application/atom+xml", "application/rdf+xml"])
    const candidates = new Map<string, FeedCandidate>()
    for (const link of document.querySelectorAll("head link[rel][type][href]")) {
        if (!link.getAttribute("rel").toLowerCase().split(/\s+/).includes("alternate")) continue
        if (!formats.has(link.getAttribute("type").split(";")[0].trim().toLowerCase())) continue
        try {
            const href = link.getAttribute("href").trim()
            if (!href) continue
            const target = new URL(href, baseUrl)
            target.hash = ""
            if (!urlTest(target.href) || candidates.has(target.href)) continue
            candidates.set(target.href, { url: target.href, title: link.getAttribute("title")?.trim() ?? "" })
            if (candidates.size === 12) break
        } catch {
            // Ignore malformed feed links and keep looking.
        }
    }
    return [...candidates.values()]
}

export const domParser = new DOMParser()

export async function fetchFavicon(url: string) {
    try {
        const baseUrl = new URL("/", url).href
        // Bounded probing: a slow or hanging site must not stall the whole
        // favicon backfill batch (it runs on startup after the first fetch).
        const result = await fetch(baseUrl, {
            credentials: "omit",
            signal: AbortSignal.timeout(8000),
        })
        if (result.ok) {
            const html = await result.text()
            const dom = domParser.parseFromString(html, "text/html")
            const links = dom.getElementsByTagName("link")
            for (const link of links) {
                const rel = link.getAttribute("rel")
                const href = link.getAttribute("href")
                if (!rel || !href) continue

                // 兼容更多 rel 写法（如 "icon shortcut"、"apple-touch-icon" 等），只要包含 "icon" 即视为图标
                if (!/\bicon\b/i.test(rel)) continue

                try {
                    const iconUrl = new URL(href, result.url || baseUrl)
                    if (urlTest(iconUrl.href) && (await validateFavicon(iconUrl.href)))
                        return iconUrl.href
                } catch {
                    // Try the next icon link or the conventional favicon path.
                }
            }
        }
        const fallback = new URL("favicon.ico", baseUrl).href
        if (await validateFavicon(fallback)) {
            return fallback
        } else {
            return null
        }
    } catch {
        return null
    }
}
export async function validateFavicon(url: string) {
    try {
        const result = await fetch(url, {
            credentials: "omit",
            signal: AbortSignal.timeout(8000),
        })
        if (
            result.status == 200 &&
            result.headers.has("Content-Type") &&
            result.headers.get("Content-Type").startsWith("image")
        ) {
            return true
        }
    } catch {
        // ignore
    }
    return false
}

export function htmlDecode(input: string) {
    const doc = domParser.parseFromString(input, "text/html")
    return doc.documentElement.textContent
}

export const urlTest = (value: string): boolean => {
    if (!/^https?:\/\/[^/\s]/i.test(value)) return false
    try {
        const url = new URL(value)
        return !url.username && !url.password
    } catch {
        return false
    }
}

export const getWindowBreakpoint = () => window.outerWidth >= 1440

export const cutText = (s: string, length: number) => {
    return s.length <= length ? s : s.slice(0, length) + "…"
}

export function getSearchEngineName(engine: SearchEngines) {
    switch (engine) {
        case SearchEngines.Google:
            return intl.get("searchEngine.google")
        case SearchEngines.Bing:
            return intl.get("searchEngine.bing")
        case SearchEngines.Baidu:
            return intl.get("searchEngine.baidu")
        case SearchEngines.DuckDuckGo:
            return intl.get("searchEngine.duckduckgo")
    }
}
export function webSearch(text: string, engine = SearchEngines.Google) {
    switch (engine) {
        case SearchEngines.Google:
            return window.utils.openExternal(
                "https://www.google.com/search?q=" + encodeURIComponent(text)
            )
        case SearchEngines.Bing:
            return window.utils.openExternal(
                "https://www.bing.com/search?q=" + encodeURIComponent(text)
            )
        case SearchEngines.Baidu:
            return window.utils.openExternal(
                "https://www.baidu.com/s?wd=" + encodeURIComponent(text)
            )
        case SearchEngines.DuckDuckGo:
            return window.utils.openExternal(
                "https://duckduckgo.com/?q=" + encodeURIComponent(text)
            )
    }
}

export function mergeSortedArrays<T>(a: T[], b: T[], cmp: (x: T, y: T) => number): T[] {
    const merged = new Array<T>()
    let i = 0
    let j = 0
    while (i < a.length && j < b.length) {
        if (cmp(a[i], b[j]) <= 0) {
            merged.push(a[i++])
        } else {
            merged.push(b[j++])
        }
    }
    while (i < a.length) merged.push(a[i++])
    while (j < b.length) merged.push(b[j++])
    return merged
}

export function byteToMB(B: number) {
    if (typeof B !== "number" || isNaN(B)) return "0MB"
    const MB = Math.round(B / 1048576)
    return MB + "MB"
}

function byteLength(str: string) {
    return new TextEncoder().encode(str).length
}

export function calculateItemSize(): Promise<number> {
    return new Promise((resolve, reject) => {
        let result = 0
        const openRequest = window.indexedDB.open("itemsDB")
        openRequest.onsuccess = () => {
            const db = openRequest.result
            const objectStore = db.transaction("items").objectStore("items")
            const cursorRequest = objectStore.openCursor()
            cursorRequest.onsuccess = () => {
                const cursor = cursorRequest.result
                if (cursor) {
                    result += byteLength(JSON.stringify(cursor.value))
                    cursor.continue()
                } else {
                    resolve(result)
                }
            }
            cursorRequest.onerror = () => reject()
        }
        openRequest.onerror = () => reject()
    })
}

export function validateRegex(regex: string, flags = ""): RegExp {
    try {
        return new RegExp(regex, flags)
    } catch {
        return null
    }
}

export function platformCtrl(
    e: React.MouseEvent | React.KeyboardEvent | MouseEvent | KeyboardEvent
) {
    return window.utils.platform === "darwin" ? e.metaKey : e.ctrlKey
}

export function initTouchBarWithTexts() {
    window.utils.initTouchBar({
        menu: intl.get("nav.menu"),
        search: intl.get("search"),
        refresh: intl.get("nav.refresh"),
        markAll: intl.get("nav.markAllRead"),
        notifications: intl.get("nav.notifications"),
    })
}
