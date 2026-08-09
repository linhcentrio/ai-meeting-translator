/**
 * AI Meeting Translator — OpenAI Provider
 * ========================================
 */

(function (global) {
    'use strict';

    const LOG = '[AI-Translator-OpenAI]';

    async function translate(text, fromLang, toLang, apiKey) {
        if (!apiKey) throw new Error('Chưa cấu hình OpenAI API Key');
        if (!text.trim()) return '';

        const url = 'https://api.openai.com/v1/chat/completions';
        const prompt = `You are a professional real-time translator. Translate the following conversational speech from ${fromLang} to ${toLang}. 
Keep the tone natural, colloquial, and match the original context. Do not add any extra explanations, comments, or quotes. Output ONLY the translated text.

Text to translate:
"${text}"`;

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify({
                    model: 'gpt-4o-mini',
                    messages: [
                        { role: 'user', content: prompt }
                    ],
                    temperature: 0.3
                })
            });

            if (!response.ok) {
                const errData = await response.json();
                throw new Error(errData.error?.message || `HTTP error ${response.status}`);
            }

            const data = await response.json();
            return (data.choices?.[0]?.message?.content || '').trim().replace(/^"|"$/g, '');
        } catch (error) {
            console.error(LOG, 'OpenAI Translate error:', error);
            throw error;
        }
    }

    async function summarize(transcriptText, apiKey) {
        if (!apiKey) throw new Error('Chưa cấu hình OpenAI API Key');
        if (!transcriptText.trim()) return 'Không có nội dung cuộc họp để tóm tắt.';

        const url = 'https://api.openai.com/v1/chat/completions';
        const prompt = `Bạn là một trợ lý AI chuyên nghiệp phục vụ cuộc họp. Dựa trên bản ghi chép cuộc họp (transcript) dưới đây, hãy tạo một báo cáo tóm tắt chi tiết bằng Tiếng Việt.
Báo cáo phải tuân thủ cấu trúc Markdown chính xác sau:

# 📝 BÁO CÁO TÓM TẮT CUỘC HỌP

## 1. Tóm tắt Chung (Executive Summary)
[Tóm tắt ngắn gọn các chủ đề chính đã thảo luận trong 3-4 câu]

## 2. Các Quyết định Đã Thống nhất (Key Decisions)
*   [Quyết định 1]
*   [Quyết định 2]
*   ...

## 3. Danh sách Việc cần làm (To-Do List / Action Items)
*   [ ] **[Tên việc cần làm]** - Người thực hiện: [Tên người phát biểu hoặc 'Chưa phân công'] - Thời hạn: [Thời hạn nếu có đề cập, hoặc 'Chưa xác định']
*   [ ] ...

Bản ghi transcript cuộc họp:
"""
${transcriptText}
"""`;

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify({
                    model: 'gpt-4o-mini',
                    messages: [
                        { role: 'user', content: prompt }
                    ],
                    temperature: 0.2
                })
            });

            if (!response.ok) {
                const errData = await response.json();
                throw new Error(errData.error?.message || `HTTP error ${response.status}`);
            }

            const data = await response.json();
            return data.choices?.[0]?.message?.content || '';
        } catch (error) {
            console.error(LOG, 'OpenAI Summarize error:', error);
            throw error;
        }
    }

    const OpenAIProvider = {
        translate,
        summarize
    };

    if (typeof window !== 'undefined') window.OpenAIProvider = OpenAIProvider;
    if (typeof globalThis !== 'undefined') globalThis.OpenAIProvider = globalThis.OpenAIProvider || OpenAIProvider;

})(typeof window !== 'undefined' ? window : globalThis);
