const HtmlWebpackPlugin = require("html-webpack-plugin")

// esbuild-loader transpiles each file in isolation (no type checking); run
// `pnpm run check` (tsc --noEmit) for types. Electron 42 ships modern
// V8/Chromium, so es2022 output is safe for all three targets.
const esbuildRule = test => ({
    test: test,
    include: /src/,
    resolve: {
        extensions: [".ts", ".tsx", ".js"],
    },
    use: [
        {
            loader: "esbuild-loader",
            options: {
                target: "es2022",
            },
        },
    ],
})

module.exports = env => {
    const dev = Boolean(env && env.dev)
    const base = {
        mode: dev ? "development" : "production",
        watch: dev,
        // Dev uses a non-eval devtool on purpose: the renderer CSP
        // (src/index.html) has default-src 'none' without unsafe-eval, so
        // eval-based devtools (eval-cheap-module-source-map) would get every
        // module blocked and the app renders a blank screen in dev mode.
        devtool: dev ? "cheap-module-source-map" : false,
    }
    return [
        {
            ...base,
            entry: "./src/electron.ts",
            target: "electron-main",
            module: {
                rules: [esbuildRule(/\.ts$/)],
            },
            output: {
                devtoolModuleFilenameTemplate: "[absolute-resource-path]",
                path: __dirname + "/dist",
                filename: "electron.js",
            },
            node: {
                __dirname: false,
            },
        },
        {
            ...base,
            entry: "./src/preload.ts",
            target: "electron-preload",
            module: {
                rules: [esbuildRule(/\.ts$/)],
            },
            output: {
                path: __dirname + "/dist",
                filename: "preload.js",
            },
        },
        {
            ...base,
            entry: "./src/index.tsx",
            target: "web",
            // Source maps are excluded from packaged builds (electron-builder
            // drops *.js.map) and would ship the full @fluentui/react source to
            // users, so don't emit them in production. Re-enable locally if you
            // need to debug the renderer.
            performance: {
                hints: false,
            },
            module: {
                rules: [esbuildRule(/\.ts(x?)$/)],
            },
            resolve: {
                fallback: {
                    events: require.resolve("events/"),
                    timers: require.resolve("timers-browserify"),
                    util: require.resolve("util/"),
                    // The renderer fetches feeds itself and only uses rss-parser.parseString.
                    http: false,
                    https: false,
                    url: false,
                    stream: false,
                },
            },
            output: {
                path: __dirname + "/dist",
                filename: "index.js",
            },
            plugins: [
                new HtmlWebpackPlugin({
                    template: "./src/index.html",
                }),
            ],
        },
    ]
}
