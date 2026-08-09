/**
 * Background coordinator for session state, scoped messaging, translation,
 * offscreen capture, and bounded transcript/history persistence.
 */
const LOG = '[AI-Translator-Background]';
const MAX_MEETING_HISTORY = 20;
const MAX_TRANSCRIPT_ITEMS = 500;
const GOOGLE_API_KEY_RE = /^AIza[A-Za-z0-9_-]{35}$/;
const BROWSER_VALIDATION_RE = /^[A-Za-z0-9+/=_-]{20,128}$/;

importScripts(
    '../modules/gemini-cdp.js',
    '../modules/gemini-client.js',
    '../modules/provider-openai.js',
    '../modules/provider-openrouter.js',
    '../modules/provider-manager.js'
);

let speechCredentials = { apiKey: null, browserValidation: '' };
let activeTargetTabId = null;
let transcriptWriteQueue = Promise.resolve();
const pendingSpeechTasks = new Set();
let isStopping = false;

// API keys and meeting history must not be exposed directly to content scripts.
Promise.resolve(chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })).catch(() => {});
Promise.resolve(chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })).catch(() => {});

initializeRuntimeState().catch((error) => console.error(LOG, error));

chrome.runtime.onInstalled.addListener(() => {
    initializeDefaults().catch((error) => console.error(LOG, error));
});

async function initializeDefaults() {
    const current = await chrome.storage.local.get([
        'aiProvider',
        'meetingHistory',
        'isTranslationEnabled',
        'isAutoChatEnabled'
    ]);
    const defaults = {};
    if (!current.aiProvider) defaults.aiProvider = 'gemini';
    if (!Array.isArray(current.meetingHistory)) defaults.meetingHistory = [];
    if (typeof current.isTranslationEnabled !== 'boolean') defaults.isTranslationEnabled = true;
    if (typeof current.isAutoChatEnabled !== 'boolean') defaults.isAutoChatEnabled = false;
    if (Object.keys(defaults).length) await chrome.storage.local.set(defaults);
}

async function initializeRuntimeState() {
    await initializeDefaults();
    const state = await chrome.storage.local.get(['currentSessionStatus', 'currentTargetTabId']);
    if (state.currentSessionStatus === 'active') {
        const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
        if (contexts.length) activeTargetTabId = state.currentTargetTabId ?? null;
        else {
            activeTargetTabId = null;
            await chrome.storage.local.set({ currentSessionStatus: 'inactive', currentTargetTabId: null });
        }
    } else activeTargetTabId = null;
    // Speech credentials are saved persistently to avoid asking for key validation repeatedly.
    const speechState = await chrome.storage.local.get('speechS3Credentials');
    const stored = speechState.speechS3Credentials || {};
    speechCredentials = {
        apiKey: GOOGLE_API_KEY_RE.test(stored.apiKey || '') ? stored.apiKey : null,
        browserValidation: BROWSER_VALIDATION_RE.test(stored.browserValidation || '')
            ? stored.browserValidation
            : ''
    };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message?.type) {
        case 'START_MEETING':
            startMeetingSession(message, sendResponse);
            return true;
        case 'STOP_MEETING':
            stopMeetingSession(sendResponse);
            return true;
        case 'MY_SPEECH_FINAL':
            trackSpeechTask(handleSpeech('me', message.text, sender, sendResponse));
            return true;
        case 'PARTNER_SPEECH_FINAL':
            trackSpeechTask(handleSpeech('partner', message.text, sender, sendResponse));
            return true;
        case 'PARTNER_SPEECH_INTERIM':
            handlePartnerInterim(message.text, sender, sendResponse);
            return true;
        case 'OFFSCREEN_CAPTURE_STATUS':
            handleOffscreenCaptureStatus(message, sender, sendResponse);
            return true;
        case 'SPEECH_API_KEY_EXTRACTED':
            handleSpeechApiKeyExtracted(message, sender, sendResponse);
            return true;
        case 'SPEECH_S3_CREDENTIALS_REJECTED':
            handleRejectedSpeechCredentials(sender, sendResponse);
            return true;
        case 'REFRESH_SPEECH_CREDENTIALS':
            refreshSpeechCredentials(sender, sendResponse);
            return true;
        case 'GET_SPEECH_API_KEY':
            getSpeechApiKey(sendResponse);
            return true;
        case 'EXTRACT_CDP_SESSION':
            handleExtractCdpSessionRequest(sendResponse);
            return true;
        case 'GET_RUNTIME_SETTINGS':
            getRuntimeSettings(sendResponse);
            return true;
        case 'GET_SESSION_STATE':
            getSessionState(sender, sendResponse);
            return true;
        case 'CLEAR_MEETING_HISTORY':
            chrome.storage.local.set({ meetingHistory: [], lastMeetingSummary: '' })
                .then(() => sendResponse({ success: true }))
                .catch((error) => sendResponse({ success: false, error: error.message }));
            return true;
        default:
            return false;
    }
});

async function startMeetingSession(message, sendResponse) {
    try {
        if (isStopping) throw new Error('Phiên trước đang được kết thúc.');
        const targetTabId = Number(message.targetTabId);
        if (!Number.isInteger(targetTabId)) throw new Error('Tab cuộc họp không hợp lệ.');

        const existing = await chrome.storage.local.get('currentSessionStatus');
        if (existing.currentSessionStatus === 'active') throw new Error('Một phiên họp khác đang chạy.');

        const tab = await chrome.tabs.get(targetTabId);
        if (!isSupportedMeetingUrl(tab.url || '')) throw new Error('Chỉ hỗ trợ các trang web sử dụng giao thức HTTP hoặc HTTPS.');

        const roomId = message.roomId || `room-${crypto.randomUUID()}`;
        const startTime = Date.now();
        transcriptWriteQueue = Promise.resolve();

        await ensureOffscreenDocument();
        // Do not carry model conversation context across meetings.
        await globalThis.GeminiCDP?.resetSession(false).catch(() => {});
        await chrome.storage.local.set({
            currentSessionStatus: 'active',
            currentRoomId: roomId,
            currentSessionStartTime: startTime,
            currentTargetTabId: targetTabId,
            currentTargetTabUrl: tab.url || '',
            currentTranscript: []
        });
        activeTargetTabId = targetTabId;

        try {
            // Chrome 116+ permits a stream ID created in the service worker to
            // be consumed by an offscreen document with the same origin.
            const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId });
            if (!streamId) throw new Error('Chrome không cấp stream ID cho tab đã chọn.');
            const capture = await setupOffscreenDocument({
                streamId,
                ...(await loadSpeechCredentials()),
                targetTabId,
                sessionId: roomId
            });
            broadcastToSession({ type: 'MEETING_STATUS_CHANGED', status: 'active', roomId }, targetTabId);
            sendResponse({ success: true, roomId, targetTabId, ...capture });
        } catch (error) {
            activeTargetTabId = null;
            await chrome.storage.local.set({ currentSessionStatus: 'inactive', currentTargetTabId: null });
            stopOffscreenDocument().catch(() => {});
            throw error;
        }

        // Key discovery is best-effort and never blocks session startup.
        proactiveExtractApiKey().catch((error) => console.warn(LOG, error.message));
    } catch (error) {
        sendResponse({ success: false, error: error.message });
    }
}

async function stopMeetingSession(sendResponse) {
    if (isStopping) {
        sendResponse({ success: false, error: 'Đang kết thúc phiên họp.' });
        return;
    }
    isStopping = true;
    try {
        await Promise.allSettled([...pendingSpeechTasks]);
        await transcriptWriteQueue.catch(() => {});
        const state = await chrome.storage.local.get([
            'currentSessionStatus',
            'currentRoomId',
            'currentSessionStartTime',
            'currentTargetTabId',
            'currentTranscript',
            'meetingHistory'
        ]);

        if (state.currentSessionStatus !== 'active') {
            isStopping = false;
            sendResponse({ success: false, error: 'Không có phiên họp nào đang chạy.' });
            return;
        }

        const targetTabId = state.currentTargetTabId;
        await chrome.storage.local.set({ currentSessionStatus: 'inactive', currentTargetTabId: null });
        broadcastToSession({ type: 'MEETING_STATUS_CHANGED', status: 'inactive' }, targetTabId);
        await stopOffscreenDocument();
        activeTargetTabId = null;

        const transcript = Array.isArray(state.currentTranscript) ? state.currentTranscript : [];
        if (!transcript.length) {
            isStopping = false;
            sendResponse({ success: true, summary: 'Cuộc họp không có hội thoại để tóm tắt.' });
            return;
        }

        const formatted = transcript.map((item) => {
            const speaker = item.sender === 'me' ? 'Bạn' : 'Đối tác';
            return `${speaker}: ${item.original}${item.translated ? ` -> Dịch: ${item.translated}` : ''}`;
        }).join('\n');

        let summary = '';
        let summaryError = '';
        try {
            summary = await globalThis.GeminiManager.summarize(formatted);
        } catch (error) {
            summaryError = error.message;
        }

        const historyItem = {
            roomId: state.currentRoomId || 'unknown-room',
            timestamp: state.currentSessionStartTime || Date.now(),
            durationMs: Date.now() - (state.currentSessionStartTime || Date.now()),
            transcript,
            summary,
            summaryError
        };
        const history = [historyItem, ...(Array.isArray(state.meetingHistory) ? state.meetingHistory : [])]
            .slice(0, MAX_MEETING_HISTORY);
        await chrome.storage.local.set({
            meetingHistory: history,
            lastMeetingSummary: summary,
            currentTranscript: transcript
        });

        notifyUi({ type: 'SUMMARY_GENERATED', summary, error: summaryError, historyItem });
        isStopping = false;
        sendResponse({ success: true, summary, summaryError });
    } catch (error) {
        isStopping = false;
        sendResponse({ success: false, error: error.message });
    }
}

async function handleSpeech(senderType, rawText, sender, sendResponse) {
    try {
        const text = typeof rawText === 'string' ? rawText.trim() : '';
        if (!text) throw new Error('Nội dung nhận dạng rỗng.');
        if (!await isAuthorizedSpeechSender(senderType, sender)) throw new Error('Nguồn transcript không hợp lệ.');

        const settings = await chrome.storage.local.get('isTranslationEnabled');
        let translated = '';
        let translationError = '';
        if (settings.isTranslationEnabled !== false) {
            try {
                translated = senderType === 'me'
                    ? await globalThis.GeminiManager.translate(text, 'Vietnamese', 'English')
                    : await globalThis.GeminiManager.translate(text, 'English', 'Vietnamese');
            } catch (error) {
                translationError = error.message;
            }
        }
        const item = { sender: senderType, time: Date.now(), original: text, translated };
        await appendTranscript(item);

        const state = await chrome.storage.local.get('currentTargetTabId');
        broadcastToSession({ type: 'TRANSLATION_UPDATE', ...item }, state.currentTargetTabId);
        if (translationError) notifyUi({ type: 'TRANSLATION_ERROR', sender: senderType, error: translationError });
        sendResponse({ success: true, translated, translationError });
    } catch (error) {
        notifyUi({ type: 'TRANSLATION_ERROR', sender: senderType, error: error.message });
        sendResponse({ success: false, error: error.message });
    }
}

function trackSpeechTask(task) {
    pendingSpeechTasks.add(task);
    task.finally(() => pendingSpeechTasks.delete(task));
}

async function appendTranscript(item) {
    transcriptWriteQueue = transcriptWriteQueue.catch(() => {}).then(async () => {
        const state = await chrome.storage.local.get(['currentSessionStatus', 'currentTranscript']);
        if (state.currentSessionStatus !== 'active') throw new Error('Phiên họp đã kết thúc.');
        const transcript = [...(Array.isArray(state.currentTranscript) ? state.currentTranscript : []), item]
            .sort((a, b) => a.time - b.time)
            .slice(-MAX_TRANSCRIPT_ITEMS);
        await chrome.storage.local.set({ currentTranscript: transcript });
    });
    return transcriptWriteQueue;
}

async function handlePartnerInterim(rawText, sender, sendResponse) {
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (isStopping || !text || !isOffscreenSender(sender)) {
        sendResponse({ success: false });
        return;
    }
    const state = await chrome.storage.local.get(['currentSessionStatus', 'currentTargetTabId']);
    if (state.currentSessionStatus === 'active') {
        broadcastToSession({ type: 'PARTNER_SPEECH_INTERIM', text }, state.currentTargetTabId);
    }
    sendResponse({ success: true });
}

async function isAuthorizedSpeechSender(senderType, sender) {
    if (isStopping) return false;
    const state = await chrome.storage.local.get(['currentSessionStatus', 'currentTargetTabId']);
    if (state.currentSessionStatus !== 'active') return false;
    if (senderType === 'partner') return isOffscreenSender(sender);
    return sender.tab?.id === state.currentTargetTabId;
}

function isOffscreenSender(sender) {
    return sender.url === chrome.runtime.getURL('offscreen/offscreen.html');
}

function isSupportedMeetingUrl(url) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

async function setupOffscreenDocument(payload) {
    await ensureOffscreenDocument();
    const response = await chrome.runtime.sendMessage({ type: 'START_OFFSCREEN_CAPTURE', ...payload });
    if (!response?.success) throw new Error(response?.error || 'Offscreen capture không khởi động được.');
    return response;
}

async function ensureOffscreenDocument() {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!contexts.length) {
        await chrome.offscreen.createDocument({
            url: 'offscreen/offscreen.html',
            reasons: ['USER_MEDIA'],
            justification: 'Capture the user-selected meeting tab audio for speech recognition.'
        });
    }

    await waitForOffscreenReady();
}

async function waitForOffscreenReady() {
    for (let attempt = 0; attempt < 20; attempt++) {
        try {
            const response = await chrome.runtime.sendMessage({ type: 'PING_OFFSCREEN' });
            if (response?.ready) return;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Offscreen document không phản hồi.');
}

async function stopOffscreenDocument() {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (!contexts.length) return;
    try {
        await chrome.runtime.sendMessage({ type: 'STOP_OFFSCREEN_CAPTURE' });
    } catch {}
    await chrome.offscreen.closeDocument().catch(() => {});
}

function handleOffscreenCaptureStatus(message, sender, sendResponse) {
    if (!isOffscreenSender(sender)) {
        sendResponse({ success: false });
        return;
    }
    notifyUi({
        type: 'CAPTURE_STATUS_CHANGED',
        status: message.status,
        error: message.error || '',
        targetTabId: message.targetTabId
    });
    sendResponse({ success: true });
}

async function handleSpeechApiKeyExtracted(message, sender, sendResponse) {
    const apiKey = typeof message.apiKey === 'string' ? message.apiKey.trim() : '';
    const browserValidation = BROWSER_VALIDATION_RE.test(message.browserValidation || '')
        ? message.browserValidation
        : '';
    let senderHost = '';
    try {
        senderHost = sender.tab?.url ? new URL(sender.tab.url).hostname : '';
    } catch {}
    if (senderHost !== 'gemini.google.com' || !GOOGLE_API_KEY_RE.test(apiKey)) {
        sendResponse({ success: false, error: 'Speech API key hoặc nguồn gửi không hợp lệ.' });
        return;
    }
    speechCredentials = { apiKey, browserValidation };
    await chrome.storage.local.set({ speechS3Credentials: speechCredentials });
    chrome.runtime.sendMessage({ type: 'SPEECH_S3_API_KEY_READY', ...speechCredentials }).catch(() => {});
    sendResponse({ success: true });
}

async function loadSpeechCredentials() {
    if (speechCredentials.apiKey) return speechCredentials;
    const state = await chrome.storage.local.get('speechS3Credentials');
    const stored = state.speechS3Credentials || {};
    speechCredentials = {
        apiKey: GOOGLE_API_KEY_RE.test(stored.apiKey || '') ? stored.apiKey : null,
        browserValidation: BROWSER_VALIDATION_RE.test(stored.browserValidation || '')
            ? stored.browserValidation
            : ''
    };
    return speechCredentials;
}

async function getSpeechApiKey(sendResponse) {
    sendResponse(await loadSpeechCredentials());
}

async function handleExtractCdpSessionRequest(sendResponse) {
    try {
        await globalThis.GeminiCDP.extractSession(0, true);
        sendResponse({ success: true });
    } catch (error) {
        sendResponse({ success: false, error: error.message });
    }
}

async function handleRejectedSpeechCredentials(sender, sendResponse) {
    if (!isOffscreenSender(sender)) {
        sendResponse({ success: false });
        return;
    }
    speechCredentials = { apiKey: null, browserValidation: '' };
    await chrome.storage.local.remove('speechS3Credentials');
    notifyUi({ type: 'SPEECH_KEY_REQUIRED', reason: 'rejected' });
    proactiveExtractApiKey().catch(() => {});
    sendResponse({ success: true });
}

async function refreshSpeechCredentials(sender, sendResponse) {
    if (sender.tab) {
        sendResponse({ success: false, error: 'Only an extension page can refresh Speech credentials.' });
        return;
    }
    // Gemini can rotate its browser-validation value during a signed-in session.
    speechCredentials = { apiKey: null, browserValidation: '' };
    await chrome.storage.session.remove('speechS3Credentials');
    const credentials = await proactiveExtractApiKey();
    sendResponse({
        success: Boolean(credentials?.apiKey),
        hasBrowserValidation: Boolean(credentials?.browserValidation),
        error: credentials?.apiKey ? '' : 'Gemini has not supplied new Speech credentials.'
    });
}

async function getRuntimeSettings(sendResponse) {
    const settings = await chrome.storage.local.get(['isTranslationEnabled', 'isAutoChatEnabled']);
    sendResponse({
        isTranslationEnabled: settings.isTranslationEnabled !== false,
        isAutoChatEnabled: settings.isAutoChatEnabled === true
    });
}

async function getSessionState(sender, sendResponse) {
    const state = await chrome.storage.local.get(['currentSessionStatus', 'currentRoomId', 'currentTargetTabId']);
    sendResponse({
        status: state.currentSessionStatus || 'inactive',
        roomId: state.currentRoomId || null,
        targetTabId: state.currentTargetTabId || null,
        isTargetTab: Boolean(sender.tab && sender.tab.id === state.currentTargetTabId)
    });
}

function broadcastToSession(message, targetTabId = activeTargetTabId) {
    if (Number.isInteger(targetTabId)) chrome.tabs.sendMessage(targetTabId, message).catch(() => {});
    notifyUi({ ...message, targetTabId });
}

function notifyUi(message) {
    chrome.runtime.sendMessage(message).catch(() => {});
}

/**
 * Best-effort discovery from an already-open Gemini tab. This function never
 * opens a hidden tab or reloads the user's page.
 */
async function proactiveExtractApiKey() {
    const existing = await loadSpeechCredentials();
    if (existing.apiKey) return existing;

    const tabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    const geminiTab = tabs.find((tab) => tab.id && tab.url);
    if (!geminiTab) {
        notifyUi({ type: 'SPEECH_KEY_REQUIRED' });
        return null;
    }

    try {
        await chrome.tabs.sendMessage(geminiTab.id, { type: 'REQUEST_SPEECH_KEY_SCAN' });
        for (let attempt = 0; attempt < 15; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            const credentials = await loadSpeechCredentials();
            if (credentials.apiKey) return credentials;
        }
    } catch (error) {
        console.warn(LOG, 'Không thể yêu cầu Gemini quét Speech credentials:', error.message);
    }

    notifyUi({ type: 'SPEECH_KEY_REQUIRED' });
    return null;
}
