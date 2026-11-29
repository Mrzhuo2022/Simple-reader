jest.mock("../../db", () => ({ itemsDB: undefined, items: undefined }))

import lf from "lovefield"
import { RSSSource } from "../source"
import type { MyParserItem } from "../../utils"

const db = jest.requireMock<{ itemsDB: lf.Database; items: lf.schema.Table }>("../../db")

it("finds duplicates by GUID and title plus date within the same subscription", async () => {
    const schema = lf.schema.create("rss-dedup-test", 1)
    schema
        .createTable("items")
        .addColumn("_id", lf.Type.INTEGER)
        .addPrimaryKey(["_id"])
        .addColumn("source", lf.Type.INTEGER)
        .addColumn("guid", lf.Type.STRING)
        .addNullable(["guid"])
        .addColumn("title", lf.Type.STRING)
        .addColumn("date", lf.Type.DATE_TIME)
            .addIndex("idxSource", ["source"])
            .addIndex("idxGuid", ["guid"])
        .addIndex("idxDate", ["date"], false, lf.Order.DESC)
    db.itemsDB = await schema.connect({ storeType: lf.schema.DataStoreType.MEMORY })
    db.items = db.itemsDB.getSchema().table("items")
    const date = new Date("2026-01-02T00:00:00Z")
    const stored = [
        { _id: 1, source: 1, guid: "permanent-id", title: "Original", date },
        { _id: 2, source: 1, guid: "old-id", title: "Republished", date },
        { _id: 3, source: 1, guid: null, title: "No GUID", date },
        { _id: 4, source: 2, guid: "shared-id", title: "Other feed", date },
    ]
    const source = new RSSSource("https://example.com/feed", "Feed")
    source.sid = 1

    try {
        await db.itemsDB
            .insert()
            .into(db.items)
            .values(stored.map(row => db.items.createRow(row)))
            .exec()
        const isoDate = date.toISOString()
        const tomorrow = "2026-01-03T00:00:00.000Z"
        const candidate = (title: string, isoDate: string, guid?: string) =>
            ({ title, isoDate, guid } as MyParserItem)
        const items = await RSSSource.checkItems(source, [
            candidate("New title", tomorrow, "permanent-id"),
            candidate("Republished", isoDate, "new-id"),
            candidate("No GUID", isoDate),
            candidate("Other feed", isoDate, "shared-id"),
            candidate("Other feed duplicate", tomorrow, "shared-id"),
            candidate("No GUID", tomorrow),
            candidate("No GUID", tomorrow),
        ])
        expect(items.map(({ title, guid, date }) => [title, guid, date.toISOString()])).toEqual([
            ["Other feed", "shared-id", isoDate],
            ["No GUID", undefined, tomorrow],
        ])
    } finally {
        db.itemsDB.close()
    }
})
