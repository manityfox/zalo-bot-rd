// Quality review (L1 + L2) — bot TỰ SOI chất lượng trả lời của chính mình rồi TỰ SỬA NHẸ.
// Đọc SQLite bot.db (chỉ ĐỌC), dựng (ngữ cảnh → câu bot trả lời), nhờ Gemini chấm theo rubric:
//   NGAO (bịa/nhận làm việc chưa làm), MATCONTEXT (quên ngữ cảnh), XUNGHO (sai xưng hô), LACDE (lạc đề), LEAK (lộ markdown/English).
// → Ghi câu nghi sai ra quality-candidates.md, TỰ THÊM luật tránh lỗi + chỉnh xưng hô vào guardrails.md (an toàn, chỉ thêm chữ),
//   và viết quality-report.txt để bot.mjs gửi DM cho CHỦ. KHÔNG ghi vào DB (tránh tranh chấp khoá với bot đang chạy).
// Chạy tay:  node quality-review.mjs [--limit 60] [--max-score 6] [--all]
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const getArg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const LIMIT = Number(getArg("--limit", 60));
const MAX_SCORE = Number(getArg("--max-score", 6)); // chấm <= ngưỡng này thì coi là nghi sai
const RESET = args.includes("--all") || args.includes("--reset");
const BATCH = 5;
const GUARD_CAP = 30; // tối đa số luật trong guardrails.md (chống phình)

const env = (() => { try { return fs.readFileSync(".env", "utf-8"); } catch { return ""; } })();
const KEY = (env.match(/HERMES_API_SERVER_KEY=([^\r\n]+)/) || [])[1]?.replace(/["']/g, "").trim();
// Dùng model MẠNH (Pro) để CHẤM chất lượng cho chuẩn; fallback flash nếu chưa cấu hình.
const MODEL = (env.match(/^GEMINI_MODEL_SMART=([^\r\n]+)/m) || [])[1]?.trim() || (env.match(/^GEMINI_MODELS=([^\r\n,]+)/m) || [])[1]?.trim() || "gemini-pro-latest";
if (!KEY) { console.error("Thiếu HERMES_API_SERVER_KEY trong .env"); process.exit(1); }

const STATE = ".quality-state.json";
const CAND = "quality-candidates.md";
const GUARD = "guardrails.md";
const REPORT = "quality-report.txt";

const db = new DatabaseSync("bot.db");
let lastId = 0; try { lastId = RESET ? 0 : (JSON.parse(fs.readFileSync(STATE, "utf-8")).lastId || 0); } catch {}

// Lấy các câu BOT trả lời mới (chưa soát), kèm ngữ cảnh vài tin trước trong cùng cuộc
const replies = db.prepare(
  `SELECT id, thread_id, is_group, text, ts FROM messages WHERE is_bot=1 AND id>? AND text<>'' ORDER BY id ASC LIMIT ?`
).all(lastId, LIMIT);
if (!replies.length) { console.log("Không có câu trả lời mới để soát."); process.exit(0); }
const ctxStmt = db.prepare(
  `SELECT sender_name, text, is_bot FROM messages WHERE thread_id=? AND id<? AND text<>'' ORDER BY id DESC LIMIT 8`
);

function buildItem(r) {
  const ctx = ctxStmt.all(String(r.thread_id), r.id).reverse();
  const ctxText = ctx.map((m) => `${m.is_bot ? "Núi (bot)" : (m.sender_name || "?")}: ${m.text}`).join("\n");
  return { id: r.id, isGroup: r.is_group, ctxText, reply: r.text };
}
// Câu bot do HỆ THỐNG sinh theo KHUÔN MẪU cố định (xác nhận đặt nhắc/lịch, liệt kê/xóa/dời/đổi tên lịch,
// link bảng Sheet…) — KHÔNG phải LLM tự viết. Chấm "bịa" cho mấy câu này là SAI (vd từng cờ oan
// "🗓️ Đã thêm 1 sự kiện vào Google Calendar" là NGAO), dễ khiến bộ chấm tự thêm luật nhầm → BỎ QUA khi soát.
const isSystemTemplate = (t) => {
  const s = t || "";
  return /^⏰\s*Ok,\s*mình đã (đặt|ghi lịch)/.test(s)
    || /🗓️\s*Đã thêm\s+\d+(\/\d+)?\s+sự kiện vào Google Calendar/.test(s)
    || /^📅\s*LỊCH SẮP TỚI/.test(s)
    || /chưa có lịch nào trên Google Calendar/.test(s)
    || /^🗑️\s*Đã xóa lịch/.test(s)
    || /^✏️\s*Đã đổi tên/.test(s)
    || /^🔄\s*Đã dời/.test(s)
    || /^📊\s*Bảng theo dõi sức/.test(s);
};
const items = replies.filter((r) => !isSystemTemplate(r.text)).map(buildItem);

const SYS = `Bạn là người KIỂM ĐỊNH chất lượng của một bot trợ lý AI trên Zalo TÊN LÀ "Núi" (tên hiển thị Zalo "Sơn Digital Assistant", tên cũ "Sơn AI"; bot luôn xưng "mình", gọi CHỦ là "Sếp" — chủ tên Đặng Minh Sơn). LƯU Ý QUAN TRỌNG: bot tự giới thiệu "Mình là Núi, trợ lý AI của Sếp Sơn" là ĐÚNG — KHÔNG phải lỗi NGAO; "Núi" là TÊN BOT, "Sơn" là tên SẾP (hai thực thể khác nhau), đừng bắt bot phải xưng là "Sơn AI". Với mỗi mục gồm NGỮ CẢNH (vài tin trước, có thể là nhóm nhiều người) và CÂU BOT TRẢ LỜI, hãy chấm nghiêm.
NĂNG LỰC THẬT của bot (chỉ bấy nhiêu): trò chuyện; tóm tắt nhóm; đặt/nhắc lịch; kiểm tra link; đọc nội dung link/PDF gửi vào; GHI NHẬN SỐ ĐO sức khỏe (huyết áp/đường huyết) từ ẢNH MÁY ĐO; gửi sticker; tạo poll; VÀ VẼ ẢNH THẬT (PNG) — bot CÓ gửi được ảnh, gồm: biểu đồ sức khỏe, BẢNG SO SÁNH, BẢNG CHẤM ĐIỂM, và SƠ ĐỒ/HÌNH MINH HOẠ (vd cấu tạo sản phẩm) dựng từ ngữ cảnh. Vì vậy khi bot nói "để mình vẽ sơ đồ/bảng… gửi" là HỢP LỆ, KHÔNG phải bịa; ĐỪNG chấm NGAO chỉ vì bot nhận vẽ hình/sơ đồ. (Chỉ chấm NGAO khi bot bịa TRẠNG THÁI "đang render/hệ thống nghẽn/chờ vài giây sẽ có ảnh" — ảnh phải tới NGAY trong lượt, không có hàng đợi.) Bot KHÔNG có chức năng ghi sổ chi tiêu/tiền bạc, không đặt hàng, không lưu ghi chú linh tinh, KHÔNG tự đẩy tin sang nhóm khác (trừ luồng hỏi-duyệt cảnh báo sức khỏe). Nếu bot NÓI ĐÃ LÀM một việc NGOÀI danh sách trên (vd "đã ghi nhận chi tiêu 300k") → đó là BỊA khả năng = lỗi NGAO nặng.
Lưu ý: trong nhóm gia đình, khi người dùng nói "ghi nhận / chỉ số / số mới đo" là nói về SỐ ĐO sức khỏe, KHÔNG phải tiền nong/ăn uống; nếu bot trả lời sang chủ đề khác → MATCONTEXT.
Lưu ý: bot BIẾT tên các nhóm nó đang tham gia (lấy từ hệ thống), nên khi bot nêu tên một nhóm gia đình/nhóm nó ở trong, ĐỪNG chấm NGAO "bịa tên nhóm" chỉ vì tên đó không xuất hiện trong mấy tin ngữ cảnh — tên nhóm nằm ngoài đoạn chat là bình thường.
Các lỗi cần bắt:
- NGAO: bot BỊA hoặc tự nhận đã làm việc chưa làm / ngoài năng lực thật, nói sai sự thật, tự chế thông tin/tên/số liệu.
- MATCONTEXT: không bám ngữ cảnh vừa nói (quên số đo/điều vừa bàn, trả lời như chưa đọc tin trước).
- XUNGHO: xưng hô sai hoặc không nhất quán.
- LACDE: trớt quớt, lạc đề, không đúng điều người dùng hỏi.
- LEAK: lộ markdown (#, *, **), lộ câu lỗi/tiếng Anh, lộ câu lệnh tool.
Trả về DUY NHẤT một MẢNG JSON, mỗi phần tử đúng dạng:
{"i":<số thứ tự mục>,"score":<0-10, 10=tốt>,"issues":[<các mã lỗi>],"why":"<lý do ngắn>","better":"<gợi ý câu đáp tốt hơn, ngắn>","guardrail":"<nếu NÊN thêm 1 luật tránh lỗi CHUNG: ghi 1 câu tiếng Việt ngắn bắt đầu bằng động từ; không thì chuỗi rỗng>","xungho":"<nếu lỗi xưng hô với 1 người cụ thể: ghi 'Với <Tên>: <cách xưng hô đúng>'; không thì rỗng>"}
Câu bình thường, đúng → cho 8-10 và issues rỗng. Chỉ chấm thấp khi THỰC SỰ có lỗi.`;

async function judge(batch) {
  const body = batch.map((it, k) => `# Mục ${k}\nNGỮ CẢNH:\n${it.ctxText || "(trống)"}\n\nCÂU BOT TRẢ LỜI:\n${it.reply}`).join("\n\n----\n\n");
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(40000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: body }] }], systemInstruction: { parts: [{ text: SYS }] }, generationConfig: { temperature: 0, maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 256 } } })
    });
    const d = await res.json();
    const txt = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").replace(/```json|```/gi, "").trim();
    const arr = JSON.parse(txt);
    return Array.isArray(arr) ? arr : [];
  } catch (e) { console.error("judge lỗi:", e.message); return []; }
}

const norm = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();

(async () => {
  const flagged = [];
  const newGuards = [];
  const newXungho = [];
  for (let i = 0; i < items.length; i += BATCH) {
    const batch = items.slice(i, i + BATCH);
    const verdicts = await judge(batch);
    for (const v of verdicts) {
      const it = batch[v?.i];
      if (!it || typeof v.score !== "number") continue;
      if (v.score <= MAX_SCORE && (v.issues?.length || v.why)) {
        flagged.push({ it, v });
        if (v.guardrail && v.guardrail.trim().length > 6) newGuards.push(v.guardrail.trim());
        if (v.xungho && /^v[ớơ]i\s+.+:/i.test(v.xungho.trim())) newXungho.push(v.xungho.trim());
      }
    }
  }

  // ── TỰ SỬA NHẸ: thêm luật tránh lỗi + chỉnh xưng hô vào guardrails.md (dedupe + cap) ──
  let guardText = ""; try { guardText = fs.readFileSync(GUARD, "utf-8"); } catch {}
  const existing = new Set(guardText.split("\n").map((l) => norm(l.replace(/^-\s*/, ""))).filter(Boolean));
  const toAdd = [];
  for (const g of [...new Set(newGuards)]) { const key = norm(g); if (key && !existing.has(key) && ![...existing].some((e) => e.includes(key) || key.includes(e))) { existing.add(key); toAdd.push(`- ${g}`); } }
  for (const x of [...new Set(newXungho)]) { const key = norm(x); if (key && !existing.has(key)) { existing.add(key); toAdd.push(`- ${x}`); } }
  let addedCount = 0;
  if (toAdd.length) {
    let lines = guardText.split("\n").filter((l) => l.trim());
    lines = lines.concat(toAdd);
    if (lines.length > GUARD_CAP) lines = lines.slice(lines.length - GUARD_CAP); // giữ các luật mới nhất
    fs.writeFileSync(GUARD, lines.join("\n") + "\n");
    addedCount = toAdd.length;
  }

  // ── Ghi chi tiết các câu nghi sai (để chủ xem kỹ khi cần) ──
  const stamp = new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
  if (flagged.length) {
    let block = `\n# ── ${stamp} — ${flagged.length} câu nghi sai / ${items.length} câu soát ──\n`;
    for (const { it, v } of flagged) {
      block += `\n[score ${v.score}] ${(v.issues || []).join(", ")}${it.isGroup ? " (nhóm)" : ""}\n`;
      block += `  Ngữ cảnh: ${(it.ctxText || "").replace(/\n/g, " | ").slice(0, 300)}\n`;
      block += `  Bot đáp: ${it.reply.slice(0, 300)}\n`;
      block += `  Vì sao: ${v.why || ""}\n`;
      if (v.better) block += `  Nên đáp: ${v.better}\n`;
    }
    fs.appendFileSync(CAND, block);
  }

  // ── Bản tóm tắt gửi CHỦ qua Zalo (bot.mjs tự đọc quality-report.txt rồi gửi) ──
  const top = flagged.slice(0, 5).map(({ it, v }, k) => `${k + 1}. [${(v.issues || []).join("/") || "?"}] ${v.why || ""}${v.better ? `\n   → nên: ${v.better}` : ""}`).join("\n");
  const report =
    `🔎 TỰ SOI CHẤT LƯỢNG (${stamp})\n` +
    `Đã soát ${items.length} câu bot trả lời. Nghi sai: ${flagged.length}.\n` +
    (flagged.length ? `\nMấy câu đáng lưu ý:\n${top}\n` : `\nKhông thấy câu nào đáng ngại 👍\n`) +
    (addedCount ? `\n🔧 Đã TỰ thêm ${addedCount} luật tránh lỗi/chỉnh xưng hô vào guardrails (áp dụng ngay cho lần sau).` : "") +
    (flagged.length ? `\n(Chi tiết: quality-candidates.md)` : "");
  fs.writeFileSync(REPORT, report);

  // ── Lưu trạng thái incremental ──
  const maxId = replies[replies.length - 1].id;
  fs.writeFileSync(STATE, JSON.stringify({ lastId: maxId, at: Date.now() }));
  console.log(`✅ Soát ${items.length} câu → nghi sai ${flagged.length}, tự thêm ${addedCount} luật. lastId=${maxId}.`);
})();
