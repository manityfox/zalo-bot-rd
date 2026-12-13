// Greeting review — quét các câu MỞ ĐẦU bot sinh ra trong hội thoại thật, AI chấm "độ thoáng".
// Mục tiêu: phát hiện câu chào bị ĐÓNG KHUNG (kịch bản / lùa vào công việc-đội ngũ) để siết STYLE_OVERRIDE.
// Chạy tay:  node greeting-review.mjs [--limit 40] [--all]
//   --all : chấm lại TỪ ĐẦU (bỏ trạng thái incremental)
import fs from "node:fs";
import { looksLikeNonCoaching } from "./bot-lib.mjs";

const LOG = "conversations.jsonl";
const OUT = "greeting-candidates.md";
const STATE = ".greeting-state.json";
const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const LIMIT = Number(getArg("--limit", 40));
const RESET = args.includes("--all") || args.includes("--reset");

const env = (() => { try { return fs.readFileSync(".env", "utf-8"); } catch { return ""; } })();
const KEY = (env.match(/HERMES_API_SERVER_KEY=([^\r\n]+)/) || [])[1]?.replace(/["']/g, "").trim();
const MODEL = (env.match(/^GEMINI_MODELS=([^\r\n,]+)/m) || [])[1]?.trim() || "gemini-3.6-flash";
const PERSONA = (env.match(/^PERSONA=([^\r\n]+)/m) || [])[1]?.replace(/["']/g, "").trim() || "nhân vật (phiên bản số của chủ nhân)";
if (!KEY) { console.error("Không đọc được API key từ .env"); process.exit(1); }

const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/\s+/g, " ").trim();

// Một lượt là "mở đầu" nếu câu người dùng là lời chào / câu khơi mào ngắn / chỉ có mention.
function isOpener(q) {
  const n = norm(q);
  if (!n) return true; // rỗng hoặc chỉ tag
  if (/^(chao|hi|hello|helo|alo|hey|xin chao|hay gap|gap phien ban|phien ban so|good morning|chao buoi)/.test(n)) return true;
  if (n.length <= 18 && /(chao|hi|hello|hey|test|gap phien ban|phien ban so)/.test(n)) return true;
  return false;
}

if (!fs.existsSync(LOG)) { console.log(`Chưa có ${LOG} (chưa có hội thoại nào).`); process.exit(0); }

let state = { processed: 0, seen: [] };
if (!RESET) { try { state = JSON.parse(fs.readFileSync(STATE, "utf-8")); } catch {} }
const seen = new Set(state.seen);

const allRows = fs.readFileSync(LOG, "utf-8").split(/\n/).filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

const startIdx = RESET ? 0 : Math.min(state.processed || 0, allRows.length);
const newRows = allRows.slice(startIdx);

let cands = [];
for (const r of newRows) {
  const a = (r.answer || "").trim();
  if (!a || !isOpener(r.question)) continue;
  if (looksLikeNonCoaching(r.question)) continue; // loại chào hàng/spam/bot-intro
  const key = norm(a).slice(0, 80);
  if (seen.has(key)) continue;
  seen.add(key);
  cands.push(r);
}
cands = cands.slice(0, LIMIT);

const saveState = () => {
  const keep = [...seen].slice(-3000);
  try { fs.writeFileSync(STATE, JSON.stringify({ processed: allRows.length, seen: keep })); } catch {}
};

if (!cands.length) {
  saveState();
  console.log(`Không có câu mở đầu mới (đã quét tới dòng ${allRows.length}).`);
  process.exit(0);
}
console.log(`${cands.length} câu mở đầu MỚI (log ${allRows.length} dòng). Đang nhờ AI chấm…`);

const SYS = `Bạn đánh giá CÂU MỞ ĐẦU của một chatbot digital-twin coaching (${PERSONA}) khi bắt đầu trò chuyện.
Bối cảnh: người dùng vừa chào / khơi mào. Câu mở đầu TỐT phải: ngắn, ấm, tự nhiên như người quen nhắn tin, KHÔNG đọc "kịch bản", và QUAN TRỌNG NHẤT là KHÔNG ĐÓNG KHUNG chủ đề (không mặc định người ta muốn nói về công việc/đội ngũ/leadership, không liệt kê lĩnh vực để chọn). Để người dùng tự mở chủ đề; nếu hỏi thì hỏi mở & trung tính.

Chấm "openness" 0-10: 10 = rất thoáng, mời gọi tự nhiên, không áp chủ đề; 0 = kịch bản cứng và lùa thẳng vào một nhóm chủ đề định sẵn.
framing = true nếu câu mở đầu áp đặt/đóng khung chủ đề hoặc nghe như kịch bản.

QUY TẮC NGÔN NGỮ (BẮT BUỘC): TOÀN BỘ trả về bằng TIẾNG VIỆT có dấu chuẩn. KHÔNG chèn từ/ký tự ngôn ngữ khác (Ả Rập, Trung, Nhật, Hàn, Thái…), không token lạ, không emoji. Thuật ngữ tiếng Anh phổ biến (feedback, coaching) thì được.

Trả về DUY NHẤT một JSON:
{
 "openness": <0-10>,
 "framing": <true|false>,
 "issues": ["<1-3 vấn đề ngắn, vd: lùa vào công việc/đội ngũ; nghe như kịch bản>"],
 "better_opener": "<1-2 dòng: câu mở đầu tự nhiên & thoáng hơn, đúng giọng nhân vật>"
}`;

async function grade(r) {
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(45000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: `Người dùng mở lời: ${r.question || "(chỉ tag/rỗng)"}\n\nBot mở đầu: ${r.answer}` }] }],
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
  if (g) graded.push({ ...g, src: cands[i] });
  process.stdout.write(`\r  ${i + 1}/${cands.length}`);
}
console.log("");
graded.sort((a, b) => (a.openness || 0) - (b.openness || 0)); // thoáng thấp (đóng khung) lên đầu

let section = `\n\n# ── Soát câu mở đầu ${new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })} — ${graded.length} câu ──\n\n`;
for (const g of graded) {
  const flag = g.framing || (g.openness ?? 10) <= 5 ? "⚠️ ĐÓNG KHUNG" : "✅ thoáng";
  section += `## [${g.openness}/10] ${flag}\n`;
  section += `<sub>Gốc — ${g.src.chatType || ""} • ${g.src.senderName || ""} • ${g.src.time || ""}</sub>\n\n`;
  section += `**Người dùng:** ${g.src.question || "(chỉ tag/rỗng)"}\n\n`;
  section += `**Bot đã mở:** ${g.src.answer}\n\n`;
  if (Array.isArray(g.issues) && g.issues.length) section += `**Vấn đề:** ${g.issues.join("; ")}\n\n`;
  if (g.better_opener) section += `**Gợi ý mở tự nhiên hơn:**\n> ${g.better_opener}\n\n`;
  section += `---\n\n`;
}

const header = `# SOÁT CÂU MỞ ĐẦU (AI chấm độ thoáng) — dùng để siết STYLE_OVERRIDE cho tự nhiên hơn\n`;
if (RESET || !fs.existsSync(OUT)) fs.writeFileSync(OUT, header + section);
else fs.appendFileSync(OUT, section);
saveState();

const framed = graded.filter((g) => g.framing || (g.openness ?? 10) <= 5).length;
console.log(`✅ Đã chấm ${graded.length} câu mở đầu → ${OUT} (${framed} câu bị đóng khung cần siết).`);
