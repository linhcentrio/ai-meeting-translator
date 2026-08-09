/**
 * Placeholder for a future local Whisper/WASM implementation.
 * It intentionally emits an explicit error instead of fabricated transcripts.
 */
const LOG = '[AI-Translator-WhisperWorker]';

self.onmessage = (event) => {
    if (event.data?.type === 'INIT_MODEL' || event.data?.type === 'AUDIO_CHUNK') {
        console.warn(LOG, 'Local Whisper runtime is not packaged.');
        self.postMessage({
            type: 'WORKER_ERROR',
            error: 'Local Whisper chưa được tích hợp. Hãy dùng Speech S3 hoặc đóng gói model WASM thật.'
        });
    }
};
