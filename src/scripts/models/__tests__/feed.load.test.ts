jest.mock("../../db", () => ({ itemsDB: undefined, items: undefined }))

import lf from "lovefield"
import { configureStore } from "@reduxjs/toolkit"
import { rootReducer } from "../../reducer"
import { ALL, FeedFilter, FilterType, initFeeds, initFeedSuccess, loadMore, READ_LATER, RSSFeed, SOURCE } from "../feed"
import { applyFilterDone, selectReadLater, showItemFromId } from "../page"
import { readReadingProgress, RSSItem, saveReadingProgress, toggleReadLater } from "../item"
import { initSourcesSuccess, RSSSource } from "../source"

const db = jest.requireMock<{ itemsDB: lf.Database; items: lf.schema.Table }>("../../db")

describe("loading a page from Lovefield", () => {
    beforeAll(async () => {
        const schema = lf.schema.create("feed-page-test", 1)
        schema
            .createTable("items")
            .addColumn("_id", lf.Type.INTEGER)
            .addPrimaryKey(["_id"])
            .addColumn("source", lf.Type.INTEGER)
            .addColumn("date", lf.Type.DATE_TIME)
            .addColumn("title", lf.Type.STRING)
            .addColumn("creator", lf.Type.STRING)
            .addNullable(["creator"])
            .addColumn("snippet", lf.Type.STRING)
            .addColumn("content", lf.Type.STRING)
            .addColumn("hasRead", lf.Type.BOOLEAN)
            .addColumn("hidden", lf.Type.BOOLEAN)
            .addColumn("starred", lf.Type.BOOLEAN)
            .addColumn("readLaterAt", lf.Type.DATE_TIME)
            .addColumn("readingProgress", lf.Type.NUMBER)
            .addColumn("fullReadingProgress", lf.Type.NUMBER)
            .addNullable(["readLaterAt", "readingProgress", "fullReadingProgress"])
            .addIndex("idxDate", ["date"], false, lf.Order.DESC)
            .addIndex("idxSource", ["source"])
            .addIndex("idxReadLater", ["readLaterAt"], false, lf.Order.DESC)
        db.itemsDB = await schema.connect({ storeType: lf.schema.DataStoreType.MEMORY })
        db.items = db.itemsDB.getSchema().table("items")
        const rows = Array.from({ length: 1000 }, (_, index) =>
            db.items.createRow({
                _id: index + 1,
                source: index % 2 ? 2 : 1,
                date: new Date(Math.floor(index / 2) * 1000),
                title: "Article " + index,
                creator: index === 2 ? "Alice" : null,
                snippet: "Snippet",
                content: index === 2 ? "rare needle" : "common needle",
                hasRead: index % 4 === 0,
                hidden: false,
                starred: false,
                readLaterAt: null,
            })
        )
        await db.itemsDB.insert().into(db.items).values(rows).exec()
    })

    afterAll(() => db.itemsDB.close())

    it("paginates by date and id across the recent window and the full query", async () => {
        const feed = new RSSFeed(ALL, [1, 2], new FeedFilter(FilterType.Default, "Article"))
        const first = await RSSFeed.loadFeed(feed)
        const second = await RSSFeed.loadFeed(feed, 50)
        expect([...first, ...second].map(row => row._id)).toEqual(
            Array.from({ length: 100 }, (_, index) => 1000 - index)
        )
        const deep = await RSSFeed.loadFeed(feed, 770)
        expect(deep.map(row => row._id)).toEqual(
            Array.from({ length: 50 }, (_, index) => 230 - index)
        )
    })

    it("finds a body-only match outside the recent window and respects source and read filters", async () => {
        const filter = new FeedFilter(
            FilterType.UnreadOnly | FilterType.FullSearch,
            "^rare needle$"
        )
        const match = await RSSFeed.loadFeed(new RSSFeed(SOURCE, [1], filter))
        expect(match.map(row => row._id)).toEqual([3])
        await expect(RSSFeed.loadFeed(new RSSFeed(SOURCE, [2], filter))).resolves.toEqual([])
    })

    it("supports case-insensitive author search in the recent and full paths", async () => {
        const filter = new FeedFilter(
            FilterType.Default | FilterType.CreatorSearch | FilterType.CaseInsensitive,
            "^alice$"
        )
        const match = await RSSFeed.loadFeed(new RSSFeed(ALL, [1, 2], filter))
        expect(match.map(row => row._id)).toEqual([3])
    })

    it("queues a hidden, already-read article and keeps separate persisted reading positions", async () => {
        const store = configureStore({
            reducer: rootReducer,
            middleware: getDefault => getDefault({ serializableCheck: false }),
        })
        const source = new RSSSource("https://example.com/feed", "Hidden")
        source.sid = 1
        source.hidden = true
        store.dispatch(initSourcesSuccess({ 1: source }))
        await db.itemsDB.update(db.items).set(db.items.hidden, true).where(db.items._id.eq(1)).exec()
        const [row] = await db.itemsDB.select().from(db.items).where(db.items._id.eq(1)).exec() as RSSItem[]
        await store.dispatch(toggleReadLater(row))
        store.dispatch(selectReadLater())
        await store.dispatch(initFeeds())
        expect(store.getState().feeds[READ_LATER].iids).toEqual([1])
        expect(store.getState().items[1]).toMatchObject({ hasRead: true, hidden: true })
        await saveReadingProgress(1, false, 0.4)
        await saveReadingProgress(1, true, 0.8)
        await expect(readReadingProgress(1, false)).resolves.toBe(0.4)
        await expect(readReadingProgress(1, true)).resolves.toBe(0.8)
        await store.dispatch(toggleReadLater(store.getState().items[1]))
        expect(store.getState().feeds[READ_LATER].iids).toEqual([])
        await db.itemsDB.update(db.items).set(db.items.hidden, false).where(db.items._id.eq(1)).exec()
    })

    it("keeps loaded queue pages when an article is removed during a load-more request", async () => {
        const store = configureStore({
            reducer: rootReducer,
            middleware: getDefault => getDefault({ serializableCheck: false }),
        })
        const ids = Array.from({ length: 130 }, (_, index) => index + 1)
        await db.itemsDB.update(db.items)
            .set(db.items.readLaterAt, new Date())
            .where(db.items._id.in(ids))
            .exec()
        store.dispatch(selectReadLater())
        await store.dispatch(initFeeds())
        await store.dispatch(loadMore(store.getState().feeds[READ_LATER]))

        const queue = () => store.getState().feeds[READ_LATER]
        const stalePage = await RSSFeed.loadFeed(queue(), 100)
        let finishLoad: (rows: RSSItem[]) => void
        const load = jest.spyOn(RSSFeed, "loadFeed").mockImplementationOnce(
            () => new Promise(resolve => { finishLoad = resolve })
        )
        try {
            const pendingLoad = store.dispatch(loadMore(queue()))
            const removed = queue().iids[76]
            await store.dispatch(toggleReadLater(store.getState().items[removed]))
            expect(queue()).toMatchObject({ loaded: true, loading: false, allLoaded: false })
            expect(queue().iids).toEqual(ids.toReversed().slice(0, 100).filter(id => id !== removed))

            finishLoad(stalePage)
            await pendingLoad
            expect(queue().iids).toHaveLength(99)
            await store.dispatch(loadMore(queue()))
            expect(queue().allLoaded).toBe(true)
            expect(queue().iids).toEqual(ids.toReversed().filter(id => id !== removed))
        } finally {
            load.mockRestore()
            await db.itemsDB.update(db.items).set(db.items.readLaterAt, null).exec()
        }
    })

    it("releases discarded results and opens a pruned article again by id", async () => {
        const store = configureStore({
            reducer: rootReducer,
            middleware: getDefault => getDefault({ serializableCheck: false }),
        })
        const source = new RSSSource("https://example.com/feed", "Feed")
        source.sid = 1
        source.unreadCount = 250
        store.dispatch(initSourcesSuccess({ 1: source }))
        const startingItems = (await db.itemsDB.select().from(db.items).exec()) as RSSItem[]
        store.dispatch(initFeedSuccess(store.getState().feeds[ALL], startingItems))
        expect(Object.keys(store.getState().items)).toHaveLength(1000)

        const filter = new FeedFilter(FilterType.Default | FilterType.FullSearch, "^rare needle$")
        store.dispatch(applyFilterDone(filter))
        await store.dispatch(initFeeds(true))
        expect(Object.keys(store.getState().items)).toEqual(["3"])

        await store.dispatch(showItemFromId(1))
        expect(store.getState().page.itemId).toBe(1)
        expect(store.getState().items[1].content).toBe("common needle")
        await store.dispatch(initFeeds(true))
        expect(store.getState().page.itemId).toBe(1)
        expect(Object.keys(store.getState().items)).toEqual(["1", "3"])
    })
})

it("queries only the visible feed and discards an older search result", async () => {
    const initial = rootReducer(undefined, { type: "test" })
    const store = configureStore({
        reducer: rootReducer,
        middleware: getDefault => getDefault({ serializableCheck: false }),
        preloadedState: {
            ...initial,
            feeds: { [ALL]: new RSSFeed(ALL, [1]), [SOURCE]: new RSSFeed(SOURCE, [2]) },
        },
    })
    let finishOld!: (articles: RSSItem[]) => void
    const load = jest
        .spyOn(RSSFeed, "loadFeed")
        .mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finishOld = resolve
                })
        )
        .mockResolvedValueOnce([])
    try {
        const oldSearch = store.dispatch(initFeeds(true))
        const filter = new FeedFilter(FilterType.Default, "new query")
        store.dispatch(applyFilterDone(filter))
        await store.dispatch(initFeeds(true))
        finishOld([{ _id: 1 } as RSSItem])
        await oldSearch

        expect(load.mock.calls.map(([feed]) => feed._id)).toEqual([ALL, ALL])
        expect(store.getState().feeds[ALL].filter).toBe(filter)
        expect(store.getState().feeds[ALL].iids).toEqual([])
        expect(store.getState().feeds[SOURCE].loaded).toBe(false)
    } finally {
        load.mockRestore()
    }
})
