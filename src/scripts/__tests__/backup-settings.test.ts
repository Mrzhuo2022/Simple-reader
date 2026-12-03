import { createBackupSettings, restoreBackupSettings } from "../../main/backup-settings"
import { SchemaTypes, SyncService } from "../../schema-types"

const current = {
    closeToTray: true,
    pac: "https://me:pac-secret@proxy.example/pac?token=proxy-secret",
    pacOn: true,
    aiConfigs: {
        enabled: true,
        baseUrl: "https://ai.example/v1",
        apiKey: "ai-secret",
        defaultModel: "example",
        availableModels: ["example"],
    },
    serviceConfigs: {
        type: SyncService.Inoreader,
        endpoint: "https://www.inoreader.com",
        username: "reader",
        password: "sync-secret",
        auth: "auth-secret",
        inoreaderId: "app-id-secret",
        inoreaderKey: "app-key-secret",
    },
}

it("exports portable settings with no AI, sync or proxy credentials", () => {
    const backup = createBackupSettings(current)
    expect(JSON.stringify(backup)).not.toContain("secret")
    expect(backup).toMatchObject({
        aiConfigs: { defaultModel: "example" },
        serviceConfigs: { type: SyncService.Inoreader, username: "reader" },
        pac: "https://proxy.example/pac",
        pacOn: false,
    })
})

it("keeps local credentials for the same account and pauses syncing on another device", () => {
    const backup = createBackupSettings(current) as SchemaTypes
    expect(restoreBackupSettings(backup, current).serviceConfigs).toMatchObject({
        needsAuthentication: false,
        password: "sync-secret",
    })
    const restored = restoreBackupSettings(backup, {})
    expect(restored.serviceConfigs.needsAuthentication).toBe(true)
    expect(JSON.stringify(restored)).not.toContain("secret")
})
