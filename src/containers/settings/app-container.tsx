import { connect } from "react-redux"
import intl from "react-intl-universal"
import lf from "lovefield"
import { initIntl, saveSettings, setupAutoFetch } from "../../scripts/models/app"
import * as db from "../../scripts/db"
import AppTab from "../../components/settings/app"
import { importAll } from "../../scripts/settings"
import { updateUnreadCounts } from "../../scripts/models/source"
import { AppDispatch } from "../../scripts/utils"
import type { RootState } from "../../scripts/reducer"

const mapStateToProps = ({ app }: RootState) => ({
    backupDisabled: !app.sourceInit || app.fetchingItems || app.syncing || app.settings.saving,
})

const mapDispatchToProps = (dispatch: AppDispatch) => ({
    setLanguage: (option: string) => {
        window.settings.setLocaleSettings(option)
        dispatch(initIntl())
    },
    setFetchInterval: (interval: number) => {
        window.settings.setFetchInterval(interval)
        dispatch(setupAutoFetch())
    },
    deleteArticles: async (days: number) => {
        dispatch(saveSettings())
        const date = new Date()
        date.setTime(date.getTime() - days * 86400000)
        await db.itemsDB.delete().from(db.items)
            .where(lf.op.and(db.items.date.lt(date), db.items.readLaterAt.isNull()))
            .exec()
        await dispatch(updateUnreadCounts())
        dispatch(saveSettings())
    },
    importAll: async () => {
        dispatch(saveSettings())
        try {
            // Resolves false when the app is about to restart with the imported
            // settings, true when the user backed out. Only the latter has to
            // lift the block here — and a rejected import has to as well, or
            // settings stay stuck on "saving".
            if (await importAll()) dispatch(saveSettings())
        } catch (err) {
            window.utils.showErrorBox(
                intl.get("app.restore"),
                err instanceof Error ? err.message : String(err)
            )
            dispatch(saveSettings())
        }
    },
})

const AppTabContainer = connect(mapStateToProps, mapDispatchToProps)(AppTab)
export default AppTabContainer
