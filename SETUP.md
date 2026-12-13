# Cài đặt bot

Hướng dẫn chạy bot Zalo trên máy mới (VPS hoặc máy cá nhân). Làm lần lượt từ trên xuống là chạy được.

---

## 1. Yêu cầu

- **Node.js 22.5 trở lên** (vì bot dùng `node:sqlite` có sẵn từ Node 22, không cần trình biên dịch C++).
  Kiểm tra: `node -v` → phải thấy `v22.x` trở lên.
- **Một tài khoản Zalo riêng cho bot** (sẽ quét QR để đăng nhập lần đầu).
- **Một Gemini API key** (lấy miễn phí ở https://aistudio.google.com/apikey — xem phần 3).

> ⚠️ Mỗi bot phải có **tài khoản Zalo riêng**. Đừng dùng tài khoản Zalo cá nhân đang xài hằng ngày, và đừng cho 2 bot chung 1 tài khoản (xem phần 7).

---

## 2. Tải mã nguồn & cài

```bash
git clone https://github.com/manityfox/zalo-bot-rd.git
cd zalo-bot-rd
```

**Linux / macOS** — chạy script cài 1 phát (tự kiểm tra Node, cài thư viện, khởi tạo cấu hình local):
```bash
./install.sh
```

**Windows** — double-click **`setup.bat`** (hoặc chạy `.\setup.ps1` trong PowerShell).

> Nếu muốn làm thủ công thay cho script: `npm install` rồi `npm run setup`.

---

## 3. Tạo & điền file cấu hình (BẮT BUỘC)

Các file cấu hình thật **không nằm trong repo** (đã bị `.gitignore` để tránh lộ bí mật) — nếu script chưa tạo thì tự tạo từ file mẫu:

```bash
cp config.toml.example config.toml
cp .env.example .env
```

Rồi mở 2 file đó lên sửa:

**`config.toml`**
- `group_id` (trong mục `[destination]`): điền ID nhóm Zalo bạn muốn bot hoạt động. Chưa biết thì để trống — lấy sau theo phần 6.
- Chỉnh rate limit / role / nhóm được phép... nếu cần (có chú thích sẵn trong file).

**`.env`**
- Điền **Gemini API key** (xem bên dưới) và các tuỳ chọn khác.
- `PORT` mặc định `3871` — là cổng trang quét QR. Chạy 1 bot thì để nguyên.
- Giữ MỌI khoá, mật khẩu, token TRONG `.env`. Không bao giờ ghi khoá thật vào `config.toml` hay bất kỳ file nào sẽ lên GitHub.

### Lấy Gemini API key

1. Vào **https://aistudio.google.com/apikey** rồi đăng nhập bằng tài khoản Google.
2. Bấm **Create API key** (Tạo khoá API).
   - Nếu được hỏi chọn project, cứ chọn project mặc định hoặc bấm tạo project mới — tên gì cũng được.
3. Nó hiện ra một chuỗi bắt đầu bằng `AIza...` — đó là key. Bấm **Copy**.
4. Mở file `.env`, dán key vào biến **`HERMES_API_SERVER_KEY`** (cả bot lẫn các script review đều đọc key Gemini ở biến này):
   ```
   HERMES_API_SERVER_KEY=<dán_key_Gemini_vào_đây>
   ```
5. Lưu file. Xong.

> 💡 Key này **miễn phí** cho mức dùng cá nhân (có hạn mức request/ngày). Đừng chia sẻ key hay đưa lên GitHub. Nếu chạy 2 bot thì mỗi bot một key riêng (xem phần 7).

> Các file sau là **dữ liệu riêng của từng máy**, đã được `.gitignore`, đừng đưa lên GitHub:
> `config.toml`, `.env`, `credentials.json`, `bot.db`, `prompt.txt`, `guardrails.md`, `people.json`, `config/bots.json`.

---

## 4. Kiểm tra trước khi chạy

```bash
npm run doctor        # kiểm tra môi trường (Node, file cấu hình, thư viện)
npm test              # chạy test, phải thấy toàn bộ pass
```

Nếu `doctor` báo thiếu gì thì sửa theo gợi ý của nó rồi chạy lại.

---

## 5. Chạy bot

**Chạy (lần đầu sẽ cần quét QR đăng nhập Zalo):**
```bash
npm start
```
Bot khởi động và mở trang đăng nhập. Mở trình duyệt vào:

```
http://127.0.0.1:3871/connect
```

Trang hiện **mã QR** → mở Zalo trên điện thoại (tài khoản dành cho bot) → *Cài đặt → Quét mã QR* → quét. Đăng nhập xong, phiên được lưu vào `credentials.json`, các lần sau không cần quét lại. Nhấn `Ctrl+C` để dừng.

> 🖥️ **Nếu cài trên VPS (không có màn hình):** máy VPS không mở `127.0.0.1` trực tiếp được. Từ máy tính cá nhân, mở một SSH tunnel rồi quét QR qua trình duyệt máy mình (lệnh này cũng được in sẵn khi chạy `npm run setup`):
> ```bash
> ssh -N -L 13871:127.0.0.1:3871 user@dia-chi-vps
> ```
> Giữ cửa sổ SSH đó, rồi mở `http://127.0.0.1:13871/connect` trên máy cá nhân.

**Chạy nền 24/7 bằng PM2 (khuyến nghị cho VPS):**
```bash
npm i -g pm2
pm2 start src/cli.js --name zalo-bot
pm2 save
pm2 logs zalo-bot        # xem log
```
Để bot tự chạy lại sau khi reboot server:
```bash
pm2 startup              # chạy rồi làm theo dòng lệnh nó in ra
pm2 save
```

---

## 6. Lấy group_id của nhóm Zalo

Nếu chưa biết `group_id`: cho bot vào nhóm, gửi 1 tin trong nhóm, rồi xem `pm2 logs zalo-bot` — log sẽ in ra `threadId` của nhóm đó. Dán ID vào `config.toml` (`[destination] group_id`), rồi khởi động lại:
```bash
pm2 restart zalo-bot --update-env
```

---

## 7. Chạy NHIỀU bot trên cùng 1 server (dùng chung VPS)

Hoàn toàn được — 2 người có thể chạy bot riêng trên cùng một máy. Nguyên tắc: **mỗi bot hoàn toàn tách biệt.**

- **Mỗi bot = 1 thư mục riêng.** Clone thành 2 bản:
  ```bash
  git clone https://github.com/manityfox/zalo-bot-rd.git zalo-bot-a
  git clone https://github.com/manityfox/zalo-bot-rd.git zalo-bot-b
  ```
  Mỗi thư mục tự chạy `./install.sh`, tự tạo `config.toml` + `.env` riêng, có `bot.db` + `credentials.json` riêng.

- ⚠️ **Mỗi bot = 1 cổng `PORT` riêng trong `.env`.** Mặc định cả hai đều `3871` sẽ đụng nhau. Sửa bot thứ hai, ví dụ trong `.env` của `zalo-bot-b`:
  ```
  PORT=3872
  ```
  (quét QR con b thì vào `http://127.0.0.1:3872/connect`).

- **Mỗi bot = 1 tên PM2 riêng:**
  ```bash
  cd zalo-bot-a && pm2 start src/cli.js --name zalo-bot-a
  cd ../zalo-bot-b && pm2 start src/cli.js --name zalo-bot-b
  pm2 save
  ```

- ⚠️ **Mỗi bot = 1 tài khoản Zalo riêng.** TUYỆT ĐỐI không cho 2 bot chung 1 tài khoản Zalo — Zalo khoá tài khoản theo hành vi, 2 tiến trình cùng đăng nhập 1 tài khoản rất dễ bị khoá.

- ⚠️ **Mỗi bot nên có Gemini API key riêng** (hoặc tách quota). Chung key mà hết credit thì cả hai cùng ngừng.

- Chung máy chỉ là chung CPU/RAM. 2 bot chat thông thường thì một VPS nhỏ (1–2 GB RAM) gánh thừa sức.

---

## 8. Tìm hiểu thêm

Đọc `AGENTS.md`, `README.md`, và thư mục `docs/` để hiểu kiến trúc và các tính năng chi tiết.
