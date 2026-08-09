# AI Meeting Translator & Assistant

Chrome Extension Manifest V3 cung cấp live caption và dịch Việt ↔ Anh cho Google Meet, Zoom và YouTube.

## Luồng hoạt động

1. Popup lưu AI provider và các API key.
2. Side panel chỉ capture tab Meet/Zoom/YouTube đang active.
3. Offscreen document phát lại audio tab và gửi PCM tới Speech S3.
4. Service worker dịch transcript bằng provider đã chọn, ghi lịch sử có giới hạn và chỉ gửi kết quả về đúng tab của phiên.
5. Side panel hiển thị transcript, bản dịch, tóm tắt và tối đa 20 phiên gần nhất.

## Cài đặt phát triển

1. Mở `chrome://extensions` và bật **Developer mode**.
2. Chọn **Load unpacked** rồi chọn thư mục này.
3. Mở popup, chọn provider và nhập API key tương ứng.
4. Mở tab Meet, Zoom hoặc YouTube cần dịch, mở side panel và chọn **Bắt đầu Live Translation**.

## Speech S3: thiết lập và chẩn đoán

Speech S3 là endpoint nội bộ của Google, không phải API công khai. Extension lấy **cặp credential ngắn hạn** (`x-goog-api-key` và `x-browser-validation`) từ một tab `gemini.google.com` đã đăng nhập; credential chỉ được giữ trong `chrome.storage.session` và bị xóa khi đóng Chrome.

Nếu side panel báo cần credentials:

1. Reload extension tại `chrome://extensions` rồi reload tab Gemini.
2. Trên Gemini đã đăng nhập, bật microphone một lần để Gemini phát request Speech; extension sẽ bắt cả hai header.
3. Quay lại tab cuộc họp và bắt đầu lại capture.

Trạng thái `Đã upload audio; đang chờ transcript` xác nhận capture và upload đã hoạt động. Nếu 15 giây sau có lỗi `Speech S3 chưa trả transcript`, credential/endpoint nội bộ đã thay đổi hoặc bị từ chối; hãy làm mới credential theo ba bước trên. Extension không tạo transcript giả.

Gemini CDP cũng dùng endpoint nội bộ và cookie phiên. Khi chọn `Gemini Cookie Bypass`, bấm **Lưu cấu hình** để cấp quyền đọc cookie Google tùy chọn; mã hỗ trợ các cookie phiên Google hiện hành (`SAPISID`, `__Secure-1PAPISID`, `__Secure-3PAPISID`). Các API chính thức ổn định hơn và nên được ưu tiên.

## Kiểm tra

Yêu cầu Node.js 18 trở lên:

```powershell
npm.cmd test
```

Lệnh này kiểm tra cú pháp toàn bộ JavaScript, manifest JSON, phạm vi quyền và các entry point bắt buộc.

## Lưu ý bảo mật

- API key và lịch sử được lưu trong `chrome.storage.local`, giới hạn cho trusted extension contexts.
- Content script chỉ chạy trên Meet, Zoom và YouTube.
- Transcript chỉ được gửi tới tab đang capture.
- Lịch sử giới hạn 20 phiên, mỗi phiên tối đa 500 câu.
- `modules/speech_s3_bypass.py` là công cụ nghiên cứu độc lập, không thuộc runtime của Chrome Extension.
