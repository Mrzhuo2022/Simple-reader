// Unit tests for the AI handler of the article view. The webview and the AI
// client are replaced by test doubles; everything else is the real code.
jest.mock("../article-scripts", () => {
    // Marker strings instead of real script source, so the fake webview can
    // tell the requests apart.
    const marker =
        (name: string) =>
        (...args: unknown[]) =>
            `${name}:${JSON.stringify(args)}`
    return {
        getCleanupTranslationsScript: marker("cleanup"),
        getTranslationSpinnerScript: marker("spinner"),
        getMarkParagraphsScript: marker("mark"),
        getFailedRetryFlagScript: marker("retryFlag"),
        getInjectSummaryScript: marker("injectSummary"),
        getSetSummaryVisibilityScript: marker("summaryVisibility"),
        getInjectTitleTranslationScript: marker("injectTitle"),
        getInsertTranslationsBatchScript: marker("insert"),
        getAppendGlobalTranslationScript: marker("appendGlobal"),
        getSetTranslationVisibilityScript: marker("translationVisibility"),
        getWaitForArticleReadyScript: marker("waitReady"),
        getRootHTMLScript: marker("rootHTML"),
        getArticlePlainTextScript: marker("plainText"),
    }
})
jest.mock("../../scripts/models/services/aiClient", () => ({
    ...jest.requireActual("../../scripts/models/services/aiClient"),
    summarizeArticle: jest.fn(),
    translateText: jest.fn(),
    translateTextByParagraph: jest.fn(),
}))

import {
    summarizeArticle,
    translateText,
    translateTextByParagraph,
} from "../../scripts/models/services/aiClient"
import { ArticleAIHandler, ArticleAIState, ExtendedAiConfig } from "../article-ai"
import { RSSItem } from "../../scripts/models/item"
import { RSSSource } from "../../scripts/models/source"

const mockSummary = summarizeArticle as jest.Mock
const mockTranslateText = translateText as jest.Mock
const mockByParagraph = translateTextByParagraph as jest.Mock
const mockConfigs = window.settings.getAIConfigs as jest.Mock

/** Every script the handler asked the webview to run. */
const scripts: string[] = []
/** What the page reports as its paragraphs (their HTML). */
let paragraphs: string[] = []
const executeScript = jest.fn(async (code: string): Promise<unknown> => {
    scripts.push(code)
    if (code.startsWith("waitReady:")) return true
    if (code.startsWith("mark:")) return paragraphs
    if (code.startsWith("plainText:")) return ""
    if (code.startsWith("retryFlag:")) return false
    return true
})

function createState(): ArticleAIState {
    return {
        aiSummary: "",
        aiSummaryLoading: false,
        showSummary: false,
        showTranslation: false,
        titleTranslation: "",
        aiTranslation: [],
        translationLoading: false,
        translationProgress: 0,
        translationTotal: 0,
        translationRunId: 0,
    }
}

const handlers: ArticleAIHandler[] = []

function createHandler(configs: Partial<ExtendedAiConfig> = {}, item: Partial<RSSItem> = {}) {
    const state = createState()
    let currentItem = {
        _id: 7,
        source: 1,
        title: "Title",
        link: "https://a.com/1",
        content: "",
        snippet: "",
        date: new Date(0),
    } as RSSItem
    const handler = new ArticleAIHandler(
        { executeScript } as unknown as ConstructorParameters<typeof ArticleAIHandler>[0],
        () => currentItem,
        () => ({ sid: 1, name: "A" } as RSSSource),
        () => ({ ...state }),
        partial => Object.assign(state, partial)
    )
    handlers.push(handler)
    mockConfigs.mockReturnValue({
        enabled: true,
        apiKey: "key",
        baseUrl: "https://api.x.com/v1",
        defaultModel: "model",
        translateWhen: "always",
        translateTarget: "zh",
        ...configs,
    })
    if (Object.keys(item).length) currentItem = { ...currentItem, ...item } as RSSItem
    return {
        handler,
        state,
        showItem: (next: RSSItem) => {
            currentItem = next
        },
    }
}

/** Behaves like the real client: translates every paragraph except the skipped ones. */
mockByParagraph.mockImplementation(
    async (
        _config: unknown,
        texts: string[],
        onTranslated?: (i: number, t: string) => void,
        _signal?,
        _lang?,
        skip?: Set<number>
    ) => {
        const results = texts.map(original => ({ original, translated: "" }))
        for (let i = 0; i < texts.length; i++) {
            if (skip?.has(i)) continue
            results[i].translated = `译${i}`
            onTranslated?.(i, `译${i}`)
        }
        return results
    }
)

const longContent = "一".repeat(80)
/** maybeAutoRunAI() starts its work without awaiting it; let it finish. */
const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

beforeEach(() => {
    scripts.length = 0
    paragraphs = ["<p>A</p>", "<p>B</p>", "<p>C</p>"]
    mockSummary.mockReset()
    mockTranslateText.mockReset().mockResolvedValue("标题")
    mockByParagraph.mockClear()
    window.alert = jest.fn()
    jest.spyOn(console, "warn").mockImplementation()
    ;(window.settings as unknown as Record<string, jest.Mock>).saveAITranslation = jest.fn()
    ;(window.settings as unknown as Record<string, jest.Mock>).saveTitleTranslation = jest.fn()
    ;(window.settings as unknown as Record<string, jest.Mock>).saveAISummary = jest.fn()
})

afterEach(() => {
    for (const handler of handlers.splice(0)) handler.cleanup()
    jest.restoreAllMocks()
})

describe("summary — automatic runs must not interrupt the user", () => {
    it("does not alert for an article without content", async () => {
        const { handler } = createHandler({ autoSummary: true })
        await handler.maybeAutoRunAI()
        await settle()
        expect(mockSummary).not.toHaveBeenCalled()
        expect(window.alert).not.toHaveBeenCalled()
    })

    it("does not alert when the API fails", async () => {
        mockSummary.mockRejectedValue(new Error("401 Unauthorized"))
        const { handler, state } = createHandler({ autoSummary: true }, { content: longContent })
        await handler.maybeAutoRunAI()
        await settle()
        expect(window.alert).not.toHaveBeenCalled()
        expect(state.aiSummaryLoading).toBe(false)
        expect(state.showSummary).toBe(false)
    })

    it("still produces and shows the summary when the API works", async () => {
        mockSummary.mockResolvedValue("摘要")
        const { handler, state } = createHandler({ autoSummary: true }, { content: longContent })
        await handler.maybeAutoRunAI()
        await settle()
        expect(state.aiSummary).toBe("摘要")
        expect(state.showSummary).toBe(true)
        expect(window.alert).not.toHaveBeenCalled()
    })
})

describe("summary — manual runs keep their alerts", () => {
    it("alerts for an article without content", async () => {
        const { handler, state } = createHandler()
        await handler.generateSummary()
        expect(window.alert).toHaveBeenCalledTimes(1)
        expect(state.aiSummaryLoading).toBe(false)
    })

    it("alerts when the API fails", async () => {
        mockSummary.mockRejectedValue(new Error("401 Unauthorized"))
        const { handler, state } = createHandler({}, { content: longContent })
        await handler.generateSummary()
        expect(window.alert).toHaveBeenCalledTimes(1)
        expect(String((window.alert as jest.Mock).mock.calls[0][0])).toContain("401 Unauthorized")
        expect(state.aiSummaryLoading).toBe(false)
    })
})

describe("summary — results of a run that no longer matters", () => {
    it("neither alerts nor changes state after the user opened another article", async () => {
        let fail!: (err: Error) => void
        mockSummary.mockReturnValue(new Promise((_, reject) => (fail = reject)))
        const { handler, state, showItem } = createHandler({}, { content: longContent })
        const run = handler.generateSummary()
        await Promise.resolve()
        showItem({ _id: 8, title: "Other", content: "", snippet: "", link: "" } as RSSItem)
        fail(new Error("500"))
        await run

        expect(window.alert).not.toHaveBeenCalled()
        expect(state.aiSummaryLoading).toBe(true) // left to the other article's state reset
    })
})

describe("translation — what reaches the AI client", () => {
    it("passes the custom prompt and the advanced limits for the body", async () => {
        const { handler } = createHandler({
            prompts: { translation: "TRANSLATE MY WAY" },
            concurrency: 3,
            maxParagraphsPerRequest: 4,
            maxTextLengthPerRequest: 900,
        })
        await handler.translateArticle()

        expect(mockByParagraph).toHaveBeenCalledTimes(1)
        // All of these used to be dropped on the way to the client.
        expect(mockByParagraph.mock.calls[0][0]).toMatchObject({
            baseUrl: "https://api.x.com/v1",
            apiKey: "key",
            defaultModel: "model",
            prompts: { translation: "TRANSLATE MY WAY" },
            concurrency: 3,
            maxParagraphsPerRequest: 4,
            maxTextLengthPerRequest: 900,
        })
    })

    it("requests every paragraph on a normal run", async () => {
        const { handler, state } = createHandler()
        await handler.translateArticle()
        expect(mockByParagraph.mock.calls[0][1]).toEqual(["<p>A</p>", "<p>B</p>", "<p>C</p>"])
        // Nothing is skipped on a normal run.
        expect((mockByParagraph.mock.calls[0][5] as Set<number>).size).toBe(0)
        expect(state.aiTranslation.map(t => t.translated)).toEqual(["译0", "译1", "译2"])
        expect(state.translationLoading).toBe(false)
    })

    it("only re-requests the failed paragraphs on retry and carries the others over", async () => {
        const { handler, state } = createHandler()
        state.aiTranslation = [
            { original: "<p>A</p>", translated: "甲" },
            { original: "<p>B</p>", translated: "[翻译失败]" },
            { original: "<p>C</p>", translated: "丙" },
        ]
        state.titleTranslation = "原标题的译文"

        await handler.translateArticle(undefined, { retryFailed: true })

        expect([...(mockByParagraph.mock.calls[0][5] as Set<number>)]).toEqual([0, 2])
        // Slots follow the page's paragraph order; only B was translated again.
        expect(state.aiTranslation).toEqual([
            { original: "<p>A</p>", translated: "甲" },
            { original: "<p>B</p>", translated: "译1" },
            { original: "<p>C</p>", translated: "丙" },
        ])
        // The carried-over paragraphs are put back into the page (the retry
        // starts by removing every translation element).
        const reinserted = scripts.filter(s => s.startsWith("insert:"))
        expect(reinserted).toHaveLength(2)
        expect(reinserted[0]).toContain("甲")
        expect(reinserted[0]).toContain("丙")
        expect(reinserted[0]).not.toContain("[翻译失败]")
        expect(mockTranslateText).not.toHaveBeenCalled()
        expect(state.titleTranslation).toBe("原标题的译文")
    })

    it("re-translates a carried paragraph whose text changed in the page", async () => {
        const { handler, state } = createHandler()
        state.aiTranslation = [{ original: "<p>old</p>", translated: "旧" }]
        paragraphs = ["<p>new</p>"]

        await handler.translateArticle(undefined, { retryFailed: true })

        expect(mockByParagraph.mock.calls[0][5].size).toBe(0)
        expect(state.aiTranslation).toEqual([{ original: "<p>new</p>", translated: "译0" }])
    })
})

describe("translation — automatic runs must not interrupt the user", () => {
    it("stops before touching the webview when the article changes while waiting", async () => {
        const { handler } = createHandler()
        let release!: (ready: boolean) => void
        executeScript.mockImplementationOnce(() => new Promise(resolve => (release = resolve)))
        const pending = handler.translateArticle()
        handler.cleanup()
        release(true)
        await pending

        expect(scripts).toEqual([])
        expect(mockByParagraph).not.toHaveBeenCalled()
    })

    it("does not alert when the page cannot be scripted", async () => {
        const { handler, state } = createHandler({ autoTranslateImmersive: true })
        executeScript.mockImplementationOnce(async () => {
            throw new Error("webview gone")
        })

        await handler.maybeAutoRunAI()
        await settle()

        expect(window.alert).not.toHaveBeenCalled()
        expect(state.translationLoading).toBe(false)
    })

    it("alerts on a manual run under the same failure", async () => {
        const { handler } = createHandler()
        executeScript.mockImplementationOnce(async () => {
            throw new Error("webview gone")
        })

        await handler.translateArticle()

        expect(window.alert).toHaveBeenCalledTimes(1)
    })
})
