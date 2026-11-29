import { connect } from "react-redux"
import { createSelector } from "reselect"
import { RootState } from "../../scripts/reducer"
import RulesTab from "../../components/settings/rules"
import { AppDispatch } from "../../scripts/utils"
import { RSSSource, updateSource } from "../../scripts/models/source"
import { SourceRule } from "../../scripts/models/rule"

const getSources = (state: RootState) => state.sources

const mapStateToProps = createSelector([getSources], sources => ({
    sources: sources,
}))

const mapDispatchToProps = (dispatch: AppDispatch) => ({
    // A new object rather than a mutation of the state object: reducers and
    // memoized selectors rely on the identity change.
    updateSourceRules: (source: RSSSource, rules: SourceRule[]) =>
        dispatch(updateSource({ ...source, rules })),
})

const RulesTabContainer = connect(mapStateToProps, mapDispatchToProps)(RulesTab)
export default RulesTabContainer
