/**
 * OpenAI-compatible API client for AI features
 * Supports custom baseUrl and automatic model discovery
 */

export interface AiConfig {
    baseUrl: string
    apiKey: string
    defaultModel: string
    concurrency?: number
    maxTextLengthPerRequest?: number
    maxParagraphsPerRequest?: number
    prompts?: {
        summary?: string
        translation?: string
    }
}

export interface ChatMessage {
    role: "user" | "system" | "assistant"
    content: string
}

export interface ChatCompletionRequest {
    model?: string
    messages: ChatMessage[]
    temperature?: number
    max_tokens?: number
}

interface ModelInfo {
    id: string
    name?: string
}

interface ModelsResponse {
    data?: ModelInfo[]
}

/**
 * Join the configured base URL with an API path. A trailing slash in the
 * setting ("https://api.x.com/v1/") used to produce "//models", which most
 * servers answer with 404.
 */
function apiUrl(config: AiConfig, path: string): string {
    return config.baseUrl.replace(/\/+$/, "") + path
}

/**
 * Whether a model reply is a failure notice rather than a translation. Only a
 * reply that is nothing but such a notice counts — with or without the
 * brackets this app writes, optionally followed by a reason. A translation
 * that merely talks about a translation failure ("when the translation
 * failed, the fallback ran") must not be mistaken for one.
 */
export const FAILED_TRANSLATION_RE =
    /^\[?\s*(?:翻译失败|translation\s+failed)\s*(?:[:：][^\n]{0,200})?\]?\s*[.….!！。]*$/i
export function isFailedTranslation(text: unknown): boolean {
    return typeof text === "string" && FAILED_TRANSLATION_RE.test(text.trim())
}

/**
 * Fetch available models from the API
 * @param config AI configuration
 * @returns Array of model IDs
 */
export async function listModels(config: AiConfig, signal?: AbortSignal): Promise<string[]> {
    try {
        const url = apiUrl(config, "/models")
        const response = await fetch(url, {
            method: "GET",
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                "Content-Type": "application/json",
            },
            signal,
        })

        if (!response.ok) {
            throw new Error(`Failed to list models: ${response.status} ${response.statusText}`)
        }

        // Read as text first so we can distinguish "endpoint returned HTML"
        // (wrong baseUrl / proxy login page / auth redirect) from a genuine
        // JSON parse failure, and give a friendly error instead of an opaque
        // "Unexpected token '<'".
        const raw = await response.text()
        let data: ModelsResponse | ModelInfo[]
        try {
            data = JSON.parse(raw)
        } catch {
            const snippet = raw.slice(0, 60).replace(/\s+/g, " ")
            throw new Error(
                `The endpoint did not return JSON (got "${snippet}…"). Is the API base URL correct? It should be an OpenAI-compatible endpoint ending with /v1.`
            )
        }

        // Support OpenAI format: { data: [{ id: "model-name" }] }
        if ("data" in data && data.data && Array.isArray(data.data)) {
            return data.data.map(m => m.id).filter(Boolean)
        }

        // Fallback for other formats
        if (Array.isArray(data)) {
            return data.map(m => m.id || m.name).filter((id): id is string => Boolean(id))
        }

        return []
    } catch (error) {
        console.error("Error listing models:", error)
        throw error
    }
}

/**
 * Send a chat completion request
 * @param config AI configuration
 * @param request Chat completion parameters
 * @returns Generated text response
 */
export async function chatCompletion(
    config: AiConfig,
    request: ChatCompletionRequest,
    signal?: AbortSignal
): Promise<string> {
    try {
        const url = apiUrl(config, "/chat/completions")
        const body = {
            model: request.model || config.defaultModel,
            messages: request.messages,
            temperature: request.temperature ?? 0.7,
            max_tokens: request.max_tokens ?? 2000,
            stream: false,
        }

        const response = await fetch(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            signal,
        })

        if (!response.ok) {
            const errorText = await response.text()
            throw new Error(`Chat completion failed: ${response.status} ${errorText}`)
        }

        const data = await response.json()

        // Extract content from OpenAI response format
        if (data.choices && data.choices.length > 0) {
            return data.choices[0].message?.content || ""
        }

        throw new Error("Invalid response format from AI API")
    } catch (error) {
        console.error("Error in chat completion:", error)
        throw error
    }
}

/**
 * Roughly cap the input sent to the summarizer so long articles do not blow
 * past a model's context window (which would surface as an opaque 400 error).
 * Keeps the head and the tail of the text so opening/conclusion are both
 * represented, with a marker in the middle.
 */
function capContentForSummary(content: string, maxChars = 12000): string {
    if (content.length <= maxChars) return content
    const headLen = Math.floor(maxChars * 0.7)
    const tailLen = maxChars - headLen
    return (
        content.slice(0, headLen) +
        "\n\n…[内容过长已截断 / content truncated]…\n\n" +
        content.slice(content.length - tailLen)
    )
}

/**
 * Generate a summary for an article
 * @param config AI configuration
 * @param content Article content (title + body)
 * @returns Summary text
 */
export async function summarizeArticle(
    config: AiConfig,
    content: string,
    signal?: AbortSignal,
    summaryLang?: "zh" | "en"
): Promise<string> {
    // Decide the summary language: an explicit summaryLang wins; otherwise
    // detect from the article content. This lets the summary follow the same
    // translateTarget / translateWhen setting the user configured for
    // translations, instead of always matching the article's own language.
    const contentIsZh = /[\u4e00-\u9fa5]/.test(content)
    const wantZh = summaryLang ? summaryLang === "zh" : contentIsZh
    const defaultPrompt = wantZh
        ? "用自然的口语帮读者快速了解这篇文章讲了什么，就像跟朋友随口讲一句“这篇文章其实说的是……”那样。一两句话讲清核心观点就好，不要分点、不要小标题、不要套话，不要编造原文没有的内容。"
        : "Tell the reader what this article is actually about in a natural, conversational way — like casually explaining to a friend 'so this piece is basically saying…'. One or two sentences capturing the core point is enough. No bullet points, no headings, no filler, and don't invent anything not in the text."

    const hasCustomPrompt = Boolean(config.prompts?.summary)
    const systemPrompt = config.prompts?.summary || defaultPrompt

    // The user wrapper must stay language-neutral. When a custom prompt is
    // set we must not bias the output language from the user wrapper — the
    // custom prompt is the sole authority on language/style. Use a plain
    // label that works in either language.
    const userContent = capContentForSummary(content)
    const userLabel = hasCustomPrompt ? "Content" : contentIsZh ? "文章内容" : "Article"
    const userMessage = `${userLabel}:\n\n${userContent}`

    return await chatCompletion(
        config,
        {
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userMessage },
            ],
            temperature: 0.5,
            max_tokens: 500,
        },
        signal
    )
}

/**
 * Translate text to target language
 * @param config AI configuration
 * @param text Text to translate
 * @param targetLang Target language ('zh' or 'en')
 * @returns Translated text
 */
export async function translateText(
    config: AiConfig,
    text: string,
    targetLang: "zh" | "en",
    signal?: AbortSignal
): Promise<string> {
    const language = targetLang === "zh" ? "简体中文" : "英语"
    const defaultPrompt = `你是一个专业的翻译助手。输入可能包含 HTML，请严格遵循：
- 仅翻译可见文本内容
- 绝对不要翻译 <pre>、<code> 等代码块中的内容，保留原文
- 保留并原样输出所有 HTML 标签与属性（包括 a、strong、em、code 等），不要新增或删除标签
- 不要添加任何解释、注释或多余文本
- 仅输出译文内容（可包含原有 HTML 标签），不要包裹额外容器`

    const systemPrompt = `${config.prompts?.translation || defaultPrompt}\n请将正文翻译为${language}。`

    return await chatCompletion(
        config,
        {
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: text },
            ],
            temperature: 0.3,
            max_tokens: 3000,
        },
        signal
    )
}

/**
 * Translate a batch of texts
 */
async function translateBatch(
    config: AiConfig,
    texts: string[],
    targetLang: "zh" | "en",
    signal?: AbortSignal
): Promise<string[]> {
    if (texts.length === 0) return []
    if (texts.length === 1) {
        return [await translateText(config, texts[0], targetLang, signal)]
    }

    const defaultBatchPrompt = `You are a professional translation assistant.
Translate the following JSON array of texts into ${
        targetLang === "zh" ? "Simplified Chinese" : "English"
    }.
Return ONLY a valid JSON array of strings.
Maintain the exact same number of elements.
Do not wrap the output in markdown code blocks.
Preserve any HTML tags in the source texts.`
    // A custom prompt is written for a single text. For a batch it is still
    // the translation instruction, but the reply has to be a JSON array, so
    // the array protocol is spelled out after it. A reply that ignores the
    // protocol falls back to one request per paragraph below.
    const language = targetLang === "zh" ? "Simplified Chinese" : "English"
    const batchProtocol = `The user message is a JSON array of ${texts.length} text strings. Translate every element into ${language} and return ONLY a valid JSON array of ${texts.length} strings, in the same order. Do not wrap the output in markdown code blocks. Preserve any HTML tags in the source texts.`
    const customPrompt = config.prompts?.translation
    const systemPrompt = customPrompt ? `${customPrompt}\n\n${batchProtocol}` : defaultBatchPrompt

    const content = JSON.stringify(texts)
    const responseRaw = await chatCompletion(
        config,
        {
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: content },
            ],
            temperature: 0.3,
            max_tokens: 4000, // Increase token limit for batches
        },
        signal
    )

    // Clean up potential markdown formatting
    let cleaned = responseRaw.trim()
    if (cleaned.startsWith("```json")) cleaned = cleaned.substring(7)
    if (cleaned.startsWith("```")) cleaned = cleaned.substring(3)
    if (cleaned.endsWith("```")) cleaned = cleaned.substring(0, cleaned.length - 3)
    cleaned = cleaned.trim()

    try {
        const parsed = JSON.parse(cleaned)
        if (!Array.isArray(parsed)) throw new Error("Response is not an array")
        if (parsed.length !== texts.length)
            throw new Error(
                `Response length mismatch: expected ${texts.length}, got ${parsed.length}`
            )
        if (parsed.some(value => typeof value !== "string" || !value.trim())) {
            throw new Error("Batch response contains an empty or non-text translation")
        }
        return parsed
    } catch (e) {
        console.warn("Batch translation JSON parse failed, falling back to sequential:", e)
        // Fallback: sequential translation if batch fails
        const results = []
        for (const t of texts) {
            results.push(await translateText(config, t, targetLang, signal))
        }
        return results
    }
}

/**
 * Translate text paragraph by paragraph with batching and concurrency optimization
 * @param config AI configuration
 * @param paragraphs List of paragraphs to translate
 * @param onParagraphTranslated Callback for each translated paragraph
 * @param signal Abort signal
 * @param forcedTargetLang Target language, overriding the detection from the first paragraph
 * @param skip Indexes of paragraphs that already have a translation (a retry
 *   only re-requests the failed ones). They keep their slot in the results.
 * @returns Array of translated paragraphs
 */
export async function translateTextByParagraph(
    config: AiConfig,
    paragraphs: string[],
    onParagraphTranslated?: (index: number, translated: string) => void,
    signal?: AbortSignal,
    forcedTargetLang?: "zh" | "en",
    skip?: Set<number>
): Promise<Array<{ original: string; translated: string }>> {
    // Initialize results with empty translations
    const results: Array<{ original: string; translated: string }> = paragraphs.map(p => ({
        original: p,
        translated: "",
    }))

    // Detect language from first paragraph
    const sampleText = paragraphs[0] || ""
    const targetLang = forcedTargetLang ?? (/[\u4e00-\u9fa5]/.test(sampleText) ? "en" : "zh")

    // Configuration
    const maxBatchSize = Math.max(1, config.maxParagraphsPerRequest || 1)
    const maxTextLen = Math.max(1, config.maxTextLengthPerRequest || 1500)
    // Concurrency must be at least 1, otherwise the active-promise gate
    // below would loop forever on an empty list (Promise.race([])).
    const concurrency = Math.max(1, config.concurrency || 5)

    // Create batches
    interface Batch {
        indices: number[]
        texts: string[]
    }
    const batches: Batch[] = []
    let currentBatch: Batch = { indices: [], texts: [] }
    let currentBatchLen = 0

    for (let i = 0; i < paragraphs.length; i++) {
        if (skip?.has(i)) continue
        const p = paragraphs[i]
        const len = p.length

        // If adding this paragraph exceeds limits, push current batch
        // (Unless current batch is empty, then we must add it)
        if (
            currentBatch.indices.length > 0 &&
            (currentBatch.indices.length >= maxBatchSize || currentBatchLen + len > maxTextLen)
        ) {
            batches.push(currentBatch)
            currentBatch = { indices: [], texts: [] }
            currentBatchLen = 0
        }

        currentBatch.indices.push(i)
        currentBatch.texts.push(p)
        currentBatchLen += len
    }
    if (currentBatch.indices.length > 0) {
        batches.push(currentBatch)
    }

    // Helper for concurrency limitation.
    //
    // processBatch MUST NOT reject except on an abort: a rejected promise
    // would propagate out of Promise.all() below and discard every other
    // batch's already-translated paragraphs. So any non-abort failure is
    // caught, retried, and on exhaustion turned into a "[翻译失败]" marker so
    // the rest of the article still comes through.
    const processBatch = async (batch: Batch) => {
        if (signal?.aborted) return

        const maxRetries = 3 // Fail fast instead of hanging the UI for minutes
        let retryCount = 0
        let success = false

        while (!success) {
            if (signal?.aborted) return

            try {
                const translatedTexts = await translateBatch(
                    config,
                    batch.texts,
                    targetLang,
                    signal
                )

                // A reply that is nothing but a failure notice means the
                // model gave up on this batch: record which paragraph and
                // retry. Translations that merely mention a failure pass.
                for (let idx = 0; idx < translatedTexts.length; idx++) {
                    const t = translatedTexts[idx]
                    if (!t.trim() || isFailedTranslation(t)) {
                        const paragraphIndex = batch.indices[idx]
                        console.warn(`Translation failed for paragraph ${paragraphIndex}`)
                        // Trigger retry by throwing; the catch below handles it.
                        throw new Error("Content verification failed: " + t)
                    }
                }

                // Update results and notify
                batch.indices.forEach((originalIndex, batchIndex) => {
                    const trans = translatedTexts[batchIndex]
                    results[originalIndex].translated = trans
                    if (onParagraphTranslated && !signal?.aborted) {
                        onParagraphTranslated(originalIndex, trans)
                    }
                })

                success = true
            } catch (error) {
                const err = error as Error & { name?: string }
                const aborted =
                    err?.name === "AbortError" ||
                    (typeof err?.message === "string" && err.message.includes("Abort"))
                // Only an abort should ever propagate out of this function —
                // and only when the signal is *actually* aborted, otherwise we
                // just keep retrying.
                if (aborted && signal?.aborted) return

                retryCount++
                if (retryCount > maxRetries) {
                    console.warn(
                        `Batch translation failed after ${maxRetries} retries for indices ${batch.indices.join(
                            ","
                        )}:`,
                        error
                    )
                    // Mark with an explicit failure marker instead of an empty
                    // string so: (1) the UI shows a clear reason rather than a
                    // blank gap, and (2) the cache layer can detect and skip
                    // these entries instead of caching blanks silently.
                    batch.indices.forEach(originalIndex => {
                        results[originalIndex].translated = "[翻译失败]"
                        if (onParagraphTranslated && !signal?.aborted) {
                            onParagraphTranslated(originalIndex, "[翻译失败]")
                        }
                    })
                    success = true
                } else {
                    const delay = Math.min(1000 * Math.pow(1.5, retryCount - 1), 10000)
                    await new Promise(resolve => setTimeout(resolve, delay))
                }
            }
        }
    }

    // Execute batches with concurrency limit. processBatch never rejects
    // (aborts just resolve silently), so we can race/wait without a try/catch
    // guard. Using Promise.allSettled semantics here would also be safe and
    // keeps any unexpected throw from taking down the whole run.
    const activePromises: Promise<void>[] = []
    for (const batch of batches) {
        if (signal?.aborted) break

        // If we reached concurrency limit, wait for one to finish
        while (activePromises.length >= concurrency) {
            // processBatch resolves on success, abort, or retry exhaustion —
            // never rejects — so Promise.race here cannot throw in practice.
            await Promise.race(activePromises).catch(() => {
                /* defensive: never let one bad batch abort the scheduler */
            })
        }

        const p = processBatch(batch)
        activePromises.push(p)
        const remove = () => {
            const idx = activePromises.indexOf(p)
            if (idx > -1) activePromises.splice(idx, 1)
        }
        p.then(remove, remove)
    }

    // Wait for all remaining. allSettled so a stray reject (shouldn't happen)
    // doesn't discard the results we already collected.
    await Promise.allSettled(activePromises)

    return results
}
