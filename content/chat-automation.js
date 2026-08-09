/**
 * AI Meeting Translator — Chat Box Automation
 * ===========================================
 * Tự động tìm kiếm ô nhập chat của Google Meet và Zoom,
 * chèn bản dịch Tiếng Anh và tự động bấm gửi đi.
 */

(function () {
    'use strict';

    const LOG = '[AI-Translator-Chat]';

    // Các selectors thông dụng cho ô chat của Google Meet & Zoom Web
    const CHAT_SELECTORS = {
        meet: [
            'textarea[name="chatTextInput"]', // Google Meet chat input mới
            'textarea[placeholder="Gửi tin nhắn cho mọi người"]',
            'textarea[placeholder="Send a message to everyone"]',
            '[contenteditable="true"][aria-label*="message"]',
            '[contenteditable="true"][aria-label*="tin nhắn"]'
        ],
        zoom: [
            'textarea#chat-message-input', // Zoom Web chat input
            'textarea.chat-message-entry',
            'textarea[placeholder="Gửi tin nhắn cho..."]',
            'textarea[placeholder="Type message here..."]',
            '[contenteditable="true"][aria-label*="chat"]'
        ]
    };

    /**
     * Tìm ô input chat trên trang hiện tại
     */
    function findChatInput() {
        // Quét qua tất cả selector của Meet và Zoom
        const allSelectors = [...CHAT_SELECTORS.meet, ...CHAT_SELECTORS.zoom];
        for (let selector of allSelectors) {
            const el = document.querySelector(selector);
            if (el) return el;
        }
        return null;
    }

    /**
     * Tự động gửi tin nhắn chat
     * @param {string} text - Tin nhắn cần gửi
     */
    function autoSendMessage(text) {
        const inputEl = findChatInput();
        if (!inputEl) {
            console.warn(LOG, 'Không tìm thấy ô nhập chat trên giao diện Meet/Zoom hiện tại.');
            return;
        }

        try {
            // Focus vào ô input
            inputEl.focus();

            // Dùng native setter để React/Angular nhận đúng thay đổi state.
            if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
                const prototype = inputEl instanceof HTMLTextAreaElement
                    ? HTMLTextAreaElement.prototype
                    : HTMLInputElement.prototype;
                const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
                if (setter) setter.call(inputEl, text);
                else inputEl.value = text;
            } else {
                inputEl.textContent = text;
            }
            
            // Dispatch sự kiện 'input' để các framework reactive (như React/Angular của Meet/Zoom) cập nhật state
            inputEl.dispatchEvent(new Event('input', { bubbles: true }));
            inputEl.dispatchEvent(new Event('change', { bubbles: true }));

            // Ưu tiên nút gửi thật; phím Enter chỉ là fallback.
            const chatContainer = inputEl.closest('form, [role="dialog"], [data-testid*="chat"]') || inputEl.parentElement;
            const sendButton = chatContainer?.querySelector(
                'button[aria-label*="Send"], button[aria-label*="Gửi"], button[data-testid*="send"]'
            );
            if (sendButton && !sendButton.disabled) {
                sendButton.click();
                return;
            }

            const enterEvent = new KeyboardEvent('keydown', {
                key: 'Enter',
                code: 'Enter',
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true
            });
            inputEl.dispatchEvent(enterEvent);
            
            console.log(LOG, 'Đã gửi bản dịch tự động vào Chat:', text);
        } catch (error) {
            console.error(LOG, 'Lỗi tự động gửi chat:', error);
        }
    }

    // Lắng nghe các tin nhắn cập nhật dịch thuật
    chrome.runtime.onMessage.addListener((message) => {
        if (message.type === 'TRANSLATION_UPDATE') {
            // Chỉ gửi tự động nếu đó là câu nói của chính mình (đã dịch sang Tiếng Anh)
            if (message.sender === 'me') {
                chrome.runtime.sendMessage({ type: 'GET_RUNTIME_SETTINGS' }, (res) => {
                    if (!chrome.runtime.lastError && res?.isAutoChatEnabled === true && message.translated) {
                        autoSendMessage(message.translated);
                    }
                });
            }
        }
    });

})();
