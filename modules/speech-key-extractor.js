/**
 * Captures the Speech S3 credentials that Gemini itself sends. Runs in MAIN
 * world so it can observe page-owned fetch/XHR calls without exposing Chrome
 * extension APIs to the page.
 */
(function () {
    'use strict';

    const LOG = '[AI-Translator-SpeechKeyExtractor]';
    const SPEECH_HOST = 'speechs3proto2-pa.googleapis.com';
    const API_KEY_RE = /^AIza[A-Za-z0-9_-]{35}$/;
    const VALIDATION_RE = /^[A-Za-z0-9+/=_-]{20,128}$/;
    let apiKey = '';
    let browserValidation = '';
    let lastPublished = '';
    let scanPromise = null;

    function publishCredentials(source) {
        if (!API_KEY_RE.test(apiKey)) return;
        const signature = `${apiKey}:${browserValidation}`;
        if (signature === lastPublished) return;
        lastPublished = signature;
        console.log(LOG, `Speech credentials captured via ${source}. validation=${Boolean(browserValidation)}`);
        window.postMessage({
            type: 'SPEECH_API_KEY_EXTRACTED_MAIN',
            apiKey,
            browserValidation: VALIDATION_RE.test(browserValidation) ? browserValidation : ''
        }, window.location.origin);
    }

    function inspectHeaders(headers, source) {
        if (!headers) return;
        let normalized;
        try {
            normalized = headers instanceof Headers ? headers : new Headers(headers);
        } catch {
            return;
        }
        const foundKey = normalized.get('x-goog-api-key') || '';
        const foundValidation = normalized.get('x-browser-validation') || '';
        if (API_KEY_RE.test(foundKey)) apiKey = foundKey;
        if (VALIDATION_RE.test(foundValidation)) browserValidation = foundValidation;
        publishCredentials(source);
    }

    function interceptXHR() {
        const OriginalXHR = window.XMLHttpRequest;
        function PatchedXHR() {
            const xhr = new OriginalXHR();
            const originalOpen = xhr.open.bind(xhr);
            const originalSetHeader = xhr.setRequestHeader.bind(xhr);
            let requestUrl = '';

            xhr.open = function (method, url, ...args) {
                requestUrl = String(url || '');
                return originalOpen(method, url, ...args);
            };
            xhr.setRequestHeader = function (name, value) {
                if (requestUrl.includes(SPEECH_HOST)) {
                    const lowerName = String(name).toLowerCase();
                    const stringValue = String(value || '');
                    if (lowerName === 'x-goog-api-key' && API_KEY_RE.test(stringValue)) apiKey = stringValue;
                    if (lowerName === 'x-browser-validation' && VALIDATION_RE.test(stringValue)) {
                        browserValidation = stringValue;
                    }
                    publishCredentials('XHR');
                }
                return originalSetHeader(name, value);
            };
            return xhr;
        }
        PatchedXHR.prototype = OriginalXHR.prototype;
        Object.setPrototypeOf(PatchedXHR, OriginalXHR);
        Object.defineProperty(window, 'XMLHttpRequest', { value: PatchedXHR, writable: true });
    }

    function interceptFetch() {
        const originalFetch = window.fetch;
        window.fetch = function (input, init) {
            try {
                const url = String(typeof input === 'string' || input instanceof URL ? input : input?.url || '');
                if (url.includes(SPEECH_HOST)) {
                    inspectHeaders(init?.headers || (input instanceof Request ? input.headers : null), 'fetch');
                }
            } catch {}
            return originalFetch.apply(this, arguments);
        };
    }

    function inspectSourceText(text, source) {
        if (!text) return false;
        const validationMatch = text.match(/x-browser-validation["'\s:]+([A-Za-z0-9+/=_-]{20,128})/i);
        if (validationMatch && VALIDATION_RE.test(validationMatch[1])) browserValidation = validationMatch[1];

        const explicitKey = text.match(/(?:x-goog-api-key|X-Goog-Api-Key)["'\s:]+(AIza[A-Za-z0-9_-]{35})/i);
        const generalKey = text.match(/AIza[A-Za-z0-9_-]{35}/);
        const foundKey = explicitKey?.[1] || generalKey?.[0] || '';
        if (API_KEY_RE.test(foundKey)) apiKey = foundKey;
        publishCredentials(source);
        return Boolean(apiKey);
    }

    async function scanPageSources() {
        if (scanPromise) return scanPromise;
        scanPromise = (async () => {
            inspectSourceText(document.documentElement?.innerHTML || '', 'page HTML');
            if (apiKey && browserValidation) return;

            const urls = [...new Set([...document.scripts]
                .map((script) => script.src)
                .filter(Boolean))]
                .filter((src) => {
                    try {
                        const parsed = new URL(src, window.location.origin);
                        const host = parsed.hostname;
                        const allowedHosts = [
                            'gemini.google.com',
                            'www.gstatic.com',
                            'ssl.gstatic.com',
                            'apis.google.com',
                            'www.google.com'
                        ];
                        return allowedHosts.includes(host);
                    } catch {
                        return false;
                    }
                })
                .slice(0, 30);
            let index = 0;
            async function worker() {
                while (index < urls.length && !(apiKey && browserValidation)) {
                    const url = urls[index++];
                    try {
                        const response = await fetch(url, { credentials: 'omit' });
                        if (response.ok) inspectSourceText(await response.text(), 'Gemini bundle');
                    } catch {}
                }
            }
            await Promise.all(Array.from({ length: 4 }, worker));
            publishCredentials('source scan');
        })().finally(() => { scanPromise = null; });
        return scanPromise;
    }

    window.addEventListener('message', (event) => {
        if (event.source !== window || event.origin !== window.location.origin) return;
        if (event.data?.type === 'SPEECH_KEY_SCAN_REQUEST') scanPageSources();
    });

    if (window.location.hostname === 'gemini.google.com') {
        interceptXHR();
        interceptFetch();
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => setTimeout(scanPageSources, 1000), { once: true });
        } else setTimeout(scanPageSources, 1000);
    }

    window.SpeechKeyExtractor = {
        getCredentials: () => ({ apiKey, browserValidation }),
        scan: scanPageSources
    };
})();
