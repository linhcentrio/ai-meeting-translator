/**
 * AI provider manager. The provider selected in the popup is always tried first.
 * Other configured official providers are optional fallbacks. Gemini CDP is only
 * used when the user explicitly selects it because it depends on private APIs.
 */
const MGR_LOG = '[AI-Translator-Manager]';

const GeminiManager = {
    initialized: false,

    async init() {
        if (this.initialized) return;
        if (globalThis.GeminiCDP) {
            await globalThis.GeminiCDP.loadSession().catch((error) => {
                console.warn(MGR_LOG, 'Không thể nạp CDP session:', error.message);
            });
        }
        this.initialized = true;
    },

    async _config() {
        return chrome.storage.local.get([
            'aiProvider',
            'apiKey',
            'openaiApiKey',
            'openrouterApiKey'
        ]);
    },

    _providerOrder(config) {
        const selected = config.aiProvider || 'gemini';
        const official = ['gemini', 'openai', 'openrouter'];
        const order = [selected];
        for (const provider of official) {
            if (!order.includes(provider)) order.push(provider);
        }
        // Never silently fall back to cookie/CDP mode.
        return order;
    },

    _isConfigured(provider, config) {
        if (provider === 'gemini_cdp') return Boolean(globalThis.GeminiCDP);
        if (provider === 'gemini') return Boolean(config.apiKey && globalThis.GeminiClient);
        if (provider === 'openai') return Boolean(config.openaiApiKey && globalThis.OpenAIProvider);
        if (provider === 'openrouter') return Boolean(config.openrouterApiKey && globalThis.OpenRouterProvider);
        return false;
    },

    async _translateWith(provider, text, fromLang, toLang, config) {
        if (provider === 'gemini_cdp') {
            const prompt = `Dịch câu thoại sau từ ${fromLang} sang ${toLang}. Chỉ trả về văn bản dịch, không giải thích: ${JSON.stringify(text)}`;
            const result = await globalThis.GeminiCDP.chat(prompt);
            if (!result?.success || !result.response) throw new Error(result?.error || 'Gemini CDP trả về rỗng');
            return result.response.trim();
        }
        if (provider === 'gemini') return globalThis.GeminiClient.translate(text, fromLang, toLang, config.apiKey);
        if (provider === 'openai') return globalThis.OpenAIProvider.translate(text, fromLang, toLang, config.openaiApiKey);
        if (provider === 'openrouter') return globalThis.OpenRouterProvider.translate(text, fromLang, toLang, config.openrouterApiKey);
        throw new Error(`Provider không hợp lệ: ${provider}`);
    },

    async translate(text, fromLang, toLang) {
        await this.init();
        if (!text?.trim()) return '';
        const config = await this._config();
        const errors = [];

        for (const provider of this._providerOrder(config)) {
            if (!this._isConfigured(provider, config)) continue;
            try {
                const result = await this._translateWith(provider, text, fromLang, toLang, config);
                if (result?.trim()) return result.trim();
                throw new Error('Kết quả rỗng');
            } catch (error) {
                errors.push(`${provider}: ${error.message}`);
                console.warn(MGR_LOG, `Dịch bằng ${provider} thất bại:`, error.message);
            }
        }

        throw new Error(errors.length
            ? `Tất cả provider đều thất bại (${errors.join('; ')})`
            : 'Chưa cấu hình API key cho provider đã chọn.');
    },

    async _summarizeWith(provider, transcriptText, config) {
        if (provider === 'gemini_cdp') {
            const prompt = `Bạn là trợ lý cuộc họp. Viết báo cáo tiếng Việt gồm Tóm tắt chung, Quyết định và To-do list từ transcript sau:\n\n${transcriptText}`;
            const result = await globalThis.GeminiCDP.chat(prompt);
            if (!result?.success || !result.response) throw new Error(result?.error || 'Gemini CDP trả về rỗng');
            return result.response;
        }
        if (provider === 'gemini') return globalThis.GeminiClient.summarizeMeeting(transcriptText, config.apiKey);
        if (provider === 'openai') return globalThis.OpenAIProvider.summarize(transcriptText, config.openaiApiKey);
        if (provider === 'openrouter') return globalThis.OpenRouterProvider.summarize(transcriptText, config.openrouterApiKey);
        throw new Error(`Provider không hợp lệ: ${provider}`);
    },

    async summarize(transcriptText) {
        await this.init();
        if (!transcriptText?.trim()) return 'Không có nội dung cuộc họp để tóm tắt.';
        const config = await this._config();
        const errors = [];

        for (const provider of this._providerOrder(config)) {
            if (!this._isConfigured(provider, config)) continue;
            try {
                const result = await this._summarizeWith(provider, transcriptText, config);
                if (result?.trim()) return result.trim();
                throw new Error('Kết quả rỗng');
            } catch (error) {
                errors.push(`${provider}: ${error.message}`);
                console.warn(MGR_LOG, `Tóm tắt bằng ${provider} thất bại:`, error.message);
            }
        }

        throw new Error(errors.length
            ? `Không thể tạo tóm tắt (${errors.join('; ')})`
            : 'Chưa cấu hình API key để tạo tóm tắt.');
    },

    getStatus() {
        return {
            cdpAvailable: Boolean(globalThis.GeminiCDP),
            cdpConnected: globalThis.GeminiCDP?.hasSession() || false
        };
    }
};

globalThis.GeminiManager = GeminiManager;
