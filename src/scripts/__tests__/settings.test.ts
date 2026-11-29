// A recording stand-in for lovefield: every method call is noted as a path
// ("sourcesDB.delete.from.exec"), and exec() resolves without touching disk.
const mockCalls: { db: string; path: string; queries: string[] }[] = []
const mockPaths = new WeakMap<object, string>()
let mockFailedDatabase: string | undefined

function mockChain(db: string, path: string[] = [db]): unknown {
    // A function target keeps the proxy callable; "then" is hidden so the
    // chains are never mistaken for promises.
    const proxy: unknown = new Proxy(() => undefined, {
        get: (_target, prop: string) =>
            prop === "then" ? undefined : mockChain(db, [...path, prop]),
        apply: (_target, _this, args: unknown[]) => {
            if (path[path.length - 1] === "exec") {
                if (path.includes("select")) return Promise.resolve([])
                const first = args[0]
                mockCalls.push({
                    db,
                    path: path.join("."),
                    queries: Array.isArray(first)
                        ? first.map(q => mockPaths.get(q as object) || "?")
                        : [],
                })
                if (mockFailedDatabase === db) return Promise.reject(new Error("Write failed"))
            }
            return mockChain(db, path)
        },
    })
    mockPaths.set(proxy as object, path.join("."))
    return proxy
}

jest.mock("../db", () => ({
    __esModule: true,
    sources: { createRow: (row: unknown) => row },
    items: { createRow: (row: unknown) => row },
    sourcesDB: mockChain("sourcesDB"),
    itemsDB: mockChain("itemsDB"),
}))

import { importAll } from "../settings"

const mockOpenDialog = window.utils.showOpenDialog as jest.Mock
const mockSetAll = window.settings.setAll as jest.Mock

const validBackup = {
    theme: "dark",
    lovefield: {
        sources: [
            {
                sid: 1,
                url: "https://a.com/feed",
                name: "A",
                openTarget: 0,
                fetchFrequency: 0,
                lastFetched: "2026-01-01T00:00:00Z",
            },
        ],
        items: [
            { _id: 1, source: 1, title: "One", date: "2026-01-01T00:00:00Z" },
            { _id: 2, source: 1, title: "Two", date: "2026-01-01T00:00:00Z" },
        ],
    },
}

function backupWith(data: unknown) {
    mockOpenDialog.mockResolvedValue(typeof data === "string" ? data : JSON.stringify(data))
}

/** Import must fail before any database statement runs. */
async function expectRejectedUntouched(data: unknown) {
    backupWith(data)
    await expect(importAll()).rejects.toThrow("not a valid backup")
    expect(mockCalls).toEqual([])
    expect(mockSetAll).not.toHaveBeenCalled()
}

beforeEach(() => {
    mockCalls.length = 0
    mockFailedDatabase = undefined
    mockOpenDialog.mockReset()
    mockSetAll.mockReset()
})

describe("importAll", () => {
    it("does nothing when the user cancels the file dialog", async () => {
        mockOpenDialog.mockResolvedValue(null)
        await expect(importAll()).resolves.toBe(true)
        expect(mockCalls).toEqual([])
    })

    it("rejects a file that is not a backup without touching the database", async () => {
        await expectRejectedUntouched({ hello: "world" })
    })

    it("rejects invalid JSON without touching the database", async () => {
        await expectRejectedUntouched("{not json")
    })

    it("rejects a backup without sources or items without touching the database", async () => {
        await expectRejectedUntouched({ lovefield: { sources: [] } })
    })

    it("rejects a backup whose entries are not objects without touching the database", async () => {
        await expectRejectedUntouched({ lovefield: { sources: [null], items: [] } })
    })

    it("rejects duplicate item ids without touching the database", async () => {
        const { items } = validBackup.lovefield
        await expectRejectedUntouched({
            ...validBackup,
            lovefield: { ...validBackup.lovefield, items: [items[0], items[0]] },
        })
    })

    it("rejects duplicate feed URLs and invalid dates before replacing data", async () => {
        const { sources, items } = validBackup.lovefield
        await expectRejectedUntouched({
            lovefield: { sources: [sources[0], { ...sources[0], sid: 2 }], items },
        })
        await expectRejectedUntouched({
            lovefield: { sources, items: [{ ...items[0], date: "invalid" }] },
        })
    })

    it("does not delete data for an unreadable legacy backup", async () => {
        await expectRejectedUntouched({ nedb: { sources: "{oops", items: "" } })
    })

    it("restores a legacy backup through the same database path", async () => {
        const { sources, items } = validBackup.lovefield
        backupWith({
            theme: "light",
            nedb: {
                sources: JSON.stringify({ ...sources[0], _id: "old-source" }),
                items: JSON.stringify({ ...items[0], _id: "old-item", date: { $$date: 123 } }),
            },
        })
        await expect(importAll()).resolves.toBe(false)
        expect(mockCalls.map(call => call.db)).toEqual(["sourcesDB", "itemsDB"])
        expect(mockSetAll).toHaveBeenCalledWith({ theme: "light" })
    })

    it("restores the original sources if the items transaction fails", async () => {
        backupWith(validBackup)
        mockFailedDatabase = "itemsDB"
        await expect(importAll()).rejects.toThrow("Write failed")
        expect(mockCalls.map(call => call.db)).toEqual(["sourcesDB", "itemsDB", "sourcesDB"])
        expect(mockSetAll).not.toHaveBeenCalled()
    })

    it("restores both tables when saving app settings fails", async () => {
        backupWith(validBackup)
        mockSetAll.mockRejectedValueOnce(new Error("Settings write failed"))
        await expect(importAll()).rejects.toThrow("Settings write failed")
        expect(mockCalls.map(call => call.db)).toEqual([
            "sourcesDB",
            "itemsDB",
            "sourcesDB",
            "itemsDB",
        ])
    })

    it("replaces both tables transactionally and hands the settings to main", async () => {
        backupWith(validBackup)
        await expect(importAll()).resolves.toBe(false)

        expect(mockCalls).toEqual([
            {
                db: "sourcesDB",
                path: "sourcesDB.createTransaction.exec",
                queries: ["sourcesDB.delete.from", "sourcesDB.insert.into.values"],
            },
            {
                db: "itemsDB",
                path: "itemsDB.createTransaction.exec",
                queries: ["itemsDB.delete.from", "itemsDB.insert.into.values"],
            },
        ])
        // The imported settings go to main without the database payload.
        expect(mockSetAll).toHaveBeenCalledTimes(1)
        expect(mockSetAll.mock.calls[0][0]).toEqual({ theme: "dark" })
    })

    it("replaces with empty tables when the backup holds none", async () => {
        backupWith({ lovefield: { sources: [], items: [] } })
        await expect(importAll()).resolves.toBe(false)
        expect(mockCalls.map(c => [c.db, c.queries])).toEqual([
            ["sourcesDB", ["sourcesDB.delete.from"]],
            ["itemsDB", ["itemsDB.delete.from"]],
        ])
    })
})
