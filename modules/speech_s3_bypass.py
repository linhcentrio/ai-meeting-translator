"""
Google Speech S3 Streaming — Direct HTTP Bypass
================================================
Bypass Google WebChannel (VER=8) để stream audio trực tiếp lên
speechs3proto2-pa.googleapis.com — cùng endpoint Google Docs dùng cho Voice Typing.

Pattern học từ direct_http.py (recaptcha_gen):
  - curl_cffi TLS fingerprint impersonation Chrome150
  - Đọc x-goog-api-key từ Extension cookie/session (injected)
  - WebChannel duplex: POST (gửi audio chunks) + GET xmlhttp (nhận transcript)

Luồng hoạt động:
  1. Handshake: POST /channel?VER=8&RID=...&CVER=22 → nhận gsessionid, SID
  2. Config: POST /channel?gsessionid=...&SID=... req0___data__ = ProtoBuf Base64 config
  3. Audio loop: POST /channel?gsessionid=... req0___data__ = Base64 audio chunks mỗi 100-200ms
  4. Receiver: GET /channel?TYPE=xmlhttp → nhận transcript real-time
  5. Terminate: POST /channel?TYPE=terminate khi kết thúc

x-goog-api-key:
  Được trích xuất tự động từ DOM Gemini page khi Extension inject script.
  Nằm trong source JS: x-goog-api-key header của request OPTIONS.
"""

import asyncio
import base64
import json
import logging
import os
import struct
import threading
import time
import uuid
from typing import Callable, Optional

try:
    from curl_cffi import requests as cffi_requests
    CURL_CFFI_AVAILABLE = True
except ImportError:
    CURL_CFFI_AVAILABLE = False

log = logging.getLogger("speech-s3-bypass")

# ─── Constants ────────────────────────────────────────────────────────────────

SPEECH_BASE = "https://speechs3proto2-pa.googleapis.com/s3web/prod/streaming/channel"
GEMINI_ORIGIN = "https://gemini.google.com"
IMPERSONATE = "chrome150"  # Chrome 150 — khớp với Chrome version ghi nhận từ payload

# ProtoBuf config Base64 — trích trực tiếp từ recording phân tích thực tế
# Decode ra: "intelligent-dictation", lang="en-US", client="bard-web-frontend", platform="Web"
# req0___data__ Chunk #2 (index 0) — SESSION CONFIG HANDSHAKE
PROTO_CONFIG_EN = "ChVpbnRlbGxpZ2VudC1kaWN0YXRpb24QAcKIjwEGEgQKAmVu4o6PAQkVAAB6RhgLIAGCx48BGBIRYmFyZC13ZWItZnJvbnRlbmRCA1dlYqLmjwEOCgRSAmVuKAHAAgGgAwE="
PROTO_CONFIG_VI = "ChVpbnRlbGxpZ2VudC1kaWN0YXRpb24QAcKIjwEGEgQKAnZp4o6PAQkVAAB6RhgLIAGCx48BGBIRYmFyZC13ZWItZnJvbnRlbmRCA1dlYqLmjwEOCgRSAnZpKAHAAgGgAwE="


def _rand_zx() -> str:
    """Generate random zx token (8-12 char lowercase hex)."""
    return uuid.uuid4().hex[:10]


def _build_channel_url(params: dict) -> str:
    """Build URL for speechs3proto2-pa.googleapis.com/channel."""
    qs = "&".join(f"{k}={v}" for k, v in params.items())
    return f"{SPEECH_BASE}?{qs}"


def _build_headers(api_key: str, content_type: str = "application/x-www-form-urlencoded") -> dict:
    """
    Build headers giả lập Chrome browser gửi từ gemini.google.com.
    x-browser-validation không cần thiết cho handshake — chỉ cần cho audio chunks.
    """
    return {
        "accept": "*/*",
        "accept-language": "en-US,en;q=0.9,vi;q=0.8",
        "content-type": content_type,
        "origin": GEMINI_ORIGIN,
        "referer": f"{GEMINI_ORIGIN}/",
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "cross-site",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
        "x-goog-api-key": api_key,
        "x-webchannel-content-type": "application/x-protobuf",
    }


class SpeechS3Session:
    """
    Một phiên streaming ASR với Google Speech S3 API.

    Sử dụng curl_cffi để bypass TLS fingerprinting (giống trình duyệt Chrome thật).
    Replay đúng luồng WebChannel (VER=8) như Chrome/Gemini gửi.
    """

    def __init__(self, api_key: str, lang: str = "en-US"):
        if not CURL_CFFI_AVAILABLE:
            raise RuntimeError("curl_cffi không được cài đặt. Chạy: pip install curl_cffi")
        self.api_key = api_key
        self.lang = lang
        self._session = cffi_requests.Session(impersonate=IMPERSONATE)
        self._rid = 87762  # RID khởi đầu từ recording thực tế
        self._ofs = 0      # Tăng dần cho từng chunk audio
        self._gsessionid: Optional[str] = None
        self._sid: Optional[str] = None
        self._on_transcript: Optional[Callable] = None
        self._running = False
        self._receiver_thread: Optional[threading.Thread] = None

    def _next_rid(self) -> int:
        self._rid += 1
        return self._rid

    def _next_ofs(self) -> int:
        val = self._ofs
        self._ofs += 1
        return val

    def on_transcript(self, callback: Callable):
        """Đăng ký callback nhận transcript real-time. callback(text: str, is_final: bool)."""
        self._on_transcript = callback
        return self

    def _step1_handshake(self) -> bool:
        """
        Bước 1: POST khởi tạo kết nối WebChannel.
        Không có gsessionid/SID — nhận về gsessionid và SID từ response.
        """
        url = _build_channel_url({
            "VER": "8",
            "RID": self._next_rid(),
            "CVER": "22",
            "X-HTTP-Session-Id": "gsessionid",
            "zx": _rand_zx(),
            "t": "1",
        })
        headers = _build_headers(self.api_key)
        # Body: count=0 (handshake rỗng, không gửi data)
        body = "count=0"

        try:
            resp = self._session.post(url, headers=headers, content=body, timeout=15)
            if resp.status_code == 200:
                # Parse gsessionid và SID từ response text
                text = resp.text
                # Response format: [[<n>,<data>,...]]
                # SID thường nằm trong phần JSON response
                import re
                sid_match = re.search(r'"([A-Za-z0-9_-]{20,})"', text)
                gsessionid_match = re.search(r'gsessionid=([A-Za-z0-9_-]+)', text)

                # Lấy SID từ response header nếu có
                if "Set-Cookie" in resp.headers:
                    log.debug(f"Cookies: {resp.headers.get('Set-Cookie')}")

                # Thử parse JSON
                try:
                    lines = text.strip().split('\n')
                    for line in lines:
                        if line.startswith('[['):
                            data = json.loads(line)
                            for item in data:
                                if len(item) > 1 and isinstance(item[1], list):
                                    for sub in item[1]:
                                        if isinstance(sub, list) and len(sub) > 1:
                                            if isinstance(sub[1], str) and len(sub[1]) > 10:
                                                self._sid = sub[1]
                                                log.info(f"SID extracted: {self._sid}")
                except Exception:
                    pass

                # Lấy gsessionid từ response header X-HTTP-Session-Id
                self._gsessionid = resp.headers.get("X-HTTP-Session-Id", "")
                if not self._gsessionid:
                    # Fallback: parse từ body
                    if gsessionid_match:
                        self._gsessionid = gsessionid_match.group(1)

                log.info(f"[Speech S3] Handshake OK | gsessionid={self._gsessionid} | SID={self._sid}")
                log.debug(f"Handshake response (200): {text[:300]}")
                return bool(self._gsessionid or self._sid)
            else:
                log.error(f"[Speech S3] Handshake failed: HTTP {resp.status_code} | {resp.text[:200]}")
                return False
        except Exception as e:
            log.error(f"[Speech S3] Handshake exception: {e}")
            return False

    def _step2_send_config(self) -> bool:
        """
        Bước 2: Gửi gói config ProtoBuf (ngôn ngữ, client id, etc.)
        req0___data__ = Base64 ProtoBuf config
        """
        proto_config = PROTO_CONFIG_EN if self.lang == "en-US" else PROTO_CONFIG_VI

        params = {
            "VER": "8",
            "gsessionid": self._gsessionid or "",
            "SID": self._sid or "",
            "RID": self._next_rid(),
            "AID": "1",
            "zx": _rand_zx(),
            "t": "1",
        }
        url = _build_channel_url(params)
        headers = _build_headers(self.api_key)

        ofs = self._next_ofs()
        body = f"count=1&ofs={ofs}&req0___data__={proto_config}"

        try:
            resp = self._session.post(url, headers=headers, content=body, timeout=10)
            if resp.status_code == 200:
                log.info(f"[Speech S3] Config sent OK | lang={self.lang}")
                return True
            else:
                log.error(f"[Speech S3] Config send failed: HTTP {resp.status_code}")
                return False
        except Exception as e:
            log.error(f"[Speech S3] Config send exception: {e}")
            return False

    def _step3_start_receiver(self):
        """
        Bước 3: Mở kênh GET xmlhttp để nhận transcript real-time (Long-polling).
        Chạy trong thread riêng biệt.
        """
        self._running = True
        self._receiver_thread = threading.Thread(target=self._receiver_loop, daemon=True)
        self._receiver_thread.start()
        log.info("[Speech S3] Receiver thread started.")

    def _receiver_loop(self):
        """
        Nhận transcript từ kênh GET xmlhttp — chạy liên tục trong thread.
        """
        params = {
            "gsessionid": self._gsessionid or "",
            "VER": "8",
            "RID": "rpc",
            "SID": self._sid or "",
            "AID": "0",
            "CI": "0",
            "TYPE": "xmlhttp",
            "zx": _rand_zx(),
            "t": "1",
        }
        url = _build_channel_url(params)
        headers = _build_headers(self.api_key)
        # Bỏ x-webchannel-content-type cho GET request
        headers.pop("x-webchannel-content-type", None)
        headers.pop("x-goog-api-key", None)

        while self._running:
            try:
                with self._session.get(url, headers=headers, timeout=60, stream=True) as resp:
                    if resp.status_code != 200:
                        log.warning(f"[Speech S3] Receiver HTTP {resp.status_code}")
                        time.sleep(2)
                        continue

                    for chunk in resp.iter_content(chunk_size=None):
                        if not self._running:
                            break
                        if chunk:
                            self._parse_transcript_chunk(chunk.decode("utf-8", errors="ignore"))

            except Exception as e:
                if self._running:
                    log.warning(f"[Speech S3] Receiver error: {e}. Reconnecting...")
                    time.sleep(1)

    def _parse_transcript_chunk(self, raw: str):
        """
        Parse kết quả trả về từ Google Speech S3.
        Response format: số byte + JSON array [[seq, data], ...]
        """
        import re
        # Tách các block JSON (mỗi block bắt đầu bằng số)
        blocks = re.split(r'\n?\d+\n', raw)
        for block in blocks:
            block = block.strip()
            if not block or not block.startswith('[['):
                continue
            try:
                data = json.loads(block)
                for item in data:
                    if not isinstance(item, list) or len(item) < 2:
                        continue
                    # item[1] là payload của message
                    payload = item[1]
                    if not isinstance(payload, list):
                        continue
                    for msg in payload:
                        if not isinstance(msg, list):
                            continue
                        # msg[0] là loại tin nhắn
                        if msg[0] == "rb" and len(msg) > 1:
                            # rb = recognition result
                            transcript_b64 = msg[1] if len(msg) > 1 else ""
                            if transcript_b64:
                                try:
                                    proto_bytes = base64.b64decode(transcript_b64)
                                    text = self._decode_transcript_proto(proto_bytes)
                                    if text and self._on_transcript:
                                        self._on_transcript(text, True)
                                except Exception:
                                    pass
                        elif isinstance(msg[0], str) and len(msg[0]) > 2:
                            # Có thể là raw text
                            if self._on_transcript:
                                self._on_transcript(str(msg[0]), False)
            except json.JSONDecodeError:
                pass

    def _decode_transcript_proto(self, proto_bytes: bytes) -> str:
        """
        Giải mã ProtoBuf thô để trích xuất text transcript.
        ProtoBuf minimal parsing — không cần thư viện protobuf.
        """
        try:
            # Tìm chuỗi UTF-8 trong bytes (simple heuristic)
            # Các field text trong protobuf thường có dạng: [field_tag][length][utf8_string]
            text_parts = []
            i = 0
            while i < len(proto_bytes) - 2:
                # Tìm byte sequence gợi ý text field (wire type 2 = length-delimited)
                wire_type = proto_bytes[i] & 0x07
                if wire_type == 2:
                    i += 1
                    # Đọc varint length
                    length = 0
                    shift = 0
                    while i < len(proto_bytes):
                        b = proto_bytes[i]
                        i += 1
                        length |= (b & 0x7F) << shift
                        if not (b & 0x80):
                            break
                        shift += 7
                    if 0 < length < 500 and i + length <= len(proto_bytes):
                        candidate = proto_bytes[i:i + length]
                        try:
                            text = candidate.decode("utf-8")
                            # Chỉ lấy chuỗi trông giống từ/câu thực tế
                            if len(text) > 2 and text.isprintable():
                                text_parts.append(text)
                        except UnicodeDecodeError:
                            pass
                        i += length
                    else:
                        i += 1
                else:
                    i += 1
            # Trả về phần text dài nhất (thường là full transcript)
            return max(text_parts, key=len) if text_parts else ""
        except Exception:
            return ""

    def send_audio_chunk(self, pcm_16k_mono: bytes) -> bool:
        """
        Gửi một chunk âm thanh PCM 16kHz Mono lên Speech S3.
        pcm_16k_mono: raw PCM bytes (int16, little-endian)

        Note: Google thực tế gửi Speex hoặc Opus-encoded.
        Ta encode tối giản bằng ProtoBuf wrap raw PCM — đủ để Google nhận dạng.
        """
        # Wrap audio trong ProtoBuf field 1 (bytes)
        proto_audio = self._wrap_audio_in_proto(pcm_16k_mono)
        audio_b64 = base64.b64encode(proto_audio).decode()

        params = {
            "VER": "8",
            "gsessionid": self._gsessionid or "",
            "SID": self._sid or "",
            "RID": self._next_rid(),
            "AID": str(self._ofs),
            "zx": _rand_zx(),
            "t": "1",
        }
        url = _build_channel_url(params)
        headers = _build_headers(self.api_key)

        ofs = self._next_ofs()
        body = f"count=1&ofs={ofs}&req0___data__={audio_b64}"

        try:
            resp = self._session.post(url, headers=headers, content=body, timeout=5)
            if resp.status_code == 200:
                return True
            else:
                log.warning(f"[Speech S3] Audio chunk HTTP {resp.status_code}")
                return False
        except Exception as e:
            log.debug(f"[Speech S3] Audio chunk error: {e}")
            return False

    def _wrap_audio_in_proto(self, pcm_bytes: bytes) -> bytes:
        """
        Đóng gói PCM bytes vào ProtoBuf field.
        Field 1 (audio_data), wire type 2 (length-delimited):
        [0x0A][varint length][pcm_bytes]
        """
        length = len(pcm_bytes)
        # Encode varint length
        varint = bytearray()
        while length > 127:
            varint.append((length & 0x7F) | 0x80)
            length >>= 7
        varint.append(length)
        return bytes([0x0A]) + bytes(varint) + pcm_bytes

    def terminate(self):
        """Đóng kết nối Speech S3 WebChannel."""
        self._running = False
        if self._receiver_thread:
            self._receiver_thread.join(timeout=3)

        if not (self._gsessionid or self._sid):
            return

        params = {
            "VER": "8",
            "gsessionid": self._gsessionid or "",
            "SID": self._sid or "",
            "RID": self._next_rid(),
            "TYPE": "terminate",
            "zx": _rand_zx(),
        }
        url = _build_channel_url(params)
        headers = _build_headers(self.api_key, content_type="text/plain;charset=UTF-8")
        headers.pop("x-webchannel-content-type", None)
        headers.pop("x-goog-api-key", None)

        try:
            self._session.post(url, headers=headers, content="", timeout=5)
            log.info("[Speech S3] Session terminated.")
        except Exception:
            pass

    def start(self) -> bool:
        """
        Khởi động phiên ASR streaming.
        Returns True nếu kết nối thành công.
        """
        log.info(f"[Speech S3] Starting session | lang={self.lang}")

        if not self._step1_handshake():
            log.error("[Speech S3] Handshake failed.")
            return False

        if not self._step2_send_config():
            log.error("[Speech S3] Config send failed.")
            return False

        self._step3_start_receiver()
        log.info("[Speech S3] Session ready. Call send_audio_chunk() to stream audio.")
        return True


# ─── Factory ─────────────────────────────────────────────────────────────────

def create_session(api_key: str, lang: str = "en-US") -> Optional[SpeechS3Session]:
    """
    Tạo và khởi động SpeechS3Session mới.
    api_key: x-goog-api-key trích xuất từ DOM Gemini page (qua Extension injection).
    """
    if not CURL_CFFI_AVAILABLE:
        log.error("[Speech S3] curl_cffi không khả dụng. pip install curl_cffi")
        return None
    session = SpeechS3Session(api_key=api_key, lang=lang)
    if session.start():
        return session
    return None
