# Key · BPM · Match

Thả file nhạc / SFX vào trình duyệt để xem:

- **Key** (bỏ phiếu 5 profile Essentia) kèm độ tin cậy, **alt key** (giọng song song, mã Camelot, ứng viên thứ 2)
- **BPM** kèm ½ / ×2, beat grid trên waveform
- **Tuning** (cent lệch so với A = 440 Hz)
- **Nốt chủ đạo** cho SFX có cao độ; SFX atonal được đánh dấu riêng
- **Pitch → REF**: số semitone + cent cần shift để khớp file gốc (★), nhập thẳng vào Resolve: Inspector → Audio → Pitch
- **Speed → REF**: % đổi tốc độ để khớp BPM (tự chọn half/double-time nếu gần hơn)
- **Loudness**: LUFS tích hợp (BS.1770), true peak, gain cần để về target LUFS
- Nghe thử bản đã shift, chồng với REF, tải WAV 24-bit đã shift
- Vòng Camelot + danh sách file đã hợp key sẵn
- Xuất CSV / JSON

Mọi xử lý chạy trong trình duyệt (Web Worker + WebAssembly), file không được tải lên đâu.

## Chạy local

```
node serve.mjs
```

rồi mở http://localhost:8765.

## Thư viện

- [Essentia.js](https://github.com/MTG/essentia.js) 0.1.3 (AGPL-3.0), `lib/essentia*.js`
- [SoundTouchJS](https://github.com/cutterbl/SoundTouchJS) 0.3.0 (LGPL-2.1), `lib/soundtouch.js`
