jest.mock("../../db", () => ({ itemsDB: undefined, items: undefined }))

import lf from "lovefield"
import { configureStore } from "@reduxjs/toolkit"
import { rootReducer } from "../../reducer"
import { ALL, FeedFilter, FilterType, initFeeds, initFeedSuccess, RSSFeed, SOURCE } from "../feed"
import { applyFilterDone, showItemFromId } from "../page"
import { RSSItem } from "../item"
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
            .addIndex("idxDate", ["date"], false, lf.Order.DESC)
            .addIndex("idxSource", ["source"])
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
