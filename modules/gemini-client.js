/**
 * AI Meeting Translator — Gemini Client Module
 * ============================================
 * Thực hiện gọi API của Gemini để xử lý dịch thuật thời gian thực
 * và tóm tắt cuộc họp kèm trích xuất việc cần làm (To-Do List).
 */

(function (global) {
    'use strict';

    const LOG = '[AI-Translator-Gemini]';

    /**
     * Dịch nhanh văn bản hội thoại thời gian thực
     * @param {string} text - Văn bản cần dịch
     * @param {string} fromLang - Ngôn ngữ gốc (vi, en)
     * @param {string} toLang - Ngôn ngữ đích (vi, en)
     * @param {string} apiKey - API Key của Gemini
     */
    async function translate(text, fromLang, toLang, apiKey) {
        if (!apiKey) throw new Error('Chưa cấu hình API Key cho Gemini');
        if (!text.trim()) return '';

        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`;
        
        const prompt = `You are a professional real-time translator. Translate the following conversational speech from ${fromLang} to ${toLang}. 
Keep the tone natural, colloquial, and match the original context. Do not add any extra explanations, comments, or quotes. Output ONLY the translated text.

Text to translate:
"${text}"`;

        const requestBody = {
            contents: [{
                parts: [{ text: prompt }]
            }],
            generationConfig: {
                temperature: 0.3
            }
        };

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(requestBody)
            });

            if (!response.ok) {
                const errData = await response.json();
                throw new Error(errData.error?.message || `HTTP error ${response.status}`);
            }

            const data = await response.json();
            const translatedText = data.candidates?.[0]?.content?.parts?.[0]?.text;
            return (translatedText || '').trim().replace(/^"|"$/g, ''); // Xóa dấu nháy kép bọc ngoài nếu có
        } catch (error) {
            console.error(LOG, 'Lỗi dịch thuật API:', error);
            throw error;
        }
    }

    /**
     * Tóm tắt cuộc họp và tạo danh sách việc cần làm (To-Do List)
     * @param {string} transcriptText - Chuỗi log transcript đầy đủ
     * @param {string} apiKey - API Key của Gemini
     */
    async function summarizeMeeting(transcriptText, apiKey) {
        if (!apiKey) throw new Error('Chưa cấu hình API Key cho Gemini');
        if (!transcriptText.trim()) return 'Không có nội dung cuộc họp để tóm tắt.';

        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${apiKey}`;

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

Hãy phân tích kỹ vai trò của người nói trong transcript để gán đúng người thực hiện (Assignee). Nếu trong transcript không nhắc đến thời hạn hoặc người làm, hãy ghi 'Chưa xác định' hoặc 'Chưa phân công'.

Bản ghi transcript cuộc họp:
\"\"\"
${transcriptText}
\"\"\"`;

        const requestBody = {
            contents: [{
                parts: [{ text: prompt }]
            }],
            generationConfig: {
                temperature: 0.2
            }
        };

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(requestBody)
            });

            if (!response.ok) {
                const errData = await response.json();
                throw new Error(errData.error?.message || `HTTP error ${response.status}`);
            }

            const data = await response.json();
            return data.candidates?.[0]?.content?.parts?.[0]?.text || '';
        } catch (error) {
            console.error(LOG, 'Lỗi tóm tắt API:', error);
            throw error;
        }
    }

    const GeminiClient = {
        translate,
        summarizeMeeting
    };

    if (typeof window !== 'undefined') window.GeminiClient = GeminiClient;
    if (typeof globalThis !== 'undefined') globalThis.GeminiClient = globalThis.GeminiClient || GeminiClient;

})(typeof window !== 'undefined' ? window : globalThis);
