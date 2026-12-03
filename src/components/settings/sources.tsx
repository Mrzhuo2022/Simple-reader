import * as React from "react"
import intl from "react-intl-universal"
import {
    Label,
    DefaultButton,
    TextField,
    Stack,
    PrimaryButton,
    DetailsList,
    IColumn,
    SelectionMode,
    Selection,
    IChoiceGroupOption,
    ChoiceGroup,
    IDropdownOption,
    Dropdown,
    MessageBar,
    MessageBarType,
    Toggle,
    SearchBox,
    IconButton,
    Checkbox,
} from "@fluentui/react"
import {
    SourceState,
    RSSSource,
    SourceOpenTarget,
    AddSourceOptions,
} from "../../scripts/models/source"
import { SourceGroup } from "../../schema-types"
import { discoverFeeds, previewFeed, urlTest, type FeedCandidate } from "../../scripts/utils"
import DangerButton from "../utils/danger-button"
import SourceIcon from "../utils/source-icon"
import Time from "../utils/time"

type SourcesTabProps = {
    sources: SourceState
    serviceOn: boolean
    sids: number[]
    groups: SourceGroup[]
    fetchBusy: boolean
    retrySource: (sid: number) => Promise<void>
    acknowledgeSIDs: () => void
    addSource: (url: string, name?: string, options?: AddSourceOptions) => Promise<number>
    updateSourceName: (source: RSSSource, name: string) => void
    updateSourceIcon: (source: RSSSource, iconUrl: string) => Promise<void>
    updateSourceUrl: (source: RSSSource, url: string) => Promise<void>
    updateSourceOpenTarget: (source: RSSSource, target: SourceOpenTarget) => void
    updateFetchFrequency: (source: RSSSource, frequency: number) => void
    deleteSource: (source: RSSSource) => void
    deleteSources: (sources: RSSSource[]) => void
    importOPML: () => void
    exportOPML: () => void
    toggleSourceHidden: (source: RSSSource) => void
    addToGroup: (groupIndex: number, sid: number) => void
    removeFromGroup: (groupIndex: number, sids: number[]) => void
}

interface SourcesTabState {
    newUrl: string
    newSourceAddName: string
    newSourceName: string
    newSourceUrl: string
    newSourceGroupKey: string
    newSourceFetchFrequency: string
    newSourceOpenTarget: string
    newSourceIcon: string
    sourceEditOption: string
    feedCandidates: FeedCandidate[]
    feedPreview: FeedCandidate | null
    selectedFeed: string | null
    discovering: boolean
    addingSource: boolean
    failedOnly: boolean
    searchQuery: string
    listCollapsed: boolean
    message: { type: MessageBarType; text: string } | null
    selectedSource: RSSSource
    selectedSources: RSSSource[]
}

enum EditDropdownKeys {
    Name = "n",
    Icon = "i",
    Url = "u",
}

const healthLabels = {
    network: "sources.healthNetwork",
    parse: "sources.healthParse",
    unknown: "sources.healthUnknown",
}

class SourcesTab extends React.Component<SourcesTabProps, SourcesTabState> {
    selection: Selection
    private discoveryRequest: AbortController | null = null
    private unmounted = false
    // Ref to the edit panel wrapper so we can scroll it into view when a source
    // is selected — without it the panel sits below the whole list and the user
    // has to scroll down manually to reach it.
    editPanelRef = React.createRef<HTMLDivElement>()

    constructor(props) {
        super(props)
        this.state = {
            newUrl: "",
            newSourceAddName: "",
            newSourceName: "",
            newSourceUrl: "",
            newSourceGroupKey: "none",
            newSourceFetchFrequency: "0",
            newSourceOpenTarget: String(SourceOpenTarget.Local),
            newSourceIcon: "",
            sourceEditOption: EditDropdownKeys.Name,
            feedCandidates: [],
            feedPreview: null,
            selectedFeed: null,
            discovering: false,
            addingSource: false,
            failedOnly: false,
            searchQuery: "",
            listCollapsed: false,
            message: null,
            selectedSource: null,
            selectedSources: null,
        }
        this.selection = new Selection({
            getKey: s => (s as RSSSource).sid,
            onSelectionChanged: () => {
                const count = this.selection.getSelectedCount()
                const sources = count ? (this.selection.getSelection() as RSSSource[]) : null
                this.setState({
                    selectedSource: count === 1 ? sources[0] : null,
                    selectedSources: count > 1 ? sources : null,
                    newSourceName: count === 1 ? sources[0].name : "",
                    newSourceIcon: count === 1 ? sources[0].iconurl || "" : "",
                    newSourceUrl: count === 1 ? sources[0].url : "",
                    sourceEditOption: EditDropdownKeys.Name,
                })
            },
        })
    }

    componentDidMount = () => {
        if (this.props.sids.length > 0) {
            for (const sid of this.props.sids) {
                this.selection.setKeySelected(String(sid), true, false)
            }
            this.props.acknowledgeSIDs()
        }
    }

    componentDidUpdate = (_prevProps: SourcesTabProps, prevState: SourcesTabState) => {
        // When a source becomes selected (single selection), scroll the edit
        // panel into view so the user does not have to scroll down past the
        // whole list to reach it. Runs after render so the ref is attached.
        const justSelected =
            !prevState.selectedSource && this.state.selectedSource
        if (justSelected && this.editPanelRef.current) {
            this.editPanelRef.current.scrollIntoView({
                behavior: "smooth",
                block: "start",
            })
        }
    }

    componentWillUnmount = () => {
        this.unmounted = true
        this.discoveryRequest?.abort()
        // Cancel the pending auto-dismiss timer so it doesn't try to setState
        // on an unmounted component (e.g. when the settings panel closes while
        // a success message is still showing).
        if (this.messageTimer) {
            clearTimeout(this.messageTimer)
            this.messageTimer = null
        }
    }

    columns = (): IColumn[] => [
        {
            key: "favicon",
            name: intl.get("icon"),
            fieldName: "name",
            isIconOnly: true,
            iconName: "ImagePixel",
            minWidth: 16,
            maxWidth: 16,
            onRender: (s: RSSSource) => <SourceIcon url={s.iconurl} />,
        },
        {
            key: "name",
            name: intl.get("name"),
            fieldName: "name",
            minWidth: 160,
            data: "string",
            isRowHeader: true,
            isResizable: true,
        },
        {
            key: "url",
            name: "URL",
            fieldName: "url",
            minWidth: 180,
            data: "string",
            isResizable: true,
            onRender: (s: RSSSource) => (
                <span
                    title={s.url}
                    style={{
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        display: "block",
                    }}
                >
                    {s.url}
                </span>
            ),
        },
        {
            key: "unreadCount",
            name: intl.get("sources.unread"),
            fieldName: "unreadCount",
            minWidth: 56,
            maxWidth: 80,
            isResizable: true,
            onRender: (s: RSSSource) => (
                <span style={{ color: s.unreadCount > 0 ? "var(--primary)" : "var(--gray)" }}>
                    {s.unreadCount > 0 ? s.unreadCount : ""}
                </span>
            ),
        },
        {
            key: "lastFetched",
            name: intl.get("sources.lastFetched"),
            fieldName: "lastFetched",
            minWidth: 80,
            maxWidth: 110,
            isResizable: true,
            onRender: (s: RSSSource) => (
                <span style={{ color: "var(--gray)", fontSize: "0.85em" }}>
                    <Time date={s.lastFetched} />
                </span>
            ),
        },
        {
            key: "health",
            name: intl.get("sources.health"),
            minWidth: 128,
            onRender: this.renderHealth,
        },
    ]

    private renderHealth = (source: RSSSource) => {
        const health = source.fetchHealth
        if (source.serviceRef) return intl.get("sources.healthManaged")
        if (!health) return intl.get("sources.healthUnchecked")
        const failure = health.failure
        const status = failure?.kind === "http"
            ? `HTTP ${failure.status}`
            : intl.get(failure ? healthLabels[failure.kind] : "sources.healthOk")
        return (
            <Stack horizontal verticalAlign="center" tokens={{ childrenGap: 4 }}>
                <span title={intl.get("sources.healthDetails", {
                    checked: new Date(health.checkedAt).toLocaleString(),
                    count: health.failures,
                })}>
                    {status}
                </span>
                {health.failures > 0 && (
                    <IconButton
                        iconProps={{ iconName: "Refresh" }}
                        title={intl.get("sources.retry")}
                        ariaLabel={intl.get("sources.retrySource", { name: source.name })}
                        disabled={this.props.fetchBusy}
                        styles={{ root: { width: 24, height: 22 } }}
                        onClick={event => {
                            event.stopPropagation()
                            void this.props.retrySource(source.sid).catch(error =>
                                this.showMessage(MessageBarType.error, String(error))
                            )
                        }}
                    />
                )}
            </Stack>
        )
    }

    sourceEditOptions = (): IDropdownOption[] => [
        { key: EditDropdownKeys.Name, text: intl.get("name") },
        { key: EditDropdownKeys.Icon, text: intl.get("icon") },
        { key: EditDropdownKeys.Url, text: "URL" },
    ]

    onSourceEditOptionChange = (_, option: IDropdownOption) => {
        this.setState({ sourceEditOption: option.key as string })
    }

    onSearchChange = (_, value: string) => {
        // Typing into the search box should expand the list so the user can see
        // the filtered results, even if they previously collapsed it.
        this.setState({ searchQuery: value || "", listCollapsed: false })
    }

    toggleListCollapsed = () => {
        this.setState(s => ({ listCollapsed: !s.listCollapsed }))
    }

    /**
     * Source list filtered by the current search query (matches name or url,
     * case-insensitive). Returns all sources when the query is empty.
     */
    private filteredSources = (): RSSSource[] => {
        const all = Object.values(this.props.sources)
        const q = this.state.searchQuery.trim().toLowerCase()
        return all.filter(
            s => (!this.state.failedOnly || (!s.serviceRef && s.fetchHealth?.failures > 0)) &&
                (!q || s.name.toLowerCase().includes(q) || s.url.toLowerCase().includes(q))
        )
    }

    fetchFrequencyOptions = (): IDropdownOption[] => [
        { key: "0", text: intl.get("sources.unlimited") },
        { key: "15", text: intl.get("time.minute", { m: 15 }) },
        { key: "30", text: intl.get("time.minute", { m: 30 }) },
        { key: "60", text: intl.get("time.hour", { h: 1 }) },
        { key: "120", text: intl.get("time.hour", { h: 2 }) },
        { key: "180", text: intl.get("time.hour", { h: 3 }) },
        { key: "360", text: intl.get("time.hour", { h: 6 }) },
        { key: "720", text: intl.get("time.hour", { h: 12 }) },
        { key: "1440", text: intl.get("time.day", { d: 1 }) },
    ]

    onFetchFrequencyChange = (_, option: IDropdownOption) => {
        const frequency = parseInt(option.key as string)
        this.props.updateFetchFrequency(this.state.selectedSource, frequency)
        this.setState({
            selectedSource: {
                ...this.state.selectedSource,
                fetchFrequency: frequency,
            } as RSSSource,
        })
    }

    onNewSourceFetchFrequencyChange = (_, option: IDropdownOption) => {
        this.setState({ newSourceFetchFrequency: option.key as string })
    }

    sourceOpenTargetChoices = (): IChoiceGroupOption[] => [
        {
            key: String(SourceOpenTarget.Local),
            text: intl.get("sources.rssText"),
        },
        {
            key: String(SourceOpenTarget.FullContent),
            text: intl.get("nav.loadFull"),
        },
        {
            key: String(SourceOpenTarget.Webpage),
            text: intl.get("sources.loadWebpage"),
        },
        {
            key: String(SourceOpenTarget.External),
            text: intl.get("openExternal"),
        },
    ]

    updateSourceName = () => {
        const newName = this.state.newSourceName.trim()
        this.props.updateSourceName(this.state.selectedSource, newName)
        this.setState({
            selectedSource: {
                ...this.state.selectedSource,
                name: newName,
            } as RSSSource,
        })
    }

    // Point the source at a new feed URL. The thunk validates the address,
    // rejects duplicates and pulls the new feed's items under the same sid,
    // so read state and groups survive the change.
    updateSourceUrl = async () => {
        const source = this.state.selectedSource
        const trimmed = this.state.newSourceUrl.trim()
        if (!urlTest(trimmed)) return
        try {
            await this.props.updateSourceUrl(source, trimmed)
            this.setState({
                selectedSource: { ...source, url: trimmed } as RSSSource,
            })
            this.showMessage(
                MessageBarType.success,
                intl.get("sources.urlUpdated")
            )
        } catch (err) {
            this.showMessage(
                MessageBarType.error,
                err instanceof Error ? err.message : String(err)
            )
        }
    }

    updateSourceIcon = () => {
        const newIcon = this.state.newSourceIcon.trim()
        this.props.updateSourceIcon(this.state.selectedSource, newIcon)
        this.setState({
            selectedSource: { ...this.state.selectedSource, iconurl: newIcon },
        })
    }

    handleInputChange = (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
        const { name, value } = event.target
        switch (name) {
            case "newUrl":
                this.discoveryRequest?.abort()
                this.discoveryRequest = null
                this.setState({
                    newUrl: value,
                    feedCandidates: [],
                    feedPreview: null,
                    selectedFeed: null,
                    discovering: false,
                    newSourceAddName: "",
                    message: null,
                })
                break
            case "newSourceUrl":
                this.setState({ newSourceUrl: value })
                break
            case "newSourceAddName":
                this.setState({ newSourceAddName: value })
                break
            case "newSourceName":
                this.setState({ newSourceName: value })
                break
            case "newSourceIcon":
                this.setState({ newSourceIcon: value })
                break
        }
    }

    private runDiscovery = async (load: (signal: AbortSignal) => Promise<void>) => {
        this.discoveryRequest?.abort()
        const request = new AbortController()
        this.discoveryRequest = request
        this.setState({ discovering: true, message: null })
        try {
            await load(request.signal)
        } catch (error) {
            if (!request.signal.aborted) {
                this.setState({
                    message: {
                        type: MessageBarType.error,
                        text: error instanceof Error ? error.message : intl.get("sources.discoveryFailed"),
                    },
                })
            }
        } finally {
            if (!request.signal.aborted) {
                this.discoveryRequest = null
                this.setState({ discovering: false })
            }
        }
    }

    private selectFeed = (url: string) => {
        const candidate = this.state.feedCandidates.find(feed => feed.url === url)
        if (!candidate) return
        this.setState({ selectedFeed: url, feedPreview: null })
        void this.runDiscovery(async signal => {
            const preview = candidate.articles ? candidate : await previewFeed(candidate, signal)
            if (!signal.aborted) {
                this.setState({
                    feedPreview: preview,
                    newSourceAddName: preview.title || candidate.title,
                })
            }
        })
    }

    addSource = async (event: React.FormEvent) => {
        event.preventDefault()
        const trimmed = this.state.newUrl.trim()
        if (!urlTest(trimmed) || this.state.discovering || this.state.addingSource) return
        const preview = this.state.feedPreview
        if (!preview) {
            if (this.state.selectedFeed) {
                this.selectFeed(this.state.selectedFeed)
                return
            }
            if (this.state.feedCandidates.length) return
            await this.runDiscovery(async signal => {
                const candidates = await discoverFeeds(trimmed, signal)
                if (signal.aborted) return
                if (!candidates.length) throw new Error(intl.get("sources.noFeeds"))
                const direct = candidates[0].articles ? candidates[0] : null
                this.setState({
                    feedCandidates: candidates,
                    feedPreview: direct,
                    selectedFeed: direct?.url ?? null,
                    newSourceAddName: direct?.title ?? "",
                })
            })
            return
        }
        const options: AddSourceOptions = {}
        if (this.state.newSourceGroupKey && this.state.newSourceGroupKey !== "none") {
            const groupIndex = Number(this.state.newSourceGroupKey)
            if (!Number.isNaN(groupIndex) && groupIndex >= 0) {
                options.groupIndex = groupIndex
            }
        }
        if (this.state.newSourceFetchFrequency) {
            const frequency = parseInt(this.state.newSourceFetchFrequency, 10)
            if (!Number.isNaN(frequency)) {
                options.fetchFrequency = frequency
            }
        }
        if (this.state.newSourceOpenTarget) {
            const openTarget = parseInt(this.state.newSourceOpenTarget, 10)
            if (!Number.isNaN(openTarget)) {
                options.openTarget = openTarget as SourceOpenTarget
            }
        }
        const name = this.state.newSourceAddName.trim()
        // Wait for the source to really exist before clearing the form and
        // reporting success. The thunk reports a failure itself (error box);
        // the form then keeps what was typed, so it can be corrected and
        // submitted again.
        this.setState({ addingSource: true })
        try {
            await this.props.addSource(
                preview.url,
                name.length > 0 ? name : undefined,
                Object.keys(options).length > 0 ? options : undefined
            )
        } catch {
            return
        } finally {
            if (!this.unmounted) this.setState({ addingSource: false })
        }
        if (this.unmounted) return
        this.setState({
            newUrl: "",
            newSourceAddName: "",
            newSourceGroupKey: "none",
            newSourceFetchFrequency: "0",
            newSourceOpenTarget: String(SourceOpenTarget.Local),
            feedCandidates: [],
            feedPreview: null,
            selectedFeed: null,
        })
        this.showMessage(MessageBarType.success, intl.get("sources.addSuccess"))
    }

    /**
     * Shows a transient message bar (auto-dismissed after 3s) to confirm an
     * action like adding a source, mirroring the pattern in ai.tsx but with
     * an auto-dismiss so the user isn't left to close success toasts by hand.
     */
    private messageTimer: NodeJS.Timeout | null = null
    showMessage = (type: MessageBarType, text: string) => {
        if (this.messageTimer) clearTimeout(this.messageTimer)
        this.setState({ message: { type, text } })
        this.messageTimer = setTimeout(() => {
            this.setState({ message: null })
            this.messageTimer = null
        }, 3000)
    }

    onOpenTargetChange = (_, option: IChoiceGroupOption) => {
        const newTarget = parseInt(option.key) as SourceOpenTarget
        this.props.updateSourceOpenTarget(this.state.selectedSource, newTarget)
        this.setState({
            selectedSource: {
                ...this.state.selectedSource,
                openTarget: newTarget,
            } as RSSSource,
        })
    }

    onNewSourceOpenTargetChange = (_, option: IChoiceGroupOption) => {
        this.setState({ newSourceOpenTarget: option.key })
    }

    private getSourceGroupIndex = (source: RSSSource): number => {
        if (!source || !this.props.groups) return null
        const group = this.props.groups.find(
            g => g.isMultiple && g.sids && g.sids.includes(source.sid)
        )
        return group ? group.index : null
    }

    private groupDropdownOptions = (): IDropdownOption[] => {
        const options: IDropdownOption[] = [
            {
                key: "none",
                text: intl.get("sources.groupNone"),
            },
        ]
        this.props.groups
            .filter(g => g.isMultiple)
            .forEach(g => {
                options.push({
                    key: g.index,
                    text: g.name,
                })
            })
        return options
    }

    onNewSourceGroupChange = (_, option: IDropdownOption) => {
        this.setState({ newSourceGroupKey: option.key as string })
    }

    onGroupChange = (_, option: IDropdownOption) => {
        const source = this.state.selectedSource
        if (!source) return
        const currentIndex = this.getSourceGroupIndex(source)
        if (option.key === "none") {
            if (currentIndex !== null) {
                this.props.removeFromGroup(currentIndex, [source.sid])
            }
            return
        }
        const targetIndex = Number(option.key)
        if (currentIndex !== null && targetIndex === currentIndex) return
        this.props.addToGroup(targetIndex, source.sid)
    }

    onToggleHidden = () => {
        this.props.toggleSourceHidden(this.state.selectedSource)
        this.setState({
            selectedSource: {
                ...this.state.selectedSource,
                hidden: !this.state.selectedSource.hidden,
            } as RSSSource,
        })
    }

    render = () => {
        // Compute the filtered list once per render; it's used both for the
        // DetailsList items and the "no match" empty state, so caching avoids a
        // double pass over all sources.
        const filtered = this.filteredSources()
        return (
        <div className="tab-body">
            {this.props.serviceOn && (
                <MessageBar messageBarType={MessageBarType.info}>
                    {intl.get("sources.serviceWarning")}
                </MessageBar>
            )}
            <Label>{intl.get("sources.opmlFile")}</Label>
            <Stack horizontal>
                <Stack.Item>
                    <PrimaryButton
                        onClick={this.props.importOPML}
                        text={intl.get("sources.import")}
                    />
                </Stack.Item>
                <Stack.Item>
                    <DefaultButton
                        onClick={this.props.exportOPML}
                        text={intl.get("sources.export")}
                    />
                </Stack.Item>
            </Stack>

            {this.state.message && (
                <MessageBar
                    messageBarType={this.state.message.type}
                    onDismiss={() => this.setState({ message: null })}
                    styles={{ root: { marginTop: 8 } }}
                >
                    {this.state.message.text}
                </MessageBar>
            )}

            <form onSubmit={this.addSource}>
                <Label htmlFor="newUrl">
                    {this.state.feedPreview
                        ? intl.get("sources.addStep2")
                        : intl.get("sources.add")}
                </Label>
                <Stack horizontal>
                    <Stack.Item grow>
                        <TextField
                            onGetErrorMessage={v => {
                                // Empty is allowed (e.g. right after a successful
                                // add the field is cleared); only flag a non-empty
                                // but invalid value so we don't show a spurious
                                // "bad URL" error on the just-cleared input.
                                const trimmed = (v || "").trim()
                                if (!trimmed) return ""
                                return urlTest(trimmed) ? "" : intl.get("sources.badUrl")
                            }}
                            validateOnLoad={false}
                            placeholder={intl.get("sources.inputUrl")}
                            value={this.state.newUrl}
                            disabled={this.state.addingSource}
                            id="newUrl"
                            name="newUrl"
                            onChange={this.handleInputChange}
                        />
                    </Stack.Item>
                    <Stack.Item>
                        <PrimaryButton
                            disabled={!urlTest(this.state.newUrl.trim()) || this.state.discovering ||
                                this.state.addingSource ||
                                (this.state.feedCandidates.length > 0 && !this.state.selectedFeed)}
                            type="submit"
                            text={
                                this.state.discovering ? intl.get("sources.discovering") :
                                    this.state.feedPreview ? intl.get("add") :
                                    this.state.selectedFeed ? intl.get("sources.retry") : intl.get("sources.discover")
                            }
                        />
                    </Stack.Item>
                </Stack>
                {this.state.feedCandidates.length > 0 && !this.state.feedCandidates[0].articles && (
                    <Dropdown
                        label={intl.get("sources.chooseFeed")}
                        options={this.state.feedCandidates.map(feed => ({
                            key: feed.url,
                            text: feed.title ? `${feed.title} · ${feed.url}` : feed.url,
                        }))}
                        selectedKey={this.state.selectedFeed}
                        disabled={this.state.addingSource}
                        onChange={(_, option) => this.selectFeed(String(option.key))}
                    />
                )}
                {this.state.feedPreview && (
                    <div>
                        <Label>{intl.get("sources.preview")}</Label>
                        {this.state.feedPreview.articles.length > 0 ? (
                            <ul style={{ margin: "0 0 8px", paddingInlineStart: 22 }}>
                                {this.state.feedPreview.articles.map((title, index) => <li key={index}>{title}</li>)}
                            </ul>
                        ) : intl.get("sources.previewEmpty")}
                    </div>
                )}
                {this.state.feedPreview && (
                    <>
                        <Stack styles={{ root: { marginTop: 8 } }}>
                            <Stack.Item grow>
                                <TextField
                                    label={intl.get("sources.name")}
                                    value={this.state.newSourceAddName}
                                    name="newSourceAddName"
                                    onChange={this.handleInputChange}
                                />
                            </Stack.Item>
                        </Stack>
                        <Stack
                            horizontal
                            tokens={{ childrenGap: 16 }}
                            styles={{ root: { marginTop: 8 } }}
                        >
                            <Stack.Item grow>
                                <Dropdown
                                    label={intl.get("sources.group")}
                                    options={this.groupDropdownOptions()}
                                    selectedKey={this.state.newSourceGroupKey ?? "none"}
                                    onChange={this.onNewSourceGroupChange}
                                />
                            </Stack.Item>
                            <Stack.Item grow>
                                <Dropdown
                                    label={intl.get("sources.fetchFrequency")}
                                    options={this.fetchFrequencyOptions()}
                                    selectedKey={this.state.newSourceFetchFrequency ?? "0"}
                                    onChange={this.onNewSourceFetchFrequencyChange}
                                />
                            </Stack.Item>
                        </Stack>
                        <ChoiceGroup
                            label={intl.get("sources.openTarget")}
                            options={this.sourceOpenTargetChoices()}
                            selectedKey={
                                this.state.newSourceOpenTarget ?? String(SourceOpenTarget.Local)
                            }
                            onChange={this.onNewSourceOpenTargetChange}
                        />
                    </>
                )}
            </form>

            <Stack horizontal verticalAlign="center" styles={{ root: { marginTop: 12, marginBottom: 4 } }}>
                <Stack.Item grow>
                    <SearchBox
                        placeholder={intl.get("sources.search")}
                        value={this.state.searchQuery}
                        onChange={this.onSearchChange}
                        underlined
                    />
                </Stack.Item>
                <Stack.Item>
                    <IconButton
                        iconProps={{
                            iconName: this.state.listCollapsed ? "ChevronDown" : "ChevronUp",
                        }}
                        title={
                            this.state.listCollapsed
                                ? intl.get("sources.expandList")
                                : intl.get("sources.collapseList")
                        }
                        ariaLabel={intl.get("sources.collapseList")}
                        onClick={this.toggleListCollapsed}
                    />
                </Stack.Item>
            </Stack>

            {!this.state.listCollapsed && (
                <>
                    <Checkbox
                        label={intl.get("sources.failedOnly")}
                        checked={this.state.failedOnly}
                        onChange={(_, failedOnly) => this.setState({ failedOnly })}
                        styles={{ root: { margin: "8px 0" } }}
                    />
                    <DetailsList
                        compact={Object.keys(this.props.sources).length >= 15}
                        items={filtered}
                        columns={this.columns()}
                        getKey={s => s.sid}
                        setKey="selected"
                        selection={this.selection}
                        selectionMode={SelectionMode.multiple}
                    />
                    {(this.state.searchQuery || this.state.failedOnly) && filtered.length === 0 && (
                        <div
                            className="empty"
                            style={{
                                textAlign: "center",
                                padding: 16,
                                color: "var(--gray)",
                            }}
                        >
                            {intl.get(this.state.failedOnly && !this.state.searchQuery ? "sources.noFailures" : "sources.noMatch")}
                        </div>
                    )}
                </>
            )}

            {/* Edit panel: scrolled into view on selection so editing does not
                require manually scrolling past the whole source list. */}
            <div className="sources-edit-panel" ref={this.editPanelRef}>
            {this.state.selectedSource && (
                <>
                    {this.state.selectedSource.serviceRef && (
                        <MessageBar messageBarType={MessageBarType.info}>
                            {intl.get("sources.serviceManaged")}
                        </MessageBar>
                    )}
                    <Label>{intl.get("sources.selected")}</Label>
                    <Stack horizontal>
                        <Stack.Item>
                            <Dropdown
                                options={this.sourceEditOptions()}
                                selectedKey={this.state.sourceEditOption}
                                onChange={this.onSourceEditOptionChange}
                                style={{ width: 120 }}
                            />
                        </Stack.Item>
                        {this.state.sourceEditOption === EditDropdownKeys.Name && (
                            <>
                                <Stack.Item grow>
                                    <TextField
                                        onGetErrorMessage={v =>
                                            v.trim().length == 0 ? intl.get("emptyName") : ""
                                        }
                                        validateOnLoad={false}
                                        placeholder={intl.get("sources.name")}
                                        value={this.state.newSourceName}
                                        name="newSourceName"
                                        onChange={this.handleInputChange}
                                    />
                                </Stack.Item>
                                <Stack.Item>
                                    <DefaultButton
                                        disabled={this.state.newSourceName.trim().length == 0}
                                        onClick={this.updateSourceName}
                                        text={intl.get("sources.editName")}
                                    />
                                </Stack.Item>
                            </>
                        )}
                        {this.state.sourceEditOption === EditDropdownKeys.Icon && (
                            <>
                                <Stack.Item grow>
                                    <TextField
                                        onGetErrorMessage={v => {
                                            const trimmed = (v || "").trim()
                                            if (!trimmed) return ""
                                            return urlTest(trimmed) ? "" : intl.get("sources.badUrl")
                                        }}
                                        validateOnLoad={false}
                                        placeholder={intl.get("sources.inputUrl")}
                                        value={this.state.newSourceIcon}
                                        name="newSourceIcon"
                                        onChange={this.handleInputChange}
                                    />
                                </Stack.Item>
                                <Stack.Item>
                                    <DefaultButton
                                        disabled={!urlTest(this.state.newSourceIcon.trim())}
                                        onClick={this.updateSourceIcon}
                                        text={intl.get("edit")}
                                    />
                                </Stack.Item>
                            </>
                        )}
                        {this.state.sourceEditOption === EditDropdownKeys.Url &&
                            (this.state.selectedSource.serviceRef ? (
                                // Service-synced feeds are owned by the
                                // service; changing the address must happen
                                // there.
                                <>
                                    <Stack.Item grow>
                                        <TextField
                                            disabled
                                            value={this.state.selectedSource.url}
                                        />
                                    </Stack.Item>
                                    <Stack.Item>
                                        <DefaultButton
                                            onClick={() =>
                                                window.utils.writeClipboard(
                                                    this.state.selectedSource.url
                                                )
                                            }
                                            text={intl.get("context.copy")}
                                        />
                                    </Stack.Item>
                                </>
                            ) : (
                                <>
                                    <Stack.Item grow>
                                        <TextField
                                            name="newSourceUrl"
                                            placeholder={intl.get("sources.inputUrl")}
                                            value={this.state.newSourceUrl}
                                            onChange={this.handleInputChange}
                                            onGetErrorMessage={v => {
                                                const trimmed = (v || "").trim()
                                                if (!trimmed) return ""
                                                return urlTest(trimmed)
                                                    ? ""
                                                    : intl.get("sources.badUrl")
                                            }}
                                            validateOnLoad={false}
                                        />
                                    </Stack.Item>
                                    <Stack.Item>
                                        <DefaultButton
                                            disabled={
                                                !urlTest(this.state.newSourceUrl.trim()) ||
                                                this.state.newSourceUrl.trim() ===
                                                    this.state.selectedSource.url
                                            }
                                            onClick={this.updateSourceUrl}
                                            text={intl.get("edit")}
                                        />
                                    </Stack.Item>
                                    <Stack.Item>
                                        <DefaultButton
                                            onClick={() =>
                                                window.utils.writeClipboard(
                                                    this.state.selectedSource.url
                                                )
                                            }
                                            text={intl.get("context.copy")}
                                        />
                                    </Stack.Item>
                                </>
                            ))}
                    </Stack>
                    {!this.state.selectedSource.serviceRef && (
                        <>
                            <Label>{intl.get("sources.fetchFrequency")}</Label>
                            <Stack>
                                <Stack.Item>
                                    <Dropdown
                                        options={this.fetchFrequencyOptions()}
                                        selectedKey={
                                            this.state.selectedSource.fetchFrequency
                                                ? String(this.state.selectedSource.fetchFrequency)
                                                : "0"
                                        }
                                        onChange={this.onFetchFrequencyChange}
                                        style={{ width: 200 }}
                                    />
                                </Stack.Item>
                            </Stack>
                        </>
                    )}
                    <ChoiceGroup
                        label={intl.get("sources.openTarget")}
                        options={this.sourceOpenTargetChoices()}
                        selectedKey={String(this.state.selectedSource.openTarget)}
                        onChange={this.onOpenTargetChange}
                    />
                    <Stack horizontal verticalAlign="baseline">
                        <Stack.Item grow>
                            <Label>{intl.get("sources.hidden")}</Label>
                        </Stack.Item>
                        <Stack.Item>
                            <Toggle
                                checked={this.state.selectedSource.hidden}
                                onChange={this.onToggleHidden}
                            />
                        </Stack.Item>
                    </Stack>
                    <Label>{intl.get("sources.group")}</Label>
                    <Stack horizontal>
                        <Stack.Item grow>
                            <Dropdown
                                options={this.groupDropdownOptions()}
                                selectedKey={
                                    this.getSourceGroupIndex(this.state.selectedSource) ?? "none"
                                }
                                onChange={this.onGroupChange}
                            />
                        </Stack.Item>
                    </Stack>
                    {!this.state.selectedSource.serviceRef && (
                        <Stack horizontal>
                            <Stack.Item>
                                <DangerButton
                                    onClick={() =>
                                        this.props.deleteSource(this.state.selectedSource)
                                    }
                                    key={this.state.selectedSource.sid}
                                    text={intl.get("sources.delete")}
                                />
                            </Stack.Item>
                            <Stack.Item>
                                <span className="settings-hint">
                                    {intl.get("sources.deleteWarning")}
                                </span>
                            </Stack.Item>
                        </Stack>
                    )}
                </>
            )}
            {this.state.selectedSources &&
                (this.state.selectedSources.filter(s => s.serviceRef).length === 0 ? (
                    <>
                        <Label>{intl.get("sources.selectedMulti")}</Label>
                        <Stack horizontal>
                            <Stack.Item>
                                <DangerButton
                                    onClick={() =>
                                        this.props.deleteSources(this.state.selectedSources)
                                    }
                                    text={intl.get("sources.delete")}
                                />
                            </Stack.Item>
                            <Stack.Item>
                                <span className="settings-hint">
                                    {intl.get("sources.deleteWarning")}
                                </span>
                            </Stack.Item>
                        </Stack>
                    </>
                ) : (
                    <MessageBar messageBarType={MessageBarType.info}>
                        {intl.get("sources.serviceManaged")}
                    </MessageBar>
                ))}
            </div>
        </div>
        )
    }
}

export default SourcesTab
