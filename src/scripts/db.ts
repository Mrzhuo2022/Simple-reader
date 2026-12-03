import intl from "react-intl-universal"
import lf from "lovefield"
import { RSSSource } from "./models/source"
import { RSSItem } from "./models/item"

const sdbSchema = lf.schema.create("sourcesDB", 5)
sdbSchema
    .createTable("sources")
    .addColumn("sid", lf.Type.INTEGER)
    .addPrimaryKey(["sid"], false)
    .addColumn("url", lf.Type.STRING)
    .addColumn("iconurl", lf.Type.STRING)
    .addColumn("name", lf.Type.STRING)
    .addColumn("openTarget", lf.Type.NUMBER)
    .addColumn("lastFetched", lf.Type.DATE_TIME)
    .addColumn("serviceRef", lf.Type.STRING)
    .addColumn("fetchFrequency", lf.Type.NUMBER)
    .addColumn("rules", lf.Type.OBJECT)
    .addColumn("textDir", lf.Type.NUMBER)
    .addColumn("hidden", lf.Type.BOOLEAN)
    .addColumn("image", lf.Type.STRING)
    .addColumn("fetchHealth", lf.Type.OBJECT)
    .addNullable(["iconurl", "serviceRef", "rules", "image", "fetchHealth"])
    .addIndex("idxURL", ["url"], true)

const idbSchema = lf.schema.create("itemsDB", 8)
idbSchema
    .createTable("items")
    .addColumn("_id", lf.Type.INTEGER)
    .addPrimaryKey(["_id"], true)
    .addColumn("source", lf.Type.INTEGER)
    .addColumn("guid", lf.Type.STRING)
    .addColumn("title", lf.Type.STRING)
    .addColumn("link", lf.Type.STRING)
    .addColumn("date", lf.Type.DATE_TIME)
    .addColumn("fetchedDate", lf.Type.DATE_TIME)
    .addColumn("thumb", lf.Type.STRING)
    .addColumn("content", lf.Type.STRING)
    .addColumn("snippet", lf.Type.STRING)
    .addColumn("creator", lf.Type.STRING)
    .addColumn("hasRead", lf.Type.BOOLEAN)
    .addColumn("starred", lf.Type.BOOLEAN)
    .addColumn("hidden", lf.Type.BOOLEAN)
    .addColumn("notify", lf.Type.BOOLEAN)
    .addColumn("autoTranslate", lf.Type.BOOLEAN)
    .addColumn("autoSummarize", lf.Type.BOOLEAN)
    .addColumn("autoFullText", lf.Type.BOOLEAN)
    .addColumn("serviceRef", lf.Type.STRING)
    .addColumn("enclosure", lf.Type.OBJECT)
    .addColumn("readLaterAt", lf.Type.DATE_TIME)
    .addColumn("readingProgress", lf.Type.NUMBER)
    .addColumn("fullReadingProgress", lf.Type.NUMBER)
    .addNullable([
        "guid",
        "thumb",
        "creator",
        "serviceRef",
        "autoTranslate",
        "autoSummarize",
        "autoFullText",
        "enclosure",
        "readLaterAt",
        "readingProgress",
        "fullReadingProgress",
    ])
    .addIndex("idxDate", ["date"], false, lf.Order.DESC)
    .addIndex("idxService", ["serviceRef"], false)
    .addIndex("idxSource", ["source"], false)
    .addIndex("idxGuid", ["guid"], false)
    .addIndex("idxReadLater", ["readLaterAt"], false, lf.Order.DESC)

export let sourcesDB: lf.Database
export let sources: lf.schema.Table
export let itemsDB: lf.Database
export let items: lf.schema.Table

async function onUpgradeSourceDB(rawDb: lf.raw.BackStore) {
    const version = rawDb.getVersion()
    if (version < 2) {
        await rawDb.addTableColumn("sources", "textDir", 0)
    }
    if (version < 3) {
        await rawDb.addTableColumn("sources", "hidden", false)
    }
    if (version < 4) {
        // v4 adds the feed-level image column (podcast logo). Pre-existing
        // sources get null and are populated on the next metadata fetch.
        await rawDb.addTableColumn("sources", "image", null)
    }
    if (version < 5) await rawDb.addTableColumn("sources", "fetchHealth", null)
}

async function onUpgradeItemDB(rawDb: lf.raw.BackStore) {
    const version = rawDb.getVersion()
    if (version < 2) {
        await rawDb.addTableColumn("items", "autoTranslate", null)
        await rawDb.addTableColumn("items", "autoSummarize", null)
    }
    if (version < 3) {
        await rawDb.addTableColumn("items", "autoFullText", null)
    }
    // v4 adds the idxSource index. lovefield cannot add an index to an existing
    // db via the raw BackStore API (it only supports addTableColumn), so there
    // is no data migration to perform here — lovefield reconciles index
    // metadata against the new schema on connect. Existing rows are preserved.
    if (version < 5) {
        // v5 adds the enclosure column for podcast/media support. Pre-existing
        // items get a null enclosure; new items populate it at parse time.
        await rawDb.addTableColumn("items", "enclosure", null)
    }
    if (version < 6) {
        // v6 adds the guid column for guid-based deduplication. Migrated
        // rows stay null and keep matching through the legacy title+date
        // identity (see checkItems in models/source).
        await rawDb.addTableColumn("items", "guid", null)
    }
    // v7 changes only the index definitions, which Lovefield rebuilds from the rows.
    if (version < 8) {
        await rawDb.addTableColumn("items", "readLaterAt", null)
        await rawDb.addTableColumn("items", "readingProgress", null)
        await rawDb.addTableColumn("items", "fullReadingProgress", null)
    }
}

export async function init() {
    const [sourceDatabase, itemDatabase] = await Promise.all([
        sdbSchema.connect({ onUpgrade: onUpgradeSourceDB }),
        idbSchema.connect({ onUpgrade: onUpgradeItemDB }),
    ])
    sourcesDB = sourceDatabase
    sources = sourcesDB.getSchema().table("sources")
    itemsDB = itemDatabase
    items = itemsDB.getSchema().table("items")
    if (window.settings.getNeDBStatus()) {
        await migrateNeDB()
    }
}

async function migrateNeDB() {
    try {
        // The maintained nedb fork (fixes GHSA-339j-hqgx-qrrx) is imported
        // lazily: the legacy migration runs at most once per install, and
        // the fork plus its localforage dependency would otherwise sit in
        // the startup bundle (~200 KB) as dead weight forever after.
        const { default: Datastore } = await import("@seald-io/nedb")
        const sdb = new Datastore<RSSSource>({
            filename: "sources",
            autoload: true,
            onload: err => {
                if (err) console.error(err)
            },
        })
        const idb = new Datastore<RSSItem>({
            filename: "items",
            autoload: true,
            onload: err => {
                if (err) console.error(err)
            },
        })
        const sourceDocs = await new Promise<RSSSource[]>(resolve => {
            sdb.find({}, (_, docs) => {
                resolve(docs)
            })
        })
        const itemDocs = await new Promise<RSSItem[]>(resolve => {
            idb.find({}, (_, docs) => {
                resolve(docs)
            })
        })
        const sRows = sourceDocs.map(doc => {
            if (doc.serviceRef !== undefined) doc.serviceRef = String(doc.serviceRef)
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { _id, ...sourceData } = doc as typeof doc & { _id?: unknown }
            if (!sourceData.fetchFrequency) sourceData.fetchFrequency = 0
            sourceData.textDir = 0
            sourceData.hidden = false
            // Old nedb docs predate the image column; default to null so the
            // row shape matches the v4 schema.
            if (sourceData.image === undefined) sourceData.image = null
            return sources.createRow(sourceData)
        })
        const iRows = itemDocs.map(doc => {
            if (doc.serviceRef !== undefined) doc.serviceRef = String(doc.serviceRef)
            if (!doc.title) doc.title = intl.get("nav.untitled")
            if (!doc.content) doc.content = ""
            if (!doc.snippet) doc.snippet = ""
            delete doc._id
            doc.starred = Boolean(doc.starred)
            doc.hidden = Boolean(doc.hidden)
            doc.notify = Boolean(doc.notify)
            doc.readLaterAt = null
            return items.createRow(doc)
        })
        await Promise.all([
            sourcesDB.insert().into(sources).values(sRows).exec(),
            itemsDB.insert().into(items).values(iRows).exec(),
        ])
        window.settings.setNeDBStatus(false)
        sdb.remove({}, { multi: true }, () => {
            sdb.persistence.compactDatafile()
        })
        idb.remove({}, { multi: true }, () => {
            idb.persistence.compactDatafile()
        })
    } catch (err) {
        window.utils.showErrorBox(
            "An error has occured during update. Please report this error on GitHub.",
            String(err)
        )
        window.utils.closeWindow()
    }
}
