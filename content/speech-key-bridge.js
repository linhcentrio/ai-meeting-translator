/**
 * Validated bridge between Gemini's MAIN world and the extension world.
 */
(function () {
    'use strict';

    const GOOGLE_API_KEY_RE = /^AIza[A-Za-z0-9_-]{35}$/;
    const BROWSER_VALIDATION_RE = /^[A-Za-z0-9+/=_-]{20,128}$/;

    window.addEventListener('message', (event) => {
        if (event.source !== window || event.origin !== window.location.origin) return;
        if (event.data?.type !== 'SPEECH_API_KEY_EXTRACTED_MAIN') return;

        const apiKey = typeof event.data.apiKey === 'string' ? event.data.apiKey.trim() : '';
        if (!GOOGLE_API_KEY_RE.test(apiKey)) return;

        try {
            chrome.runtime.sendMessage({
                type: 'SPEECH_API_KEY_EXTRACTED',
                apiKey,
                browserValidation: BROWSER_VALIDATION_RE.test(event.data.browserValidation || '')
                    ? event.data.browserValidation
                    : ''
            }).catch(() => {});
        } catch (e) {
            // Bỏ qua lỗi context invalidated khi extension bị reload
        }
    });

    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message.type !== 'REQUEST_SPEECH_KEY_SCAN') return false;
        window.postMessage({ type: 'SPEECH_KEY_SCAN_REQUEST' }, window.location.origin);
        sendResponse({ success: true });
        return false;
    });
})();
