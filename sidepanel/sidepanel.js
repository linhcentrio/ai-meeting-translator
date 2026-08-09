document.addEventListener('DOMContentLoaded', () => {
    const meetingBtn = document.getElementById('meetingBtn');
    const chatLogs = document.getElementById('chatLogs');
    const captureStatus = document.getElementById('captureStatus');
    const summaryOutput = document.getElementById('summaryOutput');
    const historyList = document.getElementById('historyList');
    const clearHistoryBtn = document.getElementById('clearHistoryBtn');
    const refreshSpeechBtn = document.getElementById('refreshSpeechBtn');

    let isMeetingActive = false;
    let currentActiveTabId = null;
    let currentActiveTabUrl = '';

    function updateCurrentActiveTab() {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs?.[0]) {
                currentActiveTabId = tabs[0].id;
                currentActiveTabUrl = tabs[0].url || '';
            }
        });
    }

    updateCurrentActiveTab();
    chrome.tabs.onActivated.addListener(updateCurrentActiveTab);
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
        if (changeInfo.status === 'complete' || changeInfo.url) updateCurrentActiveTab();
    });

    chrome.storage.local.get([
        'currentSessionStatus',
        'currentTranscript',
        'meetingHistory',
        'lastMeetingSummary'
    ], (state) => {
        isMeetingActive = state.currentSessionStatus === 'active';
        updateMeetingButton();
        renderChatLogs(Array.isArray(state.currentTranscript) ? state.currentTranscript : []);
        renderHistory(Array.isArray(state.meetingHistory) ? state.meetingHistory : []);
        setSummary(state.lastMeetingSummary || 'Chưa có tóm tắt.');
    });

    meetingBtn.addEventListener('click', () => {
        if (isMeetingActive) stopTranslation();
        else startTranslationFlow();
    });

    clearHistoryBtn.addEventListener('click', () => {
        chrome.runtime.sendMessage({ type: 'CLEAR_MEETING_HISTORY' }, (response) => {
            if (response?.success) {
                renderHistory([]);
                setSummary('Chưa có tóm tắt.');
            }
        });
    });

    refreshSpeechBtn.addEventListener('click', () => {
        refreshSpeechBtn.disabled = true;
        setCaptureStatus('Đang yêu cầu Gemini làm mới Speech credentials…', 'pending');
        chrome.runtime.sendMessage({ type: 'REFRESH_SPEECH_CREDENTIALS' }, (response) => {
            refreshSpeechBtn.disabled = false;
            if (chrome.runtime.lastError || !response?.success) {
                setCaptureStatus(
                    response?.error || chrome.runtime.lastError?.message || 'Không thể làm mới Speech credentials.',
                    'error'
                );
                return;
            }
            setCaptureStatus(
                response.hasBrowserValidation
                    ? 'Đã nhận Speech credentials mới từ Gemini.'
                    : 'Đã nhận Speech API key; đang chờ Gemini cấp browser validation nếu cần.',
                'active'
            );
        });
    });

    function isValidTarget(url) {
        try {
            const parsed = new URL(url);
            return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
            return false;
        }
    }

    function startTranslationFlow() {
        if (!currentActiveTabId || !isValidTarget(currentActiveTabUrl)) {
            alert('Hãy chuyển sang một trang web hợp lệ có phát âm thanh rồi thử lại.');
            return;
        }

        setCaptureStatus('Đang xin quyền và kết nối audio tab…', 'pending');
        const targetTabId = currentActiveTabId;
        chrome.runtime.sendMessage({ type: 'START_MEETING', targetTabId }, (response) => {
            if (chrome.runtime.lastError || !response?.success) {
                setCaptureStatus(response?.error || chrome.runtime.lastError?.message || 'Không thể bắt đầu phiên.', 'error');
                return;
            }

            isMeetingActive = true;
            updateMeetingButton();
            setCaptureStatus(
                response.waitingForSpeechKey
                    ? 'Đã capture; đang chờ Speech key từ Gemini.'
                    : 'Đang nhận dạng âm thanh.',
                response.waitingForSpeechKey ? 'pending' : 'active'
            );
        });
    }

    function stopTranslation() {
        meetingBtn.disabled = true;
        setCaptureStatus('Đang kết thúc và tạo tóm tắt…', 'pending');
        chrome.runtime.sendMessage({ type: 'STOP_MEETING' }, (response) => {
            meetingBtn.disabled = false;
            if (!response?.success) {
                setCaptureStatus(response?.error || 'Không thể kết thúc phiên.', 'error');
                return;
            }
            isMeetingActive = false;
            updateMeetingButton();
            setCaptureStatus('Đã dừng.', 'inactive');
            if (response.summary) setSummary(response.summary);
            else if (response.summaryError) setSummary(`Không thể tạo tóm tắt: ${response.summaryError}`);
            refreshHistory();
        });
    }

    function updateMeetingButton() {
        meetingBtn.textContent = isMeetingActive ? 'Kết thúc Live Translation' : 'Bắt đầu Live Translation';
        meetingBtn.classList.toggle('btn-active', isMeetingActive);
    }

    chrome.runtime.onMessage.addListener((message) => {
        if (message.type === 'TRANSLATION_UPDATE') {
            appendChatBubble(message.sender, message.original, message.translated, false, message.time);
        } else if (message.type === 'PARTNER_SPEECH_INTERIM') {
            appendChatBubble('partner', message.text, '', true);
        } else if (message.type === 'MEETING_STATUS_CHANGED') {
            isMeetingActive = message.status === 'active';
            updateMeetingButton();
        } else if (message.type === 'CAPTURE_STATUS_CHANGED') {
            const labels = {
                capturing: 'Đã kết nối audio tab.',
                'speech-connected': 'Đã kết nối Speech S3; đang chờ audio.',
                'audio-streaming': 'Đã upload audio; đang chờ transcript.',
                recognizing: 'Đã nhận transcript từ Speech S3.',
                'waiting-for-key': 'Cần Speech credentials mới từ tab Gemini.',
                'no-transcript': message.error || 'Speech S3 chưa trả transcript.',
                error: message.error || 'Capture gặp lỗi.'
            };
            setCaptureStatus(
                labels[message.status] || message.status,
                ['error', 'no-transcript'].includes(message.status) ? 'error' : 'active'
            );
        } else if (message.type === 'SPEECH_KEY_REQUIRED') {
            setCaptureStatus('Mở Gemini đã đăng nhập, bật microphone một lần rồi quay lại đây.', 'pending');
        } else if (message.type === 'TRANSLATION_ERROR') {
            setCaptureStatus(`Lỗi dịch: ${message.error}`, 'error');
        } else if (message.type === 'SUMMARY_GENERATED') {
            setSummary(message.summary || `Không thể tạo tóm tắt: ${message.error || 'Lỗi không xác định'}`);
            refreshHistory();
        }
    });

    function renderChatLogs(transcript) {
        chatLogs.replaceChildren();
        if (!transcript.length) {
            const empty = document.createElement('div');
            empty.className = 'empty-state';
            empty.textContent = 'Chưa có hội thoại. Hãy bắt đầu Live Translation.';
            chatLogs.appendChild(empty);
            return;
        }
        transcript.forEach((item) => appendChatBubble(
            item.sender,
            item.original,
            item.translated,
            false,
            item.time
        ));
    }

    function appendChatBubble(sender, original, translated, isInterim = false, timestamp = Date.now()) {
        chatLogs.querySelector('.empty-state')?.remove();
        let bubble = !isInterim ? null : chatLogs.querySelector('.chat-bubble.bubble-partner.interim');
        if (!bubble) {
            if (!isInterim) chatLogs.querySelector('.chat-bubble.bubble-partner.interim')?.remove();
            bubble = document.createElement('div');
            chatLogs.appendChild(bubble);
        }

        const isMe = sender === 'me';
        bubble.className = `chat-bubble ${isMe ? 'bubble-me' : 'bubble-partner'}${isInterim ? ' interim' : ''}`;
        bubble.replaceChildren();

        const meta = document.createElement('div');
        meta.className = 'bubble-meta';
        meta.textContent = `${isMe ? 'Bạn (Tiếng Việt)' : 'Đối tác (Tiếng Anh)'} • ${new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        const originalNode = document.createElement('div');
        originalNode.className = 'bubble-original';
        originalNode.textContent = original || '';
        bubble.append(meta, originalNode);

        if (translated && !isInterim) {
            const translatedNode = document.createElement('div');
            translatedNode.className = 'bubble-translated';
            translatedNode.textContent = translated;
            bubble.appendChild(translatedNode);
        }
        chatLogs.scrollTop = chatLogs.scrollHeight;
    }

    function setCaptureStatus(text, state) {
        captureStatus.textContent = text;
        captureStatus.dataset.state = state;
    }

    function setSummary(text) {
        summaryOutput.textContent = text || 'Chưa có tóm tắt.';
    }

    function refreshHistory() {
        chrome.storage.local.get('meetingHistory', (state) => {
            renderHistory(Array.isArray(state.meetingHistory) ? state.meetingHistory : []);
        });
    }

    function renderHistory(history) {
        historyList.replaceChildren();
        if (!history.length) {
            const empty = document.createElement('div');
            empty.className = 'empty-state';
            empty.textContent = 'Chưa có lịch sử.';
            historyList.appendChild(empty);
            return;
        }
        history.forEach((item) => {
            const button = document.createElement('button');
            button.className = 'history-item';
            button.textContent = `${new Date(item.timestamp).toLocaleString()} • ${item.transcript?.length || 0} câu`;
            button.addEventListener('click', () => {
                setSummary(item.summary || `Không có tóm tắt${item.summaryError ? `: ${item.summaryError}` : '.'}`);
                renderChatLogs(Array.isArray(item.transcript) ? item.transcript : []);
            });
            historyList.appendChild(button);
        });
    }
});
