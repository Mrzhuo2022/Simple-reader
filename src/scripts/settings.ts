import * as db from "./db"
import type lf from "lovefield"
import { IPartialTheme, loadTheme } from "@fluentui/react"
import locales from "./i18n/_locales"
import { ThemeSettings } from "../schema-types"
import intl from "react-intl-universal"
import { SourceTextDirection, type SourceFetchHealth } from "./models/source"
import { normalizeReadingProgress } from "./models/item"

const lightTheme: IPartialTheme = {
    defaultFontStyle: {
        fontFamily: '"Segoe UI", "Source Han Sans Regular", sans-serif',
    },
}
const darkTheme: IPartialTheme = {
    ...lightTheme,
    palette: {
        neutralLighterAlt: "#282828",
        neutralLighter: "#313131",
        neutralLight: "#3f3f3f",
        neutralQuaternaryAlt: "#484848",
        neutralQuaternary: "#4f4f4f",
        neutralTertiaryAlt: "#6d6d6d",
        neutralTertiary: "#c8c8c8",
        neutralSecondary: "#d0d0d0",
        neutralSecondaryAlt: "#d2d0ce",
        neutralPrimaryAlt: "#dadada",
        neutralPrimary: "#ffffff",
        neutralDark: "#f4f4f4",
        black: "#f8f8f8",
        white: "#1f1f1f",
        themePrimary: "#3a96dd",
        themeLighterAlt: "#020609",
        themeLighter: "#091823",
        themeLight: "#112d43",
        themeTertiary: "#235a85",
        themeSecondary: "#3385c3",
        themeDarkAlt: "#4ba0e1",
        themeDark: "#65aee6",
        themeDarker: "#8ac2ec",
        accent: "#3a96dd",
    },
}

export function setThemeDefaultFont(locale: string) {
    switch (locale) {
        case "zh-CN":
            lightTheme.defaultFontStyle.fontFamily =
                '"Segoe UI", "Source Han Sans SC Regular", "Microsoft YaHei", sans-serif'
            break
        case "zh-TW":
            lightTheme.defaultFontStyle.fontFamily =
                '"Segoe UI", "Source Han Sans TC Regular", "Microsoft JhengHei", sans-serif'
            break
        case "ja":
            lightTheme.defaultFontStyle.fontFamily =
                '"Segoe UI", "Source Han Sans JP Regular", "Yu Gothic UI", sans-serif'
            break
        case "ko":
            lightTheme.defaultFontStyle.fontFamily =
                '"Segoe UI", "Source Han Sans KR Regular", "Malgun Gothic", sans-serif'
            break
        default:
            lightTheme.defaultFontStyle.fontFamily =
                '"Segoe UI", "Source Han Sans Regular", sans-serif'
    }
    darkTheme.defaultFontStyle.fontFamily = lightTheme.defaultFontStyle.fontFamily
    applyThemeSettings()
}
export function setThemeSettings(theme: ThemeSettings) {
    window.settings.setThemeSettings(theme)
    applyThemeSettings()
}
export function getThemeSettings(): ThemeSettings {
    return window.settings.getThemeSettings()
}
export function applyThemeSettings() {
    loadTheme(window.settings.shouldUseDarkColors() ? darkTheme : lightTheme)
}
window.settings.addThemeUpdateListener(shouldDark => {
    loadTheme(shouldDark ? darkTheme : lightTheme)
})

export function getCurrentLocale() {
    let locale = window.settings.getCurrentLocale()
    if (locale in locales) return locale
    locale = locale.split("-")[0]
    return locale in locales ? locale : "en-US"
}

export async function exportAll() {
    const filters = [{ name: intl.get("app.frData"), extensions: ["frdata"] }]
    const write = await window.utils.showSaveDialog(filters, "*/Simple_Reader_Backup.frdata")
    if (write) {
        const output = await window.settings.getAll()
        output["lovefield"] = {
            sources: await db.sourcesDB.select().from(db.sources).exec(),
            items: await db.itemsDB.select().from(db.items).exec(),
        }
        write(JSON.stringify(output), intl.get("settings.writeError"))
    }
}

/**
 * Replace a table's contents in one transaction: a failed insert then rolls
 * back its own delete instead of leaving the table empty.
 */
async function replaceTable(database: lf.Database, table: lf.schema.Table, rows: lf.Row[]) {
    const queries: lf.query.Builder[] = [database.delete().from(table)]
    if (rows.length > 0) queries.push(database.insert().into(table).values(rows))
    await database.createTransaction().exec(queries)
}

function invalidBackup(): Error {
    return new Error(intl.get("app.invalidBackup"))
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

function backupDate(value: unknown): Date {
    if (value instanceof Date && Number.isFinite(value.getTime())) return value
    if (typeof value !== "string" && typeof value !== "number") throw invalidBackup()
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) throw invalidBackup()
    return date
}

function backupFetchHealth(value: unknown): SourceFetchHealth | null {
    if (!isRecord(value) || typeof value.checkedAt !== "number" ||
        !Number.isFinite(new Date(value.checkedAt).getTime()) || value.checkedAt < 0 ||
        typeof value.failures !== "number" || !Number.isSafeInteger(value.failures) ||
        value.failures < 0) return null
    const { checkedAt, failures, failure } = value
    if (!failures) return { checkedAt, failures }
    if (isRecord(failure)) {
        if (failure.kind === "network" || failure.kind === "parse") {
            return { checkedAt, failures, failure: { kind: failure.kind } }
        }
        if (failure.kind === "http" && typeof failure.status === "number" &&
            Number.isInteger(failure.status) && failure.status >= 100 && failure.status <= 599) {
            return { checkedAt, failures, failure: { kind: "http", status: failure.status } }
        }
    }
    return { checkedAt, failures, failure: { kind: "unknown" } }
}

/** Read the line-based NeDB backup without writing to the live legacy database. */
function readLegacyRows(value: unknown): Record<string, unknown>[] {
    if (typeof value !== "string") throw invalidBackup()
    const rows = new Map<string, Record<string, unknown>>()
    for (const line of value.split("\n")) {
        if (!line.trim()) continue
        const row: unknown = JSON.parse(line, (_, entry) =>
            isRecord(entry) && typeof entry.$$date === "number" ? new Date(entry.$$date) : entry
        )
        if (!isRecord(row)) throw invalidBackup()
        if (row.$$indexCreated || row.$$indexRemoved) continue
        if (typeof row._id !== "string" || !row._id) throw invalidBackup()
        if (row.$$deleted === true) rows.delete(row._id)
        else rows.set(row._id, row)
    }
    return [...rows.values()]
}

function prepareBackup(configs: Record<string, unknown>) {
    const legacy = configs.lovefield === undefined
    let backup = configs.lovefield
    if (legacy) {
        if (!isRecord(configs.nedb)) throw invalidBackup()
        backup = {
            sources: readLegacyRows(configs.nedb.sources),
            items: readLegacyRows(configs.nedb.items),
        }
    }
    if (!isRecord(backup) || !Array.isArray(backup.sources) || !Array.isArray(backup.items)) {
        throw invalidBackup()
    }

    const sids = new Set<number>()
    const urls = new Set<string>()
    const sources = backup.sources.map(source => {
        if (!isRecord(source)) throw invalidBackup()
        const { sid, url, name } = source
        if (
            typeof sid !== "number" ||
            !Number.isSafeInteger(sid) ||
            sids.has(sid) ||
            typeof url !== "string" ||
            !url.trim() ||
            urls.has(url) ||
            typeof name !== "string"
        )
            throw invalidBackup()
        sids.add(sid)
        urls.add(url)
        return db.sources.createRow({
            ...source,
            lastFetched: backupDate(source.lastFetched),
            fetchHealth: backupFetchHealth(source.fetchHealth),
            openTarget: source.openTarget ?? 0,
            fetchFrequency: source.fetchFrequency ?? 0,
            textDir: source.textDir ?? SourceTextDirection.LTR,
            hidden: source.hidden ?? false,
            serviceRef: source.serviceRef == null ? null : String(source.serviceRef),
        })
    })

    const ids = new Set<number>()
    const items = backup.items.map((item, index) => {
        if (!isRecord(item)) throw invalidBackup()
        const id = legacy ? index + 1 : item._id
        if (
            typeof id !== "number" ||
            !Number.isSafeInteger(id) ||
            ids.has(id) ||
            typeof item.source !== "number" ||
            !sids.has(item.source)
        )
            throw invalidBackup()
        ids.add(id)
        const date = backupDate(item.date)
        return db.items.createRow({
            ...item,
            _id: id,
            date,
            fetchedDate: backupDate(item.fetchedDate ?? date),
            readLaterAt: item.readLaterAt == null ? null : backupDate(item.readLaterAt),
            readingProgress: normalizeReadingProgress(item.readingProgress),
            fullReadingProgress: normalizeReadingProgress(item.fullReadingProgress),
            title: item.title ?? intl.get("nav.untitled"),
            link: item.link ?? "",
            content: item.content ?? "",
            snippet: item.snippet ?? "",
            hasRead: item.hasRead ?? false,
            starred: item.starred ?? false,
            hidden: item.hidden ?? false,
            notify: item.notify ?? false,
            serviceRef: item.serviceRef == null ? null : String(item.serviceRef),
        })
    })
    return { sources, items }
}

export async function importAll() {
    const filters = [{ name: intl.get("app.frData"), extensions: ["frdata"] }]
    const data = await window.utils.showOpenDialog(filters)
    if (data == null) return true
    const confirmed = await window.utils.showMessageBox(
        intl.get("app.restore"),
        intl.get("app.confirmImport"),
        intl.get("confirm"),
        intl.get("cancel"),
        true,
        "warning"
    )
    if (!confirmed) return true
    let configs: unknown
    let backup: ReturnType<typeof prepareBackup>
    try {
        configs = JSON.parse(data)
        if (!isRecord(configs)) throw invalidBackup()
        backup = prepareBackup(configs)
    } catch {
        throw invalidBackup()
    }

    const settings = { ...configs }
    delete settings.lovefield
    delete settings.nedb
    delete settings.useNeDB
    const oldSources = await db.sourcesDB.select().from(db.sources).exec()
    const oldItems = await db.itemsDB.select().from(db.items).exec()
    let sourcesReplaced = false
    let itemsReplaced = false
    try {
        await replaceTable(db.sourcesDB, db.sources, backup.sources)
        sourcesReplaced = true
        await replaceTable(db.itemsDB, db.items, backup.items)
        itemsReplaced = true
        await window.settings.setAll(settings)
    } catch (error) {
        // Lovefield uses separate databases for sources and items. Restore any
        // committed table if a later write or the settings import fails.
        try {
            if (sourcesReplaced) {
                await replaceTable(
                    db.sourcesDB,
                    db.sources,
                    oldSources.map(row => db.sources.createRow(row))
                )
            }
        } finally {
            if (itemsReplaced) {
                await replaceTable(
                    db.itemsDB,
                    db.items,
                    oldItems.map(row => db.items.createRow(row))
                )
            }
        }
        throw error
    }
    return false
}
