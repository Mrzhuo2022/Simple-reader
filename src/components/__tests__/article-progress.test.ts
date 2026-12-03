import { getReadingProgressScript, getReadingProgressSnapshotScript } from "../article-scripts"

it("captures the current scroll position before the trailing progress timer fires", () => {
    const channel = "progress:test:"
    const el = document.documentElement
    Object.defineProperties(el, {
        clientHeight: { value: 600, configurable: true },
        scrollHeight: { value: 1600, configurable: true },
    })
    jest.useFakeTimers()
    const debug = jest.spyOn(console, "debug").mockImplementation(() => {})
    try {
        el.scrollTop = 0
        window.eval(getReadingProgressScript(channel))
        el.scrollTop = 200
        window.dispatchEvent(new Event("scroll"))
        el.scrollTop = 560
        window.dispatchEvent(new Event("scroll"))
        expect(debug.mock.calls).toEqual([["progress:test:1:200"]])

        expect(window.eval(getReadingProgressSnapshotScript("other-document"))).toBeNull()
        expect(window.eval(getReadingProgressSnapshotScript(channel))).toEqual({
            position: 0.56,
            revision: 2,
        })
        jest.advanceTimersByTime(200)
        expect(debug).toHaveBeenCalledTimes(1)

        el.scrollTop = 580
        window.dispatchEvent(new Event("scroll"))
        expect(debug).toHaveBeenLastCalledWith("progress:test:3:580")
    } finally {
        window.eval("window.readerProgressCleanup?.()")
        document.getElementById("ai-reading-progress")?.remove()
        el.scrollTop = 0
        Reflect.deleteProperty(el, "clientHeight")
        Reflect.deleteProperty(el, "scrollHeight")
        debug.mockRestore()
        jest.useRealTimers()
    }
})
