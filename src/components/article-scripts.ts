/**
 * article-scripts.ts
 *
 * Contains all JavaScript code strings that are injected into the WebView.
 * These scripts run in the context of the rendered article page.
 */

import intl from "react-intl-universal"
import { FAILED_TRANSLATION_RE } from "../scripts/models/services/aiClient"

/**
 * Snippet that sanitizes an arbitrary HTML string produced by the AI model
 * before it is injected into the article webview. Removes
 * script/style/iframe/embed/object nodes, strips on* event-handler attributes,
 * and neutralizes dangerous URL protocols (javascript:/vbscript:/data:) on
 * href/src/style.
 *
 * The snippet assumes the HTML to sanitize is in a local variable named
 * `html`, and evaluates to the sanitized HTML string.
 */
const SANITIZE_HTML_BODY = `(() => {
    const _tmp = document.createElement('div');
    _tmp.innerHTML = html;
    for (const bad of Array.from(_tmp.querySelectorAll('script,style,iframe,embed,object,link,meta,base,form'))) bad.remove();
    for (const n of Array.from(_tmp.querySelectorAll('*'))) {
        for (const a of Array.from(n.attributes)) {
            const lname = a.name.toLowerCase();
            const val = (a.value || '').trim().toLowerCase();
            if (/^on/i.test(lname)) { n.removeAttribute(a.name); continue; }
            if (lname === 'href' || lname === 'src' || lname === 'xlink:href' || lname === 'style' || lname === 'srcset') {
                if (val.indexOf('javascript:') === 0 || val.indexOf('vbscript:') === 0 || val.indexOf('data:') === 0) {
                    n.removeAttribute(a.name);
                }
            }
        }
    }
    return _tmp.innerHTML;
})()`

/**
 * Injects a thin reading-progress bar pinned to the top of the article webview
 * and reports a throttled scroll ratio for documents owned by the reader.
 */
export function getReadingProgressScript(channel?: string, position = 0): string {
    return `(() => {
        window.readerProgressCleanup?.();
        const bar = document.getElementById('ai-reading-progress') || document.createElement('div');
        bar.id = 'ai-reading-progress';
        bar.style.cssText = 'position:fixed;top:0;left:0;height:3px;width:0;z-index:9999;background:var(--primary,#0078d4);transition:width 80ms ease-out;pointer-events:none;';
        document.body.appendChild(bar);
        const channel = ${JSON.stringify(channel ?? "")};
        const el = document.scrollingElement || document.documentElement;
        const vertical = document.body.classList.contains('vertical');
        const extent = () => vertical ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
        const initial = ${position};
        if (initial > 0 && extent() > 0) {
            if (vertical) el.scrollLeft = -extent() * initial;
            else el.scrollTop = extent() * initial;
        }
        const update = () => {
            const max = extent();
            const offset = vertical ? -el.scrollLeft : el.scrollTop;
            const ratio = max > 0 ? Math.min(1, Math.max(0, offset / max)) : 0;
            bar.style.width = ratio * 100 + '%';
            return max > 0 ? ratio : null;
        };
        let position = update();
        let published = position === null ? null : Math.round(position * 1000);
        let revision = 0;
        let timer = null;
        const publish = () => {
            timer = null;
            if (position === null) return;
            const next = Math.round(position * 1000);
            if (next === published) return;
            published = next;
            console.debug(channel + (++revision) + ':' + next);
        };
        const onScroll = () => {
            position = update();
            if (!channel || timer !== null) return;
            publish();
            timer = setTimeout(publish, 200);
        };
        window.addEventListener('scroll', onScroll, { passive: true });
        window.addEventListener('resize', update, { passive: true });
        window.addEventListener('pagehide', publishOnExit);
        function publishOnExit() {
            if (timer !== null) {
                clearTimeout(timer);
                publish();
            }
        }
        window.readerProgressCleanup = () => {
            publishOnExit();
            window.removeEventListener('scroll', onScroll);
            window.removeEventListener('resize', update);
            window.removeEventListener('pagehide', publishOnExit);
        };
        window.readerProgress = channel ? {
            channel,
            snapshot: () => {
                if (timer !== null) clearTimeout(timer);
                timer = null;
                position = update();
                published = position === null ? null : Math.round(position * 1000);
                return { position, revision: ++revision };
            },
        } : null;
        return true;
    })()`
}

export function getReadingProgressSnapshotScript(channel: string): string {
    return `(() => {
        const progress = window.readerProgress;
        if (progress?.channel !== ${JSON.stringify(channel)}) return null;
        return progress.snapshot();
    })()`
}

/**
 * Injects code block styling into the WebView
 */
export function getCodeBlockStylesScript(): string {
    return `(() => {
        const id = 'ai-code-styles';
        if (document.getElementById(id)) return true;
        const style = document.createElement('style');
        style.id = id;
        style.textContent = \`
            article pre {
                background-color: var(--summary-bg, #f3f2f1);
                border-radius: 6px;
                padding: 12px 16px;
                overflow-x: auto;
                border: 1px solid var(--spinner-bg, #e0e0e0);
                margin: 1em 0;
            }
            article code {
                background-color: rgba(128, 128, 128, 0.1);
                padding: 2px 5px;
                border-radius: 4px;
                font-family: "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace;
                font-size: 0.9em;
            }
            article pre code {
                background-color: transparent;
                padding: 0;
                border-radius: 0;
                color: inherit;
                font-size: inherit;
            }
            @media (prefers-color-scheme: dark) {
                article pre {
                    background-color: #2d2d30;
                    border-color: #3e3e42;
                }
                article code {
                    background-color: rgba(255, 255, 255, 0.1);
                }
                article pre code {
                    background-color: transparent;
                }
            }
        \`;
        document.head.appendChild(style);
        return true;
    })()`
}

/**
 * Injects or updates the AI summary box in the article
 */
export function getInjectSummaryScript(summary: string): string {
    const safe = JSON.stringify(String(summary || ""))
    return `(() => {
        const root = document.getElementById('main') || document.body;
        if (!root) {
            console.error('[AI] No root element for summary injection');
            return false;
        }
        const article = root.querySelector('article');
        let box = root.querySelector('.ai-summary');
        if (!box) {
            box = document.createElement('div');
            box.className = 'ai-summary';
            box.style.cssText = 'background-color:var(--summary-bg, #f3f2f1);padding:12px 16px;margin:12px 0;border-radius:4px;border-left:4px solid var(--primary, #0078d4)';
            const title = document.createElement('div');
            title.style.cssText = 'font-weight:600;margin-bottom:8px;color:var(--primary, #0078d4);';
            title.textContent = '💡 ' + ${JSON.stringify(intl.get("ai.summary"))};
            const contentEl = document.createElement('div');
            contentEl.className = 'ai-summary-content';
            contentEl.style.cssText = 'line-height:1.6;white-space:pre-wrap;';
            box.appendChild(title);
            box.appendChild(contentEl);
            if (article && article.parentNode) {
                article.parentNode.insertBefore(box, article);
            } else {
                root.appendChild(box);
            }
        }
        const content = box.querySelector('.ai-summary-content');
        if (content) {
            content.textContent = ${safe};
        }
        return true;
    })()`
}

/**
 * Shows or hides the injected AI summary box (does not remove it, so it can
 * be re-shown from the DOM without re-calling the API).
 */
export function getSetSummaryVisibilityScript(show: boolean): string {
    return `(() => {
        const box = document.querySelector('.ai-summary');
        if (box) box.style.display = ${show ? "''" : "'none'"};
        return true;
    })()`
}

/**
 * Injects the title translation below the article title
 */
export function getInjectTitleTranslationScript(titleTranslation: string): string {
    const safe = JSON.stringify(String(titleTranslation || ""))
    return `(() => {
        const root = document.getElementById('main') || document.body;
        if (!root) {
            console.error('[AI] No root element for title translation');
            return false;
        }
        const titleEl = root.querySelector('.title');
        if (!titleEl) {
            console.warn('[AI] Title element not found');
            return false;
        }
        // Remove existing title translation
        let existingTranslation = titleEl.querySelector('.title-translation');
        if (existingTranslation) {
            existingTranslation.remove();
        }
        // Create title translation element
        const translationEl = document.createElement('span');
        translationEl.className = 'title-translation';
        translationEl.style.cssText = 'display:block;color:var(--gray, #666);font-size:0.85em;font-style:italic;margin-top:8px;line-height:1.5;font-weight:normal;';
        translationEl.textContent = ${safe};
        titleEl.appendChild(translationEl);
        return true;
    })()`
}

/**
 * Marks paragraphs with data attributes and returns their HTML for translation
 */
export function getMarkParagraphsScript(): string {
    return `(() => {
        const root = document.querySelector('article') || document.getElementById('main') || document.body;
        if (!root) return [];
        
        // Check if element is a container (has block children)
        const isContainer = (el) => {
            if (el.querySelector('p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th,ul,ol,table,article,section')) return true;
            const childDivs = el.querySelectorAll('div');
            for (const div of childDivs) {
                if (div.innerText.trim().length > 10) return true;
            }
            return false;
        };

        const blocks = root.querySelectorAll('p, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, div, section, span');
        let idx = 0;
        const texts = [];
        
        for (const el of Array.from(blocks)) {
            if (!el || !(el instanceof HTMLElement)) continue;
            
            // Skip translation results, AI summary, and hidden elements
            if (el.closest('.ai-translation') || el.closest('.ai-summary')) continue;
            if (el.style.display === 'none' || el.style.visibility === 'hidden') continue;
            
            // Skip code blocks
            if (el.closest('pre')) continue;
            if (el.tagName.toLowerCase() === 'pre') continue;

            const tag = el.tagName.toLowerCase();
            
            // For div/section/span/blockquote/li, check if it's only a container
            if (['div', 'section', 'span', 'blockquote', 'li'].includes(tag)) {
                 if (el.querySelector('pre')) {
                     if (isContainer(el)) continue;
                 }
                 
                 if (isContainer(el)) continue;
                 
                 if (el.innerText.replace(/\\s+/g,'').trim().length < 10) continue;
            }

            // Avoid duplicates: skip if parent is already marked
            if (el.parentElement && el.parentElement.closest('[data-ai-para-index]')) continue;
            
            let txt = elementText(el);
            if (txt.length >= 10) {
                el.setAttribute('data-ai-para-index', String(idx));
                texts.push(el.innerHTML || '');
                idx++;
            }
        }
        
        function elementText(el) {
            return (el.innerText || '').replace(/\\s+/g,' ').trim();
        }

        return texts;
    })()`
}

// Detects whether a translated string is a failure notice. The same rule as
// on the host side (aiClient.isFailedTranslation), so a paragraph is rendered
// as failed in the page exactly when the host treats it as failed.
const FAILED_RE = new RegExp(FAILED_TRANSLATION_RE.source, "i")

/**
 * Inserts multiple translated paragraphs in a single IPC round-trip.
 * `items` is an array of { index, translated }. This collapses N
 * executeScript calls into one during batch translation.
 *
 * Failure markers ("[翻译失败]" / "[Translation failed]") are rendered as a
 * distinct, clickable hint instead of plain text so the user knows that
 * specific paragraph failed and can re-run translation to retry it.
 */
export function getInsertTranslationsBatchScript(
    items: Array<{ index: number; translated: string }>
): string {
    const safe = JSON.stringify(
        items.map(it => ({ index: it.index, translated: String(it.translated || "") }))
    )
    const failedRe = FAILED_RE.source
    const failedLabel = JSON.stringify(
        intl.get("ai.translationFailedHint") ||
            "此段翻译失败，点此重试 / Translation failed for this paragraph — click to retry"
    )
    return `(() => {
        const items = ${safe};
        const failedRe = new RegExp(${JSON.stringify(failedRe)}, 'i');
        const failedLabel = ${failedLabel};
        let inserted = 0;
        for (const item of items) {
            const el = document.querySelector('[data-ai-para-index="' + item.index + '"]');
            if (!el) continue;
            let next = el.nextSibling;
            while (next) {
                if (next.nodeType === 1 && next.classList.contains('ai-translation')) {
                    const toRemove = next;
                    next = next.nextSibling;
                    toRemove.remove();
                    continue;
                }
                if (next.nodeType === 3 && !next.textContent.trim()) {
                    next = next.nextSibling;
                    continue;
                }
                break;
            }
            const div = document.createElement('div');
            div.className = 'ai-translation';
            const isFailed = failedRe.test(item.translated || '');
            if (isFailed) {
                div.classList.add('ai-translation-failed');
                div.style.cssText = 'color:var(--messageDanger,#d13438);font-size:0.85em;margin:4px 0 12px 0;padding:6px 10px;border-left:3px solid var(--messageDanger,#d13438);background:rgba(209,52,56,0.06);border-radius:3px;cursor:pointer;opacity:0.9;';
                div.textContent = failedLabel;
                div.title = failedLabel;
                div.addEventListener('click', () => {
                    // Signal the host: re-run translation for the failed
                    // paragraphs. The host polls this flag via
                    // getFailedRetryFlagScript after a click lands.
                    window.__aiRetryFailed = true;
                    div.textContent = failedLabel + ' …';
                });
            } else {
                div.style.cssText = 'color:var(--gray, #666);font-style:italic;margin:4px 0 12px 0;padding:0;font-size:0.95em;line-height:1.7;opacity:0.85;';
                const html = item.translated;
                div.innerHTML = ${SANITIZE_HTML_BODY};
            }
            if (el.parentNode) el.parentNode.insertBefore(div, el.nextSibling);
            inserted++;
        }
        return inserted;
    })()`
}

/**
 * Reads and clears the per-webview "user clicked retry on a failed paragraph"
 * flag. The host polls this on a short interval while failed paragraphs are
 * shown, then re-runs the translation for the failed ones only (the others
 * are carried over from the previous run).
 */
export function getFailedRetryFlagScript(): string {
    return `(() => {
        const v = !!window.__aiRetryFailed;
        window.__aiRetryFailed = false;
        return v;
    })()`
}

/**
 * Appends a global translation block at the end of the article (fallback)
 */
export function getAppendGlobalTranslationScript(translated: string): string {
    const safe = JSON.stringify(String(translated || ""))
    return `(() => {
        const root = document.querySelector('article') || document.getElementById('main') || document.body;
        if (!root) return false;
        let box = document.getElementById('ai-translation-global');
        if (!box) {
            box = document.createElement('div');
            box.id = 'ai-translation-global';
            box.className = 'ai-translation';
            box.style.cssText = 'color:var(--gray, #666);font-style:italic;margin:8px 0 16px 0;padding:0;font-size:0.95em;line-height:1.7;opacity:0.85;';
            root.appendChild(box);
        }
        const html = ${safe};
        box.innerHTML = ${SANITIZE_HTML_BODY};
        return true;
    })()`
}

/**
 * Toggles visibility of translation elements
 */
export function getSetTranslationVisibilityScript(show: boolean): string {
    return `(() => {
        // Control paragraph translations
        const nodes = document.querySelectorAll('.ai-translation');
        for (const n of Array.from(nodes)) {
            n.style.display = ${show ? "''" : "'none'"};
        }
        // Control title translation
        const titleTranslation = document.querySelector('.title-translation');
        if (titleTranslation) {
            titleTranslation.style.display = ${show ? "'block'" : "'none'"};
        }
        return true;
    })()`
}

/**
 * Shows or hides the translation loading spinner
 */
export function getTranslationSpinnerScript(show: boolean): string {
    if (show) {
        return `(() => {
            const root = document.querySelector('article') || document.getElementById('main') || document.body;
            if (!root) return false;
            let loader = document.getElementById('ai-translation-loader');
            if (loader) { loader.style.display = 'flex'; return true; }
            loader = document.createElement('div');
            loader.id = 'ai-translation-loader';
            loader.style.cssText = 'display:flex;align-items:center;justify-content:center;margin:12px 0 20px 0;';
            const circle = document.createElement('div');
            circle.style.cssText = 'width:16px;height:16px;border:2px solid var(--spinner-bg, #e0e0e0);border-top-color:var(--primary, #0078d4);border-radius:50%;animation:aiSpin 0.8s linear infinite;';
            let style = document.getElementById('ai-translation-style');
            if (!style) {
                style = document.createElement('style');
                style.id = 'ai-translation-style';
                style.textContent = '@keyframes aiSpin { to { transform: rotate(360deg); } }';
                root.appendChild(style);
            }
            loader.appendChild(circle);
            root.appendChild(loader);
            return true;
        })()`
    } else {
        return `(() => { const n = document.getElementById('ai-translation-loader'); if (n) n.remove(); const s = document.getElementById('ai-translation-style'); if (s) s.remove(); return true; })()`
    }
}

/**
 * Cleans up all injected translation elements and data attributes
 */
export function getCleanupTranslationsScript(): string {
    return `(() => {
        // Remove translation display elements
        const translations = document.querySelectorAll('.ai-translation, .title-translation, #ai-translation-loader');
        translations.forEach(el => el.remove());
        
        // Remove paragraph markers to prevent logic interference
        const marked = document.querySelectorAll('[data-ai-para-index]');
        marked.forEach(el => el.removeAttribute('data-ai-para-index'));
        
        return true;
    })()`
}

/**
 * Checks if the article is ready for injection (has content rendered)
 */
export function getIsArticleReadyScript(): string {
    return `(() => {
        const root = document.querySelector('article') || document.getElementById('main') || document.body;
        if (!root) return false;
        const main = document.getElementById('main');
        if (main && main.classList && main.classList.contains('show')) return true;
        const text = (root.innerText || '').replace(/\\s+/g,' ').trim();
        if (text.length >= 20) return true;
        const blocks = root.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th');
        return blocks.length > 0;
    })()`
}

/**
 * Waits for the article to be ready with MutationObserver and polling
 */
export function getWaitForArticleReadyScript(
    timeoutMs: number = 12000,
    pollMs: number = 200
): string {
    return `(() => {
        return new Promise(resolve => {
            const done = () => { resolve(true); };
            const isReady = () => {
                const root = document.querySelector('article') || document.getElementById('main') || document.body;
                if (!root) {
                    return false;
                }
                const main = document.getElementById('main');
                if (main && main.classList && main.classList.contains('show')) {
                    return true;
                }
                const text = (root.innerText || '').replace(/\\s+/g,' ').trim();
                if (text.length >= 20) {
                    return true;
                }
                const blocks = root.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th');
                if (blocks.length > 0) {
                    return true;
                }
                return false;
            };
            if (isReady()) return done();
            let observer = null;
            try {
                if (window.MutationObserver) {
                    observer = new MutationObserver(() => {
                        if (isReady()) {
                            if (observer) observer.disconnect();
                            done();
                        }
                    });
                    observer.observe(document.documentElement, {
                        subtree: true,
                        childList: true,
                        attributes: true,
                        attributeFilter: ['class']
                    });
                }
            } catch (e) {
                console.warn('[AI] MutationObserver setup failed:', e);
            }
            const interval = setInterval(() => {
                if (isReady()) {
                    clearInterval(interval);
                    if (observer) observer.disconnect();
                    done();
                }
            }, ${pollMs});
            setTimeout(() => {
                clearInterval(interval);
                if (observer) observer.disconnect();
                console.warn('[AI] Article ready timeout after ' + ${timeoutMs} + ' ms');
                resolve(false);
            }, ${timeoutMs});
        });
    })()`
}

/**
 * Gets the full HTML of the article root
 */
export function getRootHTMLScript(): string {
    return `(() => {
        const root = document.querySelector('article') || document.getElementById('main') || document.body;
        if (!root) return '';
        const main = document.getElementById('main');
        if (main) return main.innerHTML || '';
        const art = document.querySelector('article');
        if (art) return art.innerHTML || '';
        return document.body.innerHTML || '';
    })()`
}

/**
 * Extracts clean readable plain text from the rendered article body for
 * summarization. Walks the article container, collects paragraph/heading/list
 * text while skipping scripts, styles, nav, code blocks (pre), and AI-injected
 * translation blocks. This lets summarization fall back to the
 * actually-rendered article (including full content fetched by the readability
 * loader) when the RSS payload is empty or just a short snippet.
 */
export function getArticlePlainTextScript(): string {
    return `(() => {
        const root = document.querySelector('article')
            || document.getElementById('main')
            || document.body;
        if (!root) return '';
        // Clone so we can strip noise without mutating the live DOM.
        const clone = root.cloneNode(true);
        for (const bad of Array.from(clone.querySelectorAll(
            'script,style,noscript,iframe,nav,header,footer,form,pre,.ai-translation,.title-translation'
        ))) {
            bad.remove();
        }
        const parts = [];
        const block = clone.querySelectorAll('p,h1,h2,h3,h4,h5,h6,li,blockquote,td,th');
        if (block.length > 0) {
            for (const el of block) {
                const t = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
                if (t) parts.push(t);
            }
        }
        // Fallback to the whole container text if no block elements matched.
        let text = parts.join('\\n');
        if (!text) {
            text = (clone.innerText || clone.textContent || '').replace(/\\s+/g, ' ').trim();
        }
        return text;
    })()`
}
