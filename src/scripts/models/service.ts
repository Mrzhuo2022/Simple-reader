import * as db from "../db"
import lf from "lovefield"
import { SyncService, ServiceConfigs } from "../../schema-types"
import { AppThunk, ActionStatus } from "../utils"
import { RSSItem, insertItems, fetchItemsSuccess } from "./item"
import { saveSettings, pushNotification, pruneItemCache } from "./app"
import {
    deleteSource,
    updateUnreadCounts,
    RSSSource,
    insertSource,
    addSourceSuccess,
    updateSource,
    updateFavicon,
} from "./source"
import { createSourceGroup, addSourceToGroup } from "./group"

import { feverServiceHooks } from "./services/fever"
import { feedbinServiceHooks } from "./services/feedbin"
import { gReaderServiceHooks } from "./services/greader"
import { minifluxServiceHooks } from "./services/miniflux"
import { nextcloudServiceHooks } from "./services/nextcloud"

export interface ServiceHooks {
    authenticate?: (configs: ServiceConfigs) => Promise<boolean>
    reauthenticate?: (configs: ServiceConfigs) => Promise<ServiceConfigs>
    updateSources?: () => AppThunk<Promise<[RSSSource[], Map<string, string>]>>
    fetchItems?: () => AppThunk<Promise<[RSSItem[], ServiceConfigs]>>
    syncItems?: () => AppThunk<Promise<[Set<string>, Set<string>]>>
    markRead?: (item: RSSItem) => AppThunk<Promise<void>>
    markUnread?: (item: RSSItem) => AppThunk<Promise<void>>
    markAllRead?: (sids?: number[], date?: Date, before?: boolean) => AppThunk<Promise<void>>
    star?: (item: RSSItem) => AppThunk<Promise<void>>
    unstar?: (item: RSSItem) => AppThunk<Promise<void>>
}

export function getServiceHooksFromType(type: SyncService): ServiceHooks {
    switch (type) {
        case SyncService.Fever:
            return feverServiceHooks
        case SyncService.Feedbin:
            return feedbinServiceHooks
        case SyncService.GReader:
        case SyncService.Inoreader:
            return gReaderServiceHooks
        case SyncService.Miniflux:
            return minifluxServiceHooks
        case SyncService.Nextcloud:
            return nextcloudServiceHooks
        default:
            return {}
    }
}

export function getServiceHooks(): AppThunk<ServiceHooks> {
    return (_, getState) => {
        const { type, needsAuthentication } = getState().service
        return needsAuthentication ? {} : getServiceHooksFromType(type)
    }
}

export function syncWithService(background = false): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const hooks = dispatch(getServiceHooks())
        if (hooks.updateSources && hooks.fetchItems && hooks.syncItems) {
            try {
                dispatch({
                    type: SYNC_SERVICE,
                    status: ActionStatus.Request,
                })
                if (hooks.reauthenticate) await dispatch(reauthenticate(hooks))
                await dispatch(updateSources(hooks.updateSources))
                await dispatch(syncItems(hooks.syncItems))
                await dispatch(fetchItems(hooks.fetchItems, background))
                dispatch({
                    type: SYNC_SERVICE,
                    status: ActionStatus.Success,
                })
            } catch (err) {
                console.error(err)
                dispatch({
                    type: SYNC_SERVICE,
                    status: ActionStatus.Failure,
                    err: err,
                })
            } finally {
                if (getState().app.settings.saving) dispatch(saveSettings())
            }
        }
    }
}

function reauthenticate(hooks: ServiceHooks): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        let configs = getState().service
        if (!(await hooks.authenticate(configs))) {
            configs = await hooks.reauthenticate(configs)
            dispatch(saveServiceConfigs(configs))
        }
    }
}

function updateSources(hook: ServiceHooks["updateSources"]): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const [sources, groupsMap] = await dispatch(hook())
        const existing = new Map<string, RSSSource>()
        for (const source of Object.values(getState().sources)) {
            if (source.serviceRef) {
                existing.set(source.serviceRef, source)
            }
        }
        const forceSettings = () => {
            if (!getState().app.settings.saving) dispatch(saveSettings())
        }
        const promises = sources.map(async s => {
            if (existing.has(s.serviceRef)) {
                const doc = existing.get(s.serviceRef)
                existing.delete(s.serviceRef)
                return doc
            } else {
                const docs = (await db.sourcesDB
                    .select()
                    .from(db.sources)
                    .where(db.sources.url.eq(s.url))
                    .exec()) as RSSSource[]
                if (docs.length === 0) {
                    // Create a new source
                    forceSettings()
                    const inserted = await dispatch(insertSource(s))
                    inserted.unreadCount = 0
                    dispatch(addSourceSuccess(inserted, true))
                    window.settings.saveGroups(getState().groups)
                    dispatch(updateFavicon([inserted.sid]))
                    return inserted
                } else if (docs[0].serviceRef !== s.serviceRef) {
                    // Mark an existing source as remote and remove all items
                    const doc = docs[0]
                    forceSettings()
                    doc.serviceRef = s.serviceRef
                    doc.unreadCount = 0
                    await dispatch(updateSource(doc))
                    await db.itemsDB
                        .delete()
                        .from(db.items)
                        .where(db.items.source.eq(doc.sid))
                        .exec()
                    return doc
                } else {
                    return docs[0]
                }
            }
        })
        for (const [, source] of existing) {
            // Delete sources removed from the service side
            forceSettings()
            promises.push(dispatch(deleteSource(source, true)).then(() => null))
        }
        const sourcesResults = (await Promise.all(promises)).filter(s => s)
        if (groupsMap) {
            // Add sources to imported groups
            forceSettings()
            for (const source of sourcesResults) {
                if (groupsMap.has(source.serviceRef)) {
                    const gid = dispatch(createSourceGroup(groupsMap.get(source.serviceRef)))
                    dispatch(addSourceToGroup(gid, source.sid))
                }
            }
            const { importGroups, ...nextConfigs } = getState().service
            void importGroups
            // getState().service is live redux state; dispatching it back
            // unchanged (same reference) would skip subscriber notification.
            dispatch(saveServiceConfigs(nextConfigs))
        }
    }
}

function syncItems(hook: ServiceHooks["syncItems"]): AppThunk<Promise<void>> {
    return async dispatch => {
        const [unreadRefs, starredRefs] = await dispatch(hook())
        const rows = await db.itemsDB
            .select(db.items.serviceRef, db.items.hasRead, db.items.starred)
            .from(db.items)
            .where(
                lf.op.and(
                    db.items.serviceRef.isNotNull(),
                    lf.op.or(db.items.hasRead.eq(false), db.items.starred.eq(true))
                )
            )
            .exec()
        const markRead = new Set<string>()
        const unstar = new Set<string>()
        for (const row of rows) {
            const ref = row["serviceRef"] as string
            if (row["hasRead"] === false && !unreadRefs.has(ref)) markRead.add(ref)
            if (row["starred"] === true && !starredRefs.has(ref)) unstar.add(ref)
        }

        const updates: lf.query.Update[] = []
        const addUpdates = (column: lf.schema.Column, value: boolean, refs: Set<string>) => {
            const batchSize = 500
            const ids = [...refs]
            for (let offset = 0; offset < ids.length; offset += batchSize) {
                updates.push(
                    db.itemsDB
                        .update(db.items)
                        .set(column, value)
                        .where(
                            lf.op.and(
                                db.items.serviceRef.in(ids.slice(offset, offset + batchSize)),
                                column.eq(!value)
                            )
                        )
                )
            }
        }
        addUpdates(db.items.hasRead, true, markRead)
        addUpdates(db.items.hasRead, false, unreadRefs)
        addUpdates(db.items.starred, false, unstar)
        addUpdates(db.items.starred, true, starredRefs)

        if (updates.length > 0) {
            const transaction = db.itemsDB.createTransaction()
            await transaction.exec(updates)
            if (transaction.stats().updatedRowCount() > 0) await dispatch(updateUnreadCounts())
        }
        dispatch(syncLocalItems(unreadRefs, starredRefs))
    }
}

function fetchItems(
    hook: ServiceHooks["fetchItems"],
    background: boolean
): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const [items, configs] = await dispatch(hook())
        if (items.length > 0) {
            const inserted = await insertItems(items)
            dispatch(fetchItemsSuccess(inserted.reverse(), getState().items))
            if (background) {
                for (const item of inserted) {
                    if (item.notify) dispatch(pushNotification(item))
                }
                if (inserted.length > 0) window.utils.requestAttention()
            }
            dispatch(pruneItemCache())
            dispatch(saveServiceConfigs(configs))
        }
    }
}

export function importGroups(): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        const configs = getState().service
        if (configs.type !== SyncService.None && !configs.needsAuthentication) {
            dispatch(saveSettings())
            dispatch(saveServiceConfigs({ ...configs, importGroups: true }))
            await dispatch(syncWithService())
        }
    }
}

export function removeService(): AppThunk<Promise<void>> {
    return async (dispatch, getState) => {
        dispatch(saveSettings())
        const state = getState()
        const promises = Object.values(state.sources)
            .filter(s => s.serviceRef)
            .map(async s => {
                await dispatch(deleteSource(s, true))
            })
        await Promise.all(promises)
        dispatch(saveServiceConfigs({ type: SyncService.None }))
        dispatch(saveSettings())
    }
}

export const SAVE_SERVICE_CONFIGS = "SAVE_SERVICE_CONFIGS"
export const SYNC_SERVICE = "SYNC_SERVICE"
export const SYNC_LOCAL_ITEMS = "SYNC_LOCAL_ITEMS"

interface SaveServiceConfigsAction {
    type: typeof SAVE_SERVICE_CONFIGS
    configs: ServiceConfigs
}

interface SyncWithServiceAction {
    type: typeof SYNC_SERVICE
    status: ActionStatus
    err?
}

interface SyncLocalItemsAction {
    type: typeof SYNC_LOCAL_ITEMS
    unreadIds: Set<string>
    starredIds: Set<string>
}

export type ServiceActionTypes =
    | SaveServiceConfigsAction
    | SyncWithServiceAction
    | SyncLocalItemsAction

export function saveServiceConfigs(configs: ServiceConfigs): AppThunk {
    return dispatch => {
        window.settings.setServiceConfigs(configs)
        dispatch({
            type: SAVE_SERVICE_CONFIGS,
            configs: configs,
        })
    }
}

function syncLocalItems(unread: Set<string>, starred: Set<string>): ServiceActionTypes {
    return {
        type: SYNC_LOCAL_ITEMS,
        unreadIds: unread,
        starredIds: starred,
    }
}

export function serviceReducer(
    state = window.settings.getServiceConfigs(),
    action: ServiceActionTypes
): ServiceConfigs {
    switch (action.type) {
        case SAVE_SERVICE_CONFIGS:
            return action.configs
        default:
            return state
    }
}
