/**
 * AudioWorklet Processor — Thay thế ScriptProcessorNode (deprecated)
 * Chạy trên audio rendering thread riêng biệt, hiệu suất cao hơn.
 * 
 * Nhiệm vụ:
 *   - Thu audio float32 từ input
 *   - Tích lũy đủ buffer (~370ms) rồi gửi sang main thread qua port.postMessage
 *   - Đo RMS volume để debug
 */
class SpeechS3Processor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        // Tích lũy ~370ms audio trước khi gửi (giảm tần suất HTTP POST)
        // Ở 48kHz, 370ms ≈ 17,760 samples. Mỗi render quantum = 128 samples.
        // 17,760 / 128 ≈ 139 quantums. Nhưng ta tích lũy theo byte giống cũ:
        // 4 blocks x 4096 samples = 16,384 samples ≈ 341ms @ 48kHz
        this._buffers = [];
        this._totalSamples = 0;
        this._targetSamples = 4096 * 4; // ~341ms @ 48kHz, ~370ms @ 44.1kHz
        this._lastVolumeTime = 0;
        this._running = true;

        // Lắng nghe lệnh từ main thread
        this.port.onmessage = (event) => {
            if (event.data.type === 'STOP') {
                this._running = false;
            }
            if (event.data.type === 'SET_TARGET_SAMPLES') {
                this._targetSamples = event.data.value;
            }
        };
    }

    process(inputs, outputs, parameters) {
        if (!this._running) return false; // Kết thúc processor

        const input = inputs[0];
        if (!input || input.length === 0 || !input[0]) return true;

        const channelData = input[0]; // Mono channel
        
        // Copy data vào buffer tích lũy
        const copy = new Float32Array(channelData.length);
        copy.set(channelData);
        this._buffers.push(copy);
        this._totalSamples += channelData.length;

        // Đo RMS volume mỗi 2 giây
        const now = currentTime; // AudioWorklet global
        if (now - this._lastVolumeTime >= 2) {
            let sum = 0;
            for (let i = 0; i < channelData.length; i++) {
                sum += channelData[i] * channelData[i];
            }
            const rms = Math.sqrt(sum / channelData.length);
            this.port.postMessage({
                type: 'VOLUME',
                rms: rms
            });
            this._lastVolumeTime = now;
        }

        // Khi tích lũy đủ, merge và gửi sang main thread
        if (this._totalSamples >= this._targetSamples) {
            const merged = new Float32Array(this._totalSamples);
            let offset = 0;
            for (const buf of this._buffers) {
                merged.set(buf, offset);
                offset += buf.length;
            }
            
            // Gửi sang main thread (transfer ownership cho hiệu suất)
            this.port.postMessage({
                type: 'AUDIO_DATA',
                samples: merged.buffer
            }, [merged.buffer]);

            this._buffers = [];
            this._totalSamples = 0;
        }

        return true; // Tiếp tục xử lý
    }
}

registerProcessor('speech-s3-processor', SpeechS3Processor);
