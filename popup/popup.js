/**
 * AI Meeting Translator — Popup Script
 * =====================================
 */

document.addEventListener('DOMContentLoaded', () => {
    const aiProviderSelect = document.getElementById('aiProvider');
    const apiKeyInput = document.getElementById('apiKey');
    const openaiApiKeyInput = document.getElementById('openaiApiKey');
    const openrouterApiKeyInput = document.getElementById('openrouterApiKey');

    const geminiKeyGroup = document.getElementById('geminiKeyGroup');
    const openaiKeyGroup = document.getElementById('openaiKeyGroup');
    const openrouterKeyGroup = document.getElementById('openrouterKeyGroup');
    const cdpNote = document.getElementById('cdpNote');

    const saveBtn = document.getElementById('saveBtn');
    const openSidepanelBtn = document.getElementById('openSidepanelBtn');
    const statusBadge = document.getElementById('statusBadge');
    const translationEnabledInput = document.getElementById('isTranslationEnabled');
    const autoChatEnabledInput = document.getElementById('isAutoChatEnabled');

    // Nạp cấu hình hiện có
    chrome.storage.local.get([
        'aiProvider',
        'apiKey',
        'openaiApiKey',
        'openrouterApiKey',
        'currentSessionStatus',
        'isTranslationEnabled',
        'isAutoChatEnabled'
    ], (res) => {
        if (res.aiProvider) aiProviderSelect.value = res.aiProvider;
        if (res.apiKey) apiKeyInput.value = res.apiKey;
        if (res.openaiApiKey) openaiApiKeyInput.value = res.openaiApiKey;
        if (res.openrouterApiKey) openrouterApiKeyInput.value = res.openrouterApiKey;
        translationEnabledInput.checked = res.isTranslationEnabled !== false;
        autoChatEnabledInput.checked = res.isAutoChatEnabled === true;

        updateInputVisibility(aiProviderSelect.value);
        updateStatusBadge(res.currentSessionStatus);
    });

    // Lắng nghe sự thay đổi provider
    aiProviderSelect.addEventListener('change', () => {
        updateInputVisibility(aiProviderSelect.value);
    });

    // Lưu cấu hình
    saveBtn.addEventListener('click', async () => {
        const aiProvider = aiProviderSelect.value;
        const apiKey = apiKeyInput.value.trim();
        const openaiApiKey = openaiApiKeyInput.value.trim();
        const openrouterApiKey = openrouterApiKeyInput.value.trim();

        try {
            if (aiProvider === 'gemini_cdp') {
                const granted = await chrome.permissions.request({ origins: ['https://*.google.com/*'] });
                if (!granted) {
                    cdpNote.textContent = 'Không thể dùng Cookie Bypass nếu chưa cấp quyền cookie Google.';
                    return;
                }
            } else {
                await chrome.permissions.remove({ origins: ['https://*.google.com/*'] }).catch(() => false);
            }

            await chrome.storage.local.set({
                aiProvider,
                apiKey,
                openaiApiKey,
                openrouterApiKey,
                isTranslationEnabled: translationEnabledInput.checked,
                isAutoChatEnabled: autoChatEnabledInput.checked
            });

            if (aiProvider === 'gemini_cdp') {
                cdpNote.textContent = 'Đang kiểm tra session Gemini…';
                const response = await chrome.runtime.sendMessage({ type: 'EXTRACT_CDP_SESSION' });
                cdpNote.textContent = response?.success
                    ? '✔️ Đã kết nối session Gemini.'
                    : `Không thể kết nối: ${response?.error || 'Lỗi không xác định'}`;
                if (!response?.success) return;
            }

            alert('Đã lưu cấu hình AI Provider thành công!');
        } catch (error) {
            alert(`Không thể lưu cấu hình: ${error.message}`);
        }
    });

    // Mở Sidepanel
    openSidepanelBtn.addEventListener('click', async () => {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (tab) {
            chrome.sidePanel.open({ tabId: tab.id });
        }
    });

    // Lắng nghe thay đổi trạng thái cuộc họp
    chrome.runtime.onMessage.addListener((message) => {
        if (message.type === 'MEETING_STATUS_CHANGED') {
            updateStatusBadge(message.status);
        }
    });

    function updateInputVisibility(provider) {
        // Ẩn tất cả trước
        geminiKeyGroup.style.display = 'none';
        openaiKeyGroup.style.display = 'none';
        openrouterKeyGroup.style.display = 'none';
        cdpNote.style.display = 'none';

        // Hiện theo cấu hình chọn
        switch (provider) {
            case 'gemini':
                geminiKeyGroup.style.display = 'block';
                break;
            case 'gemini_cdp':
                cdpNote.style.display = 'block';
                cdpNote.textContent = 'Bấm Lưu cấu hình để cấp quyền cookie Google và kiểm tra session.';
                break;
            case 'openai':
                openaiKeyGroup.style.display = 'block';
                break;
            case 'openrouter':
                openrouterKeyGroup.style.display = 'block';
                break;
            default:
                break;
        }
    }

    function updateStatusBadge(status) {
        if (status === 'active') {
            statusBadge.textContent = '🟢 Cuộc họp: Đang hoạt động';
            statusBadge.classList.add('status-active');
        } else {
            statusBadge.textContent = '🔴 Cuộc họp: Đang tắt';
            statusBadge.classList.remove('status-active');
        }
    }
});
