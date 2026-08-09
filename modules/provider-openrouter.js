/**
 * AI Meeting Translator — OpenRouter Provider
 * ============================================
 */

(function (global) {
    'use strict';

    const LOG = '[AI-Translator-OpenRouter]';

    async function translate(text, fromLang, toLang, apiKey) {
        if (!apiKey) throw new Error('Chưa cấu hình OpenRouter API Key');
        if (!text.trim()) return '';

        const url = 'https://openrouter.ai/api/v1/chat/completions';
        const prompt = `You are a professional real-time translator. Translate the following conversational speech from ${fromLang} to ${toLang}. 
Keep the tone natural, colloquial, and match the original context. Do not add any extra explanations, comments, or quotes. Output ONLY the translated text.

Text to translate:
"${text}"`;

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`,
                    'HTTP-Referer': 'https://github.com/marvitek0/Talk-to-Typer', // Thêm header theo chuẩn OpenRouter
                    'X-Title': 'AI Meeting Translator'
                },
                body: JSON.stringify({
                    model: 'google/gemma-2-9b-it:free', // Dùng model free chất lượng tốt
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
            console.error(LOG, 'OpenRouter Translate error:', error);
            throw error;
        }
    }

    async function summarize(transcriptText, apiKey) {
        if (!apiKey) throw new Error('Chưa cấu hình OpenRouter API Key');
        if (!transcriptText.trim()) return 'Không có nội dung cuộc họp để tóm tắt.';

        const url = 'https://openrouter.ai/api/v1/chat/completions';
        const prompt = `Bạn là một trợ lý AI chuyên nghiệp phục vụ cuộc họp. Dựa trên bản ghi chép cuộc họp (transcript) dưới đây, hãy tạo một báo cáo tóm tắt chi tiết bằng Tiếng Việt.
[Cấu trúc Markdown giống như thiết kế...]
Bản ghi transcript:
${transcriptText}`;

        try {
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`,
                    'HTTP-Referer': 'https://github.com/marvitek0/Talk-to-Typer',
                    'X-Title': 'AI Meeting Translator'
                },
                body: JSON.stringify({
                    model: 'google/gemma-2-9b-it:free',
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
            console.error(LOG, 'OpenRouter Summarize error:', error);
            throw error;
        }
    }

    const OpenRouterProvider = {
        translate,
        summarize
    };

    if (typeof window !== 'undefined') window.OpenRouterProvider = OpenRouterProvider;
    if (typeof globalThis !== 'undefined') globalThis.OpenRouterProvider = globalThis.OpenRouterProvider || OpenRouterProvider;

})(typeof window !== 'undefined' ? window : globalThis);
