/**
 * AI Meeting Translator — Subtitle Overlay Injector
 * =================================================
 * Inject và vẽ bảng phụ đề nổi Glassmorphic lên tab Meet/Zoom/YouTube.
 * Quản lý kéo thả và hiển thị văn bản dịch.
 */

(function () {
    'use strict';

    const LOG = '[AI-Translator-Overlay]';
    let overlayRoot = null;
    let dragElement = null;
    let isDragging = false;
    let startX, startY, initialX, initialY;

    // Khởi tạo giao diện phụ đề
    function initOverlay() {
        if (document.getElementById('ai-translator-overlay-root')) return;

        overlayRoot = document.createElement('div');
        overlayRoot.id = 'ai-translator-overlay-root';
        overlayRoot.style.display = 'none'; // Ẩn mặc định cho đến khi cuộc họp bắt đầu

        overlayRoot.innerHTML = `
            <div id="ai-translator-drag-handle"></div>
            <div id="ai-subtitle-container">
                <div class="ai-subtitle-row" id="ai-row-me" style="display: none;">
                    <div class="ai-subtitle-content">
                        <div class="ai-text-original" id="ai-original-me"></div>
                        <div class="ai-text-translated" id="ai-translated-me"></div>
                    </div>
                </div>
                <div class="ai-subtitle-row" id="ai-row-partner" style="display: none;">
                    <div class="ai-subtitle-content">
                        <div class="ai-text-original" id="ai-original-partner">Waiting for speech...</div>
                        <div class="ai-text-translated" id="ai-translated-partner"></div>
                    </div>
                </div>
            </div>
        `;

        document.body.appendChild(overlayRoot);
        setupDragAndDrop();
        console.log(LOG, 'Đã inject Subtitle Overlay thành công.');
    }

    // Thiết lập tính năng kéo thả (Drag & Drop) cho overlay
    function setupDragAndDrop() {
        dragElement = document.getElementById('ai-translator-drag-handle');
        if (!dragElement) return;

        dragElement.addEventListener('mousedown', (e) => {
            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;
            initialX = overlayRoot.offsetLeft;
            initialY = overlayRoot.offsetTop;
            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup', onMouseUp);
            e.preventDefault();
        });
    }

    function onMouseMove(e) {
        if (!isDragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        overlayRoot.style.left = `${initialX + dx + overlayRoot.offsetWidth / 2}px`;
        overlayRoot.style.top = `${initialY + dy}px`;
        overlayRoot.style.bottom = 'auto'; // Reset bottom constraint
        overlayRoot.style.transform = 'translateX(-50%)';
    }

    function onMouseUp() {
        isDragging = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
    }

    // Cập nhật nội dung phụ đề lên giao diện
    function updateSubtitle(sender, original, translated, isInterim = false) {
        initOverlay();
        overlayRoot.style.display = 'block';

        const prefix = sender === 'me' ? 'me' : 'partner';
        const row = document.getElementById(`ai-row-${prefix}`);
        const originalEl = document.getElementById(`ai-original-${prefix}`);
        const translatedEl = document.getElementById(`ai-translated-${prefix}`);

        if (row && originalEl && translatedEl) {
            row.style.display = 'flex';
            originalEl.textContent = original;
            translatedEl.textContent = translated || '';
            translatedEl.style.display = translated ? 'block' : 'none';

            if (isInterim) {
                originalEl.classList.add('ai-text-interim');
            } else {
                originalEl.classList.remove('ai-text-interim');
            }
        }
    }

    // Lắng nghe các tin nhắn từ background script
    chrome.runtime.onMessage.addListener((message) => {
        if (message.type === 'MEETING_STATUS_CHANGED') {
            initOverlay();
            if (message.status === 'active') {
                overlayRoot.style.display = 'block';
                // Bật thu âm mic của mình nếu không phải trang YouTube và module continuous STT khả dụng
                if (!window.location.hostname.includes('youtube.com')) {
                    startMySTT();
                }
            } else {
                overlayRoot.style.display = 'none';
                stopMySTT();
            }
        }

        if (message.type === 'TRANSLATION_UPDATE') {
            updateSubtitle(message.sender, message.original, message.translated || '', false);
        }

        if (message.type === 'PARTNER_SPEECH_INTERIM') {
            updateSubtitle('partner', message.text, '', true);
        }
    });

    // --- Xử lý STT cho Microphone của mình (User A) ---
    let sttActive = false;

    function startMySTT() {
        if (sttActive || typeof window.STTContinuous === 'undefined') return;

        chrome.runtime.sendMessage({ type: 'GET_RUNTIME_SETTINGS' }, (res) => {
            if (chrome.runtime.lastError || res?.isTranslationEnabled === false) return;

            sttActive = true;
            window.STTContinuous.startContinuous({
                lang: 'vi-VN',
                onInterim: (text) => {
                    updateSubtitle('me', text, 'Đang dịch...', true);
                },
                onTurnFinal: (result) => {
                    updateSubtitle('me', result.transcript, 'Đang dịch...', true);
                    // Gửi câu thoại Tiếng Việt lên background để dịch sang Tiếng Anh
                    chrome.runtime.sendMessage({
                        type: 'MY_SPEECH_FINAL',
                        text: result.transcript
                    });
                }
            });
        });
    }

    function stopMySTT() {
        if (!sttActive || typeof window.STTContinuous === 'undefined') return;
        sttActive = false;
        window.STTContinuous.stopContinuous();
    }

    // Auto-init khi nạp trang
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        initOverlay();
    } else {
        window.addEventListener('DOMContentLoaded', initOverlay);
    }

    // Khôi phục đúng trạng thái nếu tab được reload giữa một phiên đang chạy.
    chrome.runtime.sendMessage({ type: 'GET_SESSION_STATE' }, (state) => {
        if (chrome.runtime.lastError || !state?.isTargetTab) return;
        if (state.status === 'active') {
            initOverlay();
            overlayRoot.style.display = 'block';
            if (!window.location.hostname.includes('youtube.com')) startMySTT();
        }
    });

})();
