import { SchemaTypes, ServiceConfigs, SyncService } from "../schema-types"

const settingsKeys = [
    "version",
    "theme",
    "pac",
    "pacOn",
    "view",
    "locale",
    "sourceGroups",
    "fontSize",
    "fontFamily",
    "menuOn",
    "fetchInterval",
    "searchEngine",
    "filterType",
    "listViewConfigs",
    "shortcuts",
    "closeToTray",
] as const

const serviceKeys = [
    "type",
    "endpoint",
    "username",
    "importGroups",
    "fetchLimit",
    "apiKeyAuth",
    "useInt32",
    "useInt64",
    "lastId",
    "lastFetched",
    "lastModified",
    "removeInoreaderAd",
]

const serviceCredentials: Partial<Record<SyncService, string[]>> = {
    [SyncService.Fever]: ["apiKey"],
    [SyncService.Feedbin]: ["password"],
    [SyncService.GReader]: ["password", "auth"],
    [SyncService.Inoreader]: ["password", "auth", "inoreaderId", "inoreaderKey"],
    [SyncService.Miniflux]: ["authKey"],
    [SyncService.Nextcloud]: ["password"],
}

type ServiceSettings = ServiceConfigs & Record<string, unknown>

function pickSettings(settings: Partial<SchemaTypes>): Partial<SchemaTypes> {
    return Object.fromEntries(
        settingsKeys.filter(key => Object.hasOwn(settings, key)).map(key => [key, settings[key]])
    )
}

function portableUrl(value: unknown) {
    if (typeof value !== "string" || !value) return value
    try {
        const url = new URL(value)
        if (url.username || url.password || url.search || url.hash) {
            url.username = ""
            url.password = ""
            url.search = ""
            url.hash = ""
            return url.href
        }
    } catch {
        return ""
    }
    return value
}

export function createBackupSettings(settings: Partial<SchemaTypes>): Record<string, unknown> {
    const portable: Record<string, unknown> = pickSettings(settings)
    if ("pac" in portable) {
        const pac = portableUrl(portable.pac)
        if (pac !== portable.pac) portable.pacOn = false
        portable.pac = pac
    }
    if (settings.aiConfigs) {
        const { apiKey, ...ai } = settings.aiConfigs
        void apiKey
        portable.aiConfigs = { ...ai, baseUrl: portableUrl(ai.baseUrl) }
    }
    if (settings.serviceConfigs) {
        const service = settings.serviceConfigs as ServiceSettings
        const config = Object.fromEntries(
            serviceKeys.filter(key => Object.hasOwn(service, key)).map(key => [key, service[key]])
        )
        if ("endpoint" in config) config.endpoint = portableUrl(config.endpoint)
        portable.serviceConfigs = config
    }
    return portable
}

export function restoreBackupSettings(
    backup: Partial<SchemaTypes>,
    current: Partial<SchemaTypes>
): SchemaTypes {
    const next = pickSettings(backup) as SchemaTypes
    if (backup.serviceConfigs) {
        const saved = backup.serviceConfigs as ServiceSettings
        const existing = current.serviceConfigs as ServiceSettings | undefined
        const credentials = serviceCredentials[saved.type]
        const sameAccount =
            existing &&
            typeof saved.username === "string" &&
            saved.username !== "" &&
            existing.type === saved.type &&
            existing.endpoint === saved.endpoint &&
            existing.username === saved.username &&
            existing.apiKeyAuth === saved.apiKeyAuth
        const config = { ...saved }
        if (credentials) {
            for (const key of credentials) {
                if (!config[key] && sameAccount && existing[key]) config[key] = existing[key]
            }
            config.needsAuthentication = !credentials
                .filter(key => key !== "auth")
                .every(key => typeof config[key] === "string" && config[key] !== "")
        }
        next.serviceConfigs = config
    }
    return next
}
