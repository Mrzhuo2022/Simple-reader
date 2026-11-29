// eslint-disable-next-line @typescript-eslint/no-require-imports
import windowStateKeeper = require("electron-window-state")
import { BrowserWindow, dialog, nativeTheme, app } from "electron"
// eslint-disable-next-line @typescript-eslint/no-require-imports
import path = require("path")
import { setThemeListener } from "./settings"
import { setUtilsListeners } from "./utils"

export class WindowManager {
    mainWindow: BrowserWindow = null
    private mainWindowState: windowStateKeeper.State
    /**
     * When set, returning true from this callback makes the window's close
     * button hide-to-tray instead of destroying the window. Used by the tray
     * integration so the app can keep running in the background.
     */
    shouldHideOnClose: () => boolean = () => false

    constructor() {
        this.init()
    }

    private init = () => {
        app.on("ready", () => {
            this.mainWindowState = windowStateKeeper({
                defaultWidth: 1200,
                defaultHeight: 700,
            })
            this.setListeners()
            this.createWindow()
        })
    }

    private setListeners = () => {
        setThemeListener(this)
        setUtilsListeners(this)

        app.on("second-instance", () => {
            // The app is usually launched again while it sits in the tray with
            // its window hidden. focus() does not reveal a hidden window, and
            // there is nothing to focus once the window was closed, so the
            // relaunch used to look like it did nothing.
            if (!this.hasWindow()) {
                this.createWindow()
                return
            }
            const win = this.mainWindow
            if (win.isMinimized()) win.restore()
            if (!win.isVisible()) win.show()
            win.focus()
        })

        app.on("activate", () => {
            if (this.mainWindow === null) {
                this.createWindow()
            }
        })
    }

    createWindow = (): void => {
        if (!this.hasWindow()) {
            this.mainWindow = new BrowserWindow({
                title: "Simple Reader",
                backgroundColor:
                    process.platform === "darwin"
                        ? "#00000000"
                        : nativeTheme.shouldUseDarkColors
                        ? "#282828"
                        : "#faf9f8",
                vibrancy: "sidebar",
                x: this.mainWindowState.x,
                y: this.mainWindowState.y,
                width: this.mainWindowState.width,
                height: this.mainWindowState.height,
                minWidth: 992,
                minHeight: 600,
                frame: process.platform === "darwin",
                titleBarStyle: "hiddenInset",
                fullscreenable: process.platform === "darwin",
                show: false,
                webPreferences: {
                    webviewTag: true,
                    contextIsolation: true,
                    spellcheck: false,
                    preload: path.join(
                        app.getAppPath(),
                        (app.isPackaged ? "dist/" : "") + "preload.js"
                    ),
                },
            })
            this.mainWindowState.manage(this.mainWindow)
            this.mainWindow.on("ready-to-show", () => {
                this.mainWindow.show()
                this.mainWindow.focus()
            })
            this.mainWindow.loadFile((app.isPackaged ? "dist/" : "") + "index.html").catch(err => {
                // A broken install (missing dist) must not die silently
                // with an unhandled rejection in the main process.
                console.error("Failed to load the renderer:", err)
                dialog.showErrorBox("Simple Reader", String(err))
            })

            this.mainWindow.on("maximize", () => {
                this.mainWindow.webContents.send("maximized")
            })
            this.mainWindow.on("unmaximize", () => {
                this.mainWindow.webContents.send("unmaximized")
            })
            this.mainWindow.on("enter-full-screen", () => {
                this.mainWindow.webContents.send("enter-fullscreen")
            })
            this.mainWindow.on("leave-full-screen", () => {
                this.mainWindow.webContents.send("leave-fullscreen")
            })
            this.mainWindow.on("focus", () => {
                this.mainWindow.webContents.send("window-focus")
            })
            this.mainWindow.on("blur", () => {
                this.mainWindow.webContents.send("window-blur")
            })
            this.mainWindow.webContents.on("context-menu", (_, params) => {
                if (params.selectionText) {
                    this.mainWindow.webContents.send(
                        "window-context-menu",
                        [params.x, params.y],
                        params.selectionText
                    )
                }
            })
            // Hide-to-tray instead of closing when the tray requests it, so the
            // app keeps running in the background. event.preventDefault() stops
            // the actual close; the window-all-closed handler checks the tray's
            // quitting flag before deciding whether to truly quit.
            this.mainWindow.on("close", event => {
                if (this.shouldHideOnClose()) {
                    event.preventDefault()
                    this.mainWindow.hide()
                }
            })
        }
    }

    zoom = (): void => {
        if (this.hasWindow()) {
            if (this.mainWindow.isMaximized()) {
                this.mainWindow.unmaximize()
            } else {
                this.mainWindow.maximize()
            }
        }
    }

    hasWindow = (): boolean => {
        return this.mainWindow !== null && !this.mainWindow.isDestroyed()
    }
}
