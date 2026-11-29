import * as React from "react"
import intl from "react-intl-universal"
import { connect } from "react-redux"
import { RootState } from "../../scripts/reducer"
import { SearchBox, ISearchBox } from "@fluentui/react"
import { AppDispatch, validateRegex } from "../../scripts/utils"
import { performSearch } from "../../scripts/models/page"

type SearchProps = {
    searchOn: boolean
    initQuery: string
    dispatch: AppDispatch
}

type SearchState = {
    query: string
}

class ArticleSearch extends React.Component<SearchProps, SearchState> {
    private searchTimer: ReturnType<typeof setTimeout>
    inputRef: React.RefObject<ISearchBox>

    constructor(props: SearchProps) {
        super(props)
        this.inputRef = React.createRef<ISearchBox>()
        this.state = { query: props.initQuery }
    }

    private submitSearch = (query: string) => {
        clearTimeout(this.searchTimer)
        if (validateRegex(query)) this.props.dispatch(performSearch(query))
    }

    onSearchChange = (_, query: string) => {
        this.setState({ query })
        clearTimeout(this.searchTimer)
        if (query === "") this.submitSearch(query)
        else this.searchTimer = setTimeout(() => this.submitSearch(query), 250)
    }

    componentDidUpdate(prevProps: SearchProps) {
        if (this.props.searchOn && !prevProps.searchOn) {
            this.setState({ query: this.props.initQuery })
            this.inputRef.current?.focus()
        } else if (!this.props.searchOn && prevProps.searchOn) {
            clearTimeout(this.searchTimer)
        }
    }

    componentWillUnmount() {
        clearTimeout(this.searchTimer)
    }

    render() {
        return (
            this.props.searchOn && (
                <SearchBox
                    componentRef={this.inputRef}
                    className="article-search"
                    placeholder={intl.get("search")}
                    value={this.state.query}
                    onChange={this.onSearchChange}
                    onSearch={this.submitSearch}
                />
            )
        )
    }
}

const getSearchProps = (state: RootState) => ({
    searchOn: state.page.searchOn,
    initQuery: state.page.filter.search,
})
export default connect(getSearchProps)(ArticleSearch)
