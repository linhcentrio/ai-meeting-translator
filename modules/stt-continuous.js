/**
 * AI Meeting Translator — Continuous STT Engine
 * =============================================
 * Tận dụng Web Speech API để tự động lắng nghe giọng nói Tiếng Việt liên tục.
 * Sử dụng cơ chế silence timer (VAD) để phát hiện khi người dùng kết thúc câu nói.
 */

(function (global) {
    'use strict';

    const LOG = '[AI-Translator-STT]';
    const DEFAULT_SILENCE_THRESHOLD_MS = 800;
    const AUTO_RESTART_DELAY_MS = 200;
    const MAX_RESTART_FAILURES = 3;
    const RESTART_FAILURE_WINDOW_MS = 10000;

    let recognition = null;
    let isActive = false;
    let isContinuousMode = false;
    let silenceTimer = null;
    let currentTranscript = '';
    let interimTranscript = '';
    let restartFailures = [];
    let listeners = new Map();
    let silenceThreshold = DEFAULT_SILENCE_THRESHOLD_MS;

    function on(event, callback) {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event).add(callback);
    }

    function off(event, callback) {
        listeners.get(event)?.delete(callback);
    }

    function emit(event, data) {
        listeners.get(event)?.forEach(cb => {
            try { cb(data); } catch (e) { console.error(LOG, `${event} handler error:`, e); }
        });
    }

    function startContinuous(options = {}) {
        if (isActive) return;

        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
            console.warn(LOG, 'SpeechRecognition không khả dụng trên trình duyệt này');
            emit('degraded', { error: 'SpeechRecognition not supported' });
            return;
        }

        silenceThreshold = options.silenceThresholdMs || DEFAULT_SILENCE_THRESHOLD_MS;
        isContinuousMode = true;
        currentTranscript = '';
        interimTranscript = '';

        recognition = new SpeechRecognition();
        recognition.lang = options.lang || 'vi-VN'; // Mặc định là tiếng Việt
        recognition.continuous = true;
        recognition.interimResults = true;
        recognition.maxAlternatives = 1;

        recognition.onstart = () => {
            isActive = true;
            emit('listening', {});
            console.log(LOG, '🎙️ Đã bắt đầu lắng nghe liên tục...');
        };

        recognition.onresult = (event) => {
            let finalText = '';
            let interim = '';

            for (let i = event.resultIndex; i < event.results.length; i++) {
                const result = event.results[i];
                const transcript = result[0].transcript;

                if (result.isFinal) {
                    finalText += transcript;
                } else {
                    interim += transcript;
                }
            }

            if (finalText) {
                currentTranscript += (currentTranscript ? ' ' : '') + finalText.trim();
                interimTranscript = '';
            } else {
                interimTranscript = interim;
            }

            const combined = (currentTranscript + (interimTranscript ? ' ' + interimTranscript : '')).trim();
            emit('interim', { transcript: combined });
            if (options.onInterim) options.onInterim(combined);

            resetSilenceTimer(options);
        };

        recognition.onend = () => {
            console.log(LOG, 'Phiên nhận dạng kết thúc, continuous:', isContinuousMode);
            if (isContinuousMode) {
                setTimeout(() => {
                    if (!isContinuousMode) {
                        isActive = false;
                        emit('stopped', {});
                        return;
                    }
                    tryRestart();
                }, AUTO_RESTART_DELAY_MS);
            } else {
                isActive = false;
                emit('stopped', {});
            }
        };

        recognition.onerror = (event) => {
            const error = event.error || 'unknown';
            if (error === 'no-speech') {
                console.log(LOG, 'Không phát hiện giọng nói, tự động lắng nghe tiếp...');
                return;
            }

            console.warn(LOG, 'Lỗi STT:', error);
            if (error === 'not-allowed' || error === 'service-not-allowed') {
                stopContinuous();
                emit('degraded', { error: 'Không có quyền truy cập Microphone' });
                return;
            }
        };

        try {
            recognition.start();
        } catch (e) {
            console.error(LOG, 'Không thể khởi động STT:', e.message);
            emit('degraded', { error: e.message });
        }
    }

    function stopContinuous() {
        isContinuousMode = false;
        isActive = false;
        clearSilenceTimer();

        if (recognition) {
            try { recognition.stop(); } catch (e) { /* ignore */ }
            recognition = null;
        }

        if (currentTranscript.trim()) {
            const final = currentTranscript.trim();
            currentTranscript = '';
            interimTranscript = '';
            emit('turn-final', { transcript: final });
        }
        emit('stopped', {});
        console.log(LOG, '⏹️ Đã dừng lắng nghe liên tục');
    }

    function resetSilenceTimer(options) {
        clearSilenceTimer();
        silenceTimer = setTimeout(() => {
            if (currentTranscript.trim()) {
                const final = currentTranscript.trim();
                currentTranscript = '';
                interimTranscript = '';
                emit('turn-final', { transcript: final });
                if (options.onTurnFinal) options.onTurnFinal({ transcript: final });
                console.log(LOG, `📝 Câu hoàn chỉnh (VAD ${silenceThreshold}ms):`, final);
            }
        }, silenceThreshold);
    }

    function clearSilenceTimer() {
        if (silenceTimer) {
            clearTimeout(silenceTimer);
            silenceTimer = null;
        }
    }

    function tryRestart() {
        if (!isContinuousMode || !isActive) return;
        const now = Date.now();
        restartFailures = restartFailures.filter(t => now - t < RESTART_FAILURE_WINDOW_MS);

        if (restartFailures.length >= MAX_RESTART_FAILURES) {
            console.warn(LOG, 'Quá nhiều lỗi khởi động lại liên tiếp. Dừng STT.');
            isContinuousMode = false;
            isActive = false;
            emit('degraded', { error: 'Quá nhiều lỗi khởi động lại' });
            return;
        }

        try {
            if (recognition) {
                recognition.start();
                console.log(LOG, '🔄 Đã tự động khởi động lại nhận dạng giọng nói');
            }
        } catch (e) {
            restartFailures.push(now);
            console.warn(LOG, 'Lỗi tự động khởi động lại:', e.message);
            setTimeout(() => tryRestart(), AUTO_RESTART_DELAY_MS * 2);
        }
    }

    const STTContinuous = {
        startContinuous,
        stopContinuous,
        on,
        off,
        isActive: () => isActive,
        isContinuousMode: () => isContinuousMode,
        isAvailable: () => !!(window.SpeechRecognition || window.webkitSpeechRecognition)
    };

    if (typeof window !== 'undefined') window.STTContinuous = STTContinuous;
    if (typeof globalThis !== 'undefined') globalThis.STTContinuous = globalThis.STTContinuous || STTContinuous;

})(typeof window !== 'undefined' ? window : globalThis);
