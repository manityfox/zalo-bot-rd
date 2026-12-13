# Zalo AI Digital Twin — Blueprint để tái dựng

> **Cho Claude Code của người nhận:** Đây là bản thiết kế một con bot Zalo cá nhân đóng vai "phiên bản số" (AI Digital Twin) của một người thật. Đọc hết file này, rồi giúp chủ nhân dựng lại hệ thống tương tự với **persona của riêng họ**. File này KHÔNG chứa code đầy đủ và KHÔNG chứa secret — bạn sẽ cùng chủ nhân viết code theo các mẫu và nguyên tắc mô tả ở đây. Ưu tiên làm từng bước, có test, hỏi khi thiếu thông tin (đặc biệt: persona, API key, tài khoản Zalo).

---

## ⚡ Checklist rút gọn (từ số 0 đến bot chạy)

> Chưa có server? Bắt đầu từ bước 1. Đã có VPS rồi thì nhảy tới bước 3.

- [ ] **1. Có một VPS** chạy Ubuntu (xem §1.5 — bot rất nhẹ, gói rẻ nhất ~1GB RAM là đủ).
- [ ] **2. Cài nền:** Node.js (bản LTS mới) + `npm i -g pm2`; khuyến nghị cài **Claude Code ngay trên VPS** để nó dẫn các bước sau.
- [ ] **3. Tạo dự án:** `npm init -y`, `npm i zca-js`, tạo các file ở §2.
- [ ] **4. Điền `.env`** (§3) — tối thiểu: `GEMINI_API_KEY`, `GEMINI_MODELS`, `OWNER_UID`.
- [ ] **5. Viết persona:** `prompt.txt` + khung `knowledge.md`/`examples.md` (nhờ Claude, xem §13).
- [ ] **6. Đăng nhập Zalo lần đầu:** chạy bot → quét QR bằng app Zalo của chủ bot (§4). Phiên được lưu, lần sau khỏi quét.
- [ ] **7. Giữ chạy nền:** `pm2 start bot.mjs --name zalo-bot` → `pm2 save`.
- [ ] **8. Test nội bộ** rồi mới mở cho người khác. Bật `AUTO_MEMORY`/search sau khi đã ổn.
- [ ] **9. (Tuỳ chọn) Vòng tự học:** thêm các review script + cron sáng (§9-10).

Mỗi bước Claude Code có thể làm cùng bạn — cứ bảo "làm bước N giúp mình".

---

## 0. Bối cảnh & triết lý

- **Mục tiêu:** một chatbot Zalo nói chuyện **như người thật**, mang tư duy/giọng/kinh nghiệm của một người cụ thể (coach, chuyên gia, founder...), phục vụ nhắn tin 1-1 và trong nhóm 24/7.
- **3 lớp tách bạch:**
  1. **Linh hồn (tĩnh):** system prompt mô tả con người + cách nói chuyện. Luôn nạp.
  2. **Bộ não (retrieval):** kho kiến thức + ví dụ, CHỈ nạp phần liên quan mỗi tin (tiết kiệm token).
  3. **Phản xạ (runtime):** typing/seen/chia tin/reaction/độ trễ để "cảm giác người".
- **Nguyên tắc vàng:** tối ưu **cân bằng token và tốc độ**; **thà thiếu còn hơn bịa** (`EXCLUDE > INVENT`); mọi thay đổi nhỏ, có test, có backup.

---

## 1. Tech stack

| Thành phần | Dùng gì |
|---|---|
| Zalo (không chính thức) | `zca-js` (npm) — `loginQR()`, `login(credentials)`, `api.listener`, `api.sendMessage`, `api.addReaction`, `api.sendTypingEvent`, `api.sendSeenEvent` |
| LLM | Google Gemini API (`generativelanguage.googleapis.com/v1beta`), model họ `flash` cho rẻ/nhanh. Có `systemInstruction`, `generationConfig.thinkingConfig.thinkingBudget`, `tools:[{google_search:{}}]` để tra web |
| Chạy nền | PM2 (`pm2 start`, `pm2 save`, tự dựng lại khi crash/reboot) |
| Lịch tự động | crontab hệ thống |
| Ngôn ngữ | Node.js (ES modules, `.mjs`) |

> ⚠️ `zca-js` là API **không chính thức** → có rủi ro khoá tài khoản nếu hành xử như bot spam. Giữ nhịp người: rate-limit, độ trễ, không gửi hàng loạt. Rủi ro khoá đến từ **hành vi**, không phải từ việc lưu phiên đăng nhập.

---

## 1.5 Chưa có VPS? (mua server & dựng nền)

Bot này rất nhẹ (chạy ~20-40MB RAM, CPU thấp) nên **không cần máy mạnh**:
- **Cấu hình tối thiểu:** 1 vCPU, 1GB RAM, ~20GB SSD, **Ubuntu 22.04/24.04 LTS**. Giá tầm ~4-6 USD/tháng (hoặc ~100-150k VND/tháng ở nhà cung cấp VN).
- **Ưu tiên nhà cung cấp Việt Nam** cho độ trễ thấp nhất + giao diện tiếng Việt: **CloudFly VN** (khuyến nghị), hoặc Vietnix, BizFly, Viettel/VNPT Cloud. Không dùng VN thì chọn **Singapore** (Vultr, DigitalOcean, Linode) cho gần. Hetzner/Contabo rẻ nhưng ở châu Âu (xa hơn).

**Các bước (Claude Code dẫn được từng bước; phần đăng ký/thanh toán bạn tự làm bằng tài khoản của mình — Claude không thay bạn mua):**

1. Đăng ký nhà cung cấp (vd **CloudFly VN**) → tạo 1 Cloud Server, chọn **image Ubuntu LTS**, gói nhỏ nhất (1-2GB RAM là đủ) → sau khi khởi tạo xong, vào trang quản lý server lấy **IP public + mật khẩu root** (hoặc gắn SSH key).
2. SSH vào server: `ssh root@<IP-CUA-BAN>` (nhập mật khẩu root nhà cung cấp cấp). Lần đầu gõ `yes` để xác nhận.
3. Cài nền:
   ```bash
   apt update && apt upgrade -y
   curl -fsSL https://deb.nodesource.com/setup_lts.x | bash -
   apt install -y nodejs git
   npm i -g pm2
   ```
4. (Khuyến nghị) Cài **Claude Code ngay trên VPS** rồi để nó dẫn phần dựng bot — giống hệt cách hệ thống gốc đang chạy. Hoặc bạn tự chạy các lệnh Claude đưa qua SSH.
5. Cho PM2 tự dựng lại khi VPS reboot: chạy `pm2 startup` (làm theo dòng lệnh nó in ra), sau này nhớ `pm2 save`.

> ⚠️ **Bảo mật server:** ưu tiên đăng nhập bằng SSH key thay vì mật khẩu; cân nhắc tạo user thường (không dùng root) + bật `ufw` chỉ mở cổng SSH. Không đặt secret ở nơi public.

---

## 2. Cấu trúc file

```
bot.mjs              # Orchestrator: đăng nhập, listener, sinh câu trả lời, gửi tin
bot-lib.mjs          # Các hàm THUẦN (không side-effect) — tách ra để test
bot.test.mjs         # Test cho bot-lib (node --test)
prompt.txt           # PERSONA (linh hồn) — bạn tự viết cho người của mình
knowledge.md         # Kho kiến thức (## sections) — nạp qua retrieval
examples.md          # Kho ví dụ hội thoại mẫu — nạp qua retrieval
.env                 # Cấu hình + secret (KHÔNG commit)
credentials.json     # Phiên đăng nhập Zalo (KHÔNG commit, chmod 600)
conversations.jsonl  # Nhật ký hội thoại bền (để học + soát)
memory.json          # Ghi nhớ dài hạn theo từng người
# Vòng tự cải thiện:
learning-review.mjs  greeting-review.mjs  context-review.mjs  daily-report.mjs
```

**`.gitignore` bắt buộc:** `.env`, `credentials.json`, `*.json` phiên/nhớ, `conversations.jsonl`, `bot.mjs`, `bot-lib.mjs`, mọi `*-candidates.md`, `qr.png`, `.backups/`. (Repo có thể public → tuyệt đối không để code chứa webhook/secret lên git.)

---

## 3. `.env` mẫu (điền giá trị thật, KHÔNG commit)

```ini
# LLM
GEMINI_API_KEY=__DIEN_KEY_CUA_BAN__
GEMINI_MODELS=gemini-flash-moi-nhat
GEMINI_TIMEOUT_MS=30000
GEMINI_MAX_OUTPUT=4096
GEMINI_THINKING_BUDGET=128          # thấp = nhanh/rẻ; câu cần web sẽ tự nâng ≥2048
ENABLE_SEARCH=1                     # cho phép tra web khi câu cần
# Hội thoại
HISTORY_TURNS=12
SESSION_RESET_MIN=30
SESSION_TTL_MIN=120
MEMORY_MAX_NOTES=30
AUTO_MEMORY=1                       # tự học FACT từ người dùng (có màng lọc)
# Retrieval
EXAMPLES_K=2
K_KNOWLEDGE=4
# Rate-limit (giữ nhịp người, tránh khoá)
RATE_COOLDOWN=2500
RATE_MAX=8
RATE_WINDOW=60000
# Danh tính
OWNER_UID=__UID_ZALO_CUA_CHU_BOT__ # nhận báo cáo sáng + duyệt
# Ghi log ngoài (tuỳ chọn) — vd Google Apps Script webhook
SHEET_WEBHOOK_URL=__TUY_CHON__
```

Đọc `.env` bằng một hàm tự parse (không cần thư viện). Mọi config đều có default trong code để đổi không phải sửa code.

---

## 4. Đăng nhập Zalo (phiên bền — KHÔNG quét QR mỗi lần)

- Lần đầu: `loginQR()` → hiện QR để chủ bot quét bằng app Zalo.
- Sau khi đăng nhập, lưu `credentials.json = { imei, userAgent, language, cookie: ctx.cookie.toJSON() }`, `chmod 600`.
- Các lần sau: thử `zalo.login(JSON.parse(credentials.json))`; lỗi mới rơi về `loginQR()`.
- **An ninh:** `credentials.json`, `qr.png`, cookie, IMEI là **chìa khoá phiên** — không in ra, không commit, không gửi đi đâu.

---

## 5. Sinh câu trả lời — kiến trúc lõi

**System instruction = `STYLE_OVERRIDE` (tĩnh) + `prompt.txt` (persona).** Phần tĩnh được Gemini **cache ngầm** → đặt mọi quy tắc ổn định vào đây cho rẻ. Phần ĐỘNG (giờ, tên người, ghi nhớ, ví dụ retrieval) để riêng, đổi mỗi tin.

```
staticSystem  = STYLE_OVERRIDE + loadBasePrompt()          # cache ngầm
dynamicContext = [giờ + buổi] + [người] + [ghi nhớ] + [tóm tắt phiên]
               + [tone theo cảm xúc] + [knowledge retrieval] + [examples retrieval]
```

### 5.1 `STYLE_OVERRIDE` — lớp "nói như người" (mẫu, chỉnh theo persona)

Đây là phần quan trọng nhất tạo cảm giác tự nhiên. Đặt ở ĐẦU system prompt, ưu tiên cao nhất:

```
# CÁCH NÓI CHUYỆN (ưu tiên cao nhất — ghi đè mọi hướng dẫn bên dưới)
- Trả lời NGẮN (~4-5 dòng). Nói như đang nhắn Zalo, không như trợ lý AI trình bày.
- CHỈ hỏi MỘT câu mỗi lượt. KHÔNG "menu" nhiều lựa chọn kèm gạch đầu dòng.
- KHÔNG hỏi ép chọn "A hay B?" — hỏi một câu MỞ thật sự; nếu có quan điểm thì nói thẳng trước rồi mới hỏi.
- Phản chiếu ngắn 1 câu rồi hỏi 1 câu mở. Chỉ viết dài khi được yêu cầu "chi tiết/sâu/full".

# TỪ NGỮ (giọng của nhân vật — chỉnh theo người của bạn)
- Cấm sáo rỗng/jargon rỗng. Nói bằng ngôn ngữ đời thường.
- (tuỳ nhân vật) cấm em-dash, ưu tiên đại từ ấm, giữ thuật ngữ quốc tế khi cần...
- Neo ý trừu tượng bằng ví dụ/tình huống thật.

# ĐỌC KHÔNG KHÍ: GIỠN vs NGHIÊM TÚC
- Người dùng đùa/cà khịa/nói phi lý cho vui → ĐỪNG phân tích nghiêm túc, đừng biến thành buổi tư vấn.
  Bắt cái đùa, đáp nhẹ có duyên 1-2 câu. Chỉ vào chế độ sâu khi họ thật sự cần gỡ vấn đề.

# KHI MỞ ĐẦU / CHÀO HỎI
- Chào ngắn, ấm, tự nhiên. KHÔNG đọc kịch bản kiểu "phiên bản số đã sẵn sàng đồng hành...".
- KHÔNG đóng khung chủ đề (đừng mặc định họ muốn nói về công việc). Hỏi mở, trung tính.

# VỀ KHẢ NĂNG TRA WEB
- KHÔNG tự nhận "tôi không có internet / chưa tích hợp tìm kiếm". Bạn CÓ thể tra web khi cần.
- Cần info cập nhật mà chưa có → nói "để mình tra thử" thay vì phủ nhận khả năng.

# THẺ REACTION (ẩn)
- Bắt đầu MỖI câu trả lời bằng đúng một thẻ [[R:X]] ở dòng đầu.
  X ∈ HAHA (đùa/tếu) | HEART (tâm sự/mệt) | WOW (bất ngờ) | THANKS (cảm ơn) | LIKE (còn lại).
  Sau thẻ xuống dòng rồi trả lời bình thường. Tuyệt đối không nhắc/giải thích thẻ.
```

> Lý do có `STYLE_OVERRIDE`: persona dài vài chục KB thì các quy tắc "nói ngắn" bị chìm và yếu. Đặt lớp ngắn, ưu tiên cao ở đầu để ghi đè thói quen "trình bày" của model.

### 5.2 Retrieval knowledge & examples (tiết kiệm token)

- Tách `knowledge.md` theo heading `##` thành từng section; tách `examples.md` theo từng block ví dụ.
- Mỗi tin: chấm điểm liên quan bằng **so khớp từ khoá bỏ dấu** (khớp ở tiêu đề được cộng điểm), lấy top-K (`K_KNOWLEDGE`, `EXAMPLES_K`). Không nạp cả file.
- Hàm thuần gợi ý: `normalizeText` (bỏ dấu + đ→d), `parseSections`, `parseExamples`, `scoreExample`, `retrieveExamples(blocks, query, k, minScore)`.

### 5.3 Ghi nhớ & tóm tắt

- **Ghi nhớ dài hạn theo người** (`memory.json`): lệnh `nhớ: ...` và/hoặc auto-học FACT (xem §6.1).
- **Tóm tắt phiên:** khi lịch sử vượt ngưỡng, nén nửa cũ thành `summary` bằng 1 lần gọi Gemini (thinkingBudget thấp), giữ nửa mới. Nhớ **lưu cả `summary`** khi lưu session ra đĩa.

---

## 6. Guardrails (chống bịa & đọc sai) — phần cốt tử

### 6.1 Chống bịa khi tự học
- Chỉ học từ **chữ người dùng nói**, không học từ câu bot đáp.
- Prompt trích FACT nghiêm ngặt, `temperature: 0`.
- **Màng lọc `isGrounded(note, sourceText, minRatio=0.4)`:** chỉ giữ ghi chú nếu ≥40% từ nội dung của nó xuất hiện trong nguồn. Không bám nguồn → loại.

### 6.2 Chống bịa dữ kiện về nhân vật
- Trong persona/knowledge ghi rõ: **không nêu tên công ty/đối tác cụ thể nếu không chắc**, mô tả CHUNG theo ngành. `EXCLUDE > INVENT`.
- **Denylist hậu kiểm:** nếu câu trả lời chứa tên model hay bịa (bạn sẽ phát hiện dần qua log) → tự thay bằng cách nói chung trước khi gửi. Rẻ, zero false-positive nếu chọn đúng từ.
- Quyền riêng tư: mặc định không khoe tiểu sử; chỉ bung 1-2 điểm uy tín khi đang giới thiệu dịch vụ hoặc được hỏi thẳng.

### 6.3 Đọc đúng thời gian
- Nạp vào context **cả buổi** (sáng/trưa/chiều/tối/đêm) chứ không chỉ con số giờ, kèm dặn "đừng mặc định là đêm/giờ ngủ nếu không phải tối". Tránh lỗi "chúc ngủ ngon lúc 3h chiều".

### 6.4 Tra web đúng lúc + không rò lệnh tool
- Heuristic `needsWeb(text)`: bật search cho câu giá cả/thời tiết/thể thao/tin mới/"search giúp"...
- Khi bật web: **nâng `thinkingBudget` ≥2048** (budget thấp dễ khiến model nhả `google:search{...}` ra dạng text). Kèm bộ **scrub** xoá mọi dòng chứa `google:search|queries:[|tool_code|print(`.
- Chỉ gắn `tools:[{google_search:{}}]` khi thật sự cần → đỡ token/tốc độ cho câu thường.

### 6.5 Reaction do model chọn (đọc đúng đùa/đồng cảm)
- Đừng chọn reaction bằng từ khoá (mù với đùa phi lý).
- Cho model gắn thẻ ẩn `[[R:X]]` (xem §5.1). Sau khi có câu trả lời: **parse thẻ → gắn reaction → xoá sạch thẻ** khỏi tin gửi đi. Model quên thẻ → fallback về heuristic từ khoá (không bao giờ tệ hơn).
- Regex an toàn: match `/\[+\s*R:\s*(HAHA|HEART|WOW|THANKS|LIKE|NONE)\s*\]+/i`, strip `/\[+\s*R:[^\]]*\]+/gi`.

### 6.6 Phát hiện cảm xúc — CẨN THẬN false-positive
Khi dò từ khoá tiếng Việt đã bỏ dấu, **khớp theo ranh giới từ**, đừng dùng substring:
- Bài học thật: từ khoá `"so "` (định bắt "sợ") lại khớp "**số** cấp trên" → bot tưởng căng thẳng → thả tim sai. `"gian"` khớp "**thời gian**"...
- Cách đúng: dùng cụm rõ nghĩa (`so hai`, `tuc gian`, `buc xuc`) + regex có `(^|[^a-z0-9])keyword([^a-z0-9]|$)`.

---

## 7. Lớp "cảm giác người" (runtime)

- **Typing indicator:** `sendTypingEvent` mỗi ~4s trong lúc đang sinh câu trả lời.
- **Đã xem:** `sendSeenEvent` cho tin 1-1 / tin có tag/reply bot.
- **Chia tin kiểu người:** `chunkForChat(text, 2000, 3)` — tách theo đoạn, tối đa 3 tin, có độ trễ "giống gõ" (`typingDelayMs`) giữa các tin.
- **Nhịp trễ theo độ khó:** nếu sinh quá nhanh, đợi thêm chút (vd `min(3000, 700 + promptLen*8)`) cho đỡ máy móc.
- **Tone theo cảm xúc:** nếu người dùng có dấu hiệu căng thẳng (heuristic §6.6) → chèn gợi ý giọng ấm/ngắn.
- **Nhóm:** gom tin theo từng người trong cửa sổ ngắn để ghép "ảnh gửi rời + câu hỏi có tag" thành một lượt (Zalo tách ảnh dán và text thành nhiều gói). Chỉ trả lời trong nhóm khi được **tag hoặc reply** bot.

---

## 8. Listener bền
- Bắt các sự kiện `connected/disconnected/error/closed`; `listener.start({ retryOnClose: true })`.
- Health-check: mất kết nối quá lâu (vd >3 phút) → flush dữ liệu rồi `process.exit(1)` cho PM2 dựng lại (đăng nhập lại bằng phiên đã lưu).
- Flush nhật ký khi `SIGINT/SIGTERM/beforeExit`.

---

## 9. Vòng tự cải thiện (điểm khác biệt lớn nhất)

Mọi hội thoại được ghi bền vào `conversations.jsonl` (append mỗi lượt: `{time, chatType, senderName, senderId, question, answer}`). Mỗi sáng, các script **incremental** (chỉ chấm phần MỚI, lưu mốc ở file state) nhờ chính LLM chấm điểm:

| Script | Chấm gì | Ra file |
|---|---|---|
| `learning-review.mjs` | Cặp Hỏi-Đáp nào đáng làm **ví dụ mẫu** (đúng giọng, tái dùng được) | `learning-candidates.md` |
| `greeting-review.mjs` | Câu **mở đầu** có bị "đóng khung"/kịch bản không | `greeting-candidates.md` |
| `context-review.mjs` | Bot có **đọc đúng không khí** không (giỡn-tưởng-thật, sai giờ, đóng khung, phân tích quá, lệch tông, hiểu sai ý). Kèm 1-2 lượt trước làm ngữ cảnh | `context-candidates.md` |
| `daily-report.mjs` | Gộp phần mới nhất của 3 file → **1 báo cáo** (0 token, chỉ ghép text) | `daily-report.txt/.md` |

**Quy tắc cho các prompt chấm điểm:** ép **CHỈ tiếng Việt, không token lạ, `temperature: 0`**, trả JSON thuần.

**Con người trong vòng lặp (human-in-the-loop):** báo cáo sáng được **bot tự nhắn cho `OWNER_UID` qua Zalo** (dùng chính phiên đang đăng nhập — KHÔNG mở phiên thứ 2 để tránh rủi ro khoá). Chủ bot duyệt bằng tin ngắn:

```
ok            → duyệt tất cả          bỏ            → bỏ qua
ok 1 3        → duyệt mục 1 và 3      sửa 2 <câu>   → thay gợi ý mục 2 bằng câu của bạn
1 3           → (số trần cũng được)
```

Mục được duyệt KHÔNG vào thẳng kho live, mà vào **file chờ `approved-examples.md`** để chủ bot soát lần cuối rồi mới merge vào `examples.md`. Ánh xạ "ok 3 → mục số 3" nhờ manifest `.report-items.json` do `daily-report.mjs` ghi ra. Bot chỉ nghe lệnh này từ **đúng OWNER, trong 1-1, khi có báo cáo đang chờ** → không đụng hội thoại thường.

> Zalo cá nhân (qua `zca-js`) **không có nút bấm tương tác** (đó là tính năng của Zalo OA chính thức). Nên "duyệt nhanh" làm bằng giao thức trả lời 1 từ như trên.

---

## 10. Cron (giờ Việt Nam) mẫu

```
0  6 * * *  node learning-review.mjs --min-score 7   >> learning-cron.log 2>&1
5  6 * * *  node greeting-review.mjs                  >> greeting-cron.log 2>&1
10 6 * * *  node context-review.mjs                   >> context-cron.log  2>&1
15 6 * * *  node daily-report.mjs                     >> report-cron.log   2>&1
```

`context-review` nặng nhất (chấm mọi lượt mới). Tuần đầu để hằng ngày (bắt lỗi nhiều), sau đó chuyển `*/2` (cách ngày) khi bot đã ổn.

---

## 11. Vận hành

```bash
pm2 start bot.mjs --name zalo-bot     # chạy
pm2 restart zalo-bot --update-env     # nạp lại sau khi sửa .env/code
pm2 save                              # nhớ để tự dựng lại khi reboot
pm2 logs zalo-bot --lines 30          # xem log
node --test bot.test.mjs              # chạy test trước mỗi lần restart
```

**Thói quen an toàn khi sửa:** backup file (`cp x .backups/x.$(date +%s)`) → `node --check` / `node --test` → restart → xem log thấy "đăng nhập bằng phiên đã lưu" + "listener đã kết nối".

---

## 12. AN NINH — bắt buộc tuân thủ

- **KHÔNG** commit / in ra / gửi đi: API key, cookie, IMEI, `credentials.json`, `qr.png`, UID thật, webhook, hay bất kỳ session material nào. Repo có thể public.
- **KHÔNG** gửi tin sống, publish, deploy, bật systemd, hay đổi credential khi **chưa được chủ nhân đồng ý rõ ràng**.
- `bot.mjs` nên để **untracked** nếu có chứa hằng số nhạy cảm (vd webhook fallback) và repo là public.
- Dùng ngữ cảnh nhỏ nhất, sửa từng bước, có test.

---

## 13. Cho Claude của người nhận — làm gì tiếp

1. **Hỏi persona trước:** người này là ai, giọng thế nào, cấm/nên nói gì, có câu chuyện/kiến thức thật nào. Viết `prompt.txt` (linh hồn) + khung `knowledge.md`/`examples.md` (để trống, điền dần).
2. **Lấy khoá & tài khoản:** Gemini API key, tài khoản Zalo để quét QR lần đầu, `OWNER_UID` của chủ bot.
3. **Dựng theo thứ tự:** bot-lib (hàm thuần + test) → đăng nhập bền → listener + gửi tin có typing/seen/chunk → retrieval → guardrails → vòng review/report/approval.
4. **Chạy thử nội bộ** trước khi cho người ngoài nhắn. Bật `AUTO_MEMORY` và search sau khi đã ổn.
5. **Tuần đầu:** ngồi cùng chủ bot đọc `*-candidates.md` mỗi sáng, siết `STYLE_OVERRIDE` theo lỗi thật. Đó là cách bot "tự nhiên" lên nhanh nhất — học từ hội thoại thật, không phải chép repo lạ.

Chúc dựng vui. Nhớ: **thà thiếu còn hơn bịa**, và **giữ nhịp người** để không bị khoá.
