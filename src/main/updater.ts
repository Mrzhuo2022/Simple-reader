import { net } from "electron"
import packageInfo from "../../package.json"
import { store } from "./settings"

// GitHub release that this binary was built from. We compare the latest
// published release tag against this to decide whether an update is available.
const REPO = "Mrzhuo2022/Simple-reader"
const LATEST_URL = `https://api.github.com/repos/${REPO}/releases/latest`

// Only re-check at most once per day so we don't burn through GitHub's
// unauthenticated rate limit (60 req/IP/hour) on every app launch.
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

const LAST_CHECK_KEY = "updateLastCheckedAt"
const LATEST_VERSION_KEY = "updateLatestVersion"
const LATEST_URL_STORE_KEY = "updateLatestUrl"

export type UpdateStatus = {
    hasUpdate: boolean
    currentVersion: string
    latestVersion: string
    releaseUrl: string
}

/**
 * Strip a leading "v" from a GitHub tag (e.g. "v1.2.3" -> "1.2.3") and any
 * trailing pre-release/build metadata so we only compare the x.y.z core.
 */
function normalizeVersion(raw: string): string {
    return raw
        .trim()
        .replace(/^v/i, "")
        .replace(/[-+].*$/, "")
}

/**
 * Compare two "x.y.z" versions. Returns a negative number if a < b, zero if
 * equal, positive if a > b. Non-numeric segments are treated as 0.
 */
function compareVersions(a: string, b: string): number {
    const pa = normalizeVersion(a).split(".")
    const pb = normalizeVersion(b).split(".")
    const len = Math.max(pa.length, pb.length)
    for (let i = 0; i < len; i++) {
        const na = parseInt(pa[i] || "0", 10)
        const nb = parseInt(pb[i] || "0", 10)
        if (na !== nb) return na - nb
    }
    return 0
}

async function fetchLatestRelease(): Promise<{ tag: string; url: string } | null> {
    try {
        // Electron's network stack rather than Node's https: it goes through
        // the default session, so the proxy the user configured for feeds
        // (PAC or system) applies to this request too.
        const response = await net.fetch(LATEST_URL, {
            headers: {
                "User-Agent": "Simple-Reader-Updater",
                "Accept": "application/vnd.github+json",
            },
            // Don't let a hung request block startup forever.
            signal: AbortSignal.timeout(10000),
        })
        // 404 means there's no "latest" release yet (only drafts/prereleases).
        if (response.status !== 200) return null
        const data = await response.json()
        if (typeof data.tag_name !== "string") return null
        // Build the URL from the tag instead of trusting the response's
        // html_url: a MITM could otherwise point the update banner at an
        // arbitrary (phishing) page.
        return {
            tag: data.tag_name,
            url: `https://github.com/${REPO}/releases/tag/${encodeURIComponent(data.tag_name)}`,
        }
    } catch {
        return null
    }
}

/**
 * Fetch the latest release from GitHub (rate-limited to once per day via the
 * persisted cache), then return whether it's newer than the running app.
 *
 * Called from the renderer via the "check-update" IPC handler. The renderer
 * always receives a definitive answer: either a fresh fetch, the cached
 * result, or { hasUpdate: false } on any error so the UI stays silent.
 */
export async function checkForUpdate(): Promise<UpdateStatus> {
    const currentVersion = packageInfo.version
    const now = Date.now()
    const lastChecked = store.get(LAST_CHECK_KEY, 0) as number

    let latestVersion = store.get(LATEST_VERSION_KEY, null) as string | null
    let releaseUrl = store.get(LATEST_URL_STORE_KEY, "") as string

    // Re-query GitHub at most once per day.
    if (now - lastChecked > CHECK_INTERVAL_MS) {
        const release = await fetchLatestRelease()
        if (release) {
            latestVersion = normalizeVersion(release.tag)
            releaseUrl = release.url
            store.set(LAST_CHECK_KEY, now)
            store.set(LATEST_VERSION_KEY, latestVersion)
            store.set(LATEST_URL_STORE_KEY, releaseUrl)
        }
    }

    const hasUpdate = latestVersion !== null && compareVersions(latestVersion, currentVersion) > 0

    return {
        hasUpdate,
        currentVersion,
        latestVersion: latestVersion || currentVersion,
        releaseUrl,
    }
}
