// Làm sạch chunk ASR (tiếng Việt) bằng Gemini flash — CHỈ sửa lỗi nhận dạng + chấm câu, GIỮ NGUYÊN Ý.
// Dùng:  node scripts/clean_chunks.mjs <in.jsonl> <out.jsonl> [--sample N] [--limit N] [--conc 5]
// Giữ nguyên id/session/metadata; thêm trường text_raw (bản gốc) để đối chiếu. KHÔNG ghi đè file vào.
import fs from "node:fs";

const args = process.argv.slice(2);
const pos = args.filter((a) => !a.startsWith("--"));
const getOpt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const IN = pos[0], OUT = pos[1];
const SAMPLE = Number(getOpt("--sample", 0));   // chỉ in before/after N đoạn, KHÔNG ghi file
const LIMIT = Number(getOpt("--limit", 0));     // chỉ xử lý N đoạn đầu (0 = tất cả)
const CONC = Number(getOpt("--conc", 5));
if (!IN) { console.error("Thiếu input jsonl"); process.exit(1); }

const env = fs.readFileSync(".env", "utf-8");
const KEY = (env.match(/HERMES_API_SERVER_KEY=([^\r\n]+)/) || [])[1]?.replace(/["']/g, "").trim();
const MODEL = (env.match(/^GEMINI_MODELS=([^\r\n,]+)/m) || [])[1]?.trim() || "gemini-flash-latest";
if (!KEY) { console.error("Thiếu HERMES_API_SERVER_KEY"); process.exit(1); }

const SYS = `Bạn là biên tập viên LÀM SẠCH bản ghi giọng nói (ASR) tiếng Việt của một khóa học marketing/branding/bán hàng. Mục tiêu: đoạn dễ đọc và dễ tìm kiếm, NHƯNG GIỮ NGUYÊN Ý, KHÔNG thêm/bớt nội dung, KHÔNG tóm tắt, KHÔNG diễn giải.
QUY TẮC:
- Thêm dấu câu, viết hoa đầu câu, ghép các dòng vụn thành câu/đoạn mạch lạc.
- Sửa lỗi chính tả, sai dấu, và THUẬT NGỮ bị nghe nhầm theo đúng ngữ cảnh marketing (ví dụ "sáu đồng bảy/đoạn bảy" -> "sáu đòn bẩy"; "kenman" -> "Kahneman"; giữ các thuật ngữ tiếng Anh như brand script, storytelling...).
- Tên riêng KHÔNG chắc thì giữ gần nhất theo phát âm, TUYỆT ĐỐI KHÔNG bịa tên mới.
- KHÔNG thêm thông tin, ví dụ, số liệu, câu nói không có trong bản gốc. Chỗ nào bản ghi quá lỗi/không hiểu được thì giữ lại gần nguyên văn, đừng bịa.
- Giữ văn phong nói tự nhiên, tiếng Việt có dấu.
Trả về DUY NHẤT đoạn văn đã làm sạch (không kèm giải thích, không markdown).`;

async function clean(text) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
    method: "POST", signal: AbortSignal.timeout(60000),
    headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `Làm sạch đoạn sau:\n\n${text}` }] }], systemInstruction: { parts: [{ text: SYS }] }, generationConfig: { temperature: 0.2, maxOutputTokens: Math.min(8192, Math.ceil(text.length / 2) + 1024), thinkingConfig: { thinkingBudget: 0 } } })
  });
  const d = await res.json();
  if (d.error) throw new Error(d.error.message?.slice(0, 120));
  const out = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").trim();
  return out || null;
}

const all = fs.readFileSync(IN, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
let rows = all;
if (SAMPLE) rows = all.filter((_, i) => i % Math.max(1, Math.floor(all.length / SAMPLE)) === 0).slice(0, SAMPLE);
else if (LIMIT) rows = all.slice(0, LIMIT);

const results = new Array(rows.length);
let done = 0, failed = 0;
async function worker(start) {
  for (let i = start; i < rows.length; i += CONC) {
    const o = rows[i];
    try { const c = await clean(o.text); results[i] = c; if (!c) failed++; }
    catch (e) { results[i] = null; failed++; if (failed <= 3) console.error(`  lỗi ${o.id}: ${e.message}`); }
    done++;
    if (done % 20 === 0) console.error(`...${done}/${rows.length}`);
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, rows.length) }, (_, k) => worker(k)));

if (SAMPLE) {
  for (let i = 0; i < rows.length; i++) {
    console.log(`\n===== ${rows[i].id} (Buổi ${rows[i].session}) =====`);
    console.log("THÔ : " + rows[i].text.slice(0, 450).replace(/\n/g, " "));
    console.log("SẠCH: " + (results[i] ? results[i].slice(0, 450) : "(lỗi)"));
  }
  console.log(`\n(Mẫu ${rows.length} đoạn — chưa ghi file. Lỗi: ${failed})`);
} else {
  const out = fs.createWriteStream(OUT);
  let written = 0;
  for (let i = 0; i < rows.length; i++) {
    const o = rows[i];
    const cleaned = results[i] || o.text; // lỗi thì giữ bản thô
    out.write(JSON.stringify({ ...o, text: cleaned, text_raw: o.text, cleaned: !!results[i] }) + "\n");
    written++;
  }
  out.end();
  console.log(`✅ Ghi ${written} đoạn -> ${OUT}. Làm sạch OK: ${written - failed}, giữ thô (lỗi): ${failed}.`);
}
