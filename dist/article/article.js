const params = new URLSearchParams(location.search)
const get = name => params.get(name) || ""
let dir = get("d")
if (dir === "1") {
    document.body.classList.add("rtl")
} else if (dir === "2") {
    document.body.classList.add("vertical")
    document.body.addEventListener("wheel", (evt) => {
        document.scrollingElement.scrollLeft -= evt.deltaY;
    });
}
async function getArticle(url) {
    const article = get("a")
    if (get("m") === "1" && url) {
        try {
            const parsed = await Mercury.parse(url, { html: article })
            if (parsed.content) return parsed.content
        } catch (error) {
            console.warn("Unable to extract the full article:", error)
        }
    }
    return get("m") === "1" ? get("fallback") : article
}
document.documentElement.style.fontSize = get("s") + "px"
let font = get("f")
if (font) document.body.style.fontFamily = `"${font}"`
const url = get("u")
getArticle(url).then(article => {
    const dom = new DOMParser().parseFromString(get("h"), "text/html")
    const body = dom.querySelector("article")
    if (!body) return
    body.innerHTML = article

    for (const element of dom.querySelectorAll("script, base, meta, link, object, embed")) {
        element.remove()
    }
    for (const frame of dom.querySelectorAll("iframe[srcdoc]")) frame.removeAttribute("srcdoc")
    for (const element of dom.querySelectorAll("[src], [href], [poster]")) {
        for (const attr of ["src", "href", "poster"]) {
            const value = element.getAttribute(attr)
            if (value === null || (attr === "href" && value.startsWith("#"))) continue
            try {
                const absolute = new URL(value, /^https?:\/\//i.test(url) ? url : undefined)
                if (absolute.protocol === "http:" || absolute.protocol === "https:" ||
                    (absolute.protocol === "data:" && attr === "src" && element.tagName === "IMG")) {
                    element.setAttribute(attr, absolute.href)
                    continue
                }
            } catch {
                // The article lacks a valid base or the link is malformed.
            }
            element.removeAttribute(attr)
        }
    }
    const main = document.getElementById("main")
    main.replaceChildren(...dom.body.childNodes)
    main.classList.add("show")
})
