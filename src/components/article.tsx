import * as React from "react"
import intl from "react-intl-universal"
import { renderToString } from "react-dom/server"
import {
    RSSItem,
    isAudioEnclosure,
    normalizeReadingProgress,
    readReadingProgress,
    saveReadingProgress,
} from "../scripts/models/item"
import {
    Stack,
    CommandBarButton,
    IContextualMenuProps,
    FocusZone,
    ContextualMenuItemType,
    Spinner,
    Icon,
    Link,
} from "@fluentui/react"
import SourceIcon from "./utils/source-icon"
import { RSSSource, SourceOpenTarget, SourceTextDirection } from "../scripts/models/source"
import { shareSubmenu } from "./context-menu"
import {
    platformCtrl,
    decodeFetchResponse,
    matchShortcut,
    isTypingInWebpage,
    urlTest,
} from "../scripts/utils"
import { getEffectiveItem as buildEffectiveItem } from "./utils/effective-item"
import { ArticleAIHandler, ArticleAIState } from "./article-ai"
import * as ArticleScripts from "./article-scripts"

const FONT_SIZE_OPTIONS = [12, 13, 14, 15, 16, 17, 18, 19, 20]

interface ArticleProps {
    item: RSSItem
    source: RSSSource
    locale: string
    shortcuts: (item: RSSItem, e: KeyboardEvent) => void
    dismiss: () => void
    offsetItem: (offset: number) => void
    toggleHasRead: (item: RSSItem) => void
    toggleStarred: (item: RSSItem) => void
    toggleReadLater: (item: RSSItem) => void
    toggleHidden: (item: RSSItem) => void
    textMenu: (position: [number, number], text: string, url: string) => void
    imageMenu: (position: [number, number]) => void
    dismissContextMenu: () => void
    updateSourceTextDirection: (source: RSSSource, direction: SourceTextDirection) => void
}

interface ArticleState extends ArticleAIState {
    fontFamily: string
    fontSize: number
    loadWebpage: boolean
    loadFull: boolean
    fullContent: string
    loaded: boolean
    error: boolean
    errorDescription: string
}

class Article extends React.Component<ArticleProps, ArticleState> {
    private webview: Electron.WebviewTag | null = null
    private progressSession: { channel: string; id: number; full: boolean; revision: number } | null = null
    private savingProgress = false
    private aiHandler: ArticleAIHandler | null = null
    private fullContentRequest: AbortController | null = null
    private unmounted: boolean = false
    // Cache for the computed webview src. Building it runs renderToString +
    // encodeURIComponent over the whole article body, so we only recompute when
    // one of the inputs actually changes instead of on every render.
    private articleViewCache: { sig: string; url: string } | null = null

    constructor(props: ArticleProps) {
        super(props)
        this.state = {
            fontFamily: window.settings.getFont(),
            fontSize: window.settings.getFontSize(),
            loadWebpage:
                props.source.openTarget === SourceOpenTarget.Webpage && urlTest(props.item.link),
            loadFull:
                props.source.openTarget === SourceOpenTarget.FullContent &&
                urlTest(props.item.link),
            fullContent: "",
            loaded: false,
            error: false,
            errorDescription: "",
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

    componentDidMount = () => {
        // Bind global webview-related listeners
        window.utils.addWebviewContextListener(this.contextMenuHandler)
        window.utils.addWebviewKeydownListener(this.keyDownHandler)
        window.utils.addWebviewErrorListener(this.webviewError)
        this.initWebviewReference()
        this.initAIHandler()
        if (this.state.loadFull) void this.loadFull()

        const effectiveItem = this.getEffectiveItem()
        if (effectiveItem.autoFullText && !this.state.loadFull) {
            this.toggleFull()
        }
    }

    componentDidUpdate = (prevProps: ArticleProps, prevState: ArticleState) => {
        if (prevProps.item._id !== this.props.item._id) {
            // Article changed - cleanup and reset
            this.cleanupAIHandler()
            this.fullContentRequest?.abort()
            const canLoadUrl = this.canLoadFullFromUrl()
            this.setState(
                {
                    loadWebpage:
                        this.props.source.openTarget === SourceOpenTarget.Webpage && canLoadUrl,
                    loadFull:
                        this.props.source.openTarget === SourceOpenTarget.FullContent && canLoadUrl,
                    loaded: false,
                    error: false,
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
                    fullContent: "",
                },
                () => {
                    this.initAIHandler()
                    if (this.state.loadFull) void this.loadFull()
                    const effectiveItem = this.getEffectiveItem()
                    if (effectiveItem.autoFullText && !this.state.loadFull) {
                        this.toggleFull()
                    }
                }
            )
            this.initWebviewReference()
            return
        }

        // Handle full content changes
        if (
            prevState.loadFull !== this.state.loadFull ||
            (this.state.loadFull && prevState.fullContent !== this.state.fullContent)
        ) {
            if (this.state.showTranslation && this.aiHandler) {
                this.aiHandler
                    .translateArticle(this.state.fullContent)
                    .catch(err => console.warn("re-translate after full content change:", err))
            }
            if (this.state.aiSummary && this.aiHandler) {
                this.aiHandler.ensureSummaryInjected()
            }
        }

        // Monitor aiSummary changes for auto-injection
        if (
            prevState.aiSummary !== this.state.aiSummary &&
            this.state.aiSummary &&
            this.aiHandler
        ) {
            this.aiHandler.ensureSummaryInjected()
        }

        this.initWebviewReference()
    }

    componentWillUnmount = () => {
        this.unmounted = true
        this.fullContentRequest?.abort()
        if (this.webview) {
            this.webview.removeEventListener("did-stop-loading", this.webviewLoaded)
            this.webview.removeEventListener("console-message", this.onReadingProgress)
        }
        // Reset global listeners to no-op
        window.utils.addWebviewContextListener(() => {})
        window.utils.addWebviewKeydownListener(() => {})
        window.utils.addWebviewErrorListener(() => {})
        const refocus = document.querySelector(
            `#refocus div[data-iid="${this.props.item._id}"]`
        ) as HTMLElement
        if (refocus) refocus.focus({ preventScroll: true })
        this.cleanupAIHandler()
    }

    // --- AI Handler Initialization ---

    private initAIHandler = () => {
        const itemId = this.props.item._id
        const isCurrent = () => this.aiHandler === handler && this.props.item._id === itemId
        const handler = new ArticleAIHandler(
            {
                executeScript: <T,>(code: string) =>
                    isCurrent() ? this.webviewExec<T>(code) : Promise.resolve(null),
            },
            () => this.props.item,
            () => this.props.source,
            () => this.getAIState(),
            partial => {
                if (isCurrent()) this.updateAIState(partial)
            }
        )
        this.aiHandler = handler
        handler.loadAICache()
    }

    private cleanupAIHandler = () => {
        if (this.aiHandler) {
            this.aiHandler.cleanup()
            this.aiHandler = null
        }
    }

    private getAIState = (): ArticleAIState => ({
        aiSummary: this.state.aiSummary,
        aiSummaryLoading: this.state.aiSummaryLoading,
        showSummary: this.state.showSummary,
        showTranslation: this.state.showTranslation,
        titleTranslation: this.state.titleTranslation,
        aiTranslation: this.state.aiTranslation,
        translationLoading: this.state.translationLoading,
        translationProgress: this.state.translationProgress,
        translationTotal: this.state.translationTotal,
        translationRunId: this.state.translationRunId,
    })

    private updateAIState = (partial: Partial<ArticleAIState>) => {
        if (this.unmounted) return
        this.setState(prevState => ({ ...prevState, ...partial }))
    }

    private getEffectiveItem = (): RSSItem => buildEffectiveItem(this.props.item, this.props.source)

    // --- WebView Management ---

    private initWebviewReference = () => {
        const webview = document.getElementById("article") as Electron.WebviewTag
        if (webview !== this.webview) {
            if (this.webview) {
                this.webview.removeEventListener("did-stop-loading", this.webviewLoaded)
                this.webview.removeEventListener("console-message", this.onReadingProgress)
            }
            this.progressSession = null
            this.webview = webview
            if (webview) {
                webview.focus()
                this.setState({ loaded: false, error: false })
                webview.addEventListener("did-stop-loading", this.webviewLoaded)
                webview.addEventListener("console-message", this.onReadingProgress)
                const card = document.querySelector(
                    `#refocus div[data-iid="${this.props.item._id}"]`
                ) as HTMLElement
                if (card && "scrollIntoViewIfNeeded" in card) {
                    ;(
                        card as HTMLElement & { scrollIntoViewIfNeeded: () => void }
                    ).scrollIntoViewIfNeeded()
                }
            }
        }
    }

    /**
     * Runs a script in the article webview; resolves null when that is not
     * possible. A method rather than an arrow property: a generic arrow
     * function reads as JSX in a .tsx file, which prettier refuses to parse.
     */
    private async webviewExec<T = unknown>(code: string): Promise<T | null> {
        if (!this.webview || this.unmounted) return null
        try {
            return await (
                this.webview as {
                    executeJavaScript: (code: string, userGesture: boolean) => Promise<T>
                }
            ).executeJavaScript(code, true)
        } catch {
            return null
        }
    }

    private injectCodeBlockStyles = async () => {
        await this.webviewExec(ArticleScripts.getCodeBlockStylesScript())
    }

    private injectReadingProgress = async () => {
        const view = this.webview
        if (!view) return
        if (this.state.loadWebpage) {
            await this.webviewExec(ArticleScripts.getReadingProgressScript())
            return
        }
        const url = view.getURL()
        if (!url.startsWith("file:") || !new URL(url).pathname.endsWith("/article/article.html")) return
        const session = {
            channel: `reader-progress:${crypto.randomUUID()}:`,
            id: this.props.item._id,
            full: this.state.loadFull,
            revision: 0,
        }
        this.progressSession = session
        const [position] = await Promise.all([
            readReadingProgress(session.id, session.full).catch(error => {
                console.warn("Failed to read article progress:", error)
                return 0
            }),
            this.webviewExec(ArticleScripts.getWaitForArticleReadyScript()),
        ])
        if (this.unmounted || this.webview !== view || this.progressSession !== session ||
            view.getURL() !== url) return
        await this.webviewExec(ArticleScripts.getReadingProgressScript(session.channel, position))
    }

    private onReadingProgress = (event: Electron.ConsoleMessageEvent) => {
        const session = this.progressSession
        if (!session || !event.message?.startsWith(session.channel)) return
        const match = /^(\d+):(\d{1,4})$/.exec(event.message.slice(session.channel.length))
        if (!match || Number(match[1]) <= session.revision || Number(match[2]) > 1000) return
        session.revision = Number(match[1])
        void saveReadingProgress(session.id, session.full, Number(match[2]) / 1000)
            .catch(error => console.warn("Failed to save article progress:", error))
    }

    private async withSavedReadingProgress(action: () => void) {
        if (this.savingProgress) return
        const session = this.progressSession
        if (!session) {
            action()
            return
        }
        this.savingProgress = true
        try {
            const snapshot = await this.webviewExec<{ position: number | null; revision: number }>(
                ArticleScripts.getReadingProgressSnapshotScript(session.channel)
            )
            if (this.unmounted || this.progressSession !== session) return
            const position = normalizeReadingProgress(snapshot?.position)
            if (position !== null && snapshot.revision > session.revision) {
                // Ignore older scroll messages that are still in transit.
                session.revision = snapshot.revision
                await saveReadingProgress(session.id, session.full, Math.round(position * 1000) / 1000)
            }
        } catch (error) {
            console.warn("Failed to save article progress:", error)
        } finally {
            this.savingProgress = false
        }
        if (!this.unmounted && this.props.item._id === session.id) action()
    }

    dismiss = () => {
        void this.withSavedReadingProgress(this.props.dismiss)
    }

    offsetItem = (offset: number) => {
        void this.withSavedReadingProgress(() => this.props.offsetItem(offset))
    }

    private webviewLoaded = () => {
        this.setState({ loaded: true }, () => {
            this.injectCodeBlockStyles().catch(console.warn)
            this.injectReadingProgress().catch(console.warn)

            const handler = this.aiHandler
            if (!handler) return

            // Inject AI summary if available, then sync its visibility
            if (this.state.aiSummary) {
                handler
                    .ensureSummaryInjected()
                    .then(() => handler.setSummaryVisibility(this.state.showSummary))
                    .catch(err =>
                        console.warn("inject AI summary after webview loaded failed:", err)
                    )
            }

            // Handle translation injection
            if (this.state.showTranslation) {
                if (this.state.aiTranslation.length > 0) {
                    this.aiHandler
                        .injectCachedTranslations()
                        .catch(err => console.warn("inject cached translations failed:", err))
                }
                if (this.state.titleTranslation) {
                    this.aiHandler
                        .injectTitleTranslation(this.state.titleTranslation)
                        .catch(err => console.warn("inject title translation failed:", err))
                }
                if (this.state.aiTranslation.length === 0 && !this.state.translationLoading) {
                    this.aiHandler
                        .translateArticle(this.state.fullContent)
                        .catch(err => console.warn("translate after webviewLoaded failed:", err))
                }
            }

            // Auto-run AI features if configured
            this.aiHandler.maybeAutoRunAI().catch(e => console.warn("[AI] auto-run failed:", e))
        })
    }

    private webviewError = (reason: string) => {
        this.setState({ error: true, errorDescription: reason })
    }

    private webviewReload = () => {
        if (this.state.loadFull && !this.state.fullContent) {
            void this.loadFull()
        } else if (this.webview) {
            void this.withSavedReadingProgress(() => {
                this.setState({ loaded: false, error: false })
                this.webview?.reload()
            })
        } else if (this.state.loadFull) {
            this.loadFull().catch(e => console.error("loadFull failed:", e))
        }
    }

    // --- Event Handlers ---

    private contextMenuHandler = (pos: [number, number], text: string, url: string) => {
        if (pos) {
            if (text || url) this.props.textMenu(pos, text, url)
            else this.props.imageMenu(pos)
        } else {
            this.props.dismissContextMenu()
        }
    }

    /** A key pressed inside the webview, as the app's own shortcut handlers expect it. */
    private toKeyboardEvent = (input: Electron.Input) =>
        new KeyboardEvent("keydown", {
            code: input.code,
            key: input.key,
            shiftKey: input.shift,
            altKey: input.alt,
            ctrlKey: input.control,
            metaKey: input.meta,
            repeat: input.isAutoRepeat,
            bubbles: true,
        })

    private keyDownHandler = (input: Electron.Input) => {
        if (input.type !== "keyDown") return
        // In webpage mode the webview is a real site with its own inputs: an
        // unmodified key press is the user typing or scrolling there, and
        // must not act as a shortcut (hide, star, toggle the view, ...).
        const typing = isTypingInWebpage(input, this.state.loadWebpage)

        let shortcuts: import("../schema-types").Shortcuts | null = null
        try {
            shortcuts = window.settings?.getShortcuts?.() || null
        } catch {
            shortcuts = null
        }

        // Electron.Input names its modifiers control/meta/alt/shift; adapt
        // them to the shared matcher's KeyboardEvent-shaped fields.
        const isMatch = (shortcut: string | undefined, ev: Electron.Input) =>
            matchShortcut(shortcut, {
                key: ev.key,
                ctrlKey: ev.control,
                metaKey: ev.meta,
                altKey: ev.alt,
                shiftKey: ev.shift,
            })

        if (shortcuts) {
            // Article-level controls
            if (isMatch(shortcuts.articleClose, input)) {
                this.dismiss()
                return
            }
            // Everything below is bound to keys the user may be typing.
            if (typing) return
            if (isMatch(shortcuts.prevItem, input)) {
                this.offsetItem(-1)
                return
            }
            if (isMatch(shortcuts.nextItem, input)) {
                this.offsetItem(1)
                return
            }
            if (isMatch(shortcuts.articleToggleWeb, input)) {
                this.toggleWebpage()
                return
            }
            if (isMatch(shortcuts.articleToggleFull, input)) {
                this.toggleFull()
                return
            }

            // AI features
            const aiConfigs = window.settings.getAIConfigs()
            if (aiConfigs.enabled) {
                if (isMatch(shortcuts.aiSummary, input)) {
                    this.toggleSummary().catch(console.warn)
                    return
                }
                if (isMatch(shortcuts.aiTranslation, input)) {
                    this.toggleTranslation()
                    return
                }
            }

            // Item shortcuts
            const keyboardEvent = this.toKeyboardEvent(input)
            this.props.shortcuts(this.props.item, keyboardEvent)
            document.dispatchEvent(keyboardEvent)
            return
        }

        // Fallback to legacy key bindings
        if (typing) {
            if (input.key === "Escape") this.dismiss()
            return
        }
        switch (input.key) {
            case "Escape":
                this.dismiss()
                break
            case "ArrowLeft":
            case "ArrowRight":
                this.offsetItem(input.key === "ArrowLeft" ? -1 : 1)
                break
            case "l":
            case "L":
                this.toggleWebpage()
                break
            case "w":
            case "W":
                this.toggleFull()
                break
            case "H":
            case "h":
                if (!input.meta) this.props.toggleHidden(this.props.item)
                break
            default: {
                const keyboardEvent = this.toKeyboardEvent(input)
                this.props.shortcuts(this.props.item, keyboardEvent)
                document.dispatchEvent(keyboardEvent)
                break
            }
        }
    }

    // --- Font and Display Settings ---

    private setFontSize = (size: number) => {
        window.settings.setFontSize(size)
        this.setState({ fontSize: size })
    }

    private setFont = (font: string) => {
        window.settings.setFont(font)
        this.setState({ fontFamily: font })
    }

    private fontSizeMenuProps = (): IContextualMenuProps => ({
        items: FONT_SIZE_OPTIONS.map(size => ({
            key: String(size),
            text: String(size),
            canCheck: true,
            checked: size === this.state.fontSize,
            onClick: () => this.setFontSize(size),
        })),
    })

    private fontFamilyMenuProps = (): IContextualMenuProps => ({
        items: window.fontList.map((font, idx) => ({
            key: String(idx),
            text: font === "" ? intl.get("default") : font,
            canCheck: true,
            checked: this.state.fontFamily === font,
            onClick: () => this.setFont(font),
        })),
    })

    private updateTextDirection = (direction: SourceTextDirection) => {
        this.props.updateSourceTextDirection(this.props.source, direction)
    }

    private directionMenuProps = (): IContextualMenuProps => ({
        items: [
            {
                key: "LTR",
                text: intl.get("nav.LTR"),
                iconProps: { iconName: "Forward" },
                canCheck: true,
                checked: this.props.source.textDir === SourceTextDirection.LTR,
                onClick: () => this.updateTextDirection(SourceTextDirection.LTR),
            },
            {
                key: "RTL",
                text: intl.get("nav.RTL"),
                iconProps: { iconName: "Back" },
                canCheck: true,
                checked: this.props.source.textDir === SourceTextDirection.RTL,
                onClick: () => this.updateTextDirection(SourceTextDirection.RTL),
            },
            {
                key: "Vertical",
                text: intl.get("nav.Vertical"),
                iconProps: { iconName: "Down" },
                canCheck: true,
                checked: this.props.source.textDir === SourceTextDirection.Vertical,
                onClick: () => this.updateTextDirection(SourceTextDirection.Vertical),
            },
        ],
    })

    private moreMenuProps = (): IContextualMenuProps => ({
        items: [
            {
                key: "openInBrowser",
                text: intl.get("openExternal"),
                iconProps: { iconName: "NavigateExternalInline" },
                onClick: e => {
                    window.utils.openExternal(this.props.item.link, platformCtrl(e))
                },
            },
            {
                key: "copyURL",
                text: intl.get("context.copyURL"),
                iconProps: { iconName: "Link" },
                onClick: () => {
                    window.utils.writeClipboard(this.props.item.link)
                },
            },
            {
                key: "toggleHidden",
                text: this.props.item.hidden
                    ? intl.get("article.unhide")
                    : intl.get("article.hide"),
                iconProps: {
                    iconName: this.props.item.hidden ? "View" : "Hide3",
                },
                onClick: () => {
                    this.props.toggleHidden(this.props.item)
                },
            },
            {
                key: "divider_0",
                itemType: ContextualMenuItemType.Divider,
            },
            {
                key: "fontMenu",
                text: intl.get("nav.font"),
                iconProps: { iconName: "Font" },
                disabled: this.state.loadWebpage,
                subMenuProps: this.fontFamilyMenuProps(),
            },
            {
                key: "fontSizeMenu",
                text: intl.get("nav.fontSize"),
                iconProps: { iconName: "FontSize" },
                disabled: this.state.loadWebpage,
                subMenuProps: this.fontSizeMenuProps(),
            },
            {
                key: "directionMenu",
                text: intl.get("nav.textDir"),
                iconProps: { iconName: "ChangeEntitlements" },
                disabled: this.state.loadWebpage,
                subMenuProps: this.directionMenuProps(),
            },
            {
                key: "divider_1",
                itemType: ContextualMenuItemType.Divider,
            },
            ...shareSubmenu(this.props.item),
        ],
    })

    // --- Toggle Functions ---

    private toggleWebpage = () => {
        if (this.state.loadWebpage) {
            void this.withSavedReadingProgress(() => this.setState({ loadWebpage: false }))
        } else if (urlTest(this.props.item.link)) {
            void this.withSavedReadingProgress(() => {
                this.fullContentRequest?.abort()
                this.setState({ loadWebpage: true, loadFull: false })
            })
        }
    }

    private toggleFull = () => {
        if (this.state.loadFull) {
            void this.withSavedReadingProgress(() => {
                this.fullContentRequest?.abort()
                this.setState({ loadFull: false })
            })
        } else if (this.canLoadFullFromUrl()) {
            void this.withSavedReadingProgress(() => {
                this.setState({ loadFull: true, loadWebpage: false })
                void this.loadFull()
            })
        }
    }

    private canLoadFullFromUrl = (): boolean => urlTest(this.props.item.link)

    private loadFull = async () => {
        this.fullContentRequest?.abort()
        const request = new AbortController()
        this.fullContentRequest = request
        const itemId = this.props.item._id
        const isCurrent = () => !request.signal.aborted && this.props.item._id === itemId
        this.setState({ fullContent: "", loaded: false, error: false })
        const link = this.props.item.link
        try {
            const result = await fetch(link, {
                credentials: "omit",
                signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
            })
            if (!result || !result.ok) throw new Error(`HTTP ${result?.status || "error"}`)
            const html = await decodeFetchResponse(result, true)
            if (!html.trim()) throw new Error("Empty article")
            if (isCurrent()) {
                this.setState({ fullContent: html, loaded: true })
            }
        } catch (err) {
            if (isCurrent()) {
                console.error("[Article] Load full content failed:", err)
                this.setState({
                    loaded: true,
                    error: true,
                    errorDescription: "MERCURY_PARSER_FAILURE",
                })
            }
        }
    }

    // --- AI Feature Handlers ---

    private toggleSummary = async () => {
        if (this.aiHandler) {
            await this.aiHandler.toggleSummary(this.state.fullContent)
        }
    }

    private toggleTranslation = async () => {
        if (this.aiHandler) {
            await this.aiHandler.toggleTranslation()
        }
    }

    // --- Rendering ---

    /**
     * Inline audio player shown above the article body when the item carries a
     * playable audio enclosure (typically a podcast). Uses the browser-native
     * <audio> control so there's nothing to maintain; only rendered in article
     * view (not when loading the original webpage) and never for video
     * enclosures, which the reader has no UI for.
     */
    private audioBar = () => {
        const enc = this.props.item.enclosure
        if (this.state.loadWebpage || !isAudioEnclosure(enc)) return null
        return (
            <div className="audio-bar" role="region" aria-label={intl.get("article.audio")}>
                <Icon iconName="Audio" style={{ fontSize: 16, color: "var(--primary)" }} />
                <audio
                    controls
                    preload="none"
                    src={enc!.url}
                    style={{ flex: 1, height: 32, minWidth: 0 }}
                    onError={() =>
                        console.warn("[Article] audio enclosure failed to load:", enc!.url)
                    }
                />
            </div>
        )
    }

    private articleView = () => {
        const feedContent = this.props.item.content || this.props.item.snippet || ""
        const articleContent = this.state.loadFull ? this.state.fullContent : feedContent

        // Signature covers every input that affects the generated URL. If none
        // changed since the last call, reuse the cached URL and skip the
        // expensive renderToString + encodeURIComponent pass.
        const sig = [
            this.state.loadFull ? "1" : "0",
            articleContent,
            this.state.loadFull ? feedContent : "",
            this.props.item.title,
            String(this.props.item.date.getTime()),
            this.props.locale,
            this.state.fontFamily,
            String(this.state.fontSize),
            String(this.props.source.textDir),
            this.props.item.link,
        ].join("\u0000")

        if (this.articleViewCache && this.articleViewCache.sig === sig) {
            return this.articleViewCache.url
        }

        const a = encodeURIComponent(articleContent)

        const h = encodeURIComponent(
            renderToString(
                <>
                    <p className="title">
                        {this.props.item.link ? (
                            <a
                                className="title-link"
                                href={this.props.item.link}
                                target="_blank"
                                rel="noopener noreferrer"
                                title={intl.get("article.openOriginal")}>
                                {this.props.item.title}
                            </a>
                        ) : (
                            this.props.item.title
                        )}
                    </p>
                    <p className="date">
                        {this.props.item.date.toLocaleString(this.props.locale, {
                            hour12: !this.props.locale.startsWith("zh"),
                        })}
                    </p>
                    <article></article>
                </>
            )
        )
        // The link is data: unencoded, a "#" in it started the URL fragment
        // and dropped everything after it (the loadFull flag), and a stray
        // "%" made the article page's own decoding throw.
        const url = `article/article.html?a=${a}&h=${h}&f=${encodeURIComponent(
            this.state.fontFamily
        )}&s=${this.state.fontSize}&d=${this.props.source.textDir}&u=${encodeURIComponent(
            this.props.item.link
        )}&m=${this.state.loadFull ? 1 : 0}${
            this.state.loadFull ? `&fallback=${encodeURIComponent(feedContent)}` : ""
        }`
        this.articleViewCache = { sig, url }
        return url
    }

    render = () => (
        <FocusZone className="article">
            <Stack horizontal style={{ height: 36 }}>
                <span style={{ width: 96 }}></span>
                <Stack className="actions" grow horizontal tokens={{ childrenGap: 12 }}>
                    <Stack.Item grow>
                        <span className="source-name">
                            {this.state.loaded ? (
                                <SourceIcon url={this.props.source.iconurl} />
                            ) : (
                                <Spinner size={1} />
                            )}
                            {this.props.source.name}
                            {this.props.item.creator && (
                                <span className="creator">{this.props.item.creator}</span>
                            )}
                        </span>
                    </Stack.Item>
                    <CommandBarButton
                        title={
                            this.props.item.hasRead
                                ? intl.get("article.markUnread")
                                : intl.get("article.markRead")
                        }
                        iconProps={
                            this.props.item.hasRead
                                ? { iconName: "StatusCircleRing" }
                                : {
                                      iconName: "RadioBtnOn",
                                      style: {
                                          fontSize: 14,
                                          textAlign: "center",
                                      },
                                  }
                        }
                        onClick={() => this.props.toggleHasRead(this.props.item)}
                    />
                    <CommandBarButton
                        title={
                            this.props.item.starred
                                ? intl.get("article.unstar")
                                : intl.get("article.star")
                        }
                        iconProps={{
                            iconName: this.props.item.starred ? "FavoriteStarFill" : "FavoriteStar",
                        }}
                        onClick={() => this.props.toggleStarred(this.props.item)}
                    />
                    <CommandBarButton
                        title={intl.get(this.props.item.readLaterAt ? "article.readLaterRemove" : "article.readLaterAdd")}
                        ariaLabel={intl.get(this.props.item.readLaterAt ? "article.readLaterRemove" : "article.readLaterAdd")}
                        className={this.props.item.readLaterAt ? "active" : ""}
                        iconProps={{ iconName: "Clock" }}
                        onClick={() => this.props.toggleReadLater(this.props.item)}
                    />
                    <CommandBarButton
                        title={intl.get("nav.loadFull")}
                        className={this.state.loadFull ? "active" : ""}
                        iconProps={{ iconName: "RawSource" }}
                        onClick={this.toggleFull}
                    />
                    <CommandBarButton
                        title={intl.get("nav.loadWebpage")}
                        className={this.state.loadWebpage ? "active" : ""}
                        iconProps={{ iconName: "Globe" }}
                        onClick={this.toggleWebpage}
                    />
                    <CommandBarButton
                        title={intl.get("ai.summary")}
                        className={this.state.showSummary ? "active" : ""}
                        iconProps={{ iconName: "Lightbulb" }}
                        onClick={() => {
                            this.toggleSummary().catch(err => {
                                console.error("Summary toggle error:", err)
                            })
                        }}
                        disabled={this.state.aiSummaryLoading}
                    />
                    <CommandBarButton
                        title={intl.get("ai.translate")}
                        className={this.state.showTranslation ? "active" : ""}
                        iconProps={{ iconName: "LocaleLanguage" }}
                        onClick={this.toggleTranslation}
                        disabled={this.state.translationLoading}
                    />
                    <CommandBarButton
                        title={intl.get("more")}
                        iconProps={{ iconName: "More" }}
                        menuIconProps={{ style: { display: "none" } }}
                        menuProps={this.moreMenuProps()}
                    />
                </Stack>
                <Stack horizontal horizontalAlign="end" style={{ width: 112 }}>
                    <CommandBarButton
                        title={intl.get("close")}
                        iconProps={{ iconName: "BackToWindow" }}
                        onClick={this.dismiss}
                    />
                </Stack>
            </Stack>
            {this.audioBar()}
            {(!this.state.loadFull || this.state.fullContent) && (
                <webview
                    id="article"
                    className={this.state.error ? "error" : ""}
                    key={
                        this.props.item._id +
                        (this.state.loadWebpage ? "_" : "") +
                        (this.state.loadFull ? "__" : "")
                    }
                    src={this.state.loadWebpage ? this.props.item.link : this.articleView()}
                    // eslint-disable-next-line react/no-unknown-property
                    allowpopups={"true" as unknown as boolean}
                    // eslint-disable-next-line react/no-unknown-property
                    webpreferences="contextIsolation,disableDialogs,autoplayPolicy=document-user-activation-required"
                />
            )}
            {this.state.error && (
                <Stack
                    className="error-prompt"
                    verticalAlign="center"
                    horizontalAlign="center"
                    tokens={{ childrenGap: 12 }}>
                    <Icon iconName="HeartBroken" style={{ fontSize: 32 }} />
                    <Stack horizontal horizontalAlign="center" tokens={{ childrenGap: 7 }}>
                        <small>{intl.get("article.error")}</small>
                        <small>
                            <Link onClick={this.webviewReload}>{intl.get("article.reload")}</Link>
                        </small>
                    </Stack>
                    <span style={{ fontSize: 11 }}>{this.state.errorDescription}</span>
                </Stack>
            )}
        </FocusZone>
    )
}

export default Article
