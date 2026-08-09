/**
 * AI Meeting Translator — Offscreen Audio Capturer
 * ================================================
 * Bắt luồng âm thanh từ tab Zoom/Meet, định tuyến lại ra loa để người dùng nghe
 * và chuyển dữ liệu audio sang Web Worker để xử lý STT.
 */

const LOG = '[AI-Translator-Offscreen]';
let audioStream = null;
let audioContext = null;
let speechS3Session = null; // Speech S3 WebChannel session
let speechMediaRecorder = null;
let activeSpeechCredentials = { apiKey: '', browserValidation: '' };
let speechWatchdog = null;
let lastSpeechTranscriptAt = 0;
let activeTargetTabId = null;
let activeSessionId = null;

// Lắng nghe thông điệp từ background service worker
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === 'PING_OFFSCREEN') {
        sendResponse({ ready: true });
        return false;
    }
    if (message.type === 'START_OFFSCREEN_CAPTURE') {
        console.log(LOG, 'Nhận yêu cầu capture stream ID:', message.streamId);
        startTabCapture(
            message.streamId,
            message.apiKey,
            message.browserValidation,
            message.targetTabId,
            message.sessionId
        )
            .then(sendResponse)
            .catch((error) => sendResponse({ success: false, error: error.message }));
        return true;
    }
    if (message.type === 'SPEECH_S3_API_KEY_READY') {
        console.log(LOG, 'Speech S3 API key sẵn sàng. Cập nhật session...');
        const credentialsChanged = message.apiKey !== activeSpeechCredentials.apiKey ||
            (message.browserValidation || '') !== activeSpeechCredentials.browserValidation;
        activeSpeechCredentials = { apiKey: message.apiKey, browserValidation: message.browserValidation || '' };
        if (audioStream && message.apiKey && (!speechS3Session || credentialsChanged)) {
            startSpeechS3Session(message.apiKey, 'en-US', message.browserValidation || '').then((started) => {
                if (!started) {
                    chrome.runtime.sendMessage({ type: 'SPEECH_S3_CREDENTIALS_REJECTED' }).catch(() => {});
                    reportCaptureStatus('waiting-for-key', 'Speech credentials đã hết hạn hoặc bị từ chối.');
                }
            });
        }
    }
    if (message.type === 'STOP_OFFSCREEN_CAPTURE') {
        console.log(LOG, 'Nhận yêu cầu dừng capture.');
        stopTabCapture();
        sendResponse({ success: true });
    }
});

/**
 * Bắt đầu capture âm thanh của tab
 */
async function startTabCapture(streamId, apiKey, browserValidation, targetTabId, sessionId) {
    if (audioStream) {
        stopTabCapture();
    }
    activeTargetTabId = targetTabId ?? null;
    activeSessionId = sessionId ?? null;

    try {
        // Thu luồng tab audio bằng streamId an toàn
        audioStream = await navigator.mediaDevices.getUserMedia({
            audio: {
                mandatory: {
                    chromeMediaSource: 'tab',
                    chromeMediaSourceId: streamId
                }
            },
            video: false
        });

        console.log(LOG, 'Đã kết nối thành công tới luồng Audio của Tab.');

        // 1. Dựng AudioContext & định tuyến ra loa để User A vẫn nghe thấy tiếng đối phương
        audioContext = new AudioContext();
        if (audioContext.state === 'suspended') {
            await audioContext.resume();
        }
        const source = audioContext.createMediaStreamSource(audioStream);
        source.connect(audioContext.destination);
        reportCaptureStatus('capturing');

        // 2. Chạy chế độ thích hợp dựa trên sự khả dụng của apiKey
        let finalApiKey = apiKey || activeSpeechCredentials.apiKey;
        let finalValidation = browserValidation || activeSpeechCredentials.browserValidation;

        if (!finalApiKey) {
            try {
                const response = await chrome.runtime.sendMessage({ type: 'GET_SPEECH_API_KEY' });
                if (response?.apiKey) {
                    finalApiKey = response.apiKey;
                    finalValidation = response.browserValidation || '';
                    activeSpeechCredentials = { apiKey: finalApiKey, browserValidation: finalValidation };
                }
            } catch (e) {
                console.warn(LOG, 'Không thể lấy Speech key từ background:', e.message);
            }
        }

        if (finalApiKey) {
            console.log(LOG, '🚀 Phát hiện Speech S3 API Key. Khởi chạy luồng Production (Google ASR)...');
            const started = await startSpeechS3Session(finalApiKey, 'en-US', finalValidation || '');
            if (!started) {
                chrome.runtime.sendMessage({ type: 'SPEECH_S3_CREDENTIALS_REJECTED' }).catch(() => {});
                reportCaptureStatus('waiting-for-key', 'Speech credentials đã hết hạn hoặc bị từ chối.');
            }
        } else {
            console.warn(LOG, 'Chưa có Speech S3 API Key; giữ stream và chờ key hợp lệ.');
            reportCaptureStatus('waiting-for-key');
        }

        return { success: true, waitingForSpeechKey: !speechS3Session };

    } catch (error) {
        console.error(LOG, 'Lỗi capture Tab Audio:', error);
        reportCaptureStatus('error', error.message);
        stopTabCapture();
        return { success: false, error: error.message };
    }
}

/**
 * Dừng capture tab
 */
function stopTabCapture() {
    // Dừng Speech S3 session trước
    if (speechS3Session) {
        speechS3Session.terminate();
        speechS3Session = null;
    }
    if (speechMediaRecorder) {
        try {
            if (speechMediaRecorder.state !== 'inactive') speechMediaRecorder.stop();
        } catch {}
        speechMediaRecorder = null;
    }
    if (speechWatchdog) {
        clearTimeout(speechWatchdog);
        speechWatchdog = null;
    }
    if (audioStream) {
        audioStream.getTracks().forEach(track => track.stop());
        audioStream = null;
    }
    if (audioContext) {
        audioContext.close();
        audioContext = null;
    }
    console.log(LOG, 'Đã dừng capture Tab Audio và Speech S3 session.');
    activeTargetTabId = null;
    activeSessionId = null;
    activeSpeechCredentials = { apiKey: '', browserValidation: '' };
    lastSpeechTranscriptAt = 0;
}

function reportCaptureStatus(status, error = '') {
    chrome.runtime.sendMessage({
        type: 'OFFSCREEN_CAPTURE_STATUS',
        status,
        error,
        targetTabId: activeTargetTabId,
        sessionId: activeSessionId
    }).catch(() => {});
}

/**
 * Khởi động Speech S3 WebChannel session để ASR thời gian thực.
 * Dùng SpeechS3Client (load từ offscreen.html via speech-s3-client.js).
 *
 * Speech S3 v2 nhận OGG/WebM Opus từ MediaRecorder; mỗi chunk được bọc
 * trong protobuf StreamingRecognizeRequest trước khi upload.
 */
async function startSpeechS3Session(apiKey, lang, browserValidation = '') {
    // Dừng session cũ nếu có
    if (speechS3Session) {
        await speechS3Session.terminate();
        speechS3Session = null;
    }

    if (typeof SpeechS3Client === 'undefined') {
        console.error(LOG, 'SpeechS3Client chưa được nạp. Kiểm tra offscreen.html.');
        reportCaptureStatus('error', 'SpeechS3Client chưa được nạp.');
        return false;
    }

    const client = new SpeechS3Client(apiKey, lang, browserValidation);
    client.onTranscript((text, isFinal) => {
        if (text && text.trim()) {
            console.log(LOG, `[Speech S3] ${isFinal ? 'FINAL' : 'interim'}: ${text}`);
            if (isFinal) {
                chrome.runtime.sendMessage({
                    type: 'PARTNER_SPEECH_FINAL',
                    text: text,
                    source: 'speech-s3'
                });
            } else {
                chrome.runtime.sendMessage({
                    type: 'PARTNER_SPEECH_INTERIM',
                    text: text
                });
            }
            lastSpeechTranscriptAt = Date.now();
            if (speechWatchdog) {
                clearTimeout(speechWatchdog);
                speechWatchdog = null;
            }
            reportCaptureStatus('recognizing');
        }
    });
    client.onError((err) => {
        const detail = typeof err === 'string' ? err : err?.message || 'Lỗi Speech S3 không xác định.';
        console.error(LOG, '[Speech S3] Lỗi:', detail);
        if (err?.code === 'credentials-rejected') {
            chrome.runtime.sendMessage({ type: 'SPEECH_S3_CREDENTIALS_REJECTED' }).catch(() => {});
            reportCaptureStatus('waiting-for-key', detail);
            return;
        }
        reportCaptureStatus('error', detail);
    });

    const started = await client.start();
    if (!started) {
        console.error(LOG, '[Speech S3] Không thể khởi động session.');
        reportCaptureStatus('error', 'Không thể khởi động Speech S3 session.');
        return false;
    }

    speechS3Session = client;
    activeSpeechCredentials = { apiKey, browserValidation };
    console.log(LOG, '[Speech S3] Session đang chạy. Bắt đầu stream audio...');

    setupSpeechMediaRecorder();
    reportCaptureStatus('speech-connected');
    return true;
}

function setupSpeechMediaRecorder() {
    if (!audioStream || !speechS3Session) return false;
    if (speechMediaRecorder) {
        try {
            if (speechMediaRecorder.state !== 'inactive') speechMediaRecorder.stop();
        } catch {}
    }

    const mimeType = MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')
        ? 'audio/ogg;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
            ? 'audio/webm;codecs=opus'
            : 'audio/webm';
    const recorder = new MediaRecorder(audioStream, { mimeType, audioBitsPerSecond: 32000 });
    speechMediaRecorder = recorder;
    let sentFirstChunk = false;

    recorder.ondataavailable = async (event) => {
        if (speechMediaRecorder !== recorder || !speechS3Session?._running || !event.data?.size) return;
        const audioBytes = new Uint8Array(await event.data.arrayBuffer());
        const sent = await speechS3Session.sendAudioChunk(audioBytes);
        if (sent && !sentFirstChunk) {
            sentFirstChunk = true;
            reportCaptureStatus('audio-streaming');
            startSpeechWatchdog(speechS3Session);
        }
    };
    recorder.onerror = (event) => {
        reportCaptureStatus('error', `MediaRecorder: ${event.error?.message || event.error?.name || 'unknown error'}`);
    };
    recorder.start(160);
    console.log(LOG, `[Speech S3] MediaRecorder ${mimeType} đang gửi chunk Opus mỗi 160ms.`);
    return true;
}

function startSpeechWatchdog(session) {
    if (speechWatchdog) clearTimeout(speechWatchdog);
    const startedAt = Date.now();
    speechWatchdog = setTimeout(() => {
        if (speechS3Session !== session || lastSpeechTranscriptAt >= startedAt) return;
        reportCaptureStatus(
            'no-transcript',
            'Đã upload audio 15 giây nhưng Speech S3 không trả transcript. Mở Gemini, bật microphone một lần để làm mới credentials rồi thử lại.'
        );
    }, 15000);
}
