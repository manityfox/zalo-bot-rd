# Cài đặt bot

Hướng dẫn nhanh để chạy bot trên máy mới.

## 1. Yêu cầu
- Node.js 22 trở lên (có `node:sqlite`).
- Một tài khoản Zalo để bot đăng nhập (quét QR lần đầu).

## 2. Cài
```bash
npm install
```

## 3. Cấu hình (BẮT BUỘC)
Các file cấu hình thật KHÔNG nằm trong repo — bạn tự tạo từ file mẫu:

```bash
cp config.toml.example config.toml
cp .env.example .env
```

Rồi mở:
- `config.toml` — điền `group_id` nhóm Zalo của bạn (trong mục `[destination]`), chỉnh rate limit / role nếu cần.
- `.env` — điền các khoá API (Gemini...) và tuỳ chọn khác. Giữ mọi khoá/mật khẩu TRONG `.env`, không commit.

> Các file `config.toml`, `.env`, `credentials.json`, `bot.db`, `prompt.txt`, `guardrails.md` đã được `.gitignore` — là dữ liệu riêng của từng máy, đừng đưa lên GitHub.

## 4. Chạy thử
```bash
npm run doctor      # kiểm tra môi trường
npm test            # chạy test
node bot.mjs        # chạy bot (lần đầu sẽ hiện QR để đăng nhập Zalo)
```

## 5. Chạy nền (tuỳ chọn)
Dùng PM2:
```bash
npm i -g pm2
pm2 start bot.mjs --name zalo-bot
pm2 save
```

Xem thêm `AGENTS.md`, `README.md`, `docs/` để hiểu chi tiết.
