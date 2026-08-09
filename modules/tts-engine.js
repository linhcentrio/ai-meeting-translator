/**
 * AI Meeting Translator — TTS Engine
 * ==================================
 * Hỗ trợ chuyển đổi văn bản đã dịch thành giọng nói (Text-to-Speech)
 * Sử dụng Web Speech Synthesis API của trình duyệt.
 */

(function (global) {
    'use strict';

    const LOG = '[AI-Translator-TTS]';

    const DEFAULT_CONFIG = {
        lang: 'vi-VN', // Mặc định là tiếng Việt
        rate: 1.0,
        pitch: 1.0,
        volume: 1.0
    };

    let currentUtterance = null;
    let isSpeaking = false;

    /**
     * Phát âm thanh thuyết minh
     * @param {string} text - Văn bản cần đọc
     * @param {object} options - Cấu hình { lang, rate, pitch, volume, onStart, onEnd }
     */
    function speak(text, options = {}) {
        return new Promise((resolve, reject) => {
            if (!('speechSynthesis' in window || 'speechSynthesis' in self)) {
                reject(new Error('Trình duyệt không hỗ trợ SpeechSynthesis'));
                return;
            }

            stop(); // Dừng bất kỳ phát âm nào đang chạy

            const utterance = new SpeechSynthesisUtterance(text);
            utterance.lang = options.lang || DEFAULT_CONFIG.lang;
            utterance.rate = options.rate || DEFAULT_CONFIG.rate;
            utterance.pitch = options.pitch || DEFAULT_CONFIG.pitch;
            utterance.volume = options.volume || DEFAULT_CONFIG.volume;

            // Tìm giọng đọc phù hợp
            const voices = speechSynthesis.getVoices();
            const matchingVoice = voices.find(v => v.lang.toLowerCase() === utterance.lang.toLowerCase()) ||
                                  voices.find(v => v.lang.toLowerCase().startsWith(utterance.lang.toLowerCase().split('-')[0]));
            if (matchingVoice) {
                utterance.voice = matchingVoice;
            }

            utterance.onstart = () => {
                isSpeaking = true;
                if (options.onStart) options.onStart();
            };

            utterance.onend = () => {
                isSpeaking = false;
                currentUtterance = null;
                if (options.onEnd) options.onEnd();
                resolve();
            };

            utterance.onerror = (e) => {
                isSpeaking = false;
                currentUtterance = null;
                reject(e);
            };

            currentUtterance = utterance;
            speechSynthesis.speak(utterance);
        });
    }

    /**
     * Dừng phát âm thanh hiện tại
     */
    function stop() {
        if ('speechSynthesis' in window) {
            speechSynthesis.cancel();
        }
        isSpeaking = false;
        currentUtterance = null;
    }

    function pause() {
        if ('speechSynthesis' in window) {
            speechSynthesis.pause();
        }
    }

    function resume() {
        if ('speechSynthesis' in window) {
            speechSynthesis.resume();
        }
    }

    const TTSEngine = {
        speak,
        stop,
        pause,
        resume,
        isSpeaking: () => isSpeaking
    };

    if (typeof window !== 'undefined') window.TTSEngine = TTSEngine;
    if (typeof globalThis !== 'undefined') globalThis.TTSEngine = globalThis.TTSEngine || TTSEngine;

})(typeof window !== 'undefined' ? window : globalThis);
