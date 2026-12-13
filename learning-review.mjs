// Learning loop CÓ KIỂM DUYỆT + AI chấm điểm & tự format — INCREMENTAL (chỉ chấm hội thoại MỚI).
// Gom Q&A mới từ conversations.jsonl → AI đánh giá (0-10) + phân loại + format block examples.md
// → APPEND vào learning-candidates.md để BẠN duyệt tay. Không tự thêm vào knowledge (giữ toàn vẹn).
//
// Chạy tay:  node learning-review.mjs [--min-score 7] [--limit 40] [--all]
//   --all : chấm lại TỪ ĐẦU (bỏ trạng thái incremental)
import fs from "node:fs";
import { looksLikeNonCoaching } from "./bot-lib.mjs";

const LOG = "conversations.jsonl";
const OUT = "learning-candidates.md";
const STATE = ".learning-state.json";
const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const LIMIT = Number(getArg("--limit", 40));
const MIN_ANS = Number(getArg("--min-answer", 180));
const MIN_SCORE = Number(getArg("--min-score", 6));
const RESET = args.includes("--all") || args.includes("--reset");

const env = (() => { try { return fs.readFileSync(".env", "utf-8"); } catch { return ""; } })();
const KEY = (env.match(/HERMES_API_SERVER_KEY=([^\r\n]+)/) || [])[1]?.replace(/["']/g, "").trim();
const MODEL = (env.match(/^GEMINI_MODELS=([^\r\n,]+)/m) || [])[1]?.trim() || "gemini-3.6-flash";
const PERSONA = (env.match(/^PERSONA=([^\r\n]+)/m) || [])[1]?.replace(/["']/g, "").trim() || "nhân vật (phiên bản số của chủ nhân)";
if (!KEY) { console.error("Không đọc được API key từ .env"); process.exit(1); }

const SKIP = ["Xin lỗi, hiện tại kết nối AI", "Xin lỗi, có trục trặc kỹ thuật", "Hệ thống AI đang tạm thời xử lý",
  "Xin lỗi, nội dung này mình chưa trả lời được", "Xin lỗi, mình chưa lưu được", "Mình đã ghi nhớ",
  "Mình đang hơi nhiều việc", "mạng của mình đang chập chờn", "Mình đang trục trặc nhẹ"];
const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();

if (!fs.existsSync(LOG)) { console.log(`Chưa có ${LOG} (chưa có hội thoại nào).`); process.exit(0); }

// Trạng thái incremental: đã xử lý bao nhiêu dòng + các câu hỏi đã thấy
let state = { processed: 0, seen: [] };
if (!RESET) { try { state = JSON.parse(fs.readFileSync(STATE, "utf-8")); } catch {} }
const seen = new Set(state.seen);

const allRows = fs.readFileSync(LOG, "utf-8").split(/\n/).filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

const startIdx = RESET ? 0 : Math.min(state.processed || 0, allRows.length);
const newRows = allRows.slice(startIdx);

let cands = [];
for (const r of newRows) {
  const q = (r.question || "").trim(), a = (r.answer || "").trim();
  if (!q || a.length < MIN_ANS) continue;
  if (SKIP.some((s) => a.includes(s))) continue;
  if (looksLikeNonCoaching(q)) continue; // loại chào hàng/spam/bot-intro khỏi việc học
  const key = norm(q).slice(0, 60);
  if (seen.has(key)) continue;
  seen.add(key);
  cands.push(r);
}
cands.sort((x, y) => (y.answer || "").length - (x.answer || "").length);
cands = cands.slice(0, LIMIT);

// Luôn cập nhật mốc đã xử lý (kể cả khi 0 ứng viên) để không quét lại
const saveState = () => {
  const keep = [...seen].slice(-3000);
  try { fs.writeFileSync(STATE, JSON.stringify({ processed: allRows.length, seen: keep })); } catch {}
};

if (!cands.length) {
  saveState();
  console.log(`Không có ứng viên mới (đã quét tới dòng ${allRows.length}).`);
  process.exit(0);
}
console.log(`${cands.length} ứng viên MỚI (log ${allRows.length} dòng). Đang nhờ AI chấm…`);

const SYS = `Bạn là BIÊN TẬP VIÊN cho AI Digital Twin của ${PERSONA}.
Nhiệm vụ: đánh giá MỘT cặp Hỏi–Đáp lấy từ hội thoại thật, xem có đáng đưa vào tài liệu huấn luyện không.
Tiêu chí điểm cao: câu trả lời đúng giọng của nhân vật (phản chiếu, hỏi khai mở, ngắn gọn, thực tế, không sáo rỗng), hữu ích, có thể tái dùng làm mẫu.
Điểm thấp/loại: hời hợt, chung chung, lỗi, lạc đề, hoặc chứa thông tin cá nhân nhạy cảm.
LOẠI (score thấp, type "skip") nếu tin của người dùng là: CHÀO HÀNG/quảng cáo do bên ngoài gửi TỚI bot (sale gạ dịch vụ, báo giá gói, mời hợp tác), hoặc một BOT khác tự giới thiệu.
NHƯNG GIỮ LẠI hội thoại coaching THẬT dù có nói về giá/khuyến mãi/dịch vụ/marketing — vì khách của Sơn (lãnh đạo Sales/Marketing) vốn bàn đúng mấy chủ đề đó. Phân biệt bằng Ý ĐỒ: người đang xin gỡ vấn đề (giữ) vs người đang đi bán (loại), không phải bằng từ khoá.

QUY TẮC NGÔN NGỮ (BẮT BUỘC): TOÀN BỘ nội dung trả về phải bằng TIẾNG VIỆT có dấu chuẩn.
TUYỆT ĐỐI KHÔNG chèn từ/chữ của ngôn ngữ khác (Ả Rập, Trung, Nhật, Hàn, Thái…), không ký tự lạ, không emoji, không phiên âm.
Nếu một khái niệm không có từ tiếng Việt thông dụng, có thể giữ thuật ngữ tiếng Anh phổ biến (vd: feedback, delegation), ngoài ra viết thuần tiếng Việt.

Trả về DUY NHẤT một JSON:
{
 "score": <0-10>,
 "type": "example" | "knowledge" | "skip",
 "title": "<tiêu đề ngắn>",
 "mode": "COACH|CONSULTANT|OPERATOR|LEADER",
 "reason": "<1 câu lý do>",
 "example_block": "<nếu type=example: format ĐÚNG cấu trúc dưới; nếu không: chuỗi rỗng>"
}
Cấu trúc example_block (markdown, giữ nguyên các nhãn):
## Example — <title>
**User input**
> <câu người dùng, rút gọn nếu quá dài>
**Bot nên hiểu gì**
- <1-3 gạch đầu dòng>
**Mode chính**
<MODE>
**Phản hồi chuẩn**
<câu trả lời, biên tập cho gọn/tự nhiên, giữ ý>
**Tránh**
- <1-2 điều nên tránh>`;

async function grade(r) {
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(45000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: `Người dùng: ${r.question}\n\nBot: ${r.answer}` }] }],
        systemInstruction: { parts: [{ text: SYS }] },
        generationConfig: { temperature: 0, maxOutputTokens: 1200, thinkingConfig: { thinkingBudget: 256 } }
      })
    });
    const d = await res.json();
    let txt = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").replace(/```json|```/gi, "").trim();
    return JSON.parse(txt);
  } catch (e) { return null; }
}

const graded = [];
for (let i = 0; i < cands.length; i++) {
  const g = await grade(cands[i]);
  if (g) graded.push({ ...g, src: cands[i] });
  process.stdout.write(`\r  ${i + 1}/${cands.length}`);
}
console.log("");
graded.sort((a, b) => (b.score || 0) - (a.score || 0));

let section = `\n\n# ── Lượt chấm ${new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })} — ${graded.length} ứng viên mới ──\n\n`;
for (const g of graded) {
  const pick = g.score >= MIN_SCORE && g.type !== "skip";
  section += `## [${g.score}/10] ${pick ? "✅" : "⬜"} ${g.type?.toUpperCase() || "?"} — ${g.title || ""}  (${g.mode || ""})\n`;
  section += `**Lý do:** ${g.reason || ""}\n\n`;
  section += `<sub>Gốc — ${g.src.chatType || ""} • ${g.src.senderName || ""} • ${g.src.time || ""}</sub>\n\n`;
  if (g.type === "example" && g.example_block) section += "```md\n" + g.example_block.trim() + "\n```\n";
  else section += `**Người dùng:** ${g.src.question}\n\n**Bot:** ${g.src.answer}\n`;
  section += `\n- [ ] Duyệt & thêm vào file phù hợp\n\n---\n\n`;
}

// Append (giữ lịch sử các lượt); nếu --all hoặc file chưa có thì tạo mới với header
const header = `# ỨNG VIÊN HỌC (AI chấm điểm) — review tay rồi thêm vào knowledge.md / examples.md\n`;
if (RESET || !fs.existsSync(OUT)) fs.writeFileSync(OUT, header + section);
else fs.appendFileSync(OUT, section);
saveState();

const good = graded.filter((g) => g.score >= MIN_SCORE && g.type !== "skip").length;
console.log(`✅ Đã chấm ${graded.length} ứng viên mới → ${OUT} (${good} đạt ≥ ${MIN_SCORE}/10).`);
