import * as db from "../db"
import lf from "lovefield"
import {
    SourceActionTypes,
    INIT_SOURCES,
    ADD_SOURCE,
    DELETE_SOURCE,
    UNHIDE_SOURCE,
    HIDE_SOURCE,
} from "./source"
import { ItemActionTypes, FETCH_ITEMS, RSSItem, TOGGLE_HIDDEN, SET_READ_LATER, applyItemReduction } from "./item"
import { ActionStatus, AppThunk, mergeSortedArrays } from "../utils"
import { PageActionTypes, SELECT_PAGE, PageType, APPLY_FILTER } from "./page"
import { pruneItemCache } from "./app"

export enum FilterType {
    None,
    ShowRead = 1 << 0,
    ShowNotStarred = 1 << 1,
    ShowHidden = 1 << 2,
    FullSearch = 1 << 3,
    CaseInsensitive = 1 << 4,
    CreatorSearch = 1 << 5,

    Default = ShowRead | ShowNotStarred,
    UnreadOnly = ShowNotStarred,
    StarredOnly = ShowRead,
    Toggles = ShowHidden | FullSearch | CaseInsensitive,
}
export class FeedFilter {
    type: FilterType
    search: string

    constructor(type: FilterType = null, search = "") {
        if (type === null && (type = window.settings.getFilterType()) === null) {
            type = FilterType.Default | FilterType.CaseInsensitive
        }
        this.type = type
        this.search = search
    }

    static toPredicates(filter: FeedFilter) {
        const type = filter.type
        const predicates = new Array<lf.Predicate>()
        if (!(type & FilterType.ShowRead)) predicates.push(db.items.hasRead.eq(false))
        if (!(type & FilterType.ShowNotStarred)) predicates.push(db.items.starred.eq(true))
        if (!(type & FilterType.ShowHidden)) predicates.push(db.items.hidden.eq(false))
        if (filter.search !== "") {
            const regex = FeedFilter.searchPattern(filter)
            if (type & FilterType.FullSearch) {
                // Include the full content column so searches reach the article
                // body, not just the (often truncated/empty) title + snippet.
                predicates.push(
                    lf.op.or(
                        db.items.title.match(regex),
                        db.items.snippet.match(regex),
                        db.items.content.match(regex)
                    )
                )
            } else {
                if (type & FilterType.CreatorSearch) {
                    const { creator } = db.items
                    predicates.push(
                        regex.test("")
                            ? lf.op.or(creator.match(regex), creator.isNull())
                            : creator.match(regex)
                    )
                } else {
                    predicates.push(db.items.title.match(regex))
                }
            }
        }
        return predicates
    }

    private static searchPattern({ search, type }: FeedFilter): RegExp | null {
        return search ? new RegExp(search, type & FilterType.CaseInsensitive ? "i" : "") : null
    }

    static matcher(filter: FeedFilter): (item: RSSItem) => boolean {
        const regex = FeedFilter.searchPattern(filter)
        const type = filter.type
        const match = (value: string) => value != null && regex.test(value)
        return item => {
            if (!(type & FilterType.ShowRead) && item.hasRead) return false
            if (!(type & FilterType.ShowNotStarred) && !item.starred) return false
            if (!(type & FilterType.ShowHidden) && item.hidden) return false
            if (!regex) return true
            if (type & FilterType.FullSearch) {
                return match(item.title) || match(item.snippet) || match(item.content)
            }
            return type & FilterType.CreatorSearch
                ? regex.test(item.creator || "")
                : match(item.title)
        }
    }

    static testItem(filter: FeedFilter, item: RSSItem) {
        return FeedFilter.matcher(filter)(item)
    }
}

export const ALL = "ALL"
export const SOURCE = "SOURCE"
export const STARRED = "STARRED"
export const READ_LATER = "READ_LATER"

export function readLaterFilter(filter: FeedFilter) {
    return {
        ...filter,
        type: filter.type | FilterType.Default | FilterType.ShowHidden,
    }
}

const LOAD_QUANTITY = 50
const RECENT_SEARCH_LIMIT = 768
type ArticlePosition = Pick<RSSItem, "date" | "_id">
const compareDates = (a: ArticlePosition, b: ArticlePosition) => b.date.getTime() - a.date.getTime()
const compareArticles = (a: ArticlePosition, b: ArticlePosition) =>
    compareDates(a, b) || b._id - a._id
const compareReadLater = (a: RSSItem, b: RSSItem) =>
    b.readLaterAt.getTime() - a.readLaterAt.getTime() || b._id - a._id

export class RSSFeed {
    _id: string
    loaded: boolean
    loading: boolean
    allLoaded: boolean
    sids: number[]
    iids: number[]
    filter: FeedFilter

    constructor(id: string = null, sids = [], filter = null) {
        this._id = id
        this.sids = sids
        this.iids = []
        this.loaded = false
        this.allLoaded = false
        this.filter = filter === null ? new FeedFilter() : filter
    }

    static async loadFeed(feed: RSSFeed, skip = 0): Promise<RSSItem[]> {
        if (feed._id === READ_LATER) {
            return (await db.itemsDB.select()
                .from(db.items)
                .where(lf.op.and(db.items.readLaterAt.isNotNull(),
                    ...FeedFilter.toPredicates(readLaterFilter(feed.filter))))
                .orderBy(db.items.readLaterAt, lf.Order.DESC)
                .orderBy(db.items._id, lf.Order.DESC)
                .skip(skip)
                .limit(LOAD_QUANTITY)
                .exec()) as RSSItem[]
        }
        if (feed.sids.length === 0) return []
        const end = skip + LOAD_QUANTITY
        if (feed.filter.search && end <= RECENT_SEARCH_LIMIT) {
            // The date index can retrieve a small recent window without evaluating
            // a filter over the whole library. Fall back for sparse matches or a
            // date tie that straddles the edge of the window.
            const recent = (await db.itemsDB
                .select()
                .from(db.items)
                .orderBy(db.items.date, lf.Order.DESC)
                .limit(RECENT_SEARCH_LIMIT)
                .exec()) as RSSItem[]
            const sources = new Set(feed.sids)
            const matches = FeedFilter.matcher(feed.filter)
            const results = recent.filter(item => sources.has(item.source) && matches(item))
            results.sort(compareArticles)
            if (
                recent.length < RECENT_SEARCH_LIMIT ||
                (results.length >= end && results[end - 1].date > recent[recent.length - 1].date)
            ) {
                return results.slice(skip, end)
            }
        }
        const predicates = FeedFilter.toPredicates(feed.filter)
        predicates.push(db.items.source.in(feed.sids))
        const where = lf.op.and(...predicates)
        if (!feed.filter.search) {
            return (await db.itemsDB
                .select()
                .from(db.items)
                .where(where)
                .orderBy(db.items.date, lf.Order.DESC)
                .skip(skip)
                .limit(LOAD_QUANTITY)
                .exec()) as RSSItem[]
        }

        // Sort result positions explicitly so equal timestamps have the same
        // tie-breaker as the recent window. Retrieve the full rows for the page.
        const positions = (await db.itemsDB
            .select(db.items._id, db.items.date)
            .from(db.items)
            .where(where)
            .exec()) as ArticlePosition[]
        positions.sort(compareArticles)
        const ids = positions.slice(skip, end).map(({ _id }) => _id)
        if (ids.length === 0) return []
        const rows = (await db.itemsDB
            .select()
            .from(db.items)
            .where(db.items._id.in(ids))
            .exec()) as RSSItem[]
        return rows.sort(compareArticles)
    }
}

export type FeedState = {
    [_id: string]: RSSFeed
}

export const INIT_FEEDS = "INIT_FEEDS"
export const INIT_FEED = "INIT_FEED"
export const LOAD_MORE = "LOAD_MORE"
export const DISMISS_ITEMS = "DISMISS_ITEMS"

interface initFeedsAction {
    type: typeof INIT_FEEDS
    status: ActionStatus
}

interface initFeedAction {
    type: typeof INIT_FEED
    status: ActionStatus
    feed?: RSSFeed
    items?: RSSItem[]
    err?
}

interface loadMoreAction {
    type: typeof LOAD_MORE
    status: ActionStatus
    feed: RSSFeed
    items?: RSSItem[]
    allLoaded?: boolean
    err?
}

interface dismissItemsAction {
    type: typeof DISMISS_ITEMS
    fid: string
    iids: Set<number>
}

export type FeedActionTypes = initFeedAction | initFeedsAction | loadMoreAction | dismissItemsAction

export function dismissItems(): AppThunk {
    return (dispatch, getState) => {
        const state = getState()
        const fid = state.page.feedId
        const feed = state.feeds[fid]
        if (!feed?.loaded) return
        const matches = FeedFilter.matcher(fid === READ_LATER ? readLaterFilter(feed.filter) : feed.filter)
        const iids = new Set<number>()
        for (const iid of feed.iids) {
            const item = state.items[iid]
            if (!matches(item)) {
                iids.add(iid)
            }
        }
        if (iids.size > 0) dispatch({ type: DISMISS_ITEMS, fid, iids })
    }
}

export function initFeedsRequest(): FeedActionTypes {
    return {
        type: INIT_FEEDS,
        status: ActionStatus.Request,
    }
}
export function initFeedsSuccess(): FeedActionTypes {
    return {
        type: INIT_FEEDS,
        status: ActionStatus.Success,
    }
}

export function initFeedSuccess(feed: RSSFeed, items: RSSItem[]): FeedActionTypes {
    return {
        type: INIT_FEED,
        status: ActionStatus.Success,
        items: items,
        feed: feed,
    }
}

export function initFeedFailure(err): FeedActionTypes {
    return {
        type: INIT_FEED,
        status: ActionStatus.Failure,
        err: err,
    }
}

export function initFeeds(force = false): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        dispatch(initFeedsRequest())
        const { feeds, page } = getState()
        const feed = feeds[page.feedId]
        if (feed && (!feed.loaded || force)) {
            try {
                const items = await RSSFeed.loadFeed(feed)
                const current = getState().feeds[feed._id]
                if (current?.filter === feed.filter && current.sids === feed.sids) {
                    dispatch(initFeedSuccess(feed, items))
                    dispatch(pruneItemCache())
                }
            } catch (err) {
                console.error(err)
                dispatch(initFeedFailure(err))
            }
        }
        dispatch(initFeedsSuccess())
    }
}

export function loadMoreRequest(feed: RSSFeed): FeedActionTypes {
    return {
        type: LOAD_MORE,
        status: ActionStatus.Request,
        feed: feed,
    }
}

export function loadMoreSuccess(
    feed: RSSFeed,
    items: RSSItem[],
    allLoaded = items.length < LOAD_QUANTITY
): FeedActionTypes {
    return {
        type: LOAD_MORE,
        status: ActionStatus.Success,
        feed: feed,
        items: items,
        allLoaded,
    }
}

export function loadMoreFailure(feed: RSSFeed, err): FeedActionTypes {
    return {
        type: LOAD_MORE,
        status: ActionStatus.Failure,
        feed: feed,
        err: err,
    }
}

export function loadMore(feed: RSSFeed): AppThunk<Promise<void>> {
    return (dispatch, getState) => {
        if (
            getState().feeds[feed._id] === feed &&
            feed.loaded &&
            !feed.loading &&
            !feed.allLoaded
        ) {
            dispatch(loadMoreRequest(feed))
            const state = getState()
            const matches = FeedFilter.matcher(feed._id === READ_LATER ? readLaterFilter(feed.filter) : feed.filter)
            const skipNum = feed.iids.filter(i => matches(state.items[i])).length
            return RSSFeed.loadFeed(feed, skipNum)
                .then(items => {
                    const current = getState().feeds[feed._id]
                    if (current?.filter === feed.filter && current.sids === feed.sids) {
                        const existing = new Set(current.iids)
                        dispatch(
                            loadMoreSuccess(
                                current,
                                items.filter(item => !existing.has(item._id)),
                                items.length < LOAD_QUANTITY
                            )
                        )
                    }
                })
                .catch(e => {
                    console.error(e)
                    const current = getState().feeds[feed._id]
                    if (current?.filter === feed.filter && current.sids === feed.sids) {
                        dispatch(loadMoreFailure(current, e))
                    }
                })
        }
        return new Promise((_, reject) => {
            reject()
        })
    }
}

export function feedReducer(
    state: FeedState = { [ALL]: new RSSFeed(ALL) },
    action: SourceActionTypes | ItemActionTypes | FeedActionTypes | PageActionTypes
): FeedState {
    switch (action.type) {
        case INIT_SOURCES:
            switch (action.status) {
                case ActionStatus.Success:
                    return {
                        ...state,
                        [ALL]: new RSSFeed(
                            ALL,
                            Object.values(action.sources)
                                .filter(s => !s.hidden)
                                .map(s => s.sid)
                        ),
                    }
                default:
                    return state
            }
        case ADD_SOURCE:
        case UNHIDE_SOURCE:
            switch (action.status) {
                case ActionStatus.Success:
                    return {
                        ...state,
                        [ALL]: new RSSFeed(
                            ALL,
                            [...state[ALL].sids, action.source.sid],
                            state[ALL].filter
                        ),
                    }
                default:
                    return state
            }
        case DELETE_SOURCE:
        case HIDE_SOURCE: {
            const nextState = {}
            for (const [id, feed] of Object.entries(state)) {
                nextState[id] = new RSSFeed(
                    id,
                    feed.sids.filter(sid => sid != action.source.sid),
                    feed.filter
                )
            }
            return nextState
        }
        case APPLY_FILTER: {
            const nextState = {}
            for (const [id, feed] of Object.entries(state)) {
                nextState[id] = {
                    ...feed,
                    filter: action.filter,
                    loaded: false,
                    loading: false,
                }
            }
            return nextState
        }
        case FETCH_ITEMS:
            switch (action.status) {
                case ActionStatus.Success: {
                    if (action.items.length === 0) return state
                    let nextState = state
                    for (const feed of Object.values(state)) {
                        if (feed.loaded) {
                            const sources = new Set(feed.sids)
                            const matches = FeedFilter.matcher(feed.filter)
                            const items = action.items.filter(
                                i => sources.has(i.source) && matches(i)
                            )
                            if (items.length > 0) {
                                const oldItems = feed.iids.map(id => action.itemState[id])
                                const nextItems = mergeSortedArrays(
                                    oldItems,
                                    items,
                                    feed.filter.search ? compareArticles : compareDates
                                )
                                if (nextState === state) nextState = { ...state }
                                nextState[feed._id] = {
                                    ...feed,
                                    iids: nextItems.map(i => i._id),
                                }
                            }
                        }
                    }
                    return nextState
                }
                default:
                    return state
            }
        case DISMISS_ITEMS: {
            const nextState = { ...state }
            const feed = state[action.fid]
            nextState[action.fid] = {
                ...feed,
                iids: feed.iids.filter(iid => !action.iids.has(iid)),
            }
            return nextState
        }
        case INIT_FEED:
            switch (action.status) {
                case ActionStatus.Success:
                    return {
                        ...state,
                        [action.feed._id]: {
                            ...action.feed,
                            loaded: true,
                            allLoaded: action.items.length < LOAD_QUANTITY,
                            iids: action.items.map(i => i._id),
                        },
                    }
                default:
                    return state
            }
        case LOAD_MORE:
            switch (action.status) {
                case ActionStatus.Request:
                    return {
                        ...state,
                        [action.feed._id]: {
                            ...action.feed,
                            loading: true,
                        },
                    }
                case ActionStatus.Success:
                    return {
                        ...state,
                        [action.feed._id]: {
                            ...action.feed,
                            loading: false,
                            allLoaded: action.allLoaded ?? action.items.length < LOAD_QUANTITY,
                            iids: [...action.feed.iids, ...action.items.map(i => i._id)],
                        },
                    }
                case ActionStatus.Failure:
                    return {
                        ...state,
                        [action.feed._id]: {
                            ...action.feed,
                            loading: false,
                        },
                    }
                default:
                    return state
            }
        case TOGGLE_HIDDEN: {
            const nextItem = applyItemReduction(action.item, action.type)
            const filteredFeeds = Object.values(state).filter(
                feed => feed._id !== READ_LATER && feed.loaded && !FeedFilter.testItem(feed.filter, nextItem)
            )
            if (filteredFeeds.length > 0) {
                const nextState = { ...state }
                for (const feed of filteredFeeds) {
                    nextState[feed._id] = {
                        ...feed,
                        iids: feed.iids.filter(id => id != nextItem._id),
                    }
                }
                return nextState
            } else {
                return state
            }
        }
        case SET_READ_LATER: {
            const queue = state[READ_LATER]
            if (!queue) return state
            const item = action.item
            const iids = queue.iids.filter(id => id !== item._id)
            if (queue.loaded && item.readLaterAt &&
                FeedFilter.testItem(readLaterFilter(queue.filter), item)) {
                const index = iids.findIndex(id => compareReadLater(item, action.itemState[id]) < 0)
                if (index >= 0) iids.splice(index, 0, item._id)
                else if (queue.allLoaded) iids.push(item._id)
            }
            return {
                ...state,
                [READ_LATER]: {
                    ...queue,
                    // Invalidate requests using an offset from before the queue changed.
                    sids: [],
                    loading: false,
                    iids,
                },
            }
        }
        case SELECT_PAGE:
            switch (action.pageType) {
                case PageType.ReadLater:
                    return { ...state, [READ_LATER]: new RSSFeed(READ_LATER, [], action.filter) }
                case PageType.Sources:
                    return {
                        ...state,
                        [SOURCE]: new RSSFeed(SOURCE, action.sids, action.filter),
                    }
                case PageType.AllArticles:
                case PageType.Starred:
                    return action.init
                        ? {
                              ...state,
                              [ALL]: {
                                  ...state[ALL],
                                  loaded: false,
                                  filter: action.filter,
                              },
                          }
                        : state
                default:
                    return state
            }
        default:
            return state
    }
}
