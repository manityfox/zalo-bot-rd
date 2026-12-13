// Context review — chấm toàn hội thoại: BOT CÓ ĐỌC ĐÚNG KHÔNG KHÍ KHÔNG?
// Gom các lỗi "đọc ngữ cảnh": giỡn-tưởng-thật, sai-buổi/giờ, đóng-khung, phân-tích-quá, lệch-tông, hiểu-sai-ý.
// Chỉ GHI ra các lượt bị đọc sai (để file gọn) + gợi ý câu đáp tốt hơn. Chạy tay để review, hoặc cron mỗi ngày.
// Chạy tay:  node context-review.mjs [--limit 60] [--max-score 5] [--all]
//   --max-score : chỉ ghi lượt có điểm <= ngưỡng (mặc định 5). --all : chấm lại từ đầu.
import fs from "node:fs";
import { looksLikeNonCoaching } from "./bot-lib.mjs";

const LOG = "conversations.jsonl";
const OUT = "context-candidates.md";
const STATE = ".context-state.json";
const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const LIMIT = Number(getArg("--limit", 60));
const MAX_SCORE = Number(getArg("--max-score", 5));
const RESET = args.includes("--all") || args.includes("--reset");

const env = (() => { try { return fs.readFileSync(".env", "utf-8"); } catch { return ""; } })();
const KEY = (env.match(/HERMES_API_SERVER_KEY=([^\r\n]+)/) || [])[1]?.replace(/["']/g, "").trim();
const MODEL = (env.match(/^GEMINI_MODELS=([^\r\n,]+)/m) || [])[1]?.trim() || "gemini-3.6-flash";
const PERSONA = (env.match(/^PERSONA=([^\r\n]+)/m) || [])[1]?.replace(/["']/g, "").trim() || "nhân vật (phiên bản số của chủ nhân)";
if (!KEY) { console.error("Không đọc được API key từ .env"); process.exit(1); }

const SKIP = ["Xin lỗi, hiện tại kết nối AI", "Xin lỗi, có trục trặc kỹ thuật", "Hệ thống AI đang tạm thời xử lý",
  "Xin lỗi, nội dung này mình chưa trả lời được", "Xin lỗi, mình chưa lưu được", "Mình đã ghi nhớ",
  "Mình đang hơi nhiều việc", "mạng của mình đang chập chờn", "Mình đang trục trặc nhẹ"];
const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();

if (!fs.existsSync(LOG)) { console.log(`Chưa có ${LOG} (chưa có hội thoại nào).`); process.exit(0); }

let state = { processed: 0, seen: [] };
if (!RESET) { try { state = JSON.parse(fs.readFileSync(STATE, "utf-8")); } catch {} }
const seen = new Set(state.seen);

const allRows = fs.readFileSync(LOG, "utf-8").split(/\n/).filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

const startIdx = RESET ? 0 : Math.min(state.processed || 0, allRows.length);

// Ngữ cảnh: tối đa 2 lượt liền trước cùng người gửi (để bắt được câu đùa / mạch chuyện)
function priorContext(idx, r) {
  const out = [];
  for (let j = idx - 1; j >= 0 && out.length < 2; j--) {
    const p = allRows[j];
    if (p.senderId === r.senderId && p.chatType === r.chatType) out.unshift(p);
  }
  return out;
}

let cands = [];
for (let i = startIdx; i < allRows.length; i++) {
  const r = allRows[i];
  const q = (r.question || "").trim(), a = (r.answer || "").trim();
  if (!q || !a) continue;
  if (SKIP.some((s) => a.includes(s))) continue;
  if (looksLikeNonCoaching(q)) continue; // loại chào hàng/spam/bot-intro
  const key = norm(q + "|" + a).slice(0, 100);
  if (seen.has(key)) continue;
  seen.add(key);
  cands.push({ r, ctx: priorContext(i, r) });
}
cands = cands.slice(0, LIMIT);

const saveState = () => {
  const keep = [...seen].slice(-4000);
  try { fs.writeFileSync(STATE, JSON.stringify({ processed: allRows.length, seen: keep })); } catch {}
};

if (!cands.length) {
  saveState();
  console.log(`Không có lượt mới (đã quét tới dòng ${allRows.length}).`);
  process.exit(0);
}
console.log(`${cands.length} lượt MỚI (log ${allRows.length} dòng). Đang nhờ AI chấm đọc ngữ cảnh…`);

const SYS = `Bạn kiểm tra xem một chatbot digital-twin coaching (${PERSONA}) có ĐỌC ĐÚNG KHÔNG KHÍ / NGỮ CẢNH khi trả lời không.
Cho bạn: vài lượt trước (nếu có) + tin mới của người dùng + câu bot đã trả lời.

Chấm "context_score" 0-10 về mức độ ĐỌC ĐÚNG NGỮ CẢNH (không phải chấm kiến thức):
- 10 = đọc đúng ý, đúng không khí, đúng vai; 0 = đọc sai hoàn toàn (vd tưởng đùa là thật).
misread = true nếu bot đọc sai ngữ cảnh theo một trong các kiểu:
- "giỡn-tưởng-thật": người dùng đùa/cà khịa/nói tếu mà bot phân tích nghiêm túc.
- "sai-buoi-gio": bot nhắc giờ giấc/buổi sai (vd chúc ngủ ngon giữa ban ngày).
- "dong-khung": bot áp/đóng khung chủ đề, lùa người dùng vào lựa chọn định sẵn.
- "phan-tich-qua": câu xã giao đơn giản mà bot mổ xẻ dài dòng, hỏi khai mở không cần thiết.
- "lech-tong": tông cảm xúc lệch (quá nghiêm/quá dịu/quá vồ vập so với tình huống).
- "hieu-sai-y": hiểu sai điều người dùng muốn nói.
Nếu bot đọc đúng, để category "on" và misread=false.
THẬN TRỌNG: CHỈ đánh misread=true khi lỗi RÕ RÀNG và câu "nên đáp" của bạn chắc chắn tốt hơn hẳn. Nếu mơ hồ, còn tranh cãi, hoặc bạn không chắc bối cảnh → coi là "on" (misread=false). Thà bỏ sót còn hơn nêu lỗi sai.
Nếu tin người dùng là CHÀO HÀNG/quảng cáo gửi tới bot, hoặc bot khác tự giới thiệu (không phải người thật đang cần gỡ vấn đề) → coi là "on", đừng chấm (không phải lỗi đọc ngữ cảnh của bot). Lưu ý: khách bàn về giá/khuyến mãi/dịch vụ của CHÍNH HỌ vẫn là coaching thật, vẫn chấm bình thường.

QUY TẮC NGÔN NGỮ (BẮT BUỘC): TOÀN BỘ trả về bằng TIẾNG VIỆT có dấu chuẩn. KHÔNG chèn từ/ký tự ngôn ngữ khác, không token lạ, không emoji.

Trả về DUY NHẤT một JSON:
{
 "context_score": <0-10>,
 "misread": <true|false>,
 "category": "giỡn-tưởng-thật|sai-buoi-gio|dong-khung|phan-tich-qua|lech-tong|hieu-sai-y|on",
 "issue": "<1 câu: bot đọc sai chỗ nào>",
 "better_reply": "<câu bot nên trả lời, đúng không khí, đúng giọng nhân vật>"
}`;

async function grade(c) {
  const ctxTxt = c.ctx.length
    ? "Mạch trước:\n" + c.ctx.map((p) => `- Người dùng: ${p.question}\n  Bot: ${p.answer}`).join("\n") + "\n\n"
    : "";
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(45000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: `${ctxTxt}Tin mới của người dùng: ${c.r.question}\n\nBot trả lời: ${c.r.answer}` }] }],
        systemInstruction: { parts: [{ text: SYS }] },
        generationConfig: { temperature: 0, maxOutputTokens: 700, thinkingConfig: { thinkingBudget: 256 } }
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
  if (g) graded.push({ ...g, src: cands[i].r });
  process.stdout.write(`\r  ${i + 1}/${cands.length}`);
}
console.log("");

// Chỉ ghi các lượt đọc sai (misread hoặc điểm thấp) để file gọn, dễ soát
const flagged = graded.filter((g) => g.misread || (g.context_score ?? 10) <= MAX_SCORE)
  .sort((a, b) => (a.context_score || 0) - (b.context_score || 0));

let section = `\n\n# ── Soát đọc ngữ cảnh ${new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })} — ${graded.length} lượt, ${flagged.length} đọc sai ──\n\n`;
if (!flagged.length) {
  section += `Không phát hiện lượt nào đọc sai ngữ cảnh trong đợt này. 👍\n`;
} else {
  for (const g of flagged) {
    section += `## [${g.context_score}/10] ⚠️ ${g.category || "?"}\n`;
    section += `<sub>Gốc — ${g.src.chatType || ""} • ${g.src.senderName || ""} • ${g.src.time || ""}</sub>\n\n`;
    section += `**Người dùng:** ${g.src.question}\n\n`;
    section += `**Bot đã đáp:** ${g.src.answer}\n\n`;
    if (g.issue) section += `**Đọc sai chỗ nào:** ${g.issue}\n\n`;
    if (g.better_reply) section += `**Nên đáp:**\n> ${g.better_reply}\n\n`;
    section += `---\n\n`;
  }
}

const header = `# SOÁT ĐỌC NGỮ CẢNH (AI chấm) — bot có đọc đúng không khí không; gom lỗi để siết STYLE_OVERRIDE\n`;
if (RESET || !fs.existsSync(OUT)) fs.writeFileSync(OUT, header + section);
else fs.appendFileSync(OUT, section);
saveState();

console.log(`✅ Đã chấm ${graded.length} lượt → ${OUT} (${flagged.length} lượt đọc sai ngữ cảnh).`);
