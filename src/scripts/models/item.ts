import * as db from "../db"
import lf from "lovefield"
import intl from "react-intl-universal"
import type { MyParserItem } from "../utils"
import {
    domParser,
    htmlDecode,
    ActionStatus,
    AppThunk,
    platformCtrl,
    matchShortcut,
    mapWithConcurrency,
    FeedFetchError,
} from "../utils"
import { RSSSource, recordSourceFetches, updateUnreadCounts, type FetchedSource } from "./source"
import { FeedActionTypes, INIT_FEED, LOAD_MORE, READ_LATER, dismissItems, initFeeds } from "./feed"
import {
    pushNotification,
    setupAutoFetch,
    SettingsActionTypes,
    FREE_MEMORY,
    pruneItemCache,
} from "./app"
import { getServiceHooks, syncWithService, ServiceActionTypes, SYNC_LOCAL_ITEMS } from "./service"

/** A media enclosure attached to an RSS item (most commonly podcast audio). */
export interface ItemEnclosure {
    url: string
    type?: string
    length?: number
}

/** Returns true when the enclosure is playable audio the UI can render. */
export function isAudioEnclosure(enc?: ItemEnclosure): boolean {
    if (!enc || !enc.url) return false
    // Trust the declared MIME type when present; otherwise fall back to the
    // common audio file extensions so feeds that omit the type still work.
    if (enc.type) return enc.type.toLowerCase().startsWith("audio/")
    return /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)(\?|#|$)/i.test(enc.url)
}

export class RSSItem {
    _id: number
    source: number
    title: string
    link: string
    date: Date
    fetchedDate: Date
    thumb?: string
    content: string
    snippet: string
    creator?: string
    hasRead: boolean
    starred: boolean
    readLaterAt?: Date
    readingProgress?: number
    fullReadingProgress?: number
    hidden: boolean
    notify: boolean
    autoTranslate?: boolean
    autoSummarize?: boolean
    autoFullText?: boolean
    // Feed-provided unique id (RSS <guid> / Atom <id>), local sources only.
    // Service-synced items identify through serviceRef instead.
    guid?: string
    serviceRef?: string
    // Media enclosure (e.g. podcast audio). Only populated for media the
    // reader can do something with; everything else is dropped on parse.
    enclosure?: ItemEnclosure

    constructor(item: MyParserItem, source: RSSSource) {
        for (const field of ["title", "link", "creator", "author"]) {
            const content = item[field]
            if (content && typeof content !== "string") delete item[field]
        }
        this.source = source.sid
        // Keep the feed's own identity when present so deduplication can
        // survive republished items whose title/date change (see checkItems).
        if (!source.serviceRef) {
            this.guid = [item.guid, item.id].find(
                value => typeof value === "string" && value.trim().length > 0
            )
        }
        this.title = item.title || intl.get("nav.untitled")
        this.link = item.link || ""
        this.fetchedDate = new Date()
        // Malformed dates ("", garbage strings) parse to Invalid Date; fall
        // back to the fetch time so sorting and DB inserts stay well-defined.
        const parsed = new Date(item.isoDate ?? item.pubDate)
        this.date = isNaN(parsed.getTime()) ? this.fetchedDate : parsed
        // rss-parser emits Atom entries as `author` instead of `creator`.
        this.creator = item.creator || item.author
        this.hasRead = false
        this.starred = false
        this.hidden = false
        this.notify = false
    }

    static parseContent(item: RSSItem, parsed: MyParserItem, source?: RSSSource) {
        for (const field of ["thumb", "content", "fullContent"]) {
            const content = parsed[field]
            if (content && typeof content !== "string") delete parsed[field]
        }
        if (parsed.fullContent) {
            item.content = parsed.fullContent
            item.snippet = htmlDecode(parsed.fullContent)
        } else {
            item.content = parsed.content || ""
            item.snippet = htmlDecode(parsed.contentSnippet || "")
        }
        // Pick up a media enclosure (typically podcast audio) early, because
        // the cover fallback below needs to know whether this is an audio
        // item. Only keep it when it carries a usable http(s) url; relative/
        // broken enclosures are dropped so the UI never tries to play garbage.
        const enc = parsed.enclosure
        if (enc?.url && /^https?:\/\//i.test(enc.url)) {
            item.enclosure = {
                url: enc.url,
                type: typeof enc.type === "string" ? enc.type : undefined,
                length: typeof enc.length === "number" ? enc.length : undefined,
            }
        }
        if (parsed.thumb) {
            item.thumb = parsed.thumb
        } else if (parsed.itunes?.image) {
            // Podcast episode cover from <itunes:image href="..."/>. rss-parser
            // normalizes this to a plain URL string on item.itunes.image.
            item.thumb = parsed.itunes.image
        } else if (parsed.itunesImage?.[0]?.$?.href) {
            // Fallback to the raw custom-field form (attribute node) if the
            // builtin normalization did not run for this feed.
            item.thumb = parsed.itunesImage[0].$.href
        } else if (parsed.image?.$?.url) {
            item.thumb = parsed.image.$.url
        } else if (parsed.image && typeof parsed.image === "string") {
            item.thumb = parsed.image
        } else if (parsed.mediaContent) {
            const images = parsed.mediaContent.filter(c => c.$ && c.$.medium === "image" && c.$.url)
            if (images.length > 0) item.thumb = images[0].$.url
        }
        if (!item.thumb) {
            const dom = domParser.parseFromString(item.content, "text/html")
            const baseEl = dom.createElement("base")
            baseEl.setAttribute("href", item.link.split("/").slice(0, 3).join("/"))
            dom.head.append(baseEl)
            // Skip tracking pixels / spacers (width="1" or height="1") when
            // scanning the article body for a cover image — otherwise the
            // card renders a blank 144px header for an invisible 1x1 gif.
            const imgs = dom.querySelectorAll("img")
            for (const img of Array.from(imgs)) {
                if (img.getAttribute("width") === "1" || img.getAttribute("height") === "1") {
                    continue
                }
                if (img.src) {
                    item.thumb = img.src
                    break
                }
            }
        }
        // Final cover fallback: an audio item with no per-episode image uses
        // the feed's podcast logo (source.image). Keeps podcast cards from
        // showing a blank header just because the episode had no artwork.
        if (!item.thumb && source?.image && isAudioEnclosure(item.enclosure)) {
            item.thumb = source.image
        }
        if (item.thumb && !item.thumb.startsWith("https://") && !item.thumb.startsWith("http://")) {
            delete item.thumb
        }
    }
}

export type ItemState = {
    [_id: number]: RSSItem
}

export const FETCH_ITEMS = "FETCH_ITEMS"
export const MARK_READ = "MARK_READ"
export const MARK_ALL_READ = "MARK_ALL_READ"
export const MARK_UNREAD = "MARK_UNREAD"
export const TOGGLE_STARRED = "TOGGLE_STARRED"
export const TOGGLE_HIDDEN = "TOGGLE_HIDDEN"
export const SET_READ_LATER = "SET_READ_LATER"
const CACHE_ITEM = "CACHE_ITEM"

interface FetchItemsAction {
    type: typeof FETCH_ITEMS
    status: ActionStatus
    fetchCount?: number
    items?: RSSItem[]
    itemState?: ItemState
    errSource?: RSSSource
    err?
}

interface MarkReadAction {
    type: typeof MARK_READ
    item: RSSItem
}

interface MarkAllReadAction {
    type: typeof MARK_ALL_READ
    sids: number[]
    time?: number
    before?: boolean
}

interface MarkUnreadAction {
    type: typeof MARK_UNREAD
    item: RSSItem
}

interface ToggleStarredAction {
    type: typeof TOGGLE_STARRED
    item: RSSItem
}

interface ToggleHiddenAction {
    type: typeof TOGGLE_HIDDEN
    item: RSSItem
}

interface CacheItemAction {
    type: typeof CACHE_ITEM
    item: RSSItem
}

export type ItemActionTypes =
    | FetchItemsAction
    | { type: typeof SET_READ_LATER; item: RSSItem; itemState: ItemState }
    | MarkReadAction
    | MarkAllReadAction
    | MarkUnreadAction
    | ToggleStarredAction
    | ToggleHiddenAction
    | CacheItemAction

export async function readItemById(id: number): Promise<RSSItem | undefined> {
    const [item] = await db.itemsDB.select().from(db.items).where(db.items._id.eq(id)).exec()
    return item as RSSItem | undefined
}

export function cacheItem(item: RSSItem): ItemActionTypes {
    return { type: CACHE_ITEM, item }
}

export function fetchItemsRequest(fetchCount = 0): ItemActionTypes {
    return {
        type: FETCH_ITEMS,
        status: ActionStatus.Request,
        fetchCount: fetchCount,
    }
}

export function fetchItemsSuccess(items: RSSItem[], itemState: ItemState): ItemActionTypes {
    return {
        type: FETCH_ITEMS,
        status: ActionStatus.Success,
        items: items,
        itemState: itemState,
    }
}

export function fetchItemsFailure(source: RSSSource, err): ItemActionTypes {
    return {
        type: FETCH_ITEMS,
        status: ActionStatus.Failure,
        errSource: source,
        err: err,
    }
}

export function fetchItemsIntermediate(): ItemActionTypes {
    return {
        type: FETCH_ITEMS,
        status: ActionStatus.Intermediate,
    }
}

export async function insertItems(items: RSSItem[]): Promise<RSSItem[]> {
    if (items.length === 0) return []
    items.sort((a, b) => a.date.getTime() - b.date.getTime())
    const rows = items.map(item => db.items.createRow({
        ...item,
        readLaterAt: item.readLaterAt ?? null,
    }))
    return (await db.itemsDB.insert().into(db.items).values(rows).exec()) as RSSItem[]
}

const MAX_CONCURRENT_FEEDS = 12

export function fetchItems(background = false, sids: number[] = null): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const initState = getState()
        if (!initState.app.fetchingItems && !initState.app.syncing) {
            if (sids === null || sids.some(sid => Boolean(initState.sources[sid]?.serviceRef)))
                await dispatch(syncWithService(background))
            const timenow = new Date().getTime()
            const sourcesState = getState().sources
            const sources =
                sids === null
                    ? Object.values(sourcesState).filter(s => {
                          const last = s.fetchHealth?.checkedAt ?? s.lastFetched?.getTime() ?? 0
                          return (
                              !s.serviceRef &&
                              (last > timenow || last + (s.fetchFrequency || 0) * 60000 <= timenow)
                          )
                      })
                    : [...new Set(sids)]
                          .map(sid => sourcesState[sid])
                          .filter(s => s && !s.serviceRef)
            dispatch(fetchItemsRequest(sources.length))
            const results = await mapWithConcurrency(
                sources,
                MAX_CONCURRENT_FEEDS,
                async source => {
                    try {
                        if (getState().sources[source.sid]?.url !== source.url) return null
                        return await RSSSource.fetchItems(source)
                    } finally {
                        dispatch(fetchItemsIntermediate())
                    }
                }
            )
            const items: RSSItem[] = []
            const fetched: FetchedSource[] = []
            results.forEach((result, index) => {
                const source = sources[index]
                if (getState().sources[source.sid]?.url !== source.url) return
                if (result.status === "fulfilled") {
                    if (!result.value) return
                    items.push(...result.value.items)
                    fetched.push({ sid: source.sid, url: source.url, image: result.value.image })
                } else {
                    fetched.push({
                        sid: source.sid,
                        url: source.url,
                        failure: result.reason instanceof FeedFetchError ? result.reason.failure : { kind: "unknown" },
                    })
                    console.warn(result.reason)
                    dispatch(fetchItemsFailure(source, result.reason))
                }
            })
            let inserted: RSSItem[]
            try {
                inserted = await insertItems(items)
            } catch (error) {
                dispatch(fetchItemsSuccess([], getState().items))
                dispatch(setupAutoFetch())
                window.utils.showErrorBox("A database error has occurred.", String(error))
                throw error
            }
            await dispatch(recordSourceFetches(fetched)).catch(error =>
                console.error("Failed to record feed fetch times:", error)
            )
            inserted = inserted.filter(item => getState().sources[item.source]).reverse()
            dispatch(fetchItemsSuccess(inserted, getState().items))
            if (background) {
                for (const item of inserted) {
                    if (item.notify) dispatch(pushNotification(item))
                }
                if (inserted.length > 0) window.utils.requestAttention()
            } else {
                dispatch(dismissItems())
            }
            dispatch(pruneItemCache())
            dispatch(setupAutoFetch())
        }
    }
}

const markReadDone = (item: RSSItem): ItemActionTypes => ({
    type: MARK_READ,
    item: item,
})

const markUnreadDone = (item: RSSItem): ItemActionTypes => ({
    type: MARK_UNREAD,
    item: item,
})

export function markRead(item: RSSItem): AppThunk {
    return (dispatch, getState) => {
        item = getState().items[item._id]
        if (!item.hasRead) {
            db.itemsDB
                .update(db.items)
                .where(db.items._id.eq(item._id))
                .set(db.items.hasRead, true)
                .exec()
                .catch(e => console.error("Failed to persist markRead:", e))
            dispatch(markReadDone(item))
            if (item.serviceRef) {
                const action = dispatch(getServiceHooks()).markRead?.(item)
                if (action) dispatch(action)
            }
        }
    }
}

export function markAllRead(
    sids: number[] = null,
    date: Date = null,
    before = true
): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const state = getState()
        if (sids === null) {
            const feed = state.feeds[state.page.feedId]
            if (!feed || feed._id === READ_LATER) return
            sids = feed.sids
        }
        const action = dispatch(getServiceHooks()).markAllRead?.(sids, date, before)
        if (action) await dispatch(action)
        const predicates: lf.Predicate[] = [db.items.source.in(sids), db.items.hasRead.eq(false)]
        if (date) {
            predicates.push(before ? db.items.date.lte(date) : db.items.date.gte(date))
        }
        const query = lf.op.and.apply(null, predicates)
        await db.itemsDB.update(db.items).set(db.items.hasRead, true).where(query).exec()
        if (date) {
            dispatch({
                type: MARK_ALL_READ,
                sids: sids,
                time: date.getTime(),
                before: before,
            })
            dispatch(updateUnreadCounts())
        } else {
            dispatch({
                type: MARK_ALL_READ,
                sids: sids,
            })
        }
    }
}

export function markUnread(item: RSSItem): AppThunk {
    return (dispatch, getState) => {
        item = getState().items[item._id]
        if (item.hasRead) {
            db.itemsDB
                .update(db.items)
                .where(db.items._id.eq(item._id))
                .set(db.items.hasRead, false)
                .exec()
                .catch(e => console.error("Failed to persist markUnread:", e))
            dispatch(markUnreadDone(item))
            if (item.serviceRef) {
                const action = dispatch(getServiceHooks()).markUnread?.(item)
                if (action) dispatch(action)
            }
        }
    }
}

const toggleStarredDone = (item: RSSItem): ItemActionTypes => ({
    type: TOGGLE_STARRED,
    item: item,
})

export function toggleStarred(item: RSSItem): AppThunk {
    return dispatch => {
        db.itemsDB
            .update(db.items)
            .where(db.items._id.eq(item._id))
            .set(db.items.starred, !item.starred)
            .exec()
            .catch(e => console.error("Failed to persist toggleStarred:", e))
        dispatch(toggleStarredDone(item))
        if (item.serviceRef) {
            const hooks = dispatch(getServiceHooks())
            const action = item.starred ? hooks.unstar?.(item) : hooks.star?.(item)
            if (action) dispatch(action)
        }
    }
}

const pendingReadLater = new Set<number>()

export function toggleReadLater(item: RSSItem): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        if (pendingReadLater.has(item._id)) return
        pendingReadLater.add(item._id)
        const current = getState().items[item._id] ?? item
        const readLaterAt = current.readLaterAt ? null : new Date()
        try {
            await db.itemsDB
                .update(db.items)
                .set(db.items.readLaterAt, readLaterAt)
                .where(db.items._id.eq(item._id))
                .exec()
            dispatch({
                type: SET_READ_LATER,
                item: { ...current, readLaterAt },
                itemState: getState().items,
            })
            const { page, feeds } = getState()
            if (page.feedId === READ_LATER && !feeds[READ_LATER]?.loaded) {
                await dispatch(initFeeds())
            }
        } finally {
            pendingReadLater.delete(item._id)
        }
    }
}

export function normalizeReadingProgress(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
        ? value : null
}

export async function readReadingProgress(id: number, full: boolean): Promise<number> {
    const column = full ? db.items.fullReadingProgress : db.items.readingProgress
    const [item] = await db.itemsDB.select(column).from(db.items).where(db.items._id.eq(id)).exec()
    return normalizeReadingProgress(item?.[column.getName()]) ?? 0
}

export async function saveReadingProgress(id: number, full: boolean, progress: number) {
    const column = full ? db.items.fullReadingProgress : db.items.readingProgress
    await db.itemsDB.update(db.items).set(column, progress).where(db.items._id.eq(id)).exec()
}

const toggleHiddenDone = (item: RSSItem): ItemActionTypes => ({
    type: TOGGLE_HIDDEN,
    item: item,
})

export function toggleHidden(item: RSSItem): AppThunk {
    return dispatch => {
        db.itemsDB
            .update(db.items)
            .where(db.items._id.eq(item._id))
            .set(db.items.hidden, !item.hidden)
            .exec()
            .catch(e => console.error("Failed to persist toggleHidden:", e))
        dispatch(toggleHiddenDone(item))
    }
}

export function itemShortcuts(item: RSSItem, e: KeyboardEvent): AppThunk {
    return dispatch => {
        if (e.metaKey) return
        const shortcuts =
            (window.settings && window.settings.getShortcuts
                ? window.settings.getShortcuts()
                : null) || null

        const isMatch = matchShortcut

        if (shortcuts) {
            if (isMatch(shortcuts.markRead, e)) {
                if (item.hasRead) dispatch(markUnread(item))
                else dispatch(markRead(item))
                return
            }
            if (isMatch(shortcuts.openExternal, e)) {
                if (!item.hasRead) dispatch(markRead(item))
                window.utils.openExternal(item.link, platformCtrl(e))
                return
            }
            if (isMatch(shortcuts.star, e)) {
                dispatch(toggleStarred(item))
                return
            }
            if (isMatch(shortcuts.hide, e)) {
                if (!item.hasRead && !item.hidden) dispatch(markRead(item))
                dispatch(toggleHidden(item))
                return
            }
            // 若有快捷键配置但未命中，则不再使用旧默认按键
            return
        }

        // 若无法读取快捷键配置（极端情况），回退到内置默认按键
        switch (e.key) {
            case "m":
            case "M":
                if (item.hasRead) dispatch(markUnread(item))
                else dispatch(markRead(item))
                break
            case "b":
            case "B":
                if (!item.hasRead) dispatch(markRead(item))
                window.utils.openExternal(item.link, platformCtrl(e))
                break
            case "s":
            case "S":
                dispatch(toggleStarred(item))
                break
            case "h":
            case "H":
                if (!item.hasRead && !item.hidden) dispatch(markRead(item))
                dispatch(toggleHidden(item))
                break
        }
    }
}

export function applyItemReduction(item: RSSItem, type: string) {
    const nextItem = { ...item }
    switch (type) {
        case MARK_READ:
        case MARK_UNREAD: {
            nextItem.hasRead = type === MARK_READ
            break
        }
        case TOGGLE_STARRED: {
            nextItem.starred = !item.starred
            break
        }
        case TOGGLE_HIDDEN: {
            nextItem.hidden = !item.hidden
            break
        }
    }
    return nextItem
}

export function itemReducer(
    state: ItemState = {},
    action: ItemActionTypes | FeedActionTypes | ServiceActionTypes | SettingsActionTypes
): ItemState {
    switch (action.type) {
        case CACHE_ITEM:
            return { ...state, [action.item._id]: action.item }
        case SET_READ_LATER:
            return {
                ...state,
                [action.item._id]: {
                    ...(state[action.item._id] ?? action.item),
                    readLaterAt: action.item.readLaterAt,
                },
            }
        case FETCH_ITEMS:
            switch (action.status) {
                case ActionStatus.Success: {
                    if (action.items.length === 0) return state
                    const newMap = {}
                    for (const i of action.items) {
                        newMap[i._id] = i
                    }
                    return { ...newMap, ...state }
                }
                default:
                    return state
            }
        case MARK_UNREAD:
        case MARK_READ:
        case TOGGLE_STARRED:
        case TOGGLE_HIDDEN: {
            return {
                ...state,
                [action.item._id]: applyItemReduction(state[action.item._id], action.type),
            }
        }
        case MARK_ALL_READ: {
            const nextState = { ...state }
            const sids = new Set(action.sids)
            for (const item of Object.values(state)) {
                if (sids.has(item.source) && !item.hasRead) {
                    if (
                        !action.time ||
                        (action.before
                            ? item.date.getTime() <= action.time
                            : item.date.getTime() >= action.time)
                    ) {
                        nextState[item._id] = {
                            ...item,
                            hasRead: true,
                        }
                    }
                }
            }
            return nextState
        }
        case LOAD_MORE:
        case INIT_FEED: {
            switch (action.status) {
                case ActionStatus.Success: {
                    const nextState = { ...state }
                    for (const i of action.items) {
                        nextState[i._id] = i
                    }
                    return nextState
                }
                default:
                    return state
            }
        }
        case SYNC_LOCAL_ITEMS: {
            let nextState = state
            for (const item of Object.values(state)) {
                if (!item.serviceRef) continue
                const hasRead = !action.unreadIds.has(item.serviceRef)
                const starred = action.starredIds.has(item.serviceRef)
                if (item.hasRead === hasRead && item.starred === starred) continue
                if (nextState === state) nextState = { ...state }
                nextState[item._id] = { ...item, hasRead, starred }
            }
            return nextState
        }
        case FREE_MEMORY: {
            if (Object.keys(state).every(id => action.iids.has(Number(id)))) return state
            const nextState: ItemState = {}
            for (const id of action.iids) {
                if (state[id]) nextState[id] = state[id]
            }
            return nextState
        }
        default:
            return state
    }
}
