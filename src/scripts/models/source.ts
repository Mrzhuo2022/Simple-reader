import intl from "react-intl-universal"
import * as db from "../db"
import lf from "lovefield"
import {
    fetchFavicon,
    validateFavicon,
    ActionStatus,
    AppThunk,
    parseRSS,
    MyParserItem,
    urlTest,
    mapWithConcurrency,
    type FeedFailure,
} from "../utils"
import {
    RSSItem,
    insertItems,
    ItemActionTypes,
    FETCH_ITEMS,
    MARK_READ,
    MARK_UNREAD,
    MARK_ALL_READ,
    fetchItems,
} from "./item"
import { saveSettings } from "./app"
import { SourceRule } from "./rule"
import { fixBrokenGroups, addSourceToGroup } from "./group"

export enum SourceOpenTarget {
    Local,
    Webpage,
    External,
    FullContent,
}

export enum SourceTextDirection {
    LTR,
    RTL,
    Vertical,
}

export interface AddSourceOptions {
    groupIndex?: number
    openTarget?: SourceOpenTarget
    fetchFrequency?: number
    hidden?: boolean
}

export type SourceFetchHealth = {
    checkedAt: number
    failures: number
    failure?: FeedFailure
}

export class RSSSource {
    sid: number
    url: string
    iconurl?: string
    name: string
    openTarget: SourceOpenTarget
    unreadCount: number
    lastFetched: Date
    serviceRef?: string
    fetchFrequency: number // in minutes
    rules?: SourceRule[]
    textDir: SourceTextDirection
    hidden: boolean
    // High-resolution feed image (e.g. a podcast logo from <itunes:image>).
    // Used as the cover fallback for audio items that have no per-episode
    // thumbnail. Distinct from iconurl, which is a small favicon.
    image?: string
    fetchHealth?: SourceFetchHealth

    constructor(url: string, name: string = null) {
        this.url = url
        this.name = name
        this.openTarget = SourceOpenTarget.Local
        this.lastFetched = new Date()
        this.fetchFrequency = 0
        this.textDir = SourceTextDirection.LTR
        this.hidden = false
    }

    static async fetchMetaData(source: RSSSource) {
        const feed = await parseRSS(source.url)
        if (!source.name) {
            if (feed.title) source.name = feed.title.trim()
            source.name = source.name || intl.get("sources.untitled")
        }
        // Capture the feed-level cover image (podcast logo). rss-parser exposes
        // it as feed.itunes.image; the iTunes namespace block always runs for
        // RSS 2.0 feeds so feed.itunes exists, but image may be undefined.
        const feedItunes = (feed as { itunes?: { image?: string } }).itunes
        if (feedItunes?.image && /^https?:\/\//i.test(feedItunes.image)) {
            source.image = feedItunes.image
        }
        return feed
    }

    static async checkItems(source: RSSSource, items: MyParserItem[]): Promise<RSSItem[]> {
        if (items.length === 0) return []
        const candidates = items.map(input => ({ input, item: new RSSItem(input, source) }))
        const guids = [...new Set(candidates.map(({ item }) => item.guid).filter(Boolean))]
        const guidQueries: Promise<object[]>[] = []
        const batchSize = 500
        for (let offset = 0; offset < guids.length; offset += batchSize) {
            guidQueries.push(
                db.itemsDB
                    .select(db.items.guid)
                    .from(db.items)
                    .where(
                        lf.op.and(
                            db.items.source.eq(source.sid),
                            db.items.guid.in(guids.slice(offset, offset + batchSize))
                        )
                    )
                    .exec()
            )
        }
        const guidRows = (await Promise.all(guidQueries)).flat() as { guid: string }[]
        const knownGuids = new Set(guidRows.map(row => row.guid))

        const dates = new Set<number>()
        for (const { item } of candidates) {
            if (!knownGuids.has(item.guid)) dates.add(item.date.getTime())
        }
        // Check title and date only for missing or changed GUIDs. Bound each
        // range so one old item in a feed cannot bring its entire history in.
        const maxRangeMs = 2 * 24 * 60 * 60 * 1000
        const ranges: [number, number][] = []
        for (const date of [...dates].sort((a, b) => a - b)) {
            const range = ranges[ranges.length - 1]
            if (!range || date - range[0] > maxRangeMs) ranges.push([date, date])
            else range[1] = date
        }
        const datedRows = (
            await Promise.all(
                ranges.map(([start, end]) =>
                    db.itemsDB
                        .select(db.items.title, db.items.date)
                        .from(db.items)
                        .where(
                            lf.op.and(
                                db.items.source.eq(source.sid),
                                db.items.date.between(new Date(start), new Date(end))
                            )
                        )
                        .exec()
                )
            )
        ).flat() as { title: string; date: Date }[]
        const titleDates = new Set<string>()
        for (const row of datedRows) {
            const date = row.date.getTime()
            if (dates.has(date)) titleDates.add(`${row.title}|${date}`)
        }
        const result = new Array<RSSItem>()
        for (const { input, item } of candidates) {
            const titleDate = `${item.title}|${item.date.getTime()}`
            if ((item.guid && knownGuids.has(item.guid)) || titleDates.has(titleDate)) continue
            if (item.guid) knownGuids.add(item.guid)
            else titleDates.add(titleDate)
            RSSItem.parseContent(item, input, source)
            if (source.rules) SourceRule.applyAll(source.rules, item)
            result.push(item)
        }
        return result
    }

    static async fetchItems(source: RSSSource) {
        const fetched = { ...source }
        const feed = await this.fetchMetaData(fetched)
        if (source.image) fetched.image = source.image
        const items = await this.checkItems(fetched, feed.items)
        return { items, image: fetched.image }
    }
}

export type SourceState = {
    [sid: number]: RSSSource
}

export const INIT_SOURCES = "INIT_SOURCES"
export const ADD_SOURCE = "ADD_SOURCE"
export const UPDATE_SOURCE = "UPDATE_SOURCE"
export const UPDATE_UNREAD_COUNTS = "UPDATE_UNREAD_COUNTS"
const RECORD_SOURCE_FETCHES = "RECORD_SOURCE_FETCHES"
export const DELETE_SOURCE = "DELETE_SOURCE"
export const HIDE_SOURCE = "HIDE_SOURCE"
export const UNHIDE_SOURCE = "UNHIDE_SOURCE"

interface InitSourcesAction {
    type: typeof INIT_SOURCES
    status: ActionStatus
    sources?: SourceState
    err?
}

interface AddSourceAction {
    type: typeof ADD_SOURCE
    status: ActionStatus
    batch: boolean
    source?: RSSSource
    err?
}

interface UpdateSourceAction {
    type: typeof UPDATE_SOURCE
    source: RSSSource
}

interface UpdateUnreadCountsAction {
    type: typeof UPDATE_UNREAD_COUNTS
    sources: SourceState
}

export type FetchedSource = Pick<RSSSource, "sid" | "url" | "image"> & {
    failure?: FeedFailure
}

interface RecordSourceFetchesAction {
    type: typeof RECORD_SOURCE_FETCHES
    fetched: (FetchedSource & { health: SourceFetchHealth })[]
    lastFetched: Date
}

interface DeleteSourceAction {
    type: typeof DELETE_SOURCE
    source: RSSSource
}

interface ToggleSourceHiddenAction {
    type: typeof HIDE_SOURCE | typeof UNHIDE_SOURCE
    status: ActionStatus
    source: RSSSource
}

export type SourceActionTypes =
    | InitSourcesAction
    | AddSourceAction
    | UpdateSourceAction
    | UpdateUnreadCountsAction
    | RecordSourceFetchesAction
    | DeleteSourceAction
    | ToggleSourceHiddenAction

export function initSourcesRequest(): SourceActionTypes {
    return {
        type: INIT_SOURCES,
        status: ActionStatus.Request,
    }
}

export function initSourcesSuccess(sources: SourceState): SourceActionTypes {
    return {
        type: INIT_SOURCES,
        status: ActionStatus.Success,
        sources: sources,
    }
}

async function unreadCount(): Promise<Map<number, number>> {
    const rows = await db.itemsDB
        .select(db.items.source, lf.fn.count(db.items._id))
        .from(db.items)
        .where(db.items.hasRead.eq(false))
        .groupBy(db.items.source)
        .exec()
    const counts = new Map<number, number>()
    for (const row of rows) {
        counts.set(Number(row["source"]), Number(row["COUNT(_id)"]))
    }
    return counts
}

export function updateUnreadCounts(): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const counts = await unreadCount()
        // Only clone sources whose unread count actually changed: cloning
        // every source would invalidate every card's memo props at once on
        // each sync, re-rendering the whole feed for no visible change.
        const next: SourceState = {}
        let changed = false
        for (const source of Object.values(getState().sources)) {
            const expected = counts.get(source.sid) || 0
            if (source.unreadCount !== expected) {
                next[source.sid] = { ...source, unreadCount: expected }
                changed = true
            } else {
                next[source.sid] = source
            }
        }
        if (changed) {
            dispatch({
                type: UPDATE_UNREAD_COUNTS,
                sources: next,
            })
        }
    }
}

export function initSources(): AppThunk<Promise<void>> {
    return async dispatch => {
        dispatch(initSourcesRequest())
        await db.init()
        const sources = (await db.sourcesDB.select().from(db.sources).exec()) as RSSSource[]
        const state: SourceState = {}
        for (const source of sources) {
            source.unreadCount = 0
            state[source.sid] = source
        }
        // 先把订阅源结构载入到 Redux，让 UI（包括设置页）尽快可用
        dispatch(initSourcesSuccess(state))
        dispatch(fixBrokenGroups(state))
    }
}

export function addSourceRequest(batch: boolean): SourceActionTypes {
    return {
        type: ADD_SOURCE,
        batch: batch,
        status: ActionStatus.Request,
    }
}

export function addSourceSuccess(source: RSSSource, batch: boolean): SourceActionTypes {
    return {
        type: ADD_SOURCE,
        batch: batch,
        status: ActionStatus.Success,
        source: source,
    }
}

export function addSourceFailure(err, batch: boolean): SourceActionTypes {
    return {
        type: ADD_SOURCE,
        batch: batch,
        status: ActionStatus.Failure,
        err: err,
    }
}

let insertPromises = Promise.resolve()
export function insertSource(source: RSSSource): AppThunk<Promise<RSSSource>> {
    return (_, getState) => {
        return new Promise((resolve, reject) => {
            insertPromises = insertPromises.then(async () => {
                const sids = Object.values(getState().sources).map(s => s.sid)
                source.sid = Math.max(...sids, -1) + 1
                const row = db.sources.createRow(source)
                try {
                    const inserted = (await db.sourcesDB
                        .insert()
                        .into(db.sources)
                        .values([row])
                        .exec()) as RSSSource[]
                    resolve(inserted[0])
                } catch (err) {
                    if (err.code === 201) reject(intl.get("sources.exist"))
                    else reject(err)
                }
            })
        })
    }
}

export function addSource(
    url: string,
    name: string = null,
    batch = false,
    options?: AddSourceOptions
): AppThunk<Promise<number>> {
    return async (dispatch, getState) => {
        const app = getState().app
        if (app.sourceInit) {
            dispatch(addSourceRequest(batch))
            const source = new RSSSource(url, name)
            if (options) {
                if (options.openTarget !== undefined && options.openTarget !== null) {
                    source.openTarget = options.openTarget
                }
                if (options.fetchFrequency !== undefined && options.fetchFrequency !== null) {
                    source.fetchFrequency = options.fetchFrequency
                }
                if (options.hidden !== undefined && options.hidden !== null) {
                    source.hidden = options.hidden
                }
            }
            try {
                const feed = await RSSSource.fetchMetaData(source)
                source.lastFetched = new Date()
                source.fetchHealth = { checkedAt: source.lastFetched.getTime(), failures: 0 }
                const inserted = await dispatch(insertSource(source))
                inserted.unreadCount = feed.items.length
                dispatch(addSourceSuccess(inserted, batch))
                if (
                    options &&
                    options.groupIndex !== undefined &&
                    options.groupIndex !== null &&
                    options.groupIndex >= 0
                ) {
                    dispatch(addSourceToGroup(options.groupIndex, inserted.sid))
                } else {
                    window.settings.saveGroups(getState().groups)
                }
                dispatch(updateFavicon([inserted.sid]))
                const items = await RSSSource.checkItems(inserted, feed.items)
                await insertItems(items)
                return inserted.sid
            } catch (e) {
                dispatch(addSourceFailure(e, batch))
                if (!batch) {
                    window.utils.showErrorBox(
                        intl.get("sources.errorAdd"),
                        String(e),
                        intl.get("context.copy")
                    )
                }
                throw e
            }
        }
        throw new Error("Sources not initialized.")
    }
}

export function updateSourceDone(source: RSSSource): SourceActionTypes {
    return {
        type: UPDATE_SOURCE,
        source: source,
    }
}

export function updateSource(source: RSSSource): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const current = getState().sources[source.sid]
        if (!current) return
        const { unreadCount, ...data } = source
        const sameUrl = current.url === source.url
        const changed = Object.entries(data).filter(([key, value]) =>
            (!sameUrl || !["lastFetched", "fetchHealth", "image"].includes(key)) &&
            value !== current[key]
        )
        if (!changed.length) return
        const query = db.sourcesDB.update(db.sources)
            .where(lf.op.and(db.sources.sid.eq(source.sid), db.sources.url.eq(current.url)))
        for (const [key, value] of changed) {
            query.set(db.sources[key], value ?? null)
        }
        await query.exec()
        const latest = getState().sources[source.sid]
        if (!latest || latest.url !== current.url) return
        dispatch(updateSourceDone({
            ...latest,
            ...Object.fromEntries(changed),
            unreadCount: source.serviceRef === current.serviceRef ? latest.unreadCount : unreadCount,
        }))
    }
}

export function recordSourceFetches(fetched: FetchedSource[]): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const { sources } = getState()
        const lastFetched = new Date()
        const updates: lf.query.Update[] = []
        const written: RecordSourceFetchesAction["fetched"] = []
        for (const { sid, url, image, failure } of fetched) {
            const current = sources[sid]
            if (current?.url !== url) continue
            const health: SourceFetchHealth = {
                checkedAt: lastFetched.getTime(),
                failures: failure ? (current.fetchHealth?.failures ?? 0) + 1 : 0,
                failure,
            }
            const query = db.sourcesDB
                .update(db.sources)
                .where(lf.op.and(db.sources.sid.eq(sid), db.sources.url.eq(url)))
                .set(db.sources.fetchHealth, health)
            if (!failure) query.set(db.sources.lastFetched, lastFetched)
            const newImage = current.image ? undefined : image
            if (newImage) query.set(db.sources.image, newImage)
            updates.push(query)
            written.push({ sid, url, image: newImage, failure, health })
        }
        if (updates.length === 0) return
        await db.sourcesDB.createTransaction().exec(updates)
        dispatch({ type: RECORD_SOURCE_FETCHES, fetched: written, lastFetched })
    }
}

/**
 * Point an existing source at a new feed URL. The sid is kept, so the
 * item history, read state, groups and unread counts all survive the
 * change; the new feed's items flow through the regular dedup and the
 * old feed's items stay until they age out of the cleanup.
 * Only meaningful for local sources — service-synced sources are owned
 * by the service and must be updated there.
 */
export function updateSourceUrl(source: RSSSource, url: string): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const trimmed = url.trim()
        if (!urlTest(trimmed)) {
            throw new Error(intl.get("sources.badUrl"))
        }
        const rows = (await db.sourcesDB
            .select()
            .from(db.sources)
            .where(db.sources.url.eq(trimmed))
            .exec()) as RSSSource[]
        if (rows.some(s => s.sid !== source.sid)) {
            throw new Error(intl.get("sources.urlExists"))
        }
        // Reset lastFetched so the new feed is pulled immediately; if a
        // fetch/sync cycle is already running, the epoch stamp makes the
        // next regular cycle pick this source up anyway.
        const current = getState().sources[source.sid]
        if (!current || current.url === trimmed || current.serviceRef) return
        await dispatch(updateSource({
            ...current, url: trimmed, lastFetched: new Date(0), fetchHealth: null, image: null,
        }))
        const app = getState().app
        if (!app.fetchingItems && !app.syncing) {
            await dispatch(fetchItems(false, [source.sid]))
        }
    }
}

export function deleteSourceDone(source: RSSSource): SourceActionTypes {
    return {
        type: DELETE_SOURCE,
        source: source,
    }
}

export function deleteSource(source: RSSSource, batch = false): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        if (!batch) dispatch(saveSettings())
        try {
            await db.sourcesDB.delete().from(db.sources).where(db.sources.sid.eq(source.sid)).exec()
            dispatch(deleteSourceDone(source))
            window.settings.saveGroups(getState().groups)
            await db.itemsDB.delete().from(db.items).where(db.items.source.eq(source.sid)).exec()
        } catch (err) {
            console.error(err)
        } finally {
            if (!batch) dispatch(saveSettings())
        }
    }
}

export function deleteSources(sources: RSSSource[]): AppThunk<Promise<void>> {
    return async dispatch => {
        dispatch(saveSettings())
        for (const source of sources) {
            await dispatch(deleteSource(source, true))
        }
        dispatch(saveSettings())
    }
}

export function toggleSourceHidden(source: RSSSource): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const sourceCopy: RSSSource = { ...getState().sources[source.sid] }
        sourceCopy.hidden = !sourceCopy.hidden
        dispatch({
            type: sourceCopy.hidden ? HIDE_SOURCE : UNHIDE_SOURCE,
            status: ActionStatus.Success,
            source: sourceCopy,
        })
        await dispatch(updateSource(sourceCopy))
    }
}

const MAX_CONCURRENT_FAVICONS = 6

export function updateFavicon(sids?: number[], force = false): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const initSources = getState().sources
        if (!sids) {
            sids = Object.values(initSources)
                .filter(s => s.iconurl === undefined || s.iconurl === null || s.iconurl === "")
                .map(s => s.sid)
        } else {
            sids = sids.filter(sid => sid in initSources)
        }
        const results = await mapWithConcurrency(sids, MAX_CONCURRENT_FAVICONS, async sid => {
            const sourceAtStart = getState().sources[sid]
            if (!sourceAtStart || sourceAtStart.url !== initSources[sid].url) return
            if (!force && sourceAtStart.iconurl) return
            const { url } = sourceAtStart
            const favicon = await resolveFavicon(url)
            const source = getState().sources[sid]
            // The probe above treats undefined/null/"" as missing; the write
            // gate used to check only undefined, so sources whose iconurl
            // was an empty string were re-probed on every startup but their
            // result was never saved — they kept no icon forever. Only a
            // successful probe writes, and a forced re-probe that fails must
            // not wipe an existing icon. Clone instead of mutating the state
            // object in place.
            if (source && source.url === url && favicon && (force || !source.iconurl)) {
                await dispatch(updateSource({ ...source, iconurl: favicon }))
            }
        })
        for (const result of results) {
            if (result.status === "rejected")
                console.warn("Failed to save feed icon:", result.reason)
        }
    }
}

/**
 * Resolve the best available favicon for a feed URL:
 * 1. the feed's own declared logo (RSS <image><url> / iTunes cover) — a
 *    direct image URL the feed advertises, which succeeds far more often
 *    than scraping the site root, especially for feeds served by
 *    generators whose site root blocks or hides their favicon markup;
 * 2. the site root's <link rel=icon> / favicon.ico (fetchFavicon).
 */
async function resolveFavicon(url: string): Promise<string> {
    try {
        // Bounded probe, same as the site-root path below: a hung feed
        // server must not stall the startup favicon batch.
        const feed = await parseRSS(url, AbortSignal.timeout(8000))
        const itunesImage = (feed as { itunes?: { image?: string } }).itunes?.image
        const feedImage = (feed as { image?: { url?: string } | string }).image
        const candidates: string[] = []
        const logo =
            typeof feedImage === "string"
                ? feedImage
                : feedImage && typeof feedImage === "object"
                ? feedImage.url
                : undefined
        for (const c of [logo, itunesImage]) {
            if (c && /^https?:\/\//i.test(c)) candidates.push(c)
        }
        for (const candidate of candidates) {
            if (await validateFavicon(candidate)) return candidate
        }
    } catch {
        // Feed unreachable or unparseable — fall through to the site probe.
    }
    return (await fetchFavicon(url)) || ""
}

export function sourceReducer(
    state: SourceState = {},
    action: SourceActionTypes | ItemActionTypes
): SourceState {
    switch (action.type) {
        case INIT_SOURCES:
            switch (action.status) {
                case ActionStatus.Success:
                    return action.sources
                default:
                    return state
            }
        case UPDATE_UNREAD_COUNTS:
            return action.sources
        case ADD_SOURCE:
            switch (action.status) {
                case ActionStatus.Success:
                    return {
                        ...state,
                        [action.source.sid]: action.source,
                    }
                default:
                    return state
            }
        case UPDATE_SOURCE:
            return {
                ...state,
                [action.source.sid]: action.source,
            }
        case RECORD_SOURCE_FETCHES: {
            let nextState = state
            for (const { sid, url, image, failure, health } of action.fetched) {
                const source = state[sid]
                if (source?.url !== url) continue
                if (nextState === state) nextState = { ...state }
                nextState[sid] = {
                    ...source,
                    lastFetched: failure ? source.lastFetched : action.lastFetched,
                    fetchHealth: health,
                }
                if (image && !source.image) nextState[sid].image = image
            }
            return nextState
        }
        case DELETE_SOURCE: {
            // Clone first: mutating the previous state would break memoized
            // selectors and in-flight thunks still holding the old reference.
            const nextState = { ...state }
            delete nextState[action.source.sid]
            return nextState
        }
        case FETCH_ITEMS: {
            switch (action.status) {
                case ActionStatus.Success: {
                    if (action.items.length === 0) return state
                    const updateMap = new Map<number, number>()
                    for (const item of action.items) {
                        if (!item.hasRead && state[item.source]) {
                            updateMap.set(item.source, (updateMap.get(item.source) || 0) + 1)
                        }
                    }
                    if (updateMap.size === 0) return state
                    const nextState = { ...state }
                    for (const [sid, count] of updateMap) {
                        const source = state[sid]
                        nextState[sid] = {
                            ...source,
                            unreadCount: source.unreadCount + count,
                        }
                    }
                    return nextState
                }
                default:
                    return state
            }
        }
        case MARK_UNREAD:
        case MARK_READ:
            return {
                ...state,
                [action.item.source]: {
                    ...state[action.item.source],
                    unreadCount:
                        state[action.item.source].unreadCount +
                        (action.type === MARK_UNREAD ? 1 : -1),
                } as RSSSource,
            }
        case MARK_ALL_READ: {
            const nextState = { ...state }
            action.sids.forEach(sid => {
                nextState[sid] = {
                    ...state[sid],
                    unreadCount: action.time ? state[sid].unreadCount : 0,
                }
            })
            return nextState
        }
        default:
            return state
    }
}
