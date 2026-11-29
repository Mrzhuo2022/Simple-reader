jest.mock("../../db", () => ({ itemsDB: undefined, items: undefined }))

import { configureStore } from "@reduxjs/toolkit"
import lf from "lovefield"
import { SyncService } from "../../../schema-types"
import { rootReducer } from "../../reducer"
import { saveServiceConfigs, syncWithService } from "../service"
import { MinifluxConfigs, minifluxServiceHooks } from "../services/miniflux"

const db = jest.requireMock<{ itemsDB: lf.Database; items: lf.schema.Table }>("../../db")

it("syncs read and starred flags in bounded batches with a real Lovefield database", async () => {
    const schema = lf.schema.create("service-sync-test", 1)
    schema
        .createTable("items")
        .addColumn("_id", lf.Type.INTEGER)
        .addPrimaryKey(["_id"])
        .addColumn("source", lf.Type.INTEGER)
        .addColumn("serviceRef", lf.Type.STRING)
        .addColumn("hasRead", lf.Type.BOOLEAN)
        .addColumn("starred", lf.Type.BOOLEAN)
        .addNullable(["serviceRef"])
        .addIndex("idxService", ["serviceRef"])
    db.itemsDB = await schema.connect({ storeType: lf.schema.DataStoreType.MEMORY })
    db.items = db.itemsDB.getSchema().table("items")

    const unread = new Set(Array.from({ length: 501 }, (_, i) => `unread-${i}`))
    const starred = new Set(["unread-0", "unread-500"])
    const rows = [...unread].map((serviceRef, _id) => ({
        _id,
        source: 1,
        serviceRef,
        hasRead: true,
        starred: false,
    }))
    rows.push({ _id: 501, source: 1, serviceRef: "cleared", hasRead: false, starred: true })
    rows.push({ _id: 502, source: 2, serviceRef: null, hasRead: false, starred: true })
    await db.itemsDB
        .insert()
        .into(db.items)
        .values(rows.map(row => db.items.createRow(row)))
        .exec()

    const batches: number[] = []
    const newTransaction = db.itemsDB.createTransaction.bind(db.itemsDB)
    jest.spyOn(db.itemsDB, "createTransaction").mockImplementation(() => {
        const transaction = newTransaction()
        const execute = transaction.exec.bind(transaction)
        jest.spyOn(transaction, "exec").mockImplementation((queries: lf.query.Builder[]) => {
            batches.push(queries.length)
            return execute(queries)
        })
        return transaction
    })
    const configs = { type: SyncService.Miniflux } as MinifluxConfigs
    jest.spyOn(minifluxServiceHooks, "updateSources").mockReturnValue(async () => [[], null])
    jest.spyOn(minifluxServiceHooks, "syncItems").mockReturnValue(async () => [unread, starred])
    jest.spyOn(minifluxServiceHooks, "fetchItems").mockReturnValue(async () => [[], configs])
    const store = configureStore({ reducer: rootReducer })
    store.dispatch(saveServiceConfigs(configs))

    try {
        await store.dispatch(syncWithService())

        expect(batches).toEqual([5])
        const actual = await db.itemsDB.select().from(db.items).orderBy(db.items._id).exec()
        expect(actual.slice(0, 501).every(row => row["hasRead"] === false)).toBe(true)
        expect(actual.filter(row => row["starred"]).map(row => row["serviceRef"])).toEqual([
            "unread-0",
            "unread-500",
            null,
        ])
        expect(actual[501]).toMatchObject({ hasRead: true, starred: false })
        expect(actual[502]).toMatchObject({ hasRead: false, starred: true })
        expect(unread.size).toBe(501)
    } finally {
        jest.restoreAllMocks()
        db.itemsDB.close()
    }
})
