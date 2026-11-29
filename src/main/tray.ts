// eslint-disable-next-line @typescript-eslint/no-require-imports
import path = require("path")
// eslint-disable-next-line @typescript-eslint/no-require-imports
import fs = require("fs")
import { app, Menu, Tray, nativeImage } from "electron"
import { store } from "./settings"
import { WindowManager } from "./window"

/**
 * System-tray integration.
 *
 * Behaviour (per user preference):
 *  - Closing the window hides it to the tray instead of quitting, so RSS
 *    fetching can continue in the background.
 *  - Left-click toggles window show/hide.
 *  - Right-click menu offers Show/Hide + Quit.
 *
 * Menu labels follow the configured app locale (zh vs everything else), since
 * the main process has no access to react-intl-universal (renderer-only).
 */

// 1x1 transparent PNG, scaled to 16x16 by the platform; used when no icon
// file can be located so the Tray constructor never receives an empty image.
const TRANSPARENT_ICON_DATA_URL =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

function isZh(): boolean {
    const setting = store.get("locale", "default") as string
    const locale = setting === "default" ? app.getLocale() : setting
    return locale.toLowerCase().startsWith("zh")
}

/**
 * Resolve a usable tray icon file path. We probe several candidate locations
 * (the app root differs between dev and packaged builds, and the icon folder
 * layout varies) and return the first PNG that actually exists on disk. The
 * Tray constructor rejects empty/undefined images, so we must never hand it
 * nothing — the last-resort built-in 16x16 nativeImage is used if no file is
 * found.
 */
function resolveTrayIconPath(): string | null {
    const size = process.platform === "darwin" ? "16x16" : "32x32"
    const candidates = [
        // dev mode: app root is the project dir
        path.join(app.getAppPath(), "build", "icons", `${size}.png`),
        path.join(app.getAppPath(), "build", "icon.png"),
        // packaged: resources may sit beside the asar
        process.resourcesPath && path.join(process.resourcesPath, "build", "icons", `${size}.png`),
        process.resourcesPath && path.join(process.resourcesPath, "build", "icon.png"),
        // relative fallbacks for when getAppPath is the dist dir
        path.join(app.getAppPath(), "..", "build", "icons", `${size}.png`),
        path.join(app.getAppPath(), "..", "build", "icon.png"),
    ].filter(Boolean) as string[]

    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate)) return candidate
        } catch {
            /* ignore, try next */
        }
    }
    return null
}

export class TrayManager {
    private tray: Tray | null = null

    constructor(private manager: WindowManager) {
        app.on("ready", () => this.create())
    }

    private create(): void {
        const iconPath = resolveTrayIconPath()
        let icon: Electron.NativeImage
        if (iconPath) {
            icon = nativeImage.createFromPath(iconPath)
        }
        if (!icon || icon.isEmpty()) {
            // Absolute last resort: a transparent 16x16 PNG. nativeImage
            // resizing an empty image still yields an empty image (which
            // Tray() rejects on some platforms), so embed real bytes.
            icon = nativeImage.createFromDataURL(TRANSPARENT_ICON_DATA_URL)
        }

        try {
            this.tray = new Tray(icon)
        } catch (err) {
            // Without a tray icon the app still runs; the window is the only
            // way back, so never take the whole startup down here.
            console.error("Failed to create the system tray:", err)
            this.tray = null
            return
        }
        // On macOS a template image adapts to light/dark menu bar.
        if (process.platform === "darwin") icon.setTemplateImage(true)

        this.tray.setToolTip("Simple Reader")

        // The menu offers Show or Hide for the main window, so it has to be
        // rebuilt whenever that window starts or stops being the active one.
        // The window usually exists by now; later ones (after a settings
        // restart) arrive through browser-window-created.
        app.on("browser-window-created", (_, win) => this.watchWindow(win))
        this.watchWindow(this.manager.mainWindow)

        // Left-click toggles window visibility (see toggleWindow).
        this.tray.on("click", () => this.toggleWindow())

        this.refreshMenu()
    }

    private watched: Electron.BrowserWindow | null = null
    private watchWindow(win: Electron.BrowserWindow | null): void {
        if (!win || this.watched === win) return
        this.watched = win
        const refresh = () => this.refreshMenu()
        win.on("show", refresh)
        win.on("hide", refresh)
        win.on("focus", refresh)
        win.on("blur", refresh)
    }

    private labelShow(): string {
        return isZh() ? "显示窗口" : "Show Window"
    }
    private labelHide(): string {
        return isZh() ? "隐藏窗口" : "Hide Window"
    }
    private labelQuit(): string {
        return isZh() ? "退出" : "Quit"
    }

    /** Rebuild the context menu; call whenever the locale or window state changes. */
    refreshMenu(): void {
        if (!this.tray) return
        const active = this.isWindowActive()
        const menu = Menu.buildFromTemplate([
            {
                label: active ? this.labelHide() : this.labelShow(),
                click: () => this.toggleWindow(),
            },
            { type: "separator" },
            {
                label: this.labelQuit(),
                click: () => this.quit(),
            },
        ])
        this.tray.setContextMenu(menu)
    }

    /** The window toggleWindow() would hide: on screen and in front. */
    private isWindowActive(): boolean {
        const win = this.manager.mainWindow
        return !!win && !win.isDestroyed() && win.isVisible() && win.isFocused()
    }

    /** Show, hide, or restore+focus the main window depending on its state. */
    toggleWindow(): void {
        const win = this.manager.mainWindow
        if (!win || win.isDestroyed()) {
            this.manager.createWindow()
            return
        }
        if (win.isVisible() && win.isFocused()) {
            win.hide()
        } else {
            if (!win.isVisible()) win.show()
            win.focus()
        }
        this.refreshMenu()
    }

    private quitting = false
    isQuitting(): boolean {
        return this.quitting
    }
    markQuitting(): void {
        this.quitting = true
    }
    /** Quit the whole app from the tray (bypasses the hide-to-tray intercept). */
    quit(): void {
        this.markQuitting()
        app.quit()
    }
}
