# Fork 更新日志

## v1.5.0

- 新增「稍后读」队列。按日期清理会保留队列中的文章，移出文章时会保留已加载的分页和列表位置。
- 阅读器会分别记住 RSS 正文和提取全文的阅读进度。快速滚动后关闭文章也会保存当前位置。
- 粘贴网页地址即可查找页面声明的 RSS 或 Atom 订阅源。选择后可预览最近三篇文章。
- 订阅源列表显示刷新状态和失败类型，支持筛选失败源和单独重试。
- 新备份会保留稍后读和阅读进度，并省略 AI 密钥和同步登录凭据。私人订阅链接仍会随备份保存。

## v1.4.1

- 加快全文搜索、订阅刷新和同步写入。列表减少屏外渲染，缩略图按需加载，首屏文章优先于未读数统计。
- 刷新时按索引查重，并在搜索和刷新后回收已离开列表的文章缓存。
- 修复备份恢复失败时的数据回滚、订阅改址后混入旧拉取结果，以及部分同步服务的已读和星标更新。
- 收紧文章和原网页的 Electron 权限隔离，更新有审计告警的依赖，并移除多余的浏览器兼容依赖。
- 修复切换文章后旧 AI 请求串入新文章的问题。翻译重试会复用已完成的段落和标题。

## 早期版本

### ✨ 新增功能

#### AI 增强套件

- **AI 摘要功能** (`src/components/article.tsx`, `src/components/settings/ai.tsx`)

  - 集成 OpenAI 兼容接口，支持一键生成文章摘要。
  - 支持自定义 Prompt 模板。
  - 自动缓存摘要结果，避免重复计费。
- **智能双语翻译** (`src/components/translation-popup.tsx`, `src/scripts/models/services/aiClient.ts`)

  - **划词翻译**: 选中文字后通过快捷键或菜单触发悬浮翻译窗口。
  - **全文双语对照**: 文章视图下支持段落级双语对照显示，保持原文排版。
  - **智能缓存**: 翻译结果存储于本地 JSON 缓存文件 (`ai-cache.json`)，离线可用。
- **AI 设置面板** (`src/components/settings/ai.tsx`)

  - 支持配置 API Endpoint、API Key、模型名称 (GPT, DeepSeek, Claude 等)。
  - 提供连接测试和模型列表刷新功能。

#### 交互优化

- **快捷键增强** (`src/components/settings/shortcuts.tsx`)
  - 新增 AI 摘要快捷键 (默认 `Alt+S`)。
  - 新增 AI 翻译快捷键 (默认 `Alt+T`)。
  - 快捷键设置界面重构，支持更直观的键位绑定。

### 🛠 代码重构与优化

#### 架构改进

- **本地缓存层** (`src/scripts/models/services/aiCache.ts`)

  - 使用本地 JSON 缓存文件 (`ai-cache.json`) 持久化摘要与翻译结果。
  - 实现了针对文章 ID 的摘要和翻译结果持久化存储。
  - 异步防抖写入，避免阻塞主进程；退出时同步落盘。
- **服务层解耦**

  - 将 AI API 调用逻辑独立封装为 `aiClient.ts`。
  - 统一了不同 AI 服务商（OpenAI, Azure, DeepSeek）的接口调用方式。

#### 性能优化

- 优化了文章列表的渲染逻辑，减少不必要的重绘。
- 改进了右键菜单 (`src/components/context-menu.tsx`) 的响应速度。

### 🐛 修复

- 修复了 WebView 中无法直接操作 DOM 导致的翻译内容插入失败问题。
- 修复了深色模式下部分弹窗样式显示异常的问题。
- 修正了快捷键冲突导致的某些系统组合键失效问题。

## License

本项目基于 [Fluent Reader](https://github.com/yang991178/fluent-reader) 二次开发，遵循 BSD 3-Clause License。
