import { ipcMain, shell, dialog, app, session, clipboard } from "electron"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import packageInfo from "../../package.json"
import { WindowManager } from "./window"
import { getAllStartupSettings } from "./settings"
// eslint-disable-next-line @typescript-eslint/no-require-imports
import fs = require("fs")
import { ImageCallbackTypes, TouchBarTexts } from "../schema-types"
import { initMainTouchBar } from "./touchbar"
import { checkForUpdate } from "./updater"
// eslint-disable-next-line @typescript-eslint/no-require-imports
import fontList = require("font-list")

/**
 * Deny-by-default permissions for guest content. Without a handler Electron
 * approves permission requests, so arbitrary article pages could ask for
 * geolocation, media, clipboard reads, etc. The sandbox partition (article
 * webviews) rejects everything; the default session only allows notification
 * requests from the app's own renderer, which pushNotification relies on.
 */
function initSessionSecurity(manager: WindowManager) {
    const sandboxSession = session.fromPartition("sandbox")
    sandboxSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
    sandboxSession.setPermissionCheckHandler(() => false)
    const isAppNotification = (contents: Electron.WebContents | null, permission: string) =>
        permission === "notifications" &&
        manager.hasWindow() &&
        contents === manager.mainWindow.webContents
    session.defaultSession.setPermissionRequestHandler((wc, permission, callback) => {
        callback(isAppNotification(wc, permission))
    })
    session.defaultSession.setPermissionCheckHandler(isAppNotification)
}

export function setUtilsListeners(manager: WindowManager) {
    initSessionSecurity(manager)
    const contentSessions = [session.defaultSession, session.fromPartition("sandbox")]
    const appUrl = pathToFileURL(
        join(app.getAppPath(), app.isPackaged ? "dist/index.html" : "index.html")
    )
    const articleUrl = new URL("article/article.html", appUrl)

    const isAllowedGuestUrl = (raw: string) => {
        try {
            const url = new URL(raw, appUrl)
            return (
                url.protocol === "https:" ||
                url.protocol === "http:" ||
                url.href === "about:blank" ||
                (url.protocol === "file:" &&
                    url.host === articleUrl.host &&
                    url.pathname === articleUrl.pathname)
            )
        } catch {
            return false
        }
    }

    async function openExternal(url: string, background = false) {
        if (/^https?:\/\//i.test(url)) {
            if (background && process.platform === "darwin") {
                await shell.openExternal(url, { activate: false })
            } else if (background && manager.hasWindow()) {
                const win = manager.mainWindow
                win.setAlwaysOnTop(true)
                try {
                    await shell.openExternal(url)
                } finally {
                    setTimeout(() => {
                        if (!win.isDestroyed()) win.setAlwaysOnTop(false)
                    }, 1000)
                }
            } else {
                await shell.openExternal(url)
            }
        }
    }

    app.on("web-contents-created", (_, contents) => {
        contents.setWindowOpenHandler(details => {
            if (contents.getType() === "webview")
                openExternal(details.url, details.disposition === "background-tab").catch(
                    console.error
                )
            // Never let remote content spawn a real window here; webview
            // popups are already converted to external browser opens above.
            return { action: "deny" }
        })
        contents.on("will-navigate", (event, url) => {
            event.preventDefault()
            if (contents.getType() === "webview") openExternal(url).catch(console.error)
        })
        contents.on("will-redirect", event => {
            if (
                contents.getType() === "webview" &&
                event.isMainFrame &&
                !/^https?:\/\//i.test(event.url)
            ) {
                event.preventDefault()
            }
        })
        contents.on("will-attach-webview", (event, webPreferences, params) => {
            if (
                !manager.hasWindow() ||
                contents !== manager.mainWindow.webContents ||
                !params.src ||
                !isAllowedGuestUrl(params.src)
            ) {
                event.preventDefault()
                return
            }
            delete webPreferences.preload
            delete webPreferences.enableBlinkFeatures
            webPreferences.nodeIntegration = false
            webPreferences.nodeIntegrationInWorker = false
            webPreferences.nodeIntegrationInSubFrames = false
            webPreferences.sandbox = true
            webPreferences.contextIsolation = true
            webPreferences.webSecurity = true
            webPreferences.allowRunningInsecureContent = false
            webPreferences.experimentalFeatures = false
            webPreferences.webviewTag = false
            webPreferences.partition = "sandbox"
        })
    })

    ipcMain.handle("get-version", () => packageInfo.version)

    ipcMain.handle("open-external", (_, url: string, background: boolean) => {
        return openExternal(url, background).catch(console.error)
    })

    ipcMain.handle("show-error-box", async (_, title, content, copy?: string) => {
        // Renderer-supplied strings (exception text, feed titles) feed native
        // dialogs; truncate so a runaway value can't create an unusable box.
        title = String(title).slice(0, 500)
        content = String(content).slice(0, 2000)
        if (manager.hasWindow() && copy != null) {
            const response = await dialog.showMessageBox(manager.mainWindow, {
                type: "error",
                title: title,
                message: title,
                detail: content,
                buttons: ["OK", copy],
                cancelId: 0,
                defaultId: 0,
            })
            if (response.response === 1) {
                clipboard.writeText(`${title}: ${content}`)
            }
        } else {
            dialog.showErrorBox(title, content)
        }
    })

    ipcMain.handle(
        "show-message-box",
        async (_, title, message, confirm, cancel, defaultCancel, type) => {
            title = String(title).slice(0, 500)
            message = String(message).slice(0, 2000)
            if (manager.hasWindow()) {
                const response = await dialog.showMessageBox(manager.mainWindow, {
                    type: type,
                    title: title,
                    message: title,
                    detail: message,
                    // Localized labels on every platform; the old hard-coded
                    // ["Yes","No"] threw away the renderer's translations.
                    buttons: [confirm, cancel],
                    cancelId: 1,
                    defaultId: defaultCancel ? 1 : 0,
                })
                return response.response === 0
            } else {
                return false
            }
        }
    )

    ipcMain.handle("show-save-dialog", async (_, filters: Electron.FileFilter[], path: string) => {
        // handleOnce stacks: a second dialog opened before the renderer
        // answered the first would leave both handlers alive. removeHandler
        // (not removeAllListeners, which does not affect handle channels)
        // guarantees only the newest dialog's writer is registered.
        ipcMain.removeHandler("write-save-result")
        if (manager.hasWindow()) {
            const response = await dialog.showSaveDialog(manager.mainWindow, {
                defaultPath: path,
                filters: filters,
            })
            if (!response.canceled) {
                // An armed one-shot handler lets the renderer write to the
                // user-chosen path at any later time; expire it if the
                // renderer never answers. The timer is cancelled when the
                // handler fires, because a large export can legitimately
                // take longer than the window between the dialog resolving
                // and the renderer finishing its serialization.
                const expire = setTimeout(() => ipcMain.removeHandler("write-save-result"), 60000)
                ipcMain.handleOnce("write-save-result", (_, result, errmsg) => {
                    clearTimeout(expire)
                    fs.writeFile(response.filePath, result, err => {
                        if (err) dialog.showErrorBox(errmsg, String(err))
                    })
                })
                return true
            }
        }
        return false
    })

    ipcMain.handle("show-open-dialog", async (_, filters: Electron.FileFilter[]) => {
        if (manager.hasWindow()) {
            const response = await dialog.showOpenDialog(manager.mainWindow, {
                filters: filters,
                properties: ["openFile"],
            })
            if (!response.canceled) {
                try {
                    return await fs.promises.readFile(response.filePaths[0], "utf-8")
                } catch (err) {
                    console.error(err)
                }
            }
        }
        return null
    })

    ipcMain.handle("get-cache", async () => {
        const sizes = await Promise.all(contentSessions.map(current => current.getCacheSize()))
        return sizes.reduce((total, size) => total + size, 0)
    })

    ipcMain.handle("clear-cache", async () => {
        await Promise.all(contentSessions.map(current => current.clearCache()))
    })

    app.on("web-contents-created", (_, contents) => {
        if (contents.getType() === "webview") {
            contents.on("did-fail-load", (event, code, desc, validated, isMainFrame) => {
                if (isMainFrame && manager.hasWindow()) {
                    manager.mainWindow.webContents.send("webview-error", desc)
                }
            })
            contents.on("context-menu", (_, params) => {
                if (
                    (params.hasImageContents || params.selectionText || params.linkURL) &&
                    manager.hasWindow()
                ) {
                    if (params.hasImageContents) {
                        ipcMain.removeHandler("image-callback")
                        ipcMain.handleOnce("image-callback", (_, type: ImageCallbackTypes) => {
                            switch (type) {
                                case ImageCallbackTypes.OpenExternal:
                                case ImageCallbackTypes.OpenExternalBg:
                                    openExternal(
                                        params.srcURL,
                                        type === ImageCallbackTypes.OpenExternalBg
                                    ).catch(console.error)
                                    break
                                case ImageCallbackTypes.SaveAs:
                                    // srcURL comes from untrusted page content;
                                    // file:// would copy a local file into the
                                    // downloads folder without a picker.
                                    if (/^https?:\/\//i.test(params.srcURL)) {
                                        contents.session.downloadURL(params.srcURL)
                                    }
                                    break
                                case ImageCallbackTypes.Copy:
                                    contents.copyImageAt(params.x, params.y)
                                    break
                                case ImageCallbackTypes.CopyLink:
                                    clipboard.writeText(params.srcURL)
                                    break
                            }
                        })
                        manager.mainWindow.webContents.send("webview-context-menu", [
                            params.x,
                            params.y,
                        ])
                    } else {
                        manager.mainWindow.webContents.send(
                            "webview-context-menu",
                            [params.x, params.y],
                            params.selectionText,
                            params.linkURL
                        )
                    }
                    contents
                        .executeJavaScript(
                            `new Promise(resolve => {
                        const dismiss = () => {
                            document.removeEventListener("mousedown", dismiss)
                            document.removeEventListener("scroll", dismiss)                            
                            resolve()
                        }
                        document.addEventListener("mousedown", dismiss)
                        document.addEventListener("scroll", dismiss)
                    })`
                        )
                        .then(() => {
                            if (manager.hasWindow()) {
                                manager.mainWindow.webContents.send("webview-context-menu")
                            }
                        })
                        .catch(() => {
                            // The guest may be destroyed while its menu is open.
                        })
                }
            })
            contents.on("before-input-event", (_, input) => {
                if (manager.hasWindow()) {
                    const contents = manager.mainWindow.webContents
                    contents.send("webview-keydown", input)
                }
            })
        }
    })

    ipcMain.handle("write-clipboard", (_, text) => {
        clipboard.writeText(text)
    })

    ipcMain.handle("close-window", () => {
        if (manager.hasWindow()) manager.mainWindow.close()
    })

    ipcMain.handle("minimize-window", () => {
        if (manager.hasWindow()) manager.mainWindow.minimize()
    })

    ipcMain.handle("maximize-window", () => {
        manager.zoom()
    })

    ipcMain.handle("is-maximized", () => {
        return Boolean(manager.mainWindow) && manager.mainWindow.isMaximized()
    })

    ipcMain.handle("is-focused", () => {
        return manager.hasWindow() && manager.mainWindow.isFocused()
    })

    ipcMain.handle("is-fullscreen", () => {
        return manager.hasWindow() && manager.mainWindow.isFullScreen()
    })

    // Aggregate startup snapshot: lets the renderer fill its sync cache with a
    // single round-trip instead of dozens of blocking sendSync calls.
    ipcMain.handle("get-all-startup-data", () => {
        return {
            ...getAllStartupSettings(),
            version: packageInfo.version,
            maximized: Boolean(manager.mainWindow) && manager.mainWindow.isMaximized(),
            fullscreen: manager.hasWindow() && manager.mainWindow.isFullScreen(),
            focused: manager.hasWindow() && manager.mainWindow.isFocused(),
        }
    })

    ipcMain.handle("request-focus", () => {
        if (manager.hasWindow()) {
            const win = manager.mainWindow
            if (win.isMinimized()) win.restore()
            if (process.platform === "win32") {
                win.setAlwaysOnTop(true)
                win.setAlwaysOnTop(false)
            }
            win.focus()
        }
    })

    ipcMain.handle("request-attention", () => {
        if (manager.hasWindow() && !manager.mainWindow.isFocused()) {
            if (process.platform === "win32") {
                manager.mainWindow.flashFrame(true)
                manager.mainWindow.once("focus", () => {
                    manager.mainWindow.flashFrame(false)
                })
            } else if (process.platform === "darwin") {
                app.dock.bounce()
            }
        }
    })

    ipcMain.handle("touchbar-init", (_, texts: TouchBarTexts) => {
        if (manager.hasWindow()) initMainTouchBar(texts, manager.mainWindow)
    })
    ipcMain.handle("touchbar-destroy", () => {
        if (manager.hasWindow()) manager.mainWindow.setTouchBar(null)
    })

    ipcMain.handle("init-font-list", () => {
        return fontList.getFonts({
            disableQuoting: true,
        })
    })

    // Check GitHub for a newer release. Returns { hasUpdate, currentVersion,
    // latestVersion, releaseUrl }; always resolves (errors -> no update).
    ipcMain.handle("check-update", () => checkForUpdate())
}
