# Máy chủ phòng chat Muse — mẫu triển khai một chạm

Phòng chat chạy trên Cloudflare của chính bạn.

## Cách 1 — Trong app (không cần kho mã)
Mở App Trung Tâm Muse → Tạo môi trường mới → làm theo 4 bước trong app.
App tự sinh khóa chủ phòng và nhúng vào khối mã bạn sao chép.

## Cách 2 — Deploy to Cloudflare (khi kho này được công khai)
Bấm nút Deploy to Cloudflare của kho, đăng nhập Cloudflare của bạn,
Cloudflare tự tạo Worker kèm Durable Object binding `ROOM` (class
`RoomDO`) theo `wrangler.toml`. Sau đó đặt secret `OWNER_KEY`
(tối thiểu 16 ký tự) trong Worker → Settings → Variables and Secrets,
rồi nhập địa chỉ Worker + khóa đó vào app ở mục "Đã có máy chủ".
