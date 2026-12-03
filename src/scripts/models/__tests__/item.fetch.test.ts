jest.mock("../../db", () => {
    // lovefield queries are chains: insert().into().values(rows).exec().
    const query = (result: unknown) => ({ exec: async () => result })
    const update = jest.fn(() => {
        const builder = { ...query([]), where: () => builder, set: () => builder }
        return builder
    })
    const column = { eq: () => ({ getTables: () => new Set() }) }
    const recordFetches = jest.fn(async () => [])
    return {
        __esModule: true,
        items: { createRow: (row: unknown) => row },
        itemsDB: { insert: () => ({ into: () => ({ values: () => query([]) }) }) },
        sources: { sid: column, url: column, lastFetched: {}, image: {}, fetchHealth: {} },
        sourcesDB: {
            update,
            createTransaction: () => ({ exec: recordFetches }),
        },
    }
})
// Only the network is stubbed: parseRSS is held open until a test releases it,
// so the fetch is still "in flight" while the test dispatches other actions.
jest.mock("../../utils", () => ({
    ...jest.requireActual("../../utils"),
    parseRSS: jest.fn(),
}))

import { configureStore } from "@reduxjs/toolkit"
import { rootReducer } from "../../reducer"
import { fetchItems, RSSItem, MARK_READ } from "../item"
import { DELETE_SOURCE, INIT_SOURCES, RSSSource, UPDATE_SOURCE } from "../source"
import { LOAD_MORE } from "../feed"
import { ActionStatus, FeedFetchError, parseRSS } from "../../utils"

const mockParseRSS = parseRSS as jest.Mock
const flushPromises = () => new Promise(resolve => setTimeout(resolve, 0))

function newStore() {
    // The immutability check stays on: a reducer that mutates state fails here
    // instead of only in development builds. Dates in the state are expected,
    // so the serializability check is what gets disabled.
    return configureStore({
        reducer: rootReducer,
        middleware: getDefault => getDefault({ serializableCheck: false }),
    })
}

const source = (sid: number, extra: Record<string, unknown> = {}): RSSSource =>
    ({
        sid,
        name: "Feed " + sid,
        url: "https://example.com/feed" + sid + ".xml",
        openTarget: 0,
        lastFetched: new Date(0),
        fetchFrequency: 0,
        textDir: 0,
        hidden: false,
        unreadCount: 2,
        ...extra,
    } as RSSSource)
const item = (_id: number, sid: number): RSSItem =>
    ({
        _id,
        source: sid,
        title: "Item " + _id,
        link: "https://example.com/" + _id,
        date: new Date(1700000000000 + _id * 1000),
        fetchedDate: new Date(1700000000000),
        content: "",
        snippet: "",
        hasRead: false,
        starred: false,
        hidden: false,
        notify: false,
    } as RSSItem)

/** A store with one local source (sid 8) holding two unread items. */
function storeWithItems() {
    const store = newStore()
    store.dispatch({
        type: INIT_SOURCES,
        status: ActionStatus.Success,
        sources: { 8: source(8) },
    })
    store.dispatch({
        type: LOAD_MORE,
        status: ActionStatus.Success,
        feed: { _id: "SOURCE", sids: [8], iids: [], filter: {} },
        items: [item(11, 8), item(12, 8)],
    })
    return store
}

/** Start a fetch of source 8 that stays pending until the returned function is called. */
async function startPendingFetch(store: ReturnType<typeof newStore>) {
    let release!: (feed: { items: never[]; itunes?: { image: string } }) => void
    mockParseRSS.mockReturnValue(
        new Promise(resolve => {
            release = resolve
        })
    )
    const pending = store.dispatch(fetchItems(false, [8]))
    await flushPromises()
    return {
        pending,
        finish: (image?: string) => release({ items: [], itunes: image ? { image } : undefined }),
    }
}

describe("fetchItems — what happens to a source while its request is in flight", () => {
    beforeEach(() => {
        mockParseRSS.mockReset()
    })

    it("stamps lastFetched when the fetch finishes", async () => {
        const store = storeWithItems()
        const fetch = await startPendingFetch(store)
        fetch.finish()
        await fetch.pending
        await flushPromises()
        expect(store.getState().sources[8].lastFetched.getTime()).toBeGreaterThan(0)
    })

    it("keeps the unread count of items read during the fetch", async () => {
        const store = storeWithItems()
        const fetch = await startPendingFetch(store)

        store.dispatch({ type: MARK_READ, item: store.getState().items[11] })
        expect(store.getState().sources[8].unreadCount).toBe(1)

        fetch.finish()
        await fetch.pending
        await flushPromises()
        // The pre-fetch snapshot carried 2; it must not be written back.
        expect(store.getState().sources[8].unreadCount).toBe(1)
    })

    it("keeps edits made to the source during the fetch", async () => {
        const store = storeWithItems()
        const fetch = await startPendingFetch(store)

        const edited = { ...store.getState().sources[8], url: "https://example.com/moved.xml" }
        store.dispatch({ type: UPDATE_SOURCE, source: edited })

        fetch.finish()
        await fetch.pending
        await flushPromises()
        expect(store.getState().sources[8].url).toBe(edited.url)
        expect(store.getState().sources[8].lastFetched.getTime()).toBe(0)
    })

    it("backfills a fetched podcast cover without mutating the previous source", async () => {
        const store = storeWithItems()
        const original = store.getState().sources[8]
        const fetch = await startPendingFetch(store)
        fetch.finish("https://example.com/cover.png")
        await fetch.pending
        expect(original.image).toBeUndefined()
        expect(store.getState().sources[8].image).toBe("https://example.com/cover.png")
    })

    it("accepts an outdated selection that includes a deleted source", async () => {
        const store = storeWithItems()
        await expect(store.dispatch(fetchItems(false, [124]))).resolves.toBeUndefined()
        expect(mockParseRSS).not.toHaveBeenCalled()
    })

    it("does not bring back a source deleted during the fetch", async () => {
        const store = storeWithItems()
        const fetch = await startPendingFetch(store)

        store.dispatch({ type: DELETE_SOURCE, source: store.getState().sources[8] })
        expect(store.getState().sources[8]).toBeUndefined()

        fetch.finish()
        await fetch.pending
        await flushPromises()
        expect(store.getState().sources[8]).toBeUndefined()
    })

    it("limits parallel requests and records a large refresh in one transaction", async () => {
        const store = newStore()
        const sources = Object.fromEntries(
            Array.from({ length: 36 }, (_, sid) => [sid, source(sid)])
        )
        store.dispatch({ type: INIT_SOURCES, status: ActionStatus.Success, sources })

        const { sourcesDB } = jest.requireMock("../../db")
        const recordFetches = sourcesDB.createTransaction().exec as jest.Mock
        recordFetches.mockClear()
        const warn = jest.spyOn(console, "warn").mockImplementation()
        let active = 0
        let peak = 0
        mockParseRSS.mockImplementation(async (url: string) => {
            peak = Math.max(peak, ++active)
            await flushPromises()
            active--
            if (url.endsWith("feed22.xml")) {
                throw new FeedFetchError("503", { kind: "http", status: 503 })
            }
            return { items: [] }
        })

        try {
            await store.dispatch(fetchItems())
            expect(mockParseRSS).toHaveBeenCalledTimes(36)
            expect(peak).toBe(12)
            expect(recordFetches).toHaveBeenCalledTimes(1)
            expect(recordFetches.mock.calls[0][0]).toHaveLength(36)
            const failed = store.getState().sources[22]
            expect(failed.lastFetched.getTime()).toBe(0)
            expect(failed.fetchHealth).toMatchObject({
                failures: 1,
                failure: { kind: "http", status: 503 },
            })
            expect(store.getState().sources[35].lastFetched.getTime()).toBeGreaterThan(0)
            store.dispatch({ type: UPDATE_SOURCE, source: { ...failed, fetchFrequency: 60 } })
            mockParseRSS.mockResolvedValue({ items: [] }).mockClear()
            await store.dispatch(fetchItems(false, [22]))
            expect(mockParseRSS.mock.calls.map(([url]) => url)).toEqual([failed.url])
            expect(store.getState().sources[22].fetchHealth.failures).toBe(0)
            expect(store.getState().sources[22].lastFetched.getTime()).toBeGreaterThan(0)
        } finally {
            warn.mockRestore()
        }
    })
})
