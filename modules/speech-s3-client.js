/**
 * AI Meeting Translator — Google Speech S3 WebChannel Client (JS)
 * ================================================================
 * Gọi trực tiếp speechs3proto2-pa.googleapis.com từ Offscreen Document
 * hoặc Service Worker của Extension, sử dụng đúng protocol WebChannel VER=8.
 *
 * Kiến trúc giống direct_http.py (recaptcha_gen):
 *   - Không qua trang Gemini (không cần mở tab)
 *   - Dùng x-goog-api-key trích xuất từ Gemini tab (qua speech-key-extractor.js)
 *   - POST gửi audio chunks mỗi 150ms
 *   - GET xmlhttp kênh nhận transcript real-time
 *
 * Luồng:
 *   1. Handshake POST → nhận gsessionid + SID
 *   2. Config POST → gửi ProtoBuf language config
 *   3. Audio loop → gửi PCM chunks mỗi 150ms
 *   4. Receiver GET xmlhttp → parse transcript từ WebChannel response
 *   5. Terminate POST → kết thúc
 */

const SPEECH_BASE = 'https://speechs3proto2-pa.googleapis.com/s3web/prod/streaming/channel';
const GEMINI_ORIGIN = 'https://gemini.google.com';

// ProtoBuf config lấy từ recording thực tế (Google Docs Voice Typing với Gemini page)
// Decode: intelligent-dictation, lang=en-US, client=bard-web-frontend, platform=Web
const PROTO_CONFIG = {
    'en-US': 'ChVpbnRlbGxpZ2VudC1kaWN0YXRpb24QAcKIjwEGEgQKAmVu4o6PAQkVAAB6RhgLIAGCx48BGBIRYmFyZC13ZWItZnJvbnRlbmRCA1dlYqLmjwEOCgRSAmVuKAHAAgGgAwE=',
    'vi':    'ChVpbnRlbGxpZ2VudC1kaWN0YXRpb24QAcKIjwEGEgQKAnZp4o6PAQkVAAB6RhgLIAGCx48BGBIRYmFyZC13ZWItZnJvbnRlbmRCA1dlYqLmjwEOCgRSAnZpKAHAAgGgAwE='
};

function randZx() {
    return Math.random().toString(36).substring(2, 12);
}

function buildUrl(params) {
    const qs = Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    return `${SPEECH_BASE}?${qs}`;
}

function buildHeaders(apiKey, browserValidation = '', contentType = 'application/x-www-form-urlencoded') {
    const year = String(new Date().getFullYear());
    const headers = {
        'accept': '*/*',
        'accept-language': 'en-US,en;q=0.9,vi;q=0.8',
        'origin': GEMINI_ORIGIN,
        'referer': `${GEMINI_ORIGIN}/`,
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'cross-site',
        'x-browser-channel': 'stable',
        'x-browser-copyright': `Copyright ${year} Google LLC. All Rights reserved.`,
        'x-browser-year': year,
        'x-goog-api-key': apiKey,
        'x-webchannel-content-type': 'application/x-protobuf'
    };
    if (contentType) headers['content-type'] = contentType;
    if (browserValidation) headers['x-browser-validation'] = browserValidation;
    return headers;
}

class SpeechS3Client {
    constructor(apiKey, lang = 'en-US', browserValidation = '') {
        this.apiKey = apiKey;
        this.lang = lang;
        this.browserValidation = browserValidation;
        this._rid = 87762;
        this._ofs = 0;
        this._lastAID = 0; // Track AID (Ack ID) nhận từ server
        this._gsessionid = '';
        this._sid = '';
        this._running = false;
        this._onTranscript = null; // callback(text, isFinal)
        this._onError = null;
        this._receiverAbort = null;
        this._sendQueue = Promise.resolve();
        this._pendingAudioChunks = 0;
        this._generation = 0;
        this._consecutiveChunkFailures = 0;
    }

    _nextRid() { return ++this._rid; }
    _nextOfs() { return this._ofs++; }

    onTranscript(cb) { this._onTranscript = cb; return this; }
    onError(cb) { this._onError = cb; return this; }

    async _step1Handshake() {
        const url = buildUrl({
            VER: '8',
            RID: this._nextRid(),
            CVER: '22',
            'X-HTTP-Session-Id': 'gsessionid',
            zx: randZx(),
            t: '1'
        });
        const headers = buildHeaders(this.apiKey, this.browserValidation);

        try {
            const resp = await fetch(url, {
                method: 'POST',
                headers,
                body: 'count=0',
                credentials: 'omit'
            });

            if (!resp.ok) {
                console.error('[Speech S3] Handshake failed:', resp.status);
                this._reportError({
                    code: resp.status === 401 || resp.status === 403 ? 'credentials-rejected' : 'handshake-failed',
                    message: `Speech S3 handshake HTTP ${resp.status}`
                });
                return false;
            }

            const text = await resp.text();
            console.log('[Speech S3] Handshake response:', text.substring(0, 200));

            // Parse SID từ response
            // Format: <len>\n[[<seq>,["c","<SID>","",...]]]\n
            const sidMatch = text.match(/\["c","([^"]+)"/);
            if (sidMatch) this._sid = sidMatch[1];

            // gsessionid từ response header
            this._gsessionid = resp.headers.get('X-HTTP-Session-Id') || '';

            // Fallback: nếu response body chứa gsessionid
            if (!this._gsessionid) {
                const gsMatch = text.match(/gsessionid=([A-Za-z0-9_-]+)/);
                if (gsMatch) this._gsessionid = gsMatch[1];
            }

            if (!this._sid || !this._gsessionid) {
                console.error('[Speech S3] Handshake response thiếu SID hoặc gsessionid.');
                return false;
            }

            console.log(`[Speech S3] Handshake OK | gsessionid=${this._gsessionid} | SID=${this._sid}`);
            return true;
        } catch (e) {
            console.error('[Speech S3] Handshake error:', e);
            this._reportError({ code: 'handshake-error', message: e.message });
            return false;
        }
    }

    async _step2SendConfig() {
        const protoConfig = PROTO_CONFIG[this.lang] || PROTO_CONFIG['en-US'];
        const url = buildUrl({
            VER: '8',
            gsessionid: this._gsessionid,
            SID: this._sid,
            RID: this._nextRid(),
            AID: String(this._lastAID),
            zx: randZx(),
            t: '1'
        });
        const headers = buildHeaders(this.apiKey, this.browserValidation);
        const ofs = this._nextOfs();
        const body = `count=1&ofs=${ofs}&req0___data__=${encodeURIComponent(protoConfig)}`;

        try {
            const resp = await fetch(url, {
                method: 'POST',
                headers,
                body,
                credentials: 'omit'
            });
            if (!resp.ok) {
                console.error('[Speech S3] Config send failed:', resp.status);
                this._reportError({
                    code: resp.status === 401 || resp.status === 403 ? 'credentials-rejected' : 'config-failed',
                    message: `Speech S3 config HTTP ${resp.status}`
                });
                return false;
            }
            console.log(`[Speech S3] Config sent OK | lang=${this.lang}`);
            return true;
        } catch (e) {
            console.error('[Speech S3] Config send error:', e);
            this._reportError({ code: 'config-error', message: e.message });
            return false;
        }
    }

    _startReceiver() {
        this._running = true;
        this._lastAID = 0; // Track AID cho GET receiver
        this._buffer = ''; // Khởi tạo bộ đệm tích lũy ký tự từ stream
        this._receiverAbort = new AbortController();
        this._receiveLoop().catch(e => {
            if (this._running) console.error('[Speech S3] Receiver error:', e);
        });
    }

    async _receiveLoop() {
        // Headers cho GET — không cần x-goog-api-key và x-webchannel-content-type
        const headers = buildHeaders(this.apiKey, this.browserValidation, null);

        let reconnectCount = 0;

        while (this._running) {
            // Tạo URL mới mỗi lần reconnect, cập nhật AID và zx
            const url = buildUrl({
                gsessionid: this._gsessionid,
                VER: '8',
                RID: 'rpc',
                SID: this._sid,
                AID: String(this._lastAID),
                CI: '0',
                TYPE: 'xmlhttp',
                zx: randZx(),
                t: '1'
            });

            try {
                reconnectCount++;
                console.log(`[Speech-S3-Debug] Receiver GET stream #${reconnectCount} | AID=${this._lastAID} | URL length=${url.length}`);
                
                const resp = await fetch(url, {
                    method: 'GET',
                    headers,
                    credentials: 'omit',
                    signal: this._receiverAbort.signal
                });

                if (!resp.ok || !resp.body) {
                    console.error('[Speech S3] Receiver GET stream failed with status:', resp.status);
                    await new Promise(r => setTimeout(r, 2000));
                    continue;
                }

                console.log(`[Speech-S3-Debug] Receiver GET stream #${reconnectCount} connected OK, reading chunks...`);

                const reader = resp.body.getReader();
                const decoder = new TextDecoder();
                let chunkCount = 0;

                while (this._running) {
                    const { done, value } = await reader.read();
                    if (done) {
                        console.log(`[Speech-S3-Debug] Receiver GET stream #${reconnectCount} ended (done). Received ${chunkCount} chunks. Reconnecting...`);
                        break;
                    }
                    chunkCount++;
                    const chunk = decoder.decode(value, { stream: true });
                    console.log(`[Speech-S3-Debug] Receiver chunk #${chunkCount} | bytes=${value.length} | text_preview=${chunk.substring(0, 300)}`);
                    
                    // Tích lũy vào bộ đệm và tiến hành cắt khung (framer)
                    this._buffer += chunk;
                    this._parseBuffer();
                }
            } catch (e) {
                if (!this._running) break;
                if (e.name === 'AbortError') break;
                console.error('[Speech S3] Receiver GET stream exception:', e);
                await new Promise(r => setTimeout(r, 1000));
            }
        }
        console.log('[Speech-S3-Debug] Receiver loop exited. running=', this._running);
    }

    _parseBuffer() {
        while (this._running) {
            // Định dạng WebChannel: <độ dài nội dung thô bằng chữ số>\n<nội dung thô>\n
            // Tìm kiếm độ dài khai báo ở đầu buffer
            const match = this._buffer.match(/^(\d+)\n/);
            if (!match) {
                // Nếu buffer không bắt đầu bằng số (có thể do thừa dấu xuống dòng từ block trước hoặc rác)
                // Ta tiến hành dọn dẹp các ký tự không phải số ở đầu buffer
                const nonDigitMatch = this._buffer.match(/^\D+/);
                if (nonDigitMatch) {
                    this._buffer = this._buffer.substring(nonDigitMatch[0].length);
                    continue;
                }
                break;
            }

            const headerLen = match[0].length;
            const contentLen = parseInt(match[1], 10);

            // Kiểm tra xem đã nhận đủ độ dài của block nội dung chưa
            if (this._buffer.length < headerLen + contentLen) {
                // Chưa đủ, đợi nhận thêm dữ liệu ở chunk tiếp theo
                break;
            }

            // Cắt nội dung block hoàn chỉnh ra để phân tích
            const block = this._buffer.substring(headerLen, headerLen + contentLen);
            // Loại bỏ block đã xử lý ra khỏi bộ đệm
            this._buffer = this._buffer.substring(headerLen + contentLen);

            this._processBlock(block);
        }
    }

    _processBlock(block) {
        if (!block.trim().startsWith('[[')) {
            // Heartbeat hoặc kết nối dạng khác
            console.log('[Speech-S3-Debug] Nhận block phụ không phải JSON:', block.substring(0, 100));
            return;
        }

        try {
            console.log('[Speech-S3-Debug] Đang phân tích block hoàn chỉnh:', block.substring(0, 300));
            const data = JSON.parse(block.trim());
            // Prefer schema-aware decoding. Keep the legacy heuristic below as
            // a fallback for older response shapes.
            if (this._extractStreamingResults(data) > 0) return;
            for (const item of data) {
                if (!Array.isArray(item) || item.length < 2) continue;
                
                // Cập nhật AID (sequence number) từ phần tử đầu tiên
                if (typeof item[0] === 'number') {
                    this._lastAID = item[0];
                }
                
                const msgs = item[1];
                if (!Array.isArray(msgs)) continue;
                
                // Log toàn bộ message để debug
                console.log('[Speech-S3-Debug] Message array:', JSON.stringify(msgs).substring(0, 500));
                
                // Xử lý "noop" — heartbeat, bỏ qua
                if (msgs[0] === 'noop') {
                    console.log('[Speech-S3-Debug] Heartbeat (noop). OK.');
                    continue;
                }
                
                for (const msg of msgs) {
                    if (!Array.isArray(msg)) {
                        // Có thể là string trực tiếp
                        if (typeof msg === 'string' && msg.length > 2 && msg !== 'noop' && msg !== 'c') {
                            console.log('[Speech-S3-Debug] Possible text msg:', msg.substring(0, 200));
                        }
                        continue;
                    }
                    
                    if (msg[0] === 'rb' && msg[1]) {
                        // Recognition result in Base64 ProtoBuf
                        try {
                            const bytes = Uint8Array.from(atob(msg[1]), c => c.charCodeAt(0));
                            const text = this._decodeProtoText(bytes);
                            console.log('[Speech-S3-Debug] Nhận diện FINAL (ProtoBuf rb):', text);
                            if (text && this._onTranscript) {
                                this._onTranscript(text, true);
                            }
                        } catch (e) {
                            console.error('[Speech-S3-Debug] Lỗi decode ProtoBuf rb:', e);
                        }
                    } else if (msg[0] === 'ib' && msg[1]) {
                        // Interim result in Base64 ProtoBuf
                        try {
                            const bytes = Uint8Array.from(atob(msg[1]), c => c.charCodeAt(0));
                            const text = this._decodeProtoText(bytes);
                            console.log('[Speech-S3-Debug] Nhận diện INTERIM (ProtoBuf ib):', text);
                            if (text && this._onTranscript) {
                                this._onTranscript(text, false);
                            }
                        } catch (e) {
                            console.error('[Speech-S3-Debug] Lỗi decode ProtoBuf ib:', e);
                        }
                    } else if (typeof msg[0] === 'string' && msg[0].length > 2) {
                        // Có thể là interim raw text hoặc base64 data ở dạng khác
                        console.log('[Speech-S3-Debug] Nhận diện RAW msg[0]:', msg[0].substring(0, 200));
                        // Thử decode Base64
                        try {
                            const bytes = Uint8Array.from(atob(msg[0]), c => c.charCodeAt(0));
                            const text = this._decodeProtoText(bytes);
                            if (text && text.length > 2) {
                                console.log('[Speech-S3-Debug] Decoded RAW as ProtoBuf text:', text);
                                if (this._onTranscript) {
                                    this._onTranscript(text, false);
                                }
                            }
                        } catch (e) {
                            // Không phải Base64, có thể là text thô
                            if (/^[a-zA-Z\s,.'!?]+$/.test(msg[0])) {
                                console.log('[Speech-S3-Debug] Nhận diện INTERIM (Raw Text):', msg[0]);
                                if (this._onTranscript) {
                                    this._onTranscript(msg[0], false);
                                }
                            }
                        }
                    } else {
                        console.log('[Speech-S3-Debug] Unhandled msg format:', JSON.stringify(msg).substring(0, 200));
                    }
                }
            }
        } catch (e) {
            console.error('[Speech-S3-Debug] Lỗi parse JSON block:', e, '| block preview:', block.substring(0, 200));
        }
    }

    _decodeProtoText(bytes) {
        // ProtoBuf minimal parser — trích field string dài nhất
        const texts = [];
        let i = 0;
        while (i < bytes.length - 2) {
            const wireType = bytes[i] & 0x07;
            if (wireType === 2) {
                i++;
                let len = 0, shift = 0;
                while (i < bytes.length) {
                    const b = bytes[i++];
                    len |= (b & 0x7F) << shift;
                    if (!(b & 0x80)) break;
                    shift += 7;
                }
                if (len > 0 && len < 500 && i + len <= bytes.length) {
                    try {
                        const text = new TextDecoder().decode(bytes.slice(i, i + len));
                        const isPrintable = /^[\x20-\x7E\s\p{L}\p{N}\p{P}]+$/u.test(text);
                        if (text.length > 2 && isPrintable) texts.push(text);
                    } catch (e) {}
                    i += len;
                } else {
                    i++;
                }
            } else {
                i++;
            }
        }
        return texts.length ? texts.reduce((a, b) => a.length > b.length ? a : b, '') : '';
    }

    _extractStreamingResults(value) {
        let emitted = 0;
        const visit = (node) => {
            if (Array.isArray(node)) {
                for (const item of node) visit(item);
                return;
            }
            if (typeof node !== 'string' || node.length < 12 || !/^[A-Za-z0-9+/=_-]+$/.test(node)) return;
            try {
                let normalized = node.replace(/-/g, '+').replace(/_/g, '/');
                normalized += '='.repeat((4 - (normalized.length % 4)) % 4);
                const bytes = Uint8Array.from(atob(normalized), (char) => char.charCodeAt(0));
                const decoded = this._decodeStreamingResponse(bytes);
                for (const result of decoded) {
                    if (!result.text) continue;
                    emitted++;
                    if (this._onTranscript) this._onTranscript(result.text, result.isFinal);
                }
            } catch {}
        };
        visit(value);
        return emitted;
    }

    _decodeStreamingResponse(bytes) {
        const results = [];
        const response = this._pbDecode(bytes);
        for (const containerBytes of response[1253625] || []) {
            if (!(containerBytes instanceof Uint8Array)) continue;
            const container = this._pbDecode(containerBytes);
            for (const resultBytes of container[1] || []) {
                if (!(resultBytes instanceof Uint8Array)) continue;
                const result = this._pbDecode(resultBytes);
                const isFinal = result[1]?.[0] === 1;
                for (const alternativeBytes of (result[4] || result[3] || [])) {
                    if (!(alternativeBytes instanceof Uint8Array)) continue;
                    const alternative = this._pbDecode(alternativeBytes);
                    const segments = [];
                    for (const segmentBytes of alternative[1] || []) {
                        if (!(segmentBytes instanceof Uint8Array)) continue;
                        const segment = this._pbDecode(segmentBytes);
                        const textBytes = segment[1]?.[0];
                        if (textBytes instanceof Uint8Array) {
                            const text = new TextDecoder().decode(textBytes).trim();
                            if (text) segments.push(text);
                        }
                    }
                    const text = segments.join(' ').trim();
                    if (text) results.push({ text, isFinal });
                }
            }
        }
        return results;
    }

    _pbDecode(bytes) {
        const fields = {};
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        let position = 0;
        const readVarint = () => {
            let value = 0;
            let shift = 0;
            while (position < view.byteLength) {
                const byte = view.getUint8(position++);
                value |= (byte & 0x7f) << shift;
                if (!(byte & 0x80)) return value >>> 0;
                shift += 7;
                if (shift > 35) throw new Error('Invalid protobuf varint');
            }
            throw new Error('Truncated protobuf varint');
        };

        while (position < view.byteLength) {
            const tag = readVarint();
            const fieldNumber = tag >>> 3;
            const wireType = tag & 7;
            let value;
            if (wireType === 0) value = readVarint();
            else if (wireType === 2) {
                const length = readVarint();
                if (position + length > view.byteLength) throw new Error('Truncated protobuf field');
                value = new Uint8Array(view.buffer, view.byteOffset + position, length);
                position += length;
            } else if (wireType === 5) {
                value = view.getFloat32(position, true);
                position += 4;
            } else if (wireType === 1) {
                value = view.getFloat64(position, true);
                position += 8;
            } else throw new Error(`Unsupported protobuf wire type ${wireType}`);
            (fields[fieldNumber] ||= []).push(value);
        }
        return fields;
    }

    sendAudioChunk(audioBytes) {
        if (!this._running) return Promise.resolve(false);
        if (this._pendingAudioChunks >= 30) {
            const message = 'Audio upload bị nghẽn; bỏ một chunk để giữ độ trễ thời gian thực.';
            console.warn('[Speech S3]', message);
            if (this._onError) this._onError(message);
            return Promise.resolve(false);
        }

        const generation = this._generation;
        const chunk = new Uint8Array(audioBytes);
        this._pendingAudioChunks++;
        const task = this._sendQueue.then(() => this._postAudioChunk(chunk, generation));
        this._sendQueue = task.catch(() => false).finally(() => {
            this._pendingAudioChunks--;
        });
        return task;
    }

    async _postAudioChunk(audioBytes, generation) {
        if (!this._running || generation !== this._generation) return false;

        const proto = this._wrapAudioInProto(audioBytes);
        let binary = '';
        const len = proto.byteLength;
        for (let i = 0; i < len; i++) {
            binary += String.fromCharCode(proto[i]);
        }
        const b64 = btoa(binary);

        const url = buildUrl({
            VER: '8',
            gsessionid: this._gsessionid,
            SID: this._sid,
            RID: this._nextRid(),
            AID: '0',
            zx: randZx(),
            t: '1'
        });
        const headers = buildHeaders(this.apiKey, this.browserValidation);
        const ofs = this._nextOfs();
        const body = `count=1&ofs=${ofs}&req0___data__=${encodeURIComponent(b64)}`;

        try {
            const ridMatch = url.match(/RID=(\d+)/);
            const rid = ridMatch ? ridMatch[1] : 'N/A';
            console.log(`[Speech-S3-Debug] Gửi Opus chunk | Size: ${audioBytes.length} bytes | ofs: ${ofs} | RID: ${rid}`);
            
            const resp = await fetch(url, {
                method: 'POST',
                headers,
                body,
                credentials: 'omit'
            });
            if (!resp.ok) {
                console.error('[Speech S3] sendAudioChunk failed with status:', resp.status);
                this._consecutiveChunkFailures++;
                if (this._consecutiveChunkFailures >= 3) {
                    this._reportError({
                        code: resp.status === 401 || resp.status === 403 ? 'credentials-rejected' : 'audio-rejected',
                        message: `Speech S3 audio upload HTTP ${resp.status}`
                    });
                }
            } else {
                this._consecutiveChunkFailures = 0;
            }
            return resp.ok;
        } catch (e) {
            console.error('[Speech S3] sendAudioChunk exception:', e);
            this._consecutiveChunkFailures++;
            if (this._consecutiveChunkFailures >= 3) {
                this._reportError({ code: 'audio-network-error', message: e.message });
            }
            return false;
        }
    }

    _wrapAudioInProto(audioBytes) {
        // Speech S3 v2 expects StreamingRecognizeRequest.audio in extension
        // field 293101, whose nested field 1 contains OGG/WebM Opus bytes.
        const encodeVarint = (input) => {
            let value = input >>> 0;
            const output = [];
            do {
                let byte = value & 0x7f;
                value >>>= 7;
                if (value) byte |= 0x80;
                output.push(byte);
            } while (value);
            return new Uint8Array(output);
        };
        const concat = (...arrays) => {
            const result = new Uint8Array(arrays.reduce((sum, array) => sum + array.length, 0));
            let offset = 0;
            for (const array of arrays) {
                result.set(array, offset);
                offset += array.length;
            }
            return result;
        };
        const inner = concat(encodeVarint((1 << 3) | 2), encodeVarint(audioBytes.length), audioBytes);
        return concat(
            encodeVarint((293101 << 3) | 2),
            encodeVarint(inner.length),
            inner
        );
    }

    async terminate() {
        this._running = false;
        this._generation++;
        if (this._receiverAbort) this._receiverAbort.abort();

        if (!this._gsessionid && !this._sid) return;

        const url = buildUrl({
            VER: '8',
            gsessionid: this._gsessionid,
            SID: this._sid,
            RID: this._nextRid(),
            TYPE: 'terminate',
            zx: randZx()
        });
        const headers = {
            'content-type': 'text/plain;charset=UTF-8',
            'origin': GEMINI_ORIGIN,
            'referer': `${GEMINI_ORIGIN}/`
        };
        try {
            await fetch(url, { method: 'POST', headers, body: '', credentials: 'omit' });
            console.log('[Speech S3] Session terminated.');
        } catch (e) {}
    }

    async start() {
        console.log(`[Speech S3] Starting session | lang=${this.lang}`);
        this._generation++;
        this._sendQueue = Promise.resolve();
        this._pendingAudioChunks = 0;
        this._consecutiveChunkFailures = 0;
        if (!await this._step1Handshake()) return false;
        if (!await this._step2SendConfig()) return false;
        this._startReceiver();
        console.log('[Speech S3] Session ready. Call sendAudioChunk() to stream.');
        return true;
    }

    _reportError(error) {
        if (this._onError) this._onError(error);
    }
}

// Export cho Service Worker / Offscreen Document
if (typeof module !== 'undefined') module.exports = { SpeechS3Client };
if (typeof globalThis !== 'undefined') globalThis.SpeechS3Client = SpeechS3Client;
