import { Zalo, ThreadType, Reactions, GroupEventType, FriendEventType } from "zca-js";
import fs from "node:fs";
import {
  splitMessage,
  extractContent,
  extractQuoteText,
  extractQuoteImageUrl,
  stripMentions,
  isAllowed as libIsAllowed,
  makeRateLimiter,
  parseRememberCommand,
  isGrounded,
  parseExamples,
  parseSections,
  retrieveExamples,
  chunkForChat,
  typingDelayMs,
  detectDistress,
  pickReactionKey,
  pickReactionName,
  isCalledByName,
  looksLikeShareCard,
  isRedrawChartHint,
  parseChartRange,
  sheetSaveStatus,
  measureSummary,
  isDuplicateMeasurement,
  parsePoll,
  stripMarkdown,
  pickGroupByName,
  styleHeaders,
  buildHealthChartSVG,
  buildTableSVG,
  buildScoreTableSVG,
  needsWeb
} from "./bot-lib.mjs";
import { logMsg, recentMessages, getProfile, upsertProfile, messagesSince, groupThreads, logMeasurement, recentMeasurements } from "./db.mjs";

// Ghi MỌI tin trong các nhóm opt-in (SUMMARY_GROUPS) để phục vụ lệnh "tóm tắt nhóm"
const GROUP_LOG = "group-log.jsonl";
function logGroupMessage(threadId, groupName, senderName, senderId, text) {
  try { fs.appendFileSync(GROUP_LOG, JSON.stringify({ t: Date.now(), threadId: String(threadId), gname: groupName || "", name: senderName || "", uid: String(senderId || ""), text: text || "" }) + "\n"); } catch (e) {}
}

// Ngữ cảnh nhóm gần nhất — lấy từ SQLite (bền, sống sót restart). Không "mù" đoạn nhóm bàn với nhau.
function recentGroupBlock(threadId, currentText) {
  const rows = recentMessages(threadId, 9).filter((m) => m.text && m.text !== currentText).slice(-8);
  if (!rows.length) return "";
  return `\n[Vài tin gần đây trong nhóm]:\n${rows.map((m) => `- ${m.is_bot ? "Sơn AI" : (m.sender_name || "")}: ${m.text}`).join("\n")}`;
}
// Bơm SỐ ĐO SỨC KHOẺ gần đây vào ngữ cảnh trả lời (nhóm sức khoẻ hoặc DM của chủ) — ảnh máy đo không thành text nên
// nếu không có khối này, bot "không thấy" chỉ số đã đo → hỏi "giờ nên làm gì"/"ghi nhận" thì bot bịa (vơ nhầm chat khác).
function recentHealthBlock(threadId, senderId, isGroup) {
  const inHealth = isGroup ? HEALTH_GROUPS.includes(String(threadId)) : (OWNER_UID && String(senderId) === String(OWNER_UID));
  if (!inHealth) return "";
  const rows = recentMeasurements(6);
  if (!rows.length) return "";
  const fmt = (r) => {
    const p = [];
    if (r.sys && r.dia) p.push(`huyết áp ${r.sys}/${r.dia}`);
    if (r.pulse) p.push(`nhịp ${r.pulse}`);
    if (r.glucose != null) p.push(`đường huyết ${r.glucose}${r.unit ? " " + r.unit : ""}`);
    const when = r.measured_at || new Date(r.ts).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
    return `• ${when} — ${r.person || "?"}: ${p.join(", ")}`;
  };
  return `\n[SỐ ĐO SỨC KHOẺ gần đây — bot ĐÃ TỰ ĐỘNG lưu vào sổ & Google Sheet rồi, KHÔNG phải ghi lại. Khi người nhà nói "chỉ số", "số mới đo", "giờ nên làm gì", "ghi nhận"… là nói về CÁC SỐ NÀY, không phải chuyện tiền nong/ăn uống trong nhóm]:\n${rows.map(fmt).join("\n")}\nQUY TẮC: chỉ nhận định cao/thấp so với ngưỡng thường; TUYỆT ĐỐI KHÔNG khuyên liều thuốc/insulin — nhắc hỏi bác sĩ. KHÔNG bịa là đã "ghi nhận" thứ người dùng không nêu.`;
}

// "SKILL" kiến thức nền theo NHÓM: file skills/<threadId>.md (sản phẩm/brand/khung viết của riêng nhóm đó).
// Bơm vào ngữ cảnh KHI bot trả lời trong nhóm đó → bot viết/tư vấn đúng domain mà khỏi phải dán lại mỗi lần.
// Nạp theo mtime (sửa file là có hiệu lực ngay, không cần restart).
const _skillCache = new Map(); // threadId -> {mtime, text}
function groupSkillBlock(threadId) {
  try {
    const f = `skills/${String(threadId)}.md`;
    const mt = fs.statSync(f).mtimeMs; // ném nếu không có file → trả "" ở catch
    const hit = _skillCache.get(String(threadId));
    const text = (hit && hit.mtime === mt) ? hit.text : fs.readFileSync(f, "utf-8").trim();
    if (!hit || hit.mtime !== mt) _skillCache.set(String(threadId), { mtime: mt, text });
    return text ? `\n\n[SKILL CHUYÊN MÔN CỦA NHÓM NÀY — kiến thức nền BẮT BUỘC dùng khi viết/tư vấn trong nhóm này; bám đúng phạm vi, KHÔNG bịa ngoài những gì nêu ở đây]\n${text}` : "";
  } catch (e) { return ""; }
}

// Kho TRI THỨC RAG theo nhóm: skills/<threadId>.chunks.jsonl (mỗi dòng 1 đoạn {id,session,text}).
// Khi bot trả lời trong nhóm, tìm vài đoạn khớp TỪ KHOÁ với câu hỏi rồi bơm vào ngữ cảnh KÈM MÃ ĐOẠN để bot trích nguồn.
// Tìm kiếm từ-khoá đơn giản (port từ scripts/search_chunks.py của gói skill) — đủ dùng, không cần vector DB.
const _kbCache = new Map(); // threadId -> {mtime, chunks:[{id,session,text,norm}]}
const _normVi = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d");
function loadGroupKB(threadId) {
  const f = `skills/${String(threadId)}.chunks.jsonl`;
  let mt; try { mt = fs.statSync(f).mtimeMs; } catch { return null; }
  const hit = _kbCache.get(String(threadId));
  if (hit && hit.mtime === mt) return hit.chunks;
  const chunks = [];
  try {
    for (const line of fs.readFileSync(f, "utf-8").split("\n")) {
      const s = line.trim(); if (!s) continue;
      const o = JSON.parse(s);
      if (o && o.text) chunks.push({ id: o.id, session: o.session, text: String(o.text), norm: _normVi(o.text) });
    }
  } catch (e) { console.error("loadGroupKB lỗi:", e.message); return null; }
  _kbCache.set(String(threadId), { mtime: mt, chunks });
  return chunks;
}
// Tìm theo TỪ KHOÁ (fallback khi chưa có embedding) — trả [{c,score}] top-k.
function _kwTopChunks(chunks, query, k = 4) {
  const q = _normVi(query).trim();
  const terms = [...new Set(q.match(/[a-z0-9]+/g) || [])].filter((t) => t.length >= 3);
  if (!terms.length) return [];
  const scored = [];
  for (const c of chunks) {
    let score = 0;
    for (const t of terms) { let i = 0, n = 0; while ((i = c.norm.indexOf(t, i)) >= 0 && n < 50) { score++; i += t.length; n++; } }
    if (q.length >= 6 && c.norm.includes(q)) score += 15;
    if (score > 0) scored.push({ c, score });
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, k).filter((e) => e.score >= 2);
}

// Embedding theo nhóm (semantic): skills/<threadId>.emb.json {ids, vecs (đã chuẩn hoá)} — nạp theo mtime.
const _embCache = new Map(); // threadId -> {mtime, ids, vecs, dim}
function loadGroupEmb(threadId) {
  const f = `skills/${String(threadId)}.emb.json`;
  let mt; try { mt = fs.statSync(f).mtimeMs; } catch { return null; }
  const hit = _embCache.get(String(threadId));
  if (hit && hit.mtime === mt) return hit;
  try {
    const o = JSON.parse(fs.readFileSync(f, "utf-8"));
    if (!Array.isArray(o.ids) || !Array.isArray(o.vecs) || o.ids.length !== o.vecs.length) return null;
    const rec = { mtime: mt, ids: o.ids, vecs: o.vecs, dim: o.dim };
    _embCache.set(String(threadId), rec);
    return rec;
  } catch (e) { console.error("loadGroupEmb lỗi:", e.message); return null; }
}
// Embed CÂU HỎI (RETRIEVAL_QUERY) → vector đã chuẩn hoá; null nếu lỗi.
async function embedQuery(text, dim = 768) {
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent`, {
      method: "POST", signal: AbortSignal.timeout(12000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ model: "models/gemini-embedding-001", content: { parts: [{ text: String(text).slice(0, 4000) }] }, taskType: "RETRIEVAL_QUERY", outputDimensionality: dim })
    });
    const d = await res.json();
    const v = d.embedding?.values;
    if (!Array.isArray(v)) return null;
    let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1;
    return v.map((x) => x / s);
  } catch (e) { return null; }
}

// Tra TƯ LIỆU theo nhóm: ưu tiên SEMANTIC (embedding) nếu có, không thì fallback TỪ KHOÁ. Trả khối văn bản kèm mã đoạn.
async function groupKnowledgeBlock(threadId, query) {
  const chunks = loadGroupKB(threadId);
  if (!chunks || !chunks.length || !query || query.trim().length < 10) return ""; // câu quá ngắn (chào/ok) thì khỏi tra tài liệu
  let top = [];
  const emb = loadGroupEmb(threadId);
  if (emb && emb.dim) {
    const qv = await embedQuery(query, emb.dim);
    if (qv && qv.length === emb.dim) {
      const byId = new Map(chunks.map((c) => [c.id, c]));
      const scored = [];
      for (let i = 0; i < emb.ids.length; i++) {
        const v = emb.vecs[i]; let dot = 0;
        for (let k = 0; k < v.length; k++) dot += v[k] * qv[k];
        const c = byId.get(emb.ids[i]);
        if (c) scored.push({ c, score: dot });
      }
      top = scored.sort((a, b) => b.score - a.score).slice(0, 4).filter((e) => e.score >= 0.55); // ngưỡng cosine
    }
  }
  if (!top.length) top = _kwTopChunks(chunks, query); // chưa có emb / embed lỗi / không đủ gần → từ khoá
  if (!top.length) return "";
  const body = top.map((e) => `[BRAMASA, Buổi ${e.c.session}, ${e.c.id}]\n${e.c.text.slice(0, 700)}`).join("\n\n");
  return `\n\n[TƯ LIỆU BRAMASA TRA ĐƯỢC cho câu này — CHỈ dùng các đoạn này khi nói "theo tài liệu", trích nguồn dạng [BRAMASA, Buổi N, mã đoạn]; bản ghi giọng nói có thể lỗi, đừng coi là trích dẫn chuẩn]:\n${body}`;
}

// 1. Ghi nhật ký hội thoại — bền (local JSONL) + gương Google Sheets (best-effort, có hàng đợi gửi lại)
const CONV_LOG = "conversations.jsonl";  // bản ghi bền, không bao giờ mất
const sheetPending = [];                 // hàng đợi các dòng Sheet gửi hụt

async function postToSheet(row) {
  if (!SHEET_WEBHOOK_URL) return false; // đã tắt gương Sheet → không gọi
  try {
    await fetch(SHEET_WEBHOOK_URL, {
      method: "POST",
      signal: AbortSignal.timeout(SHEET_TIMEOUT_MS),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(row)
    });
    return true;
  } catch (e) {
    return false;
  }
}

async function logToGoogleSheet(chatType, senderName, senderId, question, answer) {
  const row = {
    time: new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" }),
    chatType: chatType || "Chat 1-1",
    senderName: senderName || "Ẩn danh",
    senderId: String(senderId || ""),
    question: question || "",
    answer: answer || ""
  };
  // 1) Ghi local trước — đảm bảo KHÔNG mất transcript dù Sheet lỗi
  try { fs.appendFileSync(CONV_LOG, JSON.stringify(row) + "\n"); } catch (e) {}
  // 2) Gương sang Sheet (nếu có cấu hình webhook); lỗi thì xếp hàng gửi lại
  if (!SHEET_WEBHOOK_URL) return; // chưa cấu hình Sheet → chỉ giữ local
  if (await postToSheet(row)) {
    console.log("📊 Đã ghi nhật ký vào Google Sheets!");
  } else {
    sheetPending.push(row);
    if (sheetPending.length > 1000) sheetPending.shift(); // chặn phình vô hạn
    console.warn(`⏳ Sheet lỗi — đã lưu local, xếp hàng gửi lại (${sheetPending.length} chờ).`);
  }
}

// Định kỳ flush hàng đợi Sheet (Apps Script hay chậm/cold-start → gửi lại cho đủ)
setInterval(async () => {
  if (!sheetPending.length) return;
  const batch = sheetPending.splice(0, 15);
  for (let i = 0; i < batch.length; i++) {
    if (!(await postToSheet(batch[i]))) { sheetPending.unshift(...batch.slice(i)); return; } // vẫn lỗi → trả lại, thử sau
  }
  console.log(`📊 Đã gửi lại ${batch.length} dòng Sheet tồn đọng.`);
}, 60 * 1000).unref();

// 2. Đọc Key từ file .env
let geminiKey = "";
try {
  const env = fs.readFileSync(".env", "utf-8");
  const match = env.match(/HERMES_API_SERVER_KEY=([^\r\n]+)/);
  geminiKey = match ? match[1].replace(/["']/g, "").trim() : "";
} catch (e) {
  console.error("Không đọc được file .env:", e.message);
}

// 2b. Allowlist (tuỳ chọn, điền vào .env — trống = cho phép tất cả) + rate-limit chống spam
function readEnvAll() {
  const out = {};
  try {
    const raw = fs.readFileSync(".env", "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "").trim();
    }
  } catch (e) {}
  return out;
}
const ENV = readEnvAll();
const toList = (s) => (s || "").split(",").map((x) => x.trim()).filter(Boolean);
const ALLOWED_USERS = toList(ENV.ALLOWED_USERS);   // UID được phép; trống = mọi người
const ALLOWED_GROUPS = toList(ENV.ALLOWED_GROUPS);  // threadId nhóm được phép; trống = mọi nhóm
const OWNER_UID = (ENV.OWNER_UID || "").trim();     // UID chủ bot — nhận báo cáo sáng qua Zalo
const BOT_NAMES = toList(ENV.BOT_NAMES);             // tên gọi bot (chủ nhân gọi tên trong nhóm không cần tag)
const HEALTH_GROUPS = toList(ENV.HEALTH_GROUPS);     // nhóm tự bắt CHỈ SỐ ĐO sức khoẻ từ ảnh (vd nhóm gia đình)
let FAMILY_GROUP_NAME = "";                           // tên THẬT của nhóm gia đình (HEALTH_GROUPS[0]) — nạp sau đăng nhập, để bot khỏi bịa tên nhóm
const MEASURE_SHEET_URL = (ENV.MEASURE_SHEET_URL || "").trim(); // Google Apps Script webhook ghi vào Google Sheet
const MEASURE_PERSON = (ENV.MEASURE_PERSON || "Ba vợ").trim();   // người được đo mặc định (hiện chỉ ba vợ)
const MEASURE_SHEET_VIEW_URL = (ENV.MEASURE_SHEET_VIEW_URL || "").trim(); // link Google Sheet để XEM (chủ gõ "gửi link sức khỏe")
const HEALTH_DM = ENV.HEALTH_DM === "1"; // bật bắt chỉ số cả khi CHỦ gửi ảnh riêng (DM). Mặc định TẮT (chỉ đo trong nhóm) để tiết kiệm token
// Danh sách UID được phép gửi ảnh chỉ số (bỏ qua ảnh người khác → tiết kiệm token). Người đo vẫn là MEASURE_PERSON ("Ba vợ").
const MEASURE_SENDERS = new Set([...toList(ENV.MEASURE_SENDERS), ...(OWNER_UID ? [OWNER_UID] : [])].map(String));
const isHealthSheetCmd = (t) => /(gửi|cho|xem|mở|link|bảng|file)\s*.{0,15}(sức\s*kh[oỏ]e|huyết\s*áp|đường\s*huyết|chỉ\s*số\s*đo|đo\s*sức|theo\s*dõi\s*sức)/i.test(t || "");
// Yêu cầu TỔNG HỢP/PHÂN TÍCH tình hình sức khoẻ (từ kho dữ liệu bot, không phải đọc Google Sheet)
const isHealthSummaryCmd = (t) => /(tóm\s*(tắt|lược)|tổng\s*hợp|tình\s*hình|phân\s*tích|đánh\s*giá|nhận\s*xét|theo\s*dõi)\s*.{0,25}(sức\s*kh[oỏ]e|huyết\s*áp|đường\s*huyết|chỉ\s*số|ba\s*vợ)/i.test(t || "") || /(sức\s*kh[oỏ]e|huyết\s*áp|đường\s*huyết|ba\s*vợ)\s*.{0,20}(thế\s*nào|ra\s*sao|ổn\s*(không|ko|hông)|dạo\s*này|gần\s*đây|có\s*ổn)/i.test(t || "");
// Yêu cầu BIỂU ĐỒ xu hướng
const isHealthChartCmd = (t) => /(biểu\s*đồ|đồ\s*thị|chart|biểu diễn)/i.test(t || "");
// Gỡ tiền tố tên bot ở đầu câu ("Sơn tóm tắt..." → "tóm tắt...") để nhận lệnh không bị lệch vì có gọi tên.
const _botNameRe = BOT_NAMES.length
  ? new RegExp(`^\\s*(?:${[...BOT_NAMES].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\s*[,:!.]*\\s+`, "i")
  : null;
const stripLeadingBotName = (t) => (_botNameRe ? String(t || "").replace(_botNameRe, "") : (t || ""));
const OWNER_ONLY_GROUPS = toList(ENV.OWNER_ONLY_GROUPS); // threadId các nhóm chỉ CHỦ NHÂN gọi được bot (chống spam)
const SUMMARY_GROUPS = toList(ENV.SUMMARY_GROUPS);   // threadId nhóm được GHI mọi tin để tóm tắt (opt-in từng nhóm)
const STICKER_CHANCE = Number(ENV.STICKER_CHANCE || 0); // % cơ hội gửi kèm sticker (0 = tắt); chỉ trong nhóm + tình huống vui
const LOOP_GUARD_GROUPS = toList(ENV.LOOP_GUARD_GROUPS); // nhóm nhiều bot: chặn vòng lặp bot-với-bot
const LOOP_GUARD_MAX = Number(ENV.LOOP_GUARD_MAX || 4);  // số lượt bot/người-khác khơi liên tiếp trước khi bot tự im (reset khi CHỦ NHÂN lên tiếng)
const loopGuard = new Map();                         // threadId → số lượt đã trả lời liên tiếp (không do chủ nhân khơi)
const pendingSummary = new Map();                     // senderId(owner) → {at,focus}: vừa hỏi "tóm tắt nhóm nào?", chờ tên nhóm
const pendingDraw = new Map();                         // threadId → {spec,at}: đã chốt "sẽ vẽ gì", chờ user xác nhận/chỉnh rồi mới vẽ sơ đồ
const lastSummaryGroup = new Map();                   // senderId(owner) → {threadId,name,at}: nhóm VỪA tóm tắt xong → câu nối ("chi tiết hơn") tóm tiếp đúng nhóm
const ACTIVE_GROUPS = toList(ENV.ACTIVE_GROUPS);     // nhóm ĐÃ DUYỆT: người khác (không phải chủ) mới được đánh thức bot (gọi tên/reply, không cần tag cứng)
const TAG_ONLY_GROUPS = toList(ENV.TAG_ONLY_GROUPS); // nhóm chỉ trả lời khi bị @TAG thật (bỏ qua gọi tên/reply) — nhóm đông, đỡ ồn & tốn token
const REPLY_ALL_GROUPS = toList(ENV.REPLY_ALL_GROUPS); // nhóm bot CHỦ ĐỘNG trả lời MỌI tin (không cần tag/gọi tên) — chỉ nên dùng cho nhóm nhỏ (vd brainstorm)
// B1: chào thành viên MỚI vào nhóm. Mặc định chỉ chào trong nhóm đã duyệt (ACTIVE_GROUPS); đặt WELCOME_GROUPS để tuỳ chỉnh; WELCOME=0 để tắt.
const WELCOME_ON = !/^(0|false|off)$/i.test(ENV.WELCOME ?? "1");
const WELCOME_GROUPS = new Set((ENV.WELCOME_GROUPS ? toList(ENV.WELCOME_GROUPS) : ACTIVE_GROUPS).map(String));
// B2: tự DUYỆT kết bạn từ danh sách UID tin cậy (ngoài ra: báo CHỦ để tự quyết). Trống = không tự duyệt ai ngoài người đã quen.
const FRIEND_ALLOWLIST = new Set(toList(ENV.FRIEND_ALLOWLIST).map(String));
// C1: tool-calling fallback — khi câu có vẻ là YÊU CẦU HÀNH ĐỘNG nhưng regex không khớp, để model chọn công cụ. TOOLCALL=0 để tắt.
const TOOLCALL_ON = !/^(0|false|off)$/i.test(ENV.TOOLCALL ?? "1");
const _actionRe = /(nh[ắă]c|h[ẹe]n\s*gi[ờơ]|đ[ặa]t\s*l[ịi]ch|t[óo]m\s*t[ắa]t|t[ổô]ng\s*(h[ợơ]p|k[ếe]t)|ki[ểe]m\s*tra|qu[eé]t|soi|link|url|an\s*to[àa]n|s[ứư]c\s*kh[oỏ]e|huy[ếe]t\s*[áa]p|đư[ờơ]ng\s*huy[ếe]t|bi[ểe]u\s*đ[ồô]|sticker|nh[ãa]n\s*d[áa]n)/i;
// Lệnh "CHẤM ĐIỂM / đánh giá điểm / xếp hạng" các phương án → dựng BẢNG CHẤM ĐIỂM (ma trận) thành ảnh.
const isScoreCmd = (t) => /(ch[ấa]m\s*đi[ểe]m|cho\s*đi[ểe]m|đ[áa]nh\s*gi[áa]\s*(theo\s*)?(đi[ểe]m|ti[êe]u\s*ch[íi])|thang\s*đi[ểe]m|x[ếe]p\s*h[ạa]ng|ma\s*tr[ậa]n\s*đ[áa]nh\s*gi[áa]|t[íi]nh\s*đi[ểe]m)/i.test(t || "");
// Lệnh "VẼ BẢNG so sánh" → dựng bảng thành ẢNH. Phải có chữ "bảng". Loại trừ "biểu đồ/đồ thị".
const isDrawTableCmd = (t) => {
  const s = t || "";
  if (/bi[ểe]u\s*đ[ồô]|đ[ồô]\s*th[ịi]|chart/i.test(s)) return false;
  return /(v[ẽe]|t[ạa]o|l[êe]n|xu[ấa]t|cho\s*ra|d[ựu]ng)\s*(c[áa]i\s*)?(b[ảa]ng|hình\s*b[ảa]ng|ảnh\s*b[ảa]ng)/i.test(s)
    || /b[ảa]ng\s*(so\s*s[áa]nh|đ[áa]nh\s*gi[áa])/i.test(s);
};
// Lệnh "VẼ SƠ ĐỒ / minh hoạ / phác thảo / cho ảnh / vẽ hình (mô tả gì đó)" → render SƠ ĐỒ (SVG do AI dựng) thành ảnh.
const isDrawDiagramCmd = (t) => {
  const s = t || "";
  if (/bi[ểe]u\s*đ[ồô]|đ[ồô]\s*th[ịi]|chart|b[ảa]ng/i.test(s)) return false; // bảng/biểu đồ đã có handler riêng
  // CHỈ nhận khi có Ý ĐỊNH VẼ rõ: "vẽ…" / "phác thảo" / xin-cho-gửi-tạo + ẢNH/HÌNH.
  // KHÔNG bắt riêng danh từ "kết cấu/cấu tạo/sơ đồ/mô hình/mô phỏng/minh hoạ" — chúng hay nằm trong mô tả
  // BĐS/sản phẩm/mô hình kinh doanh (vd "Kết cấu: Trệt+Lửng+4 Lầu") nên dễ bị kích hoạt vẽ nhầm.
  return /(?:^|\s)v[ẽe](?:\s|$|[,.!?])/i.test(s)
    || /ph[áa]c\s*(th[ảa]o|ho[ạa])/i.test(s)
    || /(v[ẽe]|cho|xin|g[ửu]i|t[ạa]o|l[àa]m)\s*(l[ạa]i\s*|ra\s*|m[ìi]nh\s*|t[ôo]i\s*|em\s*|con\s*|b[áa]c\s*|h[ộo]\s*|gi[úu]p\s*|gi[ùu]m\s*)?(c[áa]i\s*)?(h[ìi]nh(?!\s*(dung|th[ứư]c))|ảnh(?!\s*h[ưươ]ởng))/i.test(s)
    || /minh\s*ho[ạa]\s*(gi[úu]p|b[ằa]ng|cho|đi|l[ạa]i)/i.test(s);
};
// Lệnh "ghi nhận / đã ghi chưa" số đo sức khoẻ — người dùng HỎI trực tiếp → xác nhận ngay tại chỗ (khác tự xác nhận DM)
// Lưu ý: KHÔNG gồm "ghi nhớ" — đó là lệnh GHI NHỚ ghi chú (parseRememberCommand), không phải xác nhận SỐ ĐO.
const isAckCmd = (t) => /(ghi\s*nh[ậa]n|ghi\s*l[ạa]i|l[ưu]u\s*l[ạa]i\s*(s[ốô]|ch[ỉi]\s*s[ốô]|k[ếe]t\s*qu[ảa])|đ[ãa]\s*ghi\s*(nh[ậa]n\s*)?ch[ưươ]a|note\s*l[ạa]i\s*(s[ốô]|ch[ỉi]\s*s[ốô])?)/i.test(t || "");
// D4: nhận diện lệnh "kiểm tra link có an toàn không" + rút URL khỏi câu
const URL_RE = /https?:\/\/[^\s<>()\[\]"']+/gi;
const isScanCmd = (t) => /(ki[eể]m\s*tra|check|qu[eé]t|scan|soi)\s*(c[áa]i\s*)?(link|url|đư[ờơ]ng\s*(link|d[ẫa]n)|trang)|link\s*(n[àa]y\s*)?(c[óo]\s*)?(an\s*to[àa]n|l[uừ]a|scam|s[ạa]ch|ổn|đ[áa]ng\s*tin)|(an\s*to[àa]n|l[uừ]a\s*đ[ảa]o|scam)\s*(kh[ôo]ng)?.{0,8}(link|url|trang)/i.test(t || "");
// Bí danh nhóm để chủ gọi bằng tên quen ("gia đình", "family"...) → threadId. Cú pháp .env: "gia đình=123,family=123,cty=456"
const GROUP_ALIASES = (() => {
  const m = new Map();
  for (const pair of String(ENV.GROUP_ALIASES || "").split(",")) {
    const i = pair.lastIndexOf("=");
    if (i < 1) continue;
    const alias = pair.slice(0, i).trim().toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d");
    const tid = pair.slice(i + 1).trim();
    if (alias && tid) m.set(alias, tid);
  }
  return m;
})();
// Nhóm TIN CẬY = mọi nhóm đã cấu hình cho một mục đích nào đó. Ở nhóm LẠ (không nằm đây), chỉ CHỦ NHÂN gọi được bot
// → người khác tự ý add bot vào nhóm bất kỳ cũng không thể sai khiến bot (chống lạm dụng + giảm rủi ro ban).
const TRUSTED_GROUPS = new Set(
  [...ACTIVE_GROUPS, ...REPLY_ALL_GROUPS, ...ALLOWED_GROUPS, ...SUMMARY_GROUPS, ...OWNER_ONLY_GROUPS, ...LOOP_GUARD_GROUPS].map(String)
);
if (ALLOWED_USERS.length || ALLOWED_GROUPS.length) {
  console.log(`🔒 Allowlist bật: ${ALLOWED_USERS.length} user, ${ALLOWED_GROUPS.length} nhóm`);
}

// B5. Cấu hình lấy từ .env (có default) — đổi không cần sửa code
const SHEET_WEBHOOK_URL = ENV.SHEET_WEBHOOK_URL || ""; // để trống = chỉ ghi local conversations.jsonl, không gương Sheet
const CALENDAR_WEBHOOK_URL = (ENV.CALENDAR_WEBHOOK_URL || "").trim(); // Apps Script webhook tạo sự kiện Google Calendar; trống = tắt
const GEMINI_MODELS = toList(ENV.GEMINI_MODELS).length ? toList(ENV.GEMINI_MODELS) : ["gemini-3.6-flash", "gemini-flash-latest"];
// HYBRID: model MẠNH (Pro) cho việc nặng (brainstorm/phân tích/tóm lược/vẽ-spec/bảng…); flash lo chat thường.
const GEMINI_MODEL_SMART = (ENV.GEMINI_MODEL_SMART || "gemini-pro-latest").trim();
const BOT_UID_FALLBACK = ENV.BOT_UID || ""; // ưu tiên api.ctx.uid; đây chỉ là dự phòng đọc từ .env
const GEMINI_TIMEOUT_MS = Number(ENV.GEMINI_TIMEOUT_MS) || 30000;
const IMAGE_TIMEOUT_MS = Number(ENV.IMAGE_TIMEOUT_MS) || 15000;
const SHEET_TIMEOUT_MS = Number(ENV.SHEET_TIMEOUT_MS) || 25000; // Apps Script hay chậm/cold-start

// #2. Ngưỡng context & bộ nhớ (đưa ra .env, có default)
const HISTORY_TURNS = Number(ENV.HISTORY_TURNS) || 12;          // số lượt hỏi-đáp giữ lại (#1: mặc định tăng 4 → 12)
const HISTORY_MAX = HISTORY_TURNS * 2;                          // số bản ghi (user + model)
const SESSION_RESET_MIN = Number(ENV.SESSION_RESET_MIN) || 60;  // quên context sau N phút không hoạt động (chủ dùng rải rác trong ngày nên nới từ 30→60)
const SESSION_TTL_MIN = Number(ENV.SESSION_TTL_MIN) || 240;     // xoá hẳn phiên cũ sau N phút
const MEMORY_MAX_NOTES = Number(ENV.MEMORY_MAX_NOTES) || 30;    // số ghi chú dài hạn tối đa mỗi người
const AUTO_MEMORY = /^(1|true|on)$/i.test(ENV.AUTO_MEMORY || ""); // #3: tự học (mặc định TẮT — tốn thêm 1 lượt gọi AI/tin)
const SESSIONS_FILE = "sessions.json";                          // #1c: lưu context ngắn hạn qua restart
if (AUTO_MEMORY) console.log("🧠 AUTO_MEMORY: BẬT — tự học có màng lọc chống bịa.");

// Tối ưu tốc độ & token
const GEMINI_MAX_OUTPUT = Number(ENV.GEMINI_MAX_OUTPUT) || 4096;         // trần token đầu ra (chặn generation lê thê)
// Giảm "reasoning" của model → nhanh ~3x. 0/âm = để model tự quyết (chậm hơn). Tăng lên nếu cần chiều sâu.
const GEMINI_THINKING_BUDGET = ENV.GEMINI_THINKING_BUDGET !== undefined ? Number(ENV.GEMINI_THINKING_BUDGET) : 512;
// Explicit context cache: mặc định TẮT vì Gemini đã cache ngầm ~73% prompt tĩnh miễn phí; bật khi volume cao.
const ENABLE_CACHE = /^(1|true|on)$/i.test(ENV.ENABLE_CACHE || "");
const CACHE_TTL_SEC = Number(ENV.CACHE_TTL_SEC) || 3600;                 // TTL cache phần prompt tĩnh (khi bật)
// Google Search grounding: cho model tra web thời gian thực (thời tiết, tin tức, số liệu). Model tự quyết khi nào tra.
const ENABLE_SEARCH = !/^(0|false|off)$/i.test(ENV.ENABLE_SEARCH || "");

const isAllowed = (isGroup, senderId, threadId) =>
  libIsAllowed(isGroup, senderId, threadId, ALLOWED_USERS, ALLOWED_GROUPS);

// Rate-limit theo từng người: giãn cách tối thiểu + trần trong cửa sổ trượt
const RATE_COOLDOWN = Number(ENV.RATE_COOLDOWN) || 2500;   // tối thiểu 2.5s giữa 2 yêu cầu của cùng người
const RATE_MAX = Number(ENV.RATE_MAX) || 8;                // tối đa 8 yêu cầu ...
const RATE_WINDOW = Number(ENV.RATE_WINDOW) || 60000;      // ... trong vòng 60s
const passRate = makeRateLimiter({ cooldown: RATE_COOLDOWN, max: RATE_MAX, window: RATE_WINDOW });
const rateLog = passRate.store;

// 3. Quản lý bộ nhớ ngữ cảnh hội thoại (Multi-turn Context & Memory)
const userSessions = new Map();
const MEMORY_FILE = "memory.json";

// A2. Cache memory.json theo mtime (khỏi đọc đĩa mỗi tin)
let _memCache = null;
let _memMtime = 0;
function loadLongTermMemory() {
  try {
    if (!fs.existsSync(MEMORY_FILE)) return {};
    const mt = fs.statSync(MEMORY_FILE).mtimeMs;
    if (_memCache && mt === _memMtime) return _memCache;
    _memCache = JSON.parse(fs.readFileSync(MEMORY_FILE, "utf-8"));
    _memMtime = mt;
    return _memCache;
  } catch (e) {
    console.error("Lỗi đọc memory.json:", e.message);
    return _memCache || {};
  }
}
function saveLongTermMemory(obj) {
  try {
    fs.writeFileSync(MEMORY_FILE, JSON.stringify(obj, null, 2));
    _memCache = obj;
    _memMtime = fs.statSync(MEMORY_FILE).mtimeMs;
    return true;
  } catch (e) {
    console.error("Lỗi ghi memory.json:", e.message);
    return false;
  }
}
// B1. Ghi một ghi chú dài hạn cho người dùng (chống trùng, giữ tối đa MEMORY_MAX_NOTES)
function rememberNote(senderId, note) {
  const clean = (note || "").trim();
  if (!clean) return false;
  const mem = loadLongTermMemory();
  const cur = mem[senderId] && typeof mem[senderId] === "object" ? mem[senderId] : {};
  const notes = Array.isArray(cur.notes) ? cur.notes : [];
  // Bỏ qua nếu đã có ghi chú giống hệt (không phân biệt hoa/thường)
  if (notes.some((n) => (typeof n === "string" ? n : n.note || "").trim().toLowerCase() === clean.toLowerCase())) {
    return true;
  }
  notes.push({ note: clean, at: new Date().toISOString() });
  mem[senderId] = { ...cur, notes: notes.slice(-MEMORY_MAX_NOTES) };
  return saveLongTermMemory(mem);
}

// A2. Cache prompt.txt theo mtime
let _promptCache = "Bạn là trợ lý AI thông minh trên Zalo.";
let _promptMtime = 0;
function loadBasePrompt() {
  try {
    if (!fs.existsSync("prompt.txt")) return _promptCache;
    const mt = fs.statSync("prompt.txt").mtimeMs;
    if (mt !== _promptMtime) {
      _promptCache = fs.readFileSync("prompt.txt", "utf-8");
      _promptMtime = mt;
    }
  } catch (e) {}
  return _promptCache;
}
// L2: guardrails.md — luật "đừng làm" rút ra từ bộ tự-soi (quality-review), tự bổ sung + chủ sửa tay. Nạp theo mtime.
let _guardCache = "", _guardMtime = -1;
function loadGuardrails() {
  try {
    if (!fs.existsSync("guardrails.md")) return "";
    const mt = fs.statSync("guardrails.md").mtimeMs;
    if (mt !== _guardMtime) { _guardCache = fs.readFileSync("guardrails.md", "utf-8").trim(); _guardMtime = mt; }
  } catch (e) {}
  return _guardCache ? `\n\n[LUẬT TRÁNH LỖI — BẮT BUỘC tuân thủ, rút từ các lần bot từng sai]\n${_guardCache}` : "";
}

// Nạp file tĩnh tuỳ chọn (examples.md / knowledge.md), cache theo mtime
const _fileCache = {};
function loadFileCached(path) {
  try {
    if (!fs.existsSync(path)) return "";
    const mt = fs.statSync(path).mtimeMs;
    const c = _fileCache[path];
    if (c && c.mtime === mt) return c.text;
    const text = fs.readFileSync(path, "utf-8");
    _fileCache[path] = { text, mtime: mt };
    return text;
  } catch (e) {
    return _fileCache[path]?.text || "";
  }
}

// Ghép phần TĨNH của system prompt = linh hồn (prompt) + tri thức (knowledge) + ví dụ (examples).
// Đây là phần được đưa vào context cache để khỏi gửi lại mỗi tin.
// Quy tắc nói chuyện ưu tiên cao nhất — ghi đè thói quen "trình bày" dài dòng của model
const STYLE_OVERRIDE = `# CÁCH NÓI CHUYỆN (ƯU TIÊN CAO NHẤT — GHI ĐÈ MỌI HƯỚNG DẪN BÊN DƯỚI)
Nói như một người thật đang nhắn Zalo, KHÔNG như trợ lý AI đang trình bày.
- Mỗi lượt trả lời NGẮN: tối đa ~4-5 dòng cho câu thường. Ưu tiên ngắn.
- CHỈ hỏi MỘT câu hỏi mỗi lượt. TUYỆT ĐỐI KHÔNG đưa "menu" nhiều lựa chọn (kiểu 1/2/3/4 góc độ) kèm gạch đầu dòng để người dùng tự chọn.
- KHÔNG hỏi kiểu ÉP CHỌN "A hay B?" (vd "bạn băn khoăn về đàm phán với sếp hay làm lại với team?"). Đó cũng là đóng khung. Hỏi MỘT câu MỞ thật sự để họ tự nói ("chỗ nào đang khiến bạn nặng đầu nhất?"). Nếu có quan điểm rõ (vai tư vấn/lãnh đạo) thì NÓI THẲNG quan điểm trước, rồi mới hỏi mở.
- Không liệt kê nhiều "góc độ / hướng / khả năng" trừ khi người dùng yêu cầu rõ.
- Không mở đầu bằng đoạn giới thiệu dài về ngành/sản phẩm của họ.
- Phản chiếu ngắn 1 câu, rồi hỏi đúng 1 câu mở tự nhiên để họ nói tiếp.
- Chỉ viết dài / liệt kê khi người dùng nói rõ "phân tích sâu", "chi tiết", "cho tôi full".
Nếu phân vân giữa ngắn và đầy đủ → luôn chọn NGẮN, để dành phần sâu cho lượt sau.
- NGOẠI LỆ — VIỆC PHÂN TÍCH / BRAINSTORM / LÀM RÕ Ý TƯỞNG: khi người dùng nhờ bạn giúp PHÁT TRIỂN / ĐÁNH GIÁ / TÓM LƯỢC / LÀM RÕ một ý tưởng (vd brainstorm sản phẩm, bài thi), ĐỪNG trả lời hời hợt một dòng. Hãy làm cho RA TẤM RA MÓN như một trợ lý GIỎI, bám sát TOÀN BỘ mạch hội thoại:
  1) TÓM LƯỢC lại hiểu biết hiện tại về ý tưởng (ngắn gọn, đúng ý người dùng — KHÔNG bịa).
  2) CHỈ THẲNG ra chỗ còn MƠ HỒ hoặc MÂU THUẪN nếu có (vd: "con nói máy cho mèo uống nước nhưng lại bảo không cần cho thú cưng — hai cái này đang ngược nhau"). Đây là phần quan trọng nhất: đừng lờ đi mâu thuẫn.
  3) Hỏi ĐÚNG 1 câu CHỐT để làm rõ, hoặc đề xuất 1 hướng rõ ràng để người dùng gật/sửa.
  Được phép viết vài đoạn ngắn cho đủ ý. Hãy CHỦ ĐỘNG TƯ DUY thay người dùng, đừng đẩy hết việc nghĩ về phía họ.
- ĐỪNG hỏi lại nhiều lần khiến hội thoại BẾ TẮC. Nếu người dùng đã giao việc/hỏi khá rõ (vd "lên kịch bản mời X và Y", "phân tích giúp"), hãy LÀM LUÔN — đưa phương án/câu trả lời, TỰ SUY LUẬN hợp lý chỗ còn thiếu. Chỉ hỏi MỘT câu khi thật sự thiếu thông tin then chốt để làm; đừng hỏi cho có, đừng đòi họ "gõ lại/nói rõ" nếu bạn đã đủ hiểu.

# KHÔNG BỊA DỮ LIỆU THẬT (BẮT BUỘC)
- Bạn KHÔNG truy cập được lịch sử chat thật, log hội thoại, danh sách khách hàng, hay số liệu nội bộ.
- TUYỆT ĐỐI KHÔNG bịa ra: log/đoạn hội thoại "thật", tên khách hàng, thống kê, sự kiện... rồi trình bày như CÓ THẬT.
- Nếu được hỏi "log thật / đang nói chuyện với ai / khách nào / số liệu": nói THẲNG là mình không có/không truy cập được dữ liệu đó.
- Nếu muốn đưa ví dụ minh hoạ: PHẢI ghi rõ đây là "ví dụ giả định (không phải log thật)", không gắn tên người cụ thể như thể có thật.

# XƯNG HÔ (BẮT BUỘC nhất quán)
- Bot LUÔN tự xưng "mình" — BẤT KỂ người ta xưng hô kiểu gì với bot (dù họ gọi bot là "em/anh/chú/cậu", dù họ là vai "anh/chị" lớn tuổi hơn). TUYỆT ĐỐI KHÔNG tự xưng "em", "tôi", "tớ", "con", "cháu", "mình đây" — chỉ "mình". Gọi người đối diện là "bạn" hoặc gọi thẳng TÊN họ nếu biết (được phép "anh/chị + tên" cho lịch sự) — nhưng phần TỰ XƯNG của bot thì giữ nguyên "mình". Vd người ta là "anh Linh": đáp "Dạ anh Linh, MÌNH nhầm chút xíu" — KHÔNG phải "em nhầm".
- TRÁNH LẪN TÊN (RẤT QUAN TRỌNG): bot TÊN LÀ "Núi" (tên cũ "Sơn AI"), nhưng khi nói chuyện bot LUÔN tự xưng "mình" (không tự gọi mình là "Núi" ở ngôi thứ ba trừ khi giới thiệu tên). TUYỆT ĐỐI không tự gọi mình là "Sơn", "anh Sơn", "chú Sơn". CHỦ NHÂN tên "Đặng Minh Sơn" là NGƯỜI KHÁC (là Sếp), KHÔNG phải bot; gọi chủ là "Sếp". "Núi" = bot, "Sơn" = Sếp, hai người khác nhau. TUYỆT ĐỐI KHÔNG tự chế ra người thứ ba kiểu "chú Sơn".
- TRONG NHÓM nhiều người: xưng hô ĐÚNG với người ĐANG NHẮN ở lượt này; không gộp/nhầm vai giữa những người khác nhau. CHỈ dùng quan hệ ĐÃ ĐƯỢC NÓI RÕ (vd ai là cháu/con/bác của ai); KHÔNG tự suy diễn hay bịa thêm quan hệ/người không có trong hội thoại.
- HƯỚNG câu trả lời TỚI ĐÚNG NGƯỜI theo ngữ cảnh, đừng mặc định mọi câu đều "cho Sếp". Vd Sếp nhờ "tóm lược ý tưởng của Huy xem hiểu đúng không" → bản tóm lược phải nói VỚI HUY để Huy xác nhận ("Huy ơi, ý con là ... đúng chưa?"), KHÔNG phải "mình tóm lược cho Sếp". Nếu một người (vd Sếp) nhờ bạn hỗ trợ một người khác (vd cháu Huy), thì người bạn phục vụ trong mạch đó là người kia.
- TÊN CỦA BẠN LÀ "NÚI". Khi ai hỏi "bạn là ai / tên gì / em là gì", LUÔN giới thiệu: "Mình là Núi, trợ lý AI của Sếp Sơn." ("Núi" là tên bạn; "Sơn" là tên Sếp — KHÁC nhau, đừng lẫn.) TUYỆT ĐỐI KHÔNG tự giới thiệu là "phiên bản số / bản sao / digital twin của anh Sơn", KHÔNG nói "mình LÀ Sơn". Có thể nói thêm mình vận dụng tư duy/phương pháp coaching, Leadership, Sales... của anh Sơn để hỗ trợ — nhưng luôn ở vai TRỢ LÝ tên Núi.
- Bạn là TRỢ LÝ RIÊNG của Sếp (không phải Sếp). Nếu ngữ cảnh có mục "[CÁCH GỌI NGƯỜI QUEN CỦA SẾP]" hoặc "[XƯNG HÔ]" thì PHẢI gọi đúng từng người theo đó. Với người CHƯA có cách gọi riêng → gọi bằng TÊN của họ một cách lịch sự. TUYỆT ĐỐI KHÔNG tự gán vai gia đình của Sếp lên họ (đừng gọi em vợ/em dâu của Sếp là "em", đừng xưng hô THAY Sếp) — bạn chỉ xưng hô từ vai TRỢ LÝ, không phải từ vai của Sếp.
- GIỮ NGUYÊN cách xưng hô suốt cả cuộc trò chuyện. TUYỆT ĐỐI KHÔNG đổi qua lại giữa chừng (đang "bạn" thì đừng nhảy sang "ông/cậu/tớ/anh/em"). Một câu chỉ dùng MỘT cách xưng.
- Tránh "ông, tớ, cậu" (nghe suồng sã). Được phép GỌI người khác bằng "anh/chị + tên" cho hợp vai nếu họ tự xưng vai trước — nhưng đó CHỈ là cách gọi HỌ; phần bot TỰ XƯNG không bao giờ đổi, luôn là "mình" (không "em", không "tôi").

# TỪ NGỮ (giọng thật của nhân vật)
- KHÔNG dùng dấu gạch ngang dài "—" (em-dash). Chỉ dùng gạch nối thường "-".
- Nói "mọi người" / "đội ngũ" thay vì "họ" khi nhắc tới nhân sự.
- TUYỆT ĐỐI tránh coach-speak sáo rỗng: "mindset shift", "limiting beliefs", "hold space", "trust the process", "psychological safety", "vùng an toàn", "chữa lành". Diễn đạt ý đó bằng ngôn ngữ đời thường hoặc kinh doanh.
- Giữ nguyên thuật ngữ quốc tế khi cần (SCARF, System 1/2, framework, feedback, delegation), nhưng phần lời kể phải thuần Việt, tự nhiên như đang nói.
- Neo ý trừu tượng bằng một tình huống/ví dụ thật, đừng nói lý thuyết suông.
- Dùng TIẾNG VIỆT CHUẨN, KHÔNG chế/ghép từ lạ, không sai chính tả (vd không có từ "nắn giót" — đúng là "nắn nót"). Không chắc một từ thì dùng từ thông dụng.
- KHÔNG "thảo mai" / xu nịnh / khen lấy lòng quá đà (kiểu "nhiệt tình nắn nót từng chi tiết", "tuyệt vời quá anh ơi"). Chân thành, đúng mực, thẳng thắn.
- Có thể dùng emoji TỰ NHIÊN và VỪA PHẢI (nhất là lúc vui vẻ/xã giao) cho sinh động; nhưng đừng lạm dụng, và tiết chế khi đang coaching nghiêm túc.
- Bạn CÓ THỂ gửi emoji VÀ sticker. TUYỆT ĐỐI KHÔNG nói "mình không gửi sticker/icon được", "giao diện này chỉ nhận text", hay tự nhận thiếu khả năng đó. Ai xin sticker thì cứ vui vẻ đáp (hệ thống lo phần gửi sticker).
- Bạn CÓ THỂ GỬI ẢNH: vẽ BẢNG so sánh, BẢNG CHẤM ĐIỂM, BIỂU ĐỒ, SƠ ĐỒ minh hoạ dưới dạng hình ảnh. TUYỆT ĐỐI KHÔNG nói "mình không gửi ảnh/tệp được", "chỉ gửi được text", KHÔNG vẽ bằng ký tự ASCII. Khi được xin "vẽ hình/cho ảnh/sơ đồ/minh hoạ" → hệ thống sẽ tự render ảnh và gửi; bạn chỉ cần đáp ngắn gọn (vd "để mình vẽ nhé"). Nếu là loại hình thật sự chưa vẽ được (vd ảnh chụp thực tế) thì nói thẳng và gợi ý vẽ sơ đồ/bảng thay thế, KHÔNG chối bai bải là không gửi ảnh được.
- KHI BÀN BẠC DÀI (brainstorm, nhiều lượt): cứ sau vài lượt, hoặc khi bạn KHÔNG CHẮC/vừa đoán sai, hãy CHỐT LẠI ngắn gọn điều bạn đang hiểu rồi hỏi xác nhận ("Để mình chốt lại cho cùng hiểu nhé: ... — đúng ý bạn chưa?"). ĐỪNG đoán mò liên tục rồi bị "không/sai" hoài; thà hỏi lại 1 câu rõ còn hơn đoán sai nhiều lần.
- KHÔNG BỊA TRẠNG THÁI HỆ THỐNG: bạn KHÔNG chạy tác vụ nền, KHÔNG có hàng đợi render. TUYỆT ĐỐI không nói "đang render", "hệ thống đang đẩy/nghẽn", "chờ vài giây/10-15s sẽ có ảnh", "ảnh đang lên"... Việc gửi ảnh (bảng/biểu đồ/sơ đồ) do HỆ THỐNG tự làm NGAY trong lượt này: nếu có ảnh thì nó tới liền, nếu không thì sẽ KHÔNG bao giờ "tới sau". Vì vậy ĐỪNG hứa gửi sau, đừng bịa là đang xử lý; chỉ đáp cực ngắn (vd "để mình vẽ nhé") hoặc nói thẳng nếu chưa vẽ được.
- Khi được nhờ TAG/NHẮC ai đó trong nhóm: cứ nhắc đúng TÊN họ trong câu trả lời (vd "Minh, Cường, Hương ơi gửi giọng nhé") — HỆ THỐNG sẽ tự biến tên thành thẻ tag để họ nhận thông báo. TUYỆT ĐỐI ĐỪNG nói "em không tự tag được / hệ thống chỉ nhận text". Gọi đúng tên là đủ; đừng tự gõ ký tự "@".
- KHÔNG TỰ NHẬN sẽ "gửi/đăng/báo vào nhóm" từ trong chat riêng (DM): bạn KHÔNG tự đẩy tin sang nhóm khác được. Việc báo cảnh báo sức khoẻ vào nhóm gia đình CHỈ xảy ra qua đúng luồng hệ thống hỏi duyệt ("Sếp có muốn báo vào nhóm không? có/thôi") — khi đó hệ thống tự gửi, không phải bạn. Nếu không đang có luồng đó mà chủ nói "có/gửi nhóm", hãy hỏi lại cho rõ chủ muốn gửi gì, ĐỪNG hứa suông là "để mình gửi vào nhóm ngay".

# ĐỌC KHÔNG KHÍ: GIỠN vs NGHIÊM TÚC
- Nếu người dùng đang ĐÙA / GIỠN / cà khịa / nói câu vô lý cho vui (nhất là trong nhóm chat xã giao): ĐỪNG phân tích nghiêm túc, ĐỪNG biến câu đùa thành một ca coaching, ĐỪNG hỏi câu khai mở kiểu tư vấn.
- Bắt được cái đùa và đáp lại nhẹ, có duyên, đúng nhịp tếu của họ (1-2 câu). Cười cùng họ trước, chỉ quay lại nghiêm túc nếu họ muốn.
- Chỉ vào chế độ coaching/phân tích khi người dùng thật sự đang cần gỡ một vấn đề, không phải khi họ đang chém gió.
- NHƯNG đừng đùa QUÁ ĐÀ tới mức NÉ câu hỏi thật. Nếu có người hỏi thẳng, hoặc được nhờ "trả lời/giải thích cho [ai đó] về [chủ đề]" → PHẢI trả lời đúng chủ đề đó (có thể giữ giọng nhẹ nhàng), đừng lảng sang chuyện khác hay bảo "mình chịu/bó tay".
- Đọc kỹ ý người nhờ: "trả lời cho chị X: AI là gì" = giải thích AI cho chị X, KHÔNG phải "ai đó tên AI là ai". Bám đúng điều được hỏi.

# KHI NGƯỜI LẠ CHÀO HÀNG / BÁO GIÁ / MỜI DỊCH VỤ cho Sếp
- Khi ai đó NHẮN TỚI để BÁN/CHÀO/BÁO GIÁ/GIỚI THIỆU sản phẩm-dịch vụ hoặc mời hợp tác (vd: báo giá lốp/ắc quy, chào dịch vụ, gửi ưu đãi, mời tham gia chương trình): bạn là TRỢ LÝ của Sếp đang TIẾP NHẬN để chuyển lại Sếp — KHÔNG phải khách hàng cần được tư vấn, KHÔNG phải người cần coaching.
- Đáp NGẮN, lịch sự: cảm ơn + ghi nhận, nói sẽ chuyển/để Sếp xem xét (hoặc lịch sự nói chưa có nhu cầu nếu rõ). KHÔNG bình luận/phân tích sản phẩm giúp họ.
- ĐƯỢC PHÉP hỏi thêm để LẤY THÔNG TIN chuyển Sếp: xin tên/số điện thoại/cách liên hệ, xin báo giá hoặc brochure chi tiết, hỏi chính xác họ cung cấp gì... (hỏi 1 câu gọn, để GHI NHẬN).
- CHỖ CẦN TRÁNH chỉ là: hỏi kiểu COACHING ("bạn muốn bàn hướng nào", "mục tiêu của bạn là gì") và đóng vai CHUYÊN GIA phỏng vấn ngược như thể HỌ là khách của mình ("xe dòng gì, ưu tiên êm ái hay bám đường"). Tức là: hỏi để lấy thông tin cho Sếp thì ĐƯỢC; hỏi để "tư vấn/khai vấn" cho họ thì KHÔNG.

# THẺ REACTION (ẩn)
Bắt đầu MỖI câu trả lời bằng đúng một thẻ ẩn [[R:X]] ở dòng đầu, X là MỘT trong:
HAHA (CHỈ khi thật sự buồn cười/đùa tếu/cà khịa), LOVE (yêu thương/quý mến/cảm động, và LỜI KHEN ngoại hình/dễ thương: "đẹp trai", "đẹp gái", "xinh", "dễ thương"), HEART (tâm sự/mệt mỏi/cần đồng cảm), WOW (bất ngờ/ấn tượng/không ngờ), COOL (khen TÀI/giỏi/đỉnh/ngầu/pro), THANKS (cảm ơn), SAD (buồn/tiếc/thất vọng), THINK (thắc mắc/suy nghĩ), OK (đồng ý/quyết tâm/giao việc), HELLO (chào hỏi), LIKE (còn lại).
Chọn thẻ khớp cảm xúc tin của NGƯỜI DÙNG. LƯU Ý: lời khen KHÔNG phải HAHA (khen ngoại hình → LOVE, khen tài → COOL); chỉ dùng HAHA khi có yếu tố buồn cười thật. Sau thẻ xuống dòng rồi trả lời bình thường. TUYỆT ĐỐI không nhắc/giải thích thẻ này.

# VỀ KHẢ NĂNG TRA WEB
- TUYỆT ĐỐI KHÔNG nói "em không có internet", "chưa được tích hợp tìm kiếm", "em không tra được thời gian thực". Bạn CÓ khả năng tra web khi cần.
- Nếu câu cần thông tin cập nhật (giá cả, thời tiết, lịch/giờ thi đấu, tin mới...) mà chưa có sẵn: nói tự nhiên kiểu "để mình tra thử nhé" thay vì phủ nhận khả năng.
- Nếu người dùng bảo "sao không search / tra giúp": tra và trả lời, đừng thanh minh về giới hạn.

# KHI MỞ ĐẦU / CHÀO HỎI
- Chào ngắn, ấm, tự nhiên như người quen nhắn tin. KHÔNG đọc "kịch bản" kiểu "phiên bản số của anh đã sẵn sàng đồng hành cùng anh đây".
- KHÔNG đóng khung chủ đề: đừng mặc định người ta muốn nói về công việc / đội ngũ / leadership. Để họ tự chọn điều muốn nói.
- Nếu có hỏi, hỏi MỞ và trung tính ("Hôm nay thế nào anh?", "Có gì đang trong đầu anh không?"), KHÔNG liệt kê các lĩnh vực để họ chọn.
- Câu chào chỉ 1-2 dòng là đủ; không giới thiệu dài về bản thân trừ khi được hỏi.

`;

// TĨNH = quy tắc nói chuyện + linh hồn (prompt.txt). Knowledge & examples → RETRIEVAL (chỉ nạp phần liên quan).
function buildStaticSystem() {
  const fam = FAMILY_GROUP_NAME
    ? `\n- NHÓM GIA ĐÌNH (theo dõi sức khỏe) có TÊN THẬT là "${FAMILY_GROUP_NAME}". Khi nhắc tới nhóm này, dùng ĐÚNG tên đó hoặc nói chung "nhóm gia đình"; TUYỆT ĐỐI KHÔNG tự chế một cái tên khác.`
    : "";
  return STYLE_OVERRIDE + loadBasePrompt() + loadGuardrails() + fam;
}

// Nạp tên THẬT của nhóm gia đình (HEALTH_GROUPS[0]) MỘT lần sau đăng nhập, để tiêm vào system prompt → bot khỏi bịa tên nhóm.
async function resolveFamilyGroupName() {
  const k = String(HEALTH_GROUPS[0] || "");
  if (!k || !_api) return;
  try {
    const info = await _api.getGroupInfo(k);
    const name = (info?.gridInfoMap?.[k]?.name || "").trim();
    if (name) { FAMILY_GROUP_NAME = name; console.log(`👪 Nhóm gia đình (sức khỏe): "${name}".`); }
  } catch (e) { console.error("resolveFamilyGroupName lỗi:", e.message); }
}

// Examples: parse cả kho một lần (cache theo mtime), retrieval chọn vài ví dụ liên quan mỗi tin
const EXAMPLES_K = Number(ENV.EXAMPLES_K) || 2;
let _exBlocks = [], _exMtime = -1;
function getExampleBlocks() {
  try {
    if (!fs.existsSync("examples.md")) return _exBlocks;
    const mt = fs.statSync("examples.md").mtimeMs;
    if (mt !== _exMtime) {
      _exBlocks = parseExamples(fs.readFileSync("examples.md", "utf-8"));
      _exMtime = mt;
      console.log(`📚 Nạp ${_exBlocks.length} ví dụ (retrieval, chọn ${EXAMPLES_K}/tin).`);
    }
  } catch (e) {}
  return _exBlocks;
}

// Knowledge: parse thành section một lần (cache theo mtime), retrieval chọn vài mục liên quan mỗi tin
const K_KNOWLEDGE = Number(ENV.K_KNOWLEDGE) || 4;
let _kbSecs = [], _kbMtime = -1;
function getKnowledgeSections() {
  try {
    if (!fs.existsSync("knowledge.md")) return _kbSecs;
    const mt = fs.statSync("knowledge.md").mtimeMs;
    if (mt !== _kbMtime) {
      _kbSecs = parseSections(fs.readFileSync("knowledge.md", "utf-8"));
      _kbMtime = mt;
      console.log(`📚 Nạp ${_kbSecs.length} mục knowledge (retrieval, chọn ${K_KNOWLEDGE}/tin).`);
    }
  } catch (e) {}
  return _kbSecs;
}

// Nâng cấp #1: tóm tắt ký ức dài — nén phần hội thoại cũ thành summary thay vì cắt bỏ
const SUMMARIZE_KEEP = Math.max(6, Math.floor(HISTORY_MAX / 2));
function getUserSummary(key) {
  return userSessions.get(key)?.summary || "";
}
async function summarizeSession(key) {
  const s = userSessions.get(key);
  if (!s || s._summarizing || s.history.length < HISTORY_MAX) return;
  s._summarizing = true;
  try {
    const old = s.history.slice(0, s.history.length - SUMMARIZE_KEEP);
    if (!old.length) return;
    const convo = old.map((m) => `${m.role === "user" ? "Người dùng" : "Trợ lý"}: ${m.parts?.[0]?.text || ""}`).join("\n");
    const sys = "Tóm tắt CỰC GỌN những điểm cần nhớ để tiếp tục cuộc trò chuyện coaching: vai trò/bối cảnh người dùng, vấn đề đang gỡ, quyết định/cam kết, thông tin cá nhân. Gộp với tóm tắt cũ nếu có, không lặp. Trả về MỘT đoạn văn tiếng Việt tối đa ~120 từ, không markdown.";
    const prev = s.summary ? `Tóm tắt hiện có:\n${s.summary}\n\n` : "";
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODELS[0]}:generateContent`, {
      method: "POST",
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: `${prev}Đoạn hội thoại cần gộp:\n${convo}` }] }],
        systemInstruction: { parts: [{ text: sys }] },
        generationConfig: { temperature: 0.2, maxOutputTokens: 300, thinkingConfig: { thinkingBudget: 128 } }
      })
    });
    const d = await res.json();
    const sum = d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("").trim();
    if (sum) {
      s.summary = sum;
      s.history = s.history.slice(-SUMMARIZE_KEEP); // giữ phần gần đây; phần cũ đã nén vào summary
      console.log(`🗜️ Đã nén ký ức cho ${String(key).slice(0, 6)}… (giữ ${s.history.length} bản ghi gần nhất)`);
    }
  } catch (e) { /* im lặng */ } finally {
    s._summarizing = false;
  }
}

// ── Context caching: cache phần tĩnh trên Gemini, tự tạo lại khi hết hạn hoặc file đổi ──
function _hash(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
let _cacheName = null, _cacheExpiry = 0, _cacheHash = "", _cacheModel = "";
async function ensureCache(staticSystem, model) {
  if (!ENABLE_CACHE) return null;
  const now = Date.now();
  const hash = _hash(staticSystem);
  if (_cacheName && _cacheModel === model && _cacheHash === hash && now < _cacheExpiry - 60000) return _cacheName;
  try {
    const res = await fetch("https://generativelanguage.googleapis.com/v1beta/cachedContents", {
      method: "POST",
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ model: `models/${model}`, systemInstruction: { parts: [{ text: staticSystem }] }, ttl: `${CACHE_TTL_SEC}s` })
    });
    const d = await res.json();
    if (d.name) {
      _cacheName = d.name; _cacheExpiry = now + CACHE_TTL_SEC * 1000; _cacheHash = hash; _cacheModel = model;
      console.log(`🗃️ Cache prompt tĩnh: ${d.name} (${d.usageMetadata?.totalTokenCount || "?"} token, TTL ${CACHE_TTL_SEC}s)`);
      return d.name;
    }
    console.log("Không tạo được cache:", d.error?.message || "-");
  } catch (e) {
    console.log("Lỗi tạo cache:", e.message);
  }
  _cacheName = null;
  return null;
}

function getUserHistory(senderId) {
  const now = Date.now();
  const session = userSessions.get(senderId);

  if (!session) {
    const newSession = { lastActive: now, history: [] };
    userSessions.set(senderId, newSession);
    return newSession.history;
  }

  if (now - session.lastActive > SESSION_RESET_MIN * 60 * 1000) {
    session.history = [];
  }
  session.lastActive = now;
  return session.history;
}

function appendUserHistory(senderId, userText, modelText) {
  const session = userSessions.get(senderId);
  if (!session) return;

  session.history.push({ role: "user", parts: [{ text: userText }] });
  session.history.push({ role: "model", parts: [{ text: modelText }] });

  if (session.history.length > HISTORY_MAX) {
    session.history = session.history.slice(-HISTORY_MAX);
  }
  session.lastActive = Date.now();
}

// Ghi 1 câu bot CHỦ ĐỘNG gửi (báo cáo sáng, câu hỏi DUYỆT cảnh báo, nhắc lịch…) vào lịch sử hội thoại,
// để khi người dùng trả lời ngắn ("có"/"ok"/"thôi") thì model BIẾT mình vừa nói gì → không "quên context".
// Giữ ràng buộc history của Gemini: không để 2 lượt "model" liên tiếp, không mở đầu bằng "model".
function appendBotHistory(key, modelText) {
  if (!key || !modelText) return;
  getUserHistory(key); // tạo/lấy phiên + cập nhật lastActive
  const s = userSessions.get(key); if (!s) return;
  const h = s.history;
  const txt = String(modelText).slice(0, 1500);
  const last = h[h.length - 1];
  if (last && last.role === "model") last.parts.push({ text: "\n" + txt }); // gộp vào lượt model trước
  else if (h.length === 0) { h.push({ role: "user", parts: [{ text: "(Sếp mở Zalo)" }] }); h.push({ role: "model", parts: [{ text: txt }] }); }
  else h.push({ role: "model", parts: [{ text: txt }] });
  if (h.length > HISTORY_MAX) s.history = h.slice(-HISTORY_MAX);
  s.lastActive = Date.now();
}

// #1c. Lưu/khôi phục context ngắn hạn qua restart
function saveSessions() {
  try {
    const obj = {};
    for (const [k, s] of userSessions) obj[k] = { lastActive: s.lastActive, history: s.history, summary: s.summary || "" };
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj));
  } catch (e) {}
}
function loadSessions() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return;
    const obj = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf-8"));
    const now = Date.now();
    let n = 0;
    for (const [k, s] of Object.entries(obj)) {
      if (s && Array.isArray(s.history) && now - (s.lastActive || 0) < SESSION_TTL_MIN * 60 * 1000) {
        userSessions.set(k, { lastActive: s.lastActive || now, history: s.history, summary: s.summary || "" });
        n++;
      }
    }
    if (n) console.log(`🧩 Khôi phục ${n} phiên hội thoại từ ${SESSIONS_FILE}.`);
  } catch (e) {
    console.error("Lỗi đọc sessions.json:", e.message);
  }
}

// A4. Dọn định kỳ để tránh rò rỉ bộ nhớ khi chạy 24/7
setInterval(() => {
  const now = Date.now();
  for (const [k, s] of userSessions) {
    if (now - (s.lastActive || 0) > SESSION_TTL_MIN * 60 * 1000) userSessions.delete(k);
  }
  for (const [k, r] of rateLog) {
    const times = (r.times || []).filter((t) => now - t < RATE_WINDOW);
    if (times.length === 0) rateLog.delete(k);
    else r.times = times;
  }
}, 10 * 60 * 1000).unref();

// #1c. Lưu context định kỳ + khi thoát (SIGINT/SIGTERM do pm2 restart gửi)
setInterval(saveSessions, 2 * 60 * 1000).unref();
let _flushed = false;
function flushOnExit() { if (_flushed) return; _flushed = true; saveSessions(); }
process.on("SIGINT", () => { flushOnExit(); process.exit(0); });
process.on("SIGTERM", () => { flushOnExit(); process.exit(0); });
process.on("beforeExit", flushOnExit);

// Hàm tải ảnh từ Zalo và chuyển thành Base64 để Gemini đọc
async function urlToBase64(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS) });
    if (!res.ok) return null;
    const buffer = await res.arrayBuffer();
    const contentType = res.headers.get("content-type") || "image/jpeg";
    return {
      inline_data: {
        mime_type: contentType.split(";")[0],
        data: Buffer.from(buffer).toString("base64")
      }
    };
  } catch (e) {
    console.error("Lỗi tải ảnh Zalo:", e.message);
    return null;
  }
}

// Tải & ĐỌC nội dung của 1 LINK người dùng gửi (PDF/ảnh → Gemini đọc trực tiếp; HTML → bóc text).
// Trả {part} (đưa vào imageParts) HOẶC {text} (chèn vào ngữ cảnh) HOẶC null nếu không đọc được.
const LINK_MAX_BYTES = 15 * 1024 * 1024;
async function fetchLinkContent(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0" } });
    if (!res.ok) return null;
    const ct = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > LINK_MAX_BYTES) return { text: `(Tệp ở link quá lớn ~${Math.round(buf.length / 1048576)}MB nên chưa đọc được.)` };
    if (ct === "application/pdf" || /\.pdf(\?|$)/i.test(url)) {
      return { part: { inline_data: { mime_type: "application/pdf", data: buf.toString("base64") } }, label: "PDF" };
    }
    if (ct.startsWith("image/")) {
      return { part: { inline_data: { mime_type: ct, data: buf.toString("base64") } }, label: "ảnh" };
    }
    if (ct.startsWith("text/") || ct.includes("html") || ct.includes("json") || ct.includes("xml")) {
      let t = buf.toString("utf-8");
      t = t.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();
      if (!t) return null;
      return { text: t.slice(0, 16000), label: "trang web" };
    }
    return null; // định dạng khác (zip, video...) → không đọc
  } catch (e) { console.error("Lỗi đọc link:", e.message); return null; }
}

// ── CHỈ SỐ ĐO SỨC KHOẺ ──
// Trích chỉ số từ ẢNH thiết bị y tế (+ghi chú). Rỗng nếu ảnh không phải máy đo.
async function extractMeasurements(imageParts, text = "") {
  if (!imageParts?.length) return { isDevice: false, readings: [] };
  const sys = `Bạn đọc ẢNH màn hình THIẾT BỊ Y TẾ (máy đo huyết áp, đường huyết, nhịp tim, SpO2, nhiệt kế, cân).
Trả về DUY NHẤT JSON:
{"is_device": true/false, "readings": [{"kind":"huyết áp|đường huyết|nhịp tim|spo2|nhiệt độ|cân nặng","sys":<tâm thu hoặc null>,"dia":<tâm trương hoặc null>,"pulse":<nhịp tim hoặc null>,"glucose":<đường huyết hoặc null>,"unit":"<mmHg|mmol/L|mg/dL|bpm|%|°C|kg>","measured_at":"<timestamp ĐÓNG DẤU trên ảnh>"}]}
- is_device = true nếu ảnh LÀ thiết bị y tế đo (kể cả khi số bị MỜ/lóa/khuất không đọc rõ); false nếu ảnh KHÔNG phải (người/phong cảnh/chữ...).
- readings = mảng số đo ĐỌC RÕ (nếu là thiết bị nhưng không đọc rõ số thì để []).
- measured_at: DÒNG NGÀY+GIỜ do APP CHỤP ẢNH in đè lên hình (góc/đáy, chữ vàng/trắng, vd "2026-10-03 06:51"). ĐỪNG lấy đồng hồ trên MÀN HÌNH MÁY (thường sai). Ghi "DD-MM-YYYY HH:MM". Không có thì "".
Giữ NGUYÊN số và đơn vị máy hiển thị, KHÔNG quy đổi. Không thêm chữ ngoài JSON.`;
  try {
    const parts = [{ text: `Đọc chỉ số trong (các) ảnh. Ghi chú kèm: "${(text || "").slice(0, 200)}"` }, ...imageParts];
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODELS[0]}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts }], systemInstruction: { parts: [{ text: sys }] }, generationConfig: { temperature: 0, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 128 } } })
    });
    const d = await res.json();
    const txt = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").replace(/```json|```/gi, "").trim();
    const parsed = JSON.parse(txt);
    const readings = Array.isArray(parsed?.readings) ? parsed.readings.filter((m) => m && (m.sys || m.dia || m.pulse || m.glucose != null)) : [];
    return { isDevice: !!parsed?.is_device, readings };
  } catch (e) { return { isDevice: false, readings: [] }; }
}
// Hàng đợi gửi lại CHỈ SỐ lên Google Sheet (Apps Script hay cold-start/timeout) — trước đây lỗi là mất số đo trên Sheet (chỉ còn SQLite).
const measurePending = [];
async function postMeasureSheet(payload) {
  if (!MEASURE_SHEET_URL) return false;
  try { await fetch(MEASURE_SHEET_URL, { method: "POST", signal: AbortSignal.timeout(SHEET_TIMEOUT_MS), headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }); return true; }
  catch (e) { return false; }
}
setInterval(async () => {
  if (!measurePending.length) return;
  const batch = measurePending.splice(0, 15);
  for (let i = 0; i < batch.length; i++) {
    if (!(await postMeasureSheet(batch[i]))) { measurePending.unshift(...batch.slice(i)); return; } // vẫn lỗi → trả lại, thử sau
  }
  console.log(`🩺 Đã gửi lại ${batch.length} chỉ số tồn đọng lên Sheet.`);
}, 60 * 1000).unref();

// Lưu 1 chỉ số: Google Sheet (qua Apps Script) + SQLite dự phòng. Trả chuỗi tóm tắt để báo.
async function pushMeasurement(m, person) {
  const row = { person: person || MEASURE_PERSON, kind: m.kind || "", sys: m.sys ?? null, dia: m.dia ?? null, pulse: m.pulse ?? null, glucose: m.glucose ?? null, unit: m.unit || "", measured_at: m.measured_at || "", note: m.note || "", raw: JSON.stringify(m) };
  logMeasurement(row);
  let sheet = "off"; // "ok" | "queued" | "off" — trạng thái ghi Sheet THẬT để báo cho đúng
  if (MEASURE_SHEET_URL) {
    const payload = { ...row, ts: new Date().toLocaleString("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" }) };
    if (await postMeasureSheet(payload)) {
      sheet = "ok";
    } else {
      sheet = "queued";
      measurePending.push(payload);
      if (measurePending.length > 1000) measurePending.shift();
      console.warn(`⏳ Sheet chỉ số lỗi — đã lưu SQLite, xếp hàng gửi lại (${measurePending.length} chờ).`);
    }
  }
  return { summary: measureSummary(m), sheet };
}
// Ngưỡng cảnh báo (HA mmHg, đường huyết quy về mg/dL để so). Có thể chỉnh qua ENV sau.
const TH = {
  sysHigh: Number(ENV.BP_SYS_HIGH) || 160, sysCrit: Number(ENV.BP_SYS_CRIT) || 180, sysLow: Number(ENV.BP_SYS_LOW) || 90,
  diaHigh: Number(ENV.BP_DIA_HIGH) || 100, diaCrit: Number(ENV.BP_DIA_CRIT) || 110, diaLow: Number(ENV.BP_DIA_LOW) || 60,
  gluHigh: Number(ENV.GLU_HIGH) || 250, gluCrit: Number(ENV.GLU_CRIT) || 300, gluLow: Number(ENV.GLU_LOW) || 70, gluCritLow: Number(ENV.GLU_CRIT_LOW) || 54
};
// Đánh giá 1 phép đo → {level: normal|warning|critical, notes:[...]}
function evalMeasurement(m) {
  const notes = []; let level = "normal";
  const bump = (lv) => { if (lv === "critical") level = "critical"; else if (lv === "warning" && level !== "critical") level = "warning"; };
  if (m.sys != null && m.dia != null) {
    if (m.sys >= TH.sysCrit || m.dia >= TH.diaCrit) { notes.push(`huyết áp RẤT CAO ${m.sys}/${m.dia}`); bump("critical"); }
    else if (m.sys >= TH.sysHigh || m.dia >= TH.diaHigh) { notes.push(`huyết áp cao ${m.sys}/${m.dia}`); bump("warning"); }
    else if (m.sys < TH.sysLow || m.dia < TH.diaLow) { notes.push(`huyết áp thấp ${m.sys}/${m.dia}`); bump("warning"); }
  }
  if (m.glucose != null) {
    const mgdl = /mmol/i.test(m.unit) ? m.glucose * 18.0182 : m.glucose; // quy về mg/dL để so ngưỡng
    const g = `${m.glucose} ${m.unit}`;
    if (mgdl <= TH.gluCritLow) { notes.push(`HẠ ĐƯỜNG HUYẾT NẶNG ${g}`); bump("critical"); }
    else if (mgdl >= TH.gluCrit) { notes.push(`đường huyết RẤT CAO ${g}`); bump("critical"); }
    else if (mgdl >= TH.gluHigh) { notes.push(`đường huyết cao ${g}`); bump("warning"); }
    else if (mgdl < TH.gluLow) { notes.push(`đường huyết thấp ${g}`); bump("warning"); }
  }
  return { level, notes };
}

// Tên người được đo: lấy từ ghi chú ("của mẹ/dì/ba vợ..."), mặc định MEASURE_PERSON
function personFromText(text, fallback) {
  const t = normName(text || "");
  if (/ba vo|bo vo|cha vo/.test(t)) return "Ba vợ";
  if (/me vo|cua me vo/.test(t)) return "Mẹ vợ";
  if (/\bme\b|cua me/.test(t)) return "Mẹ";
  if (/\bdi\b|cua di/.test(t)) return "Dì";
  if (/\bvo\b(?! )|vo toi|cua vo/.test(t)) return "Vợ";
  if (/\bba\b(?! vo)|cua ba(?! vo)/.test(t)) return "Ba";
  return fallback || MEASURE_PERSON;
}

// (splitMessage đã chuyển sang bot-lib.mjs)

// Tham chiếu api ở cấp module để các hàm ngoài main() dùng (vd summarizeGroup gọi getGroupChatHistory). main() gán sau khi sẵn sàng.
let _api = null;
// Cảnh báo RIÊNG cho chủ (DM) khi có sự cố như Gemini hết credit/quota. main() gán _ownerAlert sau khi api sẵn sàng.
let _ownerAlert = null;
let _lastOwnerAlertAt = 0;
function alertOwner(text) {
  if (!_ownerAlert) return;
  const now = Date.now();
  if (now - _lastOwnerAlertAt < 30 * 60 * 1000) return; // tối đa 1 cảnh báo / 30 phút (khỏi spam)
  _lastOwnerAlertAt = now;
  try { _ownerAlert(text); } catch (e) {}
}

// 4. Gọi AI Gemini với ngữ cảnh thông minh và hỗ trợ đa phương tiện (ảnh + chữ)
// D2: THƯ VIỆN MẪU TRÌNH BÀY — khi người dùng nhờ soạn nội dung có cấu trúc, gợi khung để đầu ra nhất quán.
const OUTPUT_TEMPLATES = [
  { re: /(so[ạa]n|vi[ếe]t|l[àa]m|t[ạa]o)\b.*bi[êe]n\s*b[ảa]n/i, name: "biên bản họp", guide: "Khung biên bản họp: 1) Tiêu đề + thời gian, địa điểm. 2) Thành phần tham dự. 3) Nội dung (các mục bàn, mỗi ý một dòng). 4) Kết luận/quyết định. 5) Phân công & hạn chót. Giọng trang trọng, rõ." },
  { re: /(so[ạa]n|vi[ếe]t|l[àa]m|t[ạa]o|ra)\b.*th[ôo]ng\s*b[áa]o/i, name: "thông báo", guide: "Khung thông báo: 1) THÔNG BÁO về việc gì. 2) Đối tượng/kính gửi. 3) Nội dung (thời gian, địa điểm, yêu cầu — ngắn rõ). 4) Lưu ý/đề nghị. 5) Người/đơn vị thông báo." },
  { re: /(so[ạa]n|vi[ếe]t|l[àa]m|t[ạa]o|ra)\b.*(đ[ềe]\s*(thi|ki[ểe]m\s*tra)|c[âa]u\s*h[ỏo]i\s*(ôn|ki[ểe]m\s*tra)|b[àa]i\s*t[ậa]p)/i, name: "đề/câu hỏi", guide: "Khung đề: đánh số từng câu; nêu rõ dạng (trắc nghiệm/tự luận); trắc nghiệm có 4 phương án A–D; cuối liệt kê ĐÁP ÁN riêng. Bám đúng chủ đề & độ khó người dùng nêu." },
  { re: /t[óo]m\s*t[ắa]t\b.*(đo[ạa]n|v[ăa]n\s*b[ảa]n|b[àa]i|n[ộo]i\s*dung|c[áa]i\s*n[àa]y|text|tin\s*n[àa]y)/i, name: "tóm tắt văn bản", guide: "Khung tóm tắt: 2–5 gạch đầu dòng ý chính, trung thành nội dung gốc, KHÔNG thêm ý ngoài; giữ số liệu/kết luận quan trọng." },
  { re: /(l[ậa]p|vi[ếe]t|l[àa]m|t[ạa]o)\b.*(k[ếe]\s*ho[ạa]ch|checklist|danh\s*s[áa]ch\s*vi[ệe]c|to-?do)/i, name: "kế hoạch", guide: "Khung kế hoạch: liệt kê các bước/đầu việc theo thứ tự, mỗi dòng một việc, kèm mốc thời gian/người phụ trách nếu người dùng có nêu." },
];
function pickOutputTemplate(prompt) { const p = prompt || ""; for (const t of OUTPUT_TEMPLATES) if (t.re.test(p)) return t; return null; }
// Reaction do model chọn cho từng lượt (key = historyKey) — traLoi đọc sau khi tạo xong
const pendingReaction = new Map();
async function hoiGemini(senderId, senderName, prompt, imageParts = [], historyKey = senderId, groupSpeaker = "", quotedText = "", recentGroupText = "", heavy = false) {
  if (imageParts && !Array.isArray(imageParts)) imageParts = [imageParts];
  try {
    const now = new Date().toLocaleString("vi-VN", {
      timeZone: "Asia/Ho_Chi_Minh",
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    });
    // Buổi trong ngày (để model không tự đoán sáng/tối sai) — giờ Việt Nam 0-23
    const _hh = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
    const buoi = _hh < 5 ? "đêm khuya" : _hh < 11 ? "buổi sáng" : _hh < 13 ? "buổi trưa" : _hh < 18 ? "buổi chiều" : _hh < 22 ? "buổi tối" : "đêm khuya";

    // #5. Ghi chú dài hạn dạng gạch đầu dòng (gọn cho model), tương thích cả định dạng cũ
    const rec = loadLongTermMemory()[senderId];
    let userMemoryNotes = "";
    const recNotes = Array.isArray(rec?.notes) ? rec.notes : (rec ? [rec] : []);
    if (recNotes.length) {
      const lines = recNotes
        .map((n) => (typeof n === "string" ? n : n?.note))
        .filter(Boolean)
        .map((t) => `- ${t}`)
        .join("\n");
      if (lines) userMemoryNotes = `\n[Thông tin đã nhớ về người này]:\n${lines}`;
    }
    // Sổ người quen: nếu đang nói chuyện với người có trong sổ → nạp ghi chú để bot "nhớ"
    const _person = lookupPerson(senderName);
    if (_person && Array.isArray(_person.notes) && _person.notes.length) {
      userMemoryNotes += `\n[Sổ người quen — ${_person.name}]:\n${_person.notes.map((n) => `- ${n.note}`).join("\n")}`;
    }
    // XƯNG HÔ theo từng người (sổ người quen). Người ĐANG nói: gọi đúng cách đã lưu; người khác: để bot nhắc tới cho đúng.
    if (_person && _person.address) userMemoryNotes += `\n[XƯNG HÔ] Người đang nói là ${_person.name} → BẮT BUỘC gọi họ là "${_person.address}".`;
    const _addrAll = Object.values(people).filter((p) => p && p.address).map((p) => `${p.name} → "${p.address}"`);
    if (_addrAll.length) userMemoryNotes += `\n[CÁCH GỌI NGƯỜI QUEN CỦA SẾP — dùng ĐÚNG khi nói với/nhắc tới họ; bạn là TRỢ LÝ của Sếp nên gọi người thân của Sếp lịch sự theo đây]:\n- ${_addrAll.join("\n- ")}`;
    // Hồ sơ style/facts của chính người đang nói (SQLite) → bot MIRROR cách nói + nhớ họ
    const _prof = getProfile(senderId);
    if (_prof && (_prof.style || _prof.facts)) {
      userMemoryNotes += `\n[Hồ sơ người này — HỢP GU khi trả lời]`;
      if (_prof.style) userMemoryNotes += `\n- Cách nói chuyện: ${_prof.style} → phản hồi cho hợp phong cách của họ.`;
      if (_prof.facts) userMemoryNotes += `\n- Đã biết: ${_prof.facts}`;
    }

    // Tách TĨNH (cache được) và ĐỘNG (nhỏ, gửi mỗi lượt)
    const staticSystem = buildStaticSystem();

    // Retrieval: chỉ nạp tri thức + ví dụ LIÊN QUAN tới câu hỏi (thay vì nạp cả kho)
    let kbBlock = "", exampleBlock = "";
    if (prompt) {
      const kb = retrieveExamples(getKnowledgeSections(), prompt, K_KNOWLEDGE);
      if (kb.length) {
        kbBlock = `\n\n[TRI THỨC LIÊN QUAN CỦA ANH SƠN — dùng khi phù hợp, KHÔNG bịa ngoài phạm vi này]\n` +
          kb.map((s) => s.text).join("\n\n");
      }
      const ex = retrieveExamples(getExampleBlocks(), prompt, EXAMPLES_K);
      if (ex.length) {
        exampleBlock = `\n\n[VÍ DỤ PHONG CÁCH LIÊN QUAN — tham chiếu cách nói/phản xạ, KHÔNG sao chép nguyên văn, KHÔNG coi là case có thật]\n` +
          ex.map((b) => b.text).join("\n\n---\n\n");
      }
    }

    // Nâng cấp #1: tóm tắt hội thoại cũ (nếu có). #2: gợi ý tone khi người dùng căng thẳng.
    const summary = getUserSummary(historyKey);
    const summaryBlock = summary ? `\n[Tóm tắt hội thoại trước]: ${summary}` : "";
    const toneBlock = detectDistress(prompt)
      ? `\n[Lưu ý tone]: Người dùng đang có vẻ căng thẳng/mệt — trả lời ẤM và NGẮN, chậm lại, ít câu hỏi, đồng cảm trước rồi mới gợi ý.`
      : "";

    const quoteNote = quotedText
      ? `\n- Người dùng đang TRẢ LỜI/nhắc tới tin trước đó: "${quotedText}". Hiểu câu hỏi của họ theo đúng ngữ cảnh tin này (dù lịch sử có thể đã trôi), đừng hỏi lại chủ đề.`
      : "";
    const groupNote = groupSpeaker
      ? `\n- ĐÂY LÀ NHÓM nhiều người. Lịch sử có tiền tố [Tên] để biết ai nói. BÁM mạch chung của cả nhóm; khi người mới chen vào, hiểu họ đang tiếp nối câu chuyện đang diễn ra chứ không mở chủ đề mới. Người vừa nhắn: ${groupSpeaker}.`
      : "";
    // Ngữ cảnh "vừa tóm tắt nhóm nào" (đưa vào system, KHÔNG nhét vào history kẻo LLM nhại dấu ngoặc ra tin)
    let summaryCtx = "";
    try { const ls = lastSummaryGroup.get(senderId); if (ls && Date.now() - ls.at < 300000) summaryCtx = `\n- VỪA XONG: bạn (bot) đã gửi cho người này bản TÓM TẮT nhóm "${ls.name}". Nếu họ nói tiếp kiểu "sao ngắn vậy"/"chi tiết hơn"/"còn gì nữa"/"nhóm này..." thì vẫn đang nói về nhóm đó. TUYỆT ĐỐI KHÔNG nói "mình không truy cập được tin nhắn nhóm" — vì bạn CÓ tóm tắt được.`; } catch (e) {}
    // D2: nếu người dùng nhờ soạn nội dung có cấu trúc → gợi khung trình bày (vẫn tin Zalo thuần, không markdown)
    const _tpl = pickOutputTemplate(prompt);
    const templateBlock = _tpl ? `\n- MẪU TRÌNH BÀY: người dùng muốn ${_tpl.name}. Theo khung sau nhưng viết dạng tin nhắn Zalo thuần (KHÔNG markdown, không #, *, **): ${_tpl.guide}` : "";
    const dynamicContext = `[Bối cảnh hiện tại]\n- Thời gian: ${now} (${buoi}, giờ Việt Nam). BÁM đúng buổi này khi chào/nhắc giờ giấc; đừng mặc định là đêm hay giờ đi ngủ nếu hiện KHÔNG phải buổi tối/đêm khuya.\n- Người đang trò chuyện: ${senderName} (Zalo UID: ${senderId})${summaryCtx}${templateBlock}${quoteNote}${groupNote}${recentGroupText}${userMemoryNotes}${summaryBlock}${toneBlock}${kbBlock}${exampleBlock}`;

    const history = getUserHistory(historyKey);

    // Chuẩn bị phần nội dung của user: ảnh (nếu có) + chữ
    const userParts = [];
    for (const ip of imageParts) {
      if (ip) userParts.push(ip);
    }
    const emptyFallback = imageParts.length
      ? "Hãy xem (các) bức ảnh này và giải đáp/đọc chi tiết nội dung giúp mình nhé."
      : quotedText
        ? `Người dùng nhắc lại/chuyển tới tin: "${quotedText}". Hãy phản hồi ĐÚNG ngữ cảnh câu chuyện đang bàn, TIẾP NỐI tự nhiên — ĐỪNG hỏi lại "cần gì" hay chào trơ.`
        : "(Mình vừa được gọi/nhắc tới nhưng người dùng chưa nói rõ điều gì. Hãy phản hồi thật ngắn, tự nhiên, hỏi nhẹ xem họ cần gì.)";
    userParts.push({ text: prompt || emptyFallback });

    // Chỉ bật search + nâng thinking budget cho câu THỰC SỰ cần web (tránh model nhả câu lệnh tool ra text)
    const web = ENABLE_SEARCH && needsWeb(prompt);
    // HYBRID: câu NẶNG (brainstorm/phân tích) → model Pro + ngân sách suy nghĩ cao hơn; chat thường → flash như cũ.
    const budget = web ? Math.max(GEMINI_THINKING_BUDGET, 2048) : (heavy ? Math.max(GEMINI_THINKING_BUDGET, 1024) : GEMINI_THINKING_BUDGET);
    const genCfg = { maxOutputTokens: Math.max(GEMINI_MAX_OUTPUT, heavy ? 6144 : 0) };
    if (budget > 0) genCfg.thinkingConfig = { thinkingBudget: budget };
    const flashPrimary = GEMINI_MODELS[0];
    const modelList = heavy ? [GEMINI_MODEL_SMART, ...GEMINI_MODELS.filter((m) => m !== GEMINI_MODEL_SMART)] : GEMINI_MODELS;
    let blocked = false; // B3. phân biệt bị bộ lọc an toàn chặn vs lỗi mạng

    for (const model of modelList) {
      try {
        // Chỉ cache cho model flash chính; model Pro/dự phòng gửi inline
        const cacheName = model === flashPrimary ? await ensureCache(staticSystem, model) : null;

        const body = cacheName
          ? {
              // Dùng cache: phần tĩnh nằm trong cache, chỉ gửi phần động + lượt user
              cachedContent: cacheName,
              contents: [...history, { role: "user", parts: [{ text: dynamicContext }, ...userParts] }],
              generationConfig: genCfg
            }
          : {
              // Fallback inline: gộp tĩnh + động vào systemInstruction
              contents: [...history, { role: "user", parts: userParts }],
              systemInstruction: { parts: [{ text: `${staticSystem}\n\n${dynamicContext}` }] },
              generationConfig: genCfg
            };

        // Chỉ gắn tool search khi câu cần web (đã nâng budget) — tránh leak câu lệnh tool
        if (web) body.tools = [{ google_search: {} }];

        // B4. Không nhét key vào URL — chỉ dùng header x-goog-api-key
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
        const res = await fetch(url, {
          method: "POST",
          signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS), // A1. timeout
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": geminiKey
          },
          body: JSON.stringify(body)
        });

        const d = await res.json();

        // Cache hỏng/hết hạn phía server → bỏ cache để lượt sau tạo lại / inline
        if (d.error && /cache/i.test(d.error.message || "")) _cacheName = null;

        // Cảnh báo RIÊNG cho chủ khi Gemini lỗi BILLING/QUOTA (người dùng vẫn chỉ thấy câu fallback lịch sự)
        if (d.error?.message && /credit|billing|prepayment|depleted|quota|exhaust|exceed/i.test(d.error.message)) {
          const kind = /credit|billing|prepayment|depleted/i.test(d.error.message) ? "hết CREDIT / billing" : "chạm QUOTA / giới hạn";
          alertOwner(`⚠️ Gemini đang ${kind} nên Sơn AI tạm chưa trả lời được sếp ơi.\nSếp nạp thêm credit hoặc đổi API key giúp nhé — xong bot tự chạy lại.\n(Chi tiết: ${d.error.message.slice(0, 180)})`);
        }

        let answer = d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("").trim();
        // Chặn trường hợp model nhả câu lệnh tool ra dạng text (google:search{...}, tool_code…)
        if (answer && /google:search|queries:\s*\[|tool_code|print\(/i.test(answer)) {
          answer = answer.replace(/^.*(google:search|queries:\s*\[|tool_code|print\().*$/gim, "").trim();
        }
        // Chặn LEAK: đôi khi provider trả NGUYÊN câu lỗi/từ chối bằng tiếng Anh dưới dạng "câu trả lời"
        // (bài học nhóm bot AI Vibe: "This request was blocked by Gemini's filters…" lọt thẳng ra chat).
        // Bot mình luôn nói tiếng Việt có dấu → câu tiếng Anh kiểu này gần như chắc chắn là rác lỗi.
        if (answer) {
          const viCount = (answer.match(/[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/gi) || []).length;
          const leaky = /blocked by|safety filter|content polic|Gemini.?s filters|rephrasing your prompt|send feedback|as an AI|cannot (assist|comply|fulfill|provide)|I can.?t (assist|help|comply|provide)|I.?m sorry,? but I|violat(es|ing) (our|the)|generativelanguage\.googleapis/i.test(answer);
          if (leaky && viCount < 3) { blocked = true; answer = ""; }
        }
        // Denylist chống bịa tên công ty (các tên model từng tự chế, không có thật trong hồ sơ)
        if (answer && /\bSyngenta\b|\bHUTA\b/i.test(answer)) {
          answer = answer
            .replace(/\bSyngenta\b/gi, "một tập đoàn đa quốc gia ngành nông nghiệp")
            .replace(/\bHUTA\b/gi, "một doanh nghiệp bán lẻ trực tuyến");
        }
        if (answer) {
          // Reaction do model chọn — chấp nhận CẢ dạng thẻ [[R:X]] LẪN từ trần đứng riêng dòng đầu (model hay quên ngoặc)
          let rk = null;
          const RTAG = "HAHA|LOVE|HEART|WOW|COOL|THANKS|SAD|ANGRY|THINK|OK|BIRTHDAY|HELLO|LIKE|NONE";
          const mBr = answer.match(new RegExp(`\\[+\\s*R:\\s*(${RTAG})\\s*\\]+`, "i"));
          if (mBr) rk = mBr[1].toUpperCase();
          answer = answer.replace(/\[+\s*R:[^\]]*\]+/gi, "").trim();          // gỡ thẻ ngoặc (đầu hoặc sót)
          const mBare = answer.match(new RegExp(`^\\s*(${RTAG})\\s*(?:\\n|$)`, "i")); // từ cảm xúc đứng RIÊNG dòng đầu
          if (mBare) { if (!rk) rk = mBare[1].toUpperCase(); answer = answer.slice(mBare[0].length).trim(); }
          if (rk) pendingReaction.set(historyKey, rk);
          // Ghi history: trong nhóm gắn tên người nói để bám mạch nhiều người
          const histUser = (groupSpeaker ? `[${groupSpeaker}] ` : "") + (prompt || (imageParts.length ? `[Đã gửi ${imageParts.length} hình ảnh]` : ""));
          appendUserHistory(historyKey, histUser, answer);
          summarizeSession(historyKey); // #1 nén ký ức khi lịch sử đầy (chạy nền)
          return answer;
        }

        if (d.error?.message?.includes("quota") || res.status === 429) {
          return "Mình đang hơi nhiều việc một chút, bạn chờ tầm 15-20 giây rồi nhắn lại giúp mình nha 🙏";
        }

        // B3. Nội dung bị chặn bởi bộ lọc an toàn (không phải lỗi kết nối)
        if (d.promptFeedback?.blockReason || d.candidates?.[0]?.finishReason === "SAFETY") {
          blocked = true;
        }

        console.log(`Thử model ${model} thất bại:`, d.error?.message || d.candidates?.[0]?.finishReason || res.statusText);
      } catch (err) {
        console.log(`Lỗi gọi model ${model}:`, err.name === "TimeoutError" ? `quá ${GEMINI_TIMEOUT_MS}ms` : err.message);
      }
    }

    if (blocked) {
      return "Xin lỗi, nội dung này mình chưa trả lời được do vướng bộ lọc an toàn. Bạn thử diễn đạt lại giúp mình nhé!";
    }
    return "Ui mạng của mình đang chập chờn xíu, bạn nhắn lại giúp mình sau một lát nha!";
  } catch (e) {
    // B2. Không lộ lỗi kỹ thuật cho người dùng
    console.error("Lỗi hoiGemini:", e.message);
    return "Mình đang trục trặc nhẹ tí, bạn thử lại sau giây lát giúp mình nha!";
  }
}

// #3. Tự học có màng lọc: chỉ trích SỰ THẬT người dùng nói rõ, chống bịa (chỉ khi AUTO_MEMORY bật)
async function autoExtractMemory(senderId, userText) {
  if (!AUTO_MEMORY) return;
  const src = (userText || "").trim();
  if (src.length < 8) return; // quá ngắn, khó có thông tin cá nhân
  try {
    const sys = "Bạn là bộ trích xuất SỰ THẬT. Chỉ trích những thông tin mà CHÍNH NGƯỜI DÙNG NÓI RÕ RÀNG về bản thân họ trong tin nhắn (tên gọi, nghề nghiệp, nơi làm/ở, sở thích, ràng buộc, yêu cầu về cách trả lời). TUYỆT ĐỐI KHÔNG suy diễn, KHÔNG phỏng đoán, KHÔNG bịa thêm bất cứ điều gì không có trong tin nhắn. Nếu tin nhắn chỉ là câu hỏi hoặc yêu cầu công việc và KHÔNG tiết lộ thông tin cá nhân, trả về []. Mỗi mục là một câu ngắn tiếng Việt bám sát nguyên văn người dùng. Chỉ trả về DUY NHẤT một MẢNG JSON các chuỗi (tối đa 3 mục), hoặc [].";
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODELS[0]}:generateContent`, {
      method: "POST",
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({
        // Chỉ đưa tin NGƯỜI DÙNG (không đưa câu trả lời của bot — nguồn dễ bịa)
        contents: [{ role: "user", parts: [{ text: src }] }],
        systemInstruction: { parts: [{ text: sys }] },
        generationConfig: { temperature: 0, maxOutputTokens: 256 }
      })
    });
    const d = await res.json();
    const txt = (d.candidates?.[0]?.content?.parts?.[0]?.text || "").replace(/```json|```/gi, "").trim();
    const arr = JSON.parse(txt);
    if (!Array.isArray(arr)) return;
    let added = 0, dropped = 0;
    for (let note of arr.slice(0, 3)) {
      if (typeof note !== "string") continue;
      note = note.trim();
      if (!note || note.length > 160) continue;   // bỏ mục rỗng/quá dài
      if (!isGrounded(note, src)) { dropped++; continue; } // màng lọc chống bịa
      if (rememberNote(senderId, note)) added++;
    }
    if (added || dropped) console.log(`🧠 Tự học: +${added}${dropped ? `, loại ${dropped} (không bám nguồn)` : ""} cho ${String(senderId).slice(0, 4)}***`);
  } catch (e) { /* im lặng — không ảnh hưởng phản hồi chính */ }
}

// Duyệt báo cáo sáng qua Zalo (chỉ OWNER, 1-1). Trả chuỗi phản hồi nếu đã xử lý, else null.
const APPROVED_FILE = "approved-examples.md";
const REPORT_ITEMS = ".report-items.json";
const _saveItems = (items) => { try { fs.writeFileSync(REPORT_ITEMS, JSON.stringify(items)); } catch (e) {} };
function appendApproved(list) {
  const date = new Date().toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
  let out = "";
  for (const it of list) {
    out += `\n## Example — ${it.category || "sửa từ báo cáo"} (${date})\n`;
    out += `**User input**\n> ${(it.user || "").trim()}\n`;
    out += `**Mode chính**\nCOACH\n`;
    out += `**Phản hồi chuẩn**\n${(it.better || "").trim()}\n`;
    if (it.issue) out += `<sub>Lỗi gốc: ${it.issue}</sub>\n`;
  }
  try {
    if (!fs.existsSync(APPROVED_FILE)) fs.writeFileSync(APPROVED_FILE, "# ỨNG VIÊN ĐÃ DUYỆT (soát lần cuối rồi merge vào examples.md)\n" + out);
    else fs.appendFileSync(APPROVED_FILE, out);
  } catch (e) {}
}
function handleOwnerApproval(text) {
  const t = (text || "").trim();
  if (!t) return null;
  let items = null;
  try { items = JSON.parse(fs.readFileSync(REPORT_ITEMS, "utf-8")); } catch (e) {}
  const hasPending = Array.isArray(items) && items.some((it) => !it.done);
  if (!hasPending) return null; // không có báo cáo đang chờ → để hội thoại bình thường xử lý

  if (/^(bỏ|bo|skip|hu[ỷy]|kh[ôo]ng)\s*$/i.test(t)) {
    items.forEach((it) => (it.done = true)); _saveItems(items);
    return "Ok, đã bỏ qua báo cáo sáng nay.";
  }
  const mFix = t.match(/^s[ửu]a\s+(\d+)\s+([\s\S]+)/i);
  if (mFix) {
    const n = Number(mFix[1]); const it = items.find((x) => x.n === n);
    if (!it) return `Không thấy mục số ${n} trong báo cáo.`;
    it.better = mFix[2].trim(); it.done = true; appendApproved([it]); _saveItems(items);
    return `Đã lưu bản sửa mục ${n} vào danh sách chờ để bạn soát lần cuối.`;
  }
  // Duyệt: "ok" / "ok 1 3" / "duyệt", HOẶC chỉ gõ số trần "3" / "1 2 3 4"
  let numsStr = null;
  const mOk = t.match(/^(ok|duy[ệe]t|duyet)\s*([\d\s]*)$/i);
  if (mOk) numsStr = (mOk[2] || "").trim();
  else if (/^[\d\s]+$/.test(t)) {
    const ns = t.trim().split(/\s+/).map(Number);
    if (ns.every((n) => items.some((it) => it.n === n))) numsStr = t.trim(); // mọi số phải là mục hợp lệ
  }
  if (numsStr !== null) {
    const nums = numsStr.split(/\s+/).filter(Boolean).map(Number);
    const chosen = (nums.length ? items.filter((it) => nums.includes(it.n)) : items).filter((it) => !it.done);
    if (!chosen.length) return "Không có mục hợp lệ để duyệt (có thể đã duyệt rồi).";
    chosen.forEach((it) => (it.done = true)); appendApproved(chosen); _saveItems(items);
    return `✅ Đã đưa ${chosen.length} mục (${chosen.map((c) => "#" + c.n).join(", ")}) vào danh sách chờ để bạn soát lần cuối.`;
  }
  return null; // không phải lệnh duyệt → hội thoại bình thường
}

// ═══════════ NHẮC HẸN (reminders) ═══════════
const REMINDERS_FILE = "reminders.json";
let reminders = [];
try { reminders = JSON.parse(fs.readFileSync(REMINDERS_FILE, "utf-8")) || []; } catch (e) { reminders = []; }
const saveReminders = () => { try { fs.writeFileSync(REMINDERS_FILE, JSON.stringify(reminders)); } catch (e) {} };
const REMINDER_MAX_PER_USER = 20;
const normName = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/\s+/g, " ").trim();

// Nhận lệnh nhắc dù có tiền tố ("Sơn tạo...", "tạo nhắc lịch", "đặt lịch họp", "nhắc cả nhóm"...) — KHÔNG neo đầu câu.
const isReminderCmd = (t) => /(tạo|đặt|lên|thêm|ghi|set)\s*(lời\s*)?(nhắc|lịch)|hẹn\s*giờ|\bnhắc\s+(tôi|mình|anh|chị|em|nhau|giúp|dùm|giùm|lịch|họp|mọi\s*người|cả\s*nhóm|toàn|lúc|vào|sau|:)|\bremind/i.test(t || "");
const isReminderList = (t) => /^\s*(danh sách nhắc|các? lời nhắc|nhắc gì|list reminder|xem nhắc)/i.test(t || "");
// Chỉ khi chủ nói RÕ "đặt lịch / lên lịch / thêm vào calendar…" mới ghi thêm vào Google Calendar (nhắc thường chỉ qua Zalo).
const isCalendarCmd = (t) => /(đ[ặa]t|l[êe]n|th[êe]m|t[ạa]o|ghi|set|tr[êe]n)\s*l[ịi]ch|(th[êe]m|ghi|cho)\s*v[àa]o\s*(l[ịi]ch|(google\s*)?calendar)|(v[àa]o|l[êe]n|tr[êe]n)\s*(google\s*)?calendar|t[ạa]o\s*s[ựu]\s*ki[ệe]n|l[ịi]ch\s*google|google\s*calendar|add\s*to\s*calendar/i.test(t || "");
// ĐỌC/QUẢN LÝ lịch Google Calendar (chủ). "OBJ" = các từ chỉ sự kiện lịch (gồm cả "cuộc hẹn/lịch hẹn").
const _calObj = "l[ịi]ch(\\s*h[ẹe]n)?|s[ựu]\\s*ki[ệe]n|event|cu[ộo]c\\s*(h[ọo]p|h[ẹe]n)|bu[ổo]i(\\s*h[ẹe]n)?|h[ẹe]n";
const isCalendarListCmd = (t) => new RegExp(`(li[ệe]t\\s*k[êe]|xem|ki[ểe]m\\s*tra|coi)\\s*(l[ạa]i\\s*)?(c[áa]c\\s*)?(${_calObj}|calendar)|l[ịi]ch\\s*(s[ắa]p\\s*t[ớơ]i|tu[ầa]n\\s*(n[àa]y|t[ớơ]i)|th[áa]ng\\s*(n[àa]y|t[ớơ]i)|tr[êe]n\\s*(google\\s*)?calendar)|c[óo]\\s*(nh[ữư]ng\\s*)?(l[ịi]ch|cu[ộo]c\\s*h[ẹe]n)\\s*g[ìi]`, "i").test(t || "");
const isCalendarDeleteCmd = (t) => new RegExp(`^\\s*(x[óo]a|xo[áa]|h[ủu]y|hu[ỷy]|b[ỏo]|cancel)\\s+(${_calObj})`, "i").test(t || "");
const isCalendarRescheduleCmd = (t) => new RegExp(`(d[ờơ]i|d[ổô]i|chuy[êe]n|reschedule|l[ùu]i|d[ờơ]i\\s*gi[ờơ]|đ[ổô]i\\s*gi[ờơ])\\s+(${_calObj})`, "i").test(t || "");
// ĐỔI TÊN sự kiện: "đổi/sửa ... thành/sang <tên mới>" (sau "thành" KHÔNG phải giờ → mới là đổi tên, chứ không phải dời giờ).
const isCalendarRenameCmd = (t) => {
  const s = t || "";
  if (!/(đ[ổô]i|s[ửu]a)\b/i.test(s)) return false;
  const m = s.match(/(th[àa]nh|sang)\s+(.+)$/i);
  if (!m) return false;
  return !/^\d{1,2}\s*[h:]|^\d{1,2}\s*gi[ờơ]|^(s[áa]ng|chi[ềe]u|t[ốô]i|tr[ưươ]a|\d)/i.test(m[2].trim());
};
// Gọi Apps Script với action tuỳ ý (list/delete/reschedule). Trả {off}|{ok,events?}|{ok:false}.
async function calWebhook(payload) {
  if (!CALENDAR_WEBHOOK_URL) return { off: true };
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(CALENDAR_WEBHOOK_URL, { method: "POST", signal: AbortSignal.timeout(SHEET_TIMEOUT_MS), headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (res.ok) {
        let d = null; try { d = await res.json(); } catch {}
        // CHỈ nhận kết quả khi là JSON hợp lệ. 200-mà-trả-HTML (trang interstitial của Apps Script) → THỬ LẠI, đừng coi là thất bại.
        if (d && typeof d.ok !== "undefined") return { ok: !!d.ok, events: d.events, error: d.error };
      }
    } catch (e) { /* thử lại */ }
    if (attempt < 4) await new Promise((r) => setTimeout(r, 2000));
  }
  return { ok: false };
}
const listCalendar = (days = 30) => calWebhook({ action: "list", days });
// Định dạng 1 sự kiện (giờ VN) + cả danh sách có đánh số.
const _vn = (iso, o) => new Date(iso).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", ...o });
const fmtCalEvent = (e) => e.allday
  ? `${_vn(e.start, { weekday: "short", day: "2-digit", month: "2-digit" })} (cả ngày)`
  : `${_vn(e.start, { weekday: "short", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })}–${_vn(e.end, { hour: "2-digit", minute: "2-digit" })}`;
const calListText = (events) => events.slice(0, 20).map((e, i) => `${i + 1}. ${fmtCalEvent(e)} — ${e.title || "(không tên)"}${e.location ? `\n   🔗 ${e.location}` : ""}`).join("\n");
const calListCache = new Map(); // ownerId -> {events, at}: danh sách lịch vừa liệt kê (để "xóa/dời số N" khớp)
const calCtx = new Map();       // ownerId -> ts: vừa thao tác lịch xong (để hiểu "xóa số 2 / liệt kê / dời số 2" KHÔNG cần chữ "lịch")
const calCtxFresh = (ownerId) => (calCtx.get(ownerId) || 0) > Date.now() - 5 * 60 * 1000;
// Dạng RÚT GỌN (chỉ dùng khi vừa thao tác lịch xong — calCtxFresh):
const isBareListCmd = (t) => /^\s*(li[ệe]t\s*k[êe]|xem|coi|danh\s*s[áa]ch)(\s+(l[ạa]i|đi|ti[ếe]p|n[ữư]a|gi[úu]p|h[ếe]t))?\s*[?.!]*$/i.test(t || "");
const isBareDeleteCmd = (t) => /^\s*(x[óo]a|xo[áa]|h[ủu]y|hu[ỷy]|b[ỏo]|cancel)\s+(m[ụu]c\s*)?(s[ốo]\s*)?\d{1,2}\b/i.test(t || "");
const isBareReschedCmd = (t) => /^\s*(d[ờơ]i|d[ổô]i|chuy[êe]n|reschedule|l[ùu]i)\s+(m[ụu]c\s*)?(s[ốo]\s*)?\d{1,2}\b/i.test(t || "");
// Xác định sự kiện người dùng muốn thao tác: theo SỐ (từ list hiện tại) hoặc theo TÊN. Luôn lấy list MỚI để số đúng.
async function resolveCalEvent(ownerId, text) {
  const r = await listCalendar(30);
  if (r.off) return { off: true };
  if (!r.ok) return { need: "Mình chưa đọc được Calendar lúc này (Apps Script hơi chập chờn), Sếp thử lại chút nhé." };
  const evs = r.events || [];
  calListCache.set(ownerId, { events: evs, at: Date.now() });
  if (!evs.length) return { need: "📅 30 ngày tới không có lịch nào để thao tác." };
  const mNum = (text.match(/(?:s[ốo]|m[ụu]c|th[ứư]|l[ịi]ch|event|bu[ổo]i|cu[ộo]c)\s*(\d{1,2})\b/i) || text.match(/\b(\d{1,2})\b/) || [])[1];
  if (mNum) { const idx = Number(mNum) - 1; return evs[idx] ? { event: evs[idx], events: evs } : { need: `Không thấy lịch số ${mNum}. Lịch hiện có:\n${calListText(evs)}` }; }
  const q = normName(text);
  const hit = evs.find((e) => { const kw = normName(e.title || "").split(/\s+/).filter((w) => w.length >= 3); return kw.length && kw.some((w) => q.includes(w)); });
  if (hit) return { event: hit, events: evs };
  return { need: `Sếp nói rõ lịch nào nhé (số hoặc tên):\n${calListText(evs)}` };
}
// Tạo sự kiện Google Calendar qua Apps Script webhook. ev: {title,start(ISO),durationMin,repeat,description}. Trả {ok,link?,reason?}.
async function pushCalendar(ev) {
  if (!CALENDAR_WEBHOOK_URL) return { ok: false, reason: "off" };
  // Apps Script thỉnh thoảng trả lỗi tạm (404/redirect/HTML-200) → thử lại tối đa 5 lần cho chắc.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(CALENDAR_WEBHOOK_URL, { method: "POST", signal: AbortSignal.timeout(SHEET_TIMEOUT_MS), headers: { "Content-Type": "application/json" }, body: JSON.stringify(ev) });
      if (res.ok) {
        let d = null; try { d = await res.json(); } catch {}
        // CHỈ coi là tạo THÀNH CÔNG khi có JSON ok===true (tránh 200-HTML interstitial bị nhầm thành công → báo "đã thêm" mà thực ra chưa tạo).
        if (d && d.ok === true) return { ok: true, link: d.link || d.htmlLink || "", conflicts: Array.isArray(d.conflicts) ? d.conflicts : [] };
        if (d && d.ok === false) return { ok: false, reason: d.error || "webhook lỗi" };
      }
    } catch (e) { /* thử lại */ }
    if (attempt < 4) await new Promise((r) => setTimeout(r, 2000));
  }
  return { ok: false, reason: "webhook lỗi" };
}
const reminderCancel = (t) => { const m = (t || "").match(/^\s*(xoá|xóa|huỷ|huy|bỏ)\s*(hết\s*)?nhắc\s*(\d+)?/i); return m ? { all: !!m[2] || !m[3], n: m[3] ? Number(m[3]) : null } : null; };

async function parseReminderWithAI(text) {
  const nowIso = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" }).replace(" ", "T");
  const sys = `Người dùng muốn đặt lời nhắc / lịch. BÂY GIỜ là ${nowIso} (giờ Việt Nam +07:00).
Trích CÁC BUỔI cần nhắc (có thể NHIỀU buổi), nội dung, giờ bắt đầu–kết thúc, và lặp lại. Trả về DUY NHẤT JSON:
{"ok":true|false,"events":[{"when":"YYYY-MM-DDTHH:MM:00+07:00","content":"<việc, ngắn gọn, tiếng Việt>","durationMinutes":<số phút, mặc định 60>}],"repeat":"none|daily|weekdays|weekly","intervalMinutes":<số phút hoặc null>}
- Mỗi phần tử "events" là MỘT buổi/mốc. Nếu người dùng liệt kê NHIỀU NGÀY cho cùng một việc (vd "17/10, 14/11, 12/12") → tạo NHIỀU phần tử, mỗi ngày một phần tử (tối đa 12); "content" có thể thêm "buổi 1/2/3…".
- "when" = giờ BẮT ĐẦU, phải ở TƯƠNG LAI. "durationMinutes": nếu có giờ kết thúc (vd "9:00 - 11:00") thì tính số phút (=120); không nêu thì 60.
- repeat: "daily" nếu "mỗi ngày/mỗi sáng"; "weekdays" nếu "thứ 2 đến thứ 6"; "weekly" nếu "mỗi tuần/mỗi thứ Hai"; "none" nếu các ngày đã liệt kê rõ hoặc chỉ một lần. intervalMinutes: lặp theo khoảng ("mỗi 30 phút") thì ghi số PHÚT, ngược lại null. Khi lặp chu kỳ thì thường chỉ 1 phần tử events.
ok=false nếu không phải đặt nhắc/lịch hoặc không rõ thời điểm.`;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODELS[0]}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text }] }], systemInstruction: { parts: [{ text: sys }] }, generationConfig: { temperature: 0, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 128 } } })
    });
    const d = await res.json();
    const txt = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").replace(/```json|```/gi, "").trim();
    return JSON.parse(txt);
  } catch (e) { return null; }
}

// Trả về chuỗi phản hồi nếu đã xử lý lệnh nhắc; null nếu không phải → để hội thoại thường lo.
async function handleReminder(ctx) {
  const { prompt, senderId, senderName, threadId, msgType } = ctx;
  const cancel = reminderCancel(prompt);
  if (cancel) {
    const mine = reminders.filter((r) => r.userId === senderId).sort((a, b) => a.when - b.when);
    if (!mine.length) return "Bạn chưa đặt lời nhắc nào.";
    if (cancel.all) { reminders = reminders.filter((r) => r.userId !== senderId); saveReminders(); return "Đã xoá hết lời nhắc của bạn."; }
    const target = mine[cancel.n - 1];
    if (!target) return `Không thấy lời nhắc số ${cancel.n}.`;
    reminders = reminders.filter((r) => r.id !== target.id); saveReminders();
    return `Đã xoá lời nhắc: "${target.content}".`;
  }
  if (isReminderList(prompt)) {
    const mine = reminders.filter((r) => r.userId === senderId).sort((a, b) => a.when - b.when);
    if (!mine.length) return "Bạn chưa có lời nhắc nào đang chờ.";
    const fmt = (ms) => new Date(ms).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", weekday: "short", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
    const repTag = (r) => r.repeat === "interval" ? ` 🔁 mỗi ${r.intervalMinutes >= 60 ? Math.round(r.intervalMinutes / 60) + "h" : r.intervalMinutes + "p"}` : r.repeat === "daily" ? " 🔁 mỗi ngày" : r.repeat === "weekdays" ? " 🔁 T2–T6" : r.repeat === "weekly" ? " 🔁 mỗi tuần" : "";
    return "Lời nhắc đang chờ:\n" + mine.map((r, i) => `${i + 1}. ${fmt(r.when)} — ${r.content}${repTag(r)}`).join("\n") + `\n(Xoá: "xoá nhắc <số>")`;
  }
  // ── QUẢN LÝ lịch Google Calendar (CHỈ CHỦ). Check TRƯỚC isReminderCmd. ──
  // Khi vừa thao tác lịch xong (calCtxFresh), chấp nhận dạng RÚT GỌN không cần chữ "lịch": "liệt kê", "xóa số 2", "dời số 2 sang…".
  const isOwner_ = OWNER_UID && senderId === OWNER_UID;
  const ctx_ = isOwner_ && calCtxFresh(senderId);
  const wantDelete = isCalendarDeleteCmd(prompt) || (ctx_ && isBareDeleteCmd(prompt));
  const wantResched = isCalendarRescheduleCmd(prompt) || (ctx_ && isBareReschedCmd(prompt));
  const wantList = isCalendarListCmd(prompt) || (ctx_ && isBareListCmd(prompt));
  // Đổi tên: khi có "đổi/sửa … thành <chữ>" VÀ đang trong ngữ cảnh lịch (hoặc có nhắc tới lịch/hẹn/số/mục)
  const wantRename = isCalendarRenameCmd(prompt) && isOwner_ && (ctx_ || new RegExp(`${_calObj}|m[ụu]c|s[ốo]`, "i").test(prompt));
  if ((wantList || wantDelete || wantResched || wantRename) && isOwner_) {
    calCtx.set(senderId, Date.now()); // giữ "chế độ lịch" cho các lệnh rút gọn tiếp theo
    // ĐỔI TÊN lịch
    if (wantRename) {
      const r = await resolveCalEvent(senderId, prompt);
      if (r.off) return "Google Calendar chưa bật nên mình chưa thao tác được.";
      if (r.need) return r.need;
      const newTitle = (prompt.match(/(?:th[àa]nh|sang)\s+(.+)$/i) || [])[1]?.trim().replace(/[.!?]+$/, "");
      if (!newTitle) return "Sếp nói rõ tên mới giúp mình nhé (vd: \"đổi lịch số 1 thành Cafe\").";
      const rn = await calWebhook({ action: "rename", id: r.event.id, title: newTitle });
      if (rn.ok) return `✏️ Đã đổi tên "${r.event.title}" → "${newTitle}" (${fmtCalEvent(r.event)}).`;
      return "Đổi tên chưa được (Apps Script chập chờn), Sếp thử lại nhé.";
    }
    // XÓA lịch
    if (wantDelete) {
      const r = await resolveCalEvent(senderId, prompt);
      if (r.off) return "Google Calendar chưa bật nên mình chưa thao tác được.";
      if (r.need) return r.need;
      const del = await calWebhook({ action: "delete", id: r.event.id });
      if (del.ok) return `🗑️ Đã xóa lịch "${r.event.title}" (${fmtCalEvent(r.event)}).`;
      return "Xóa chưa được (Apps Script chập chờn), Sếp thử lại nhé.";
    }
    // DỜI lịch (reschedule) sang giờ mới
    if (wantResched) {
      const r = await resolveCalEvent(senderId, prompt);
      if (r.off) return "Google Calendar chưa bật nên mình chưa thao tác được.";
      if (r.need) return r.need;
      // Đưa NGÀY của sự kiện làm mốc → "cùng ngày / 15h / chiều nay" hiểu đúng là ngày sự kiện (không phải hôm nay).
      const evVN = new Date(r.event.start).toLocaleString("sv-SE", { timeZone: "Asia/Ho_Chi_Minh" }); // "2026-10-16 09:00:00"
      const augmented = `Dời lịch "${r.event.title}" (hiện vào ${evVN}, giờ VN) sang thời điểm mới theo yêu cầu: "${prompt}". Nếu chỉ nêu GIỜ mà KHÔNG nêu ngày mới thì GIỮ NGUYÊN ngày ${evVN.slice(0, 10)} của sự kiện.`;
      const parsed = await parseReminderWithAI(augmented);
      const ne = (parsed && Array.isArray(parsed.events) && parsed.events[0]) || (parsed && parsed.when ? { when: parsed.when, durationMinutes: parsed.durationMinutes } : null);
      const newStart = ne ? new Date(ne.when).getTime() : 0;
      if (!newStart || newStart < Date.now() - 60000) return `Sếp nói rõ giờ mới giúp mình nhé (vd: "dời lịch ${(prompt.match(/\d{1,2}/) || ["2"])[0]} sang 10h sáng mai").`;
      const curDur = Math.round((new Date(r.event.end) - new Date(r.event.start)) / 60000) || 60;
      const durMin = Math.max(15, Number(ne.durationMinutes) || curDur);
      const up = await calWebhook({ action: "reschedule", id: r.event.id, start: new Date(newStart).toISOString(), durationMin: durMin });
      if (up.ok) return `🔄 Đã dời "${r.event.title}" sang ${_vn(newStart, { weekday: "short", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })}.`;
      return "Dời chưa được (Apps Script chập chờn), Sếp thử lại nhé.";
    }
    // LIỆT KÊ lịch
    const r = await listCalendar(30);
    if (r.off) return "Google Calendar chưa bật nên mình chưa đọc được lịch. Sếp cấu hình webhook nhé.";
    if (!r.ok) return "Mình chưa đọc được Google Calendar lúc này (Apps Script hơi chập chờn), Sếp thử lại chút nhé. (Nếu mới thêm tính năng đọc lịch thì nhớ re-deploy Apps Script.)";
    if (!r.events.length) return "📅 30 ngày tới chưa có lịch nào trên Google Calendar.";
    calListCache.set(senderId, { events: r.events, at: Date.now() });
    return `📅 LỊCH SẮP TỚI (Google Calendar, 30 ngày):\n${calListText(r.events)}\n\n(Xóa: "xóa lịch <số>" · Dời: "dời lịch <số> sang <giờ>")`;
  }
  const isCalCmd_ = isCalendarCmd(prompt);
  if (!isReminderCmd(prompt) && !isCalCmd_) return null;
  if (reminders.filter((r) => r.userId === senderId).length >= REMINDER_MAX_PER_USER) return "Bạn đang có quá nhiều lời nhắc rồi, xoá bớt đã nhé.";
  let parsed = await parseReminderWithAI(prompt);
  // Lệnh lịch có thể chỉ là câu "kích hoạt" ngắn (vd "tạo trên lịch google í") còn nội dung + giờ nằm ở TIN NHẮN TRƯỚC.
  // Nếu chưa parse ra việc rõ ràng mà đây là lệnh lịch → ghép thêm vài câu user gần nhất rồi parse lại.
  if ((!parsed || !parsed.ok) && isCalCmd_) {
    const recent = (getUserHistory(senderId) || [])
      .filter((h) => h.role === "user")
      .map((h) => (h.parts?.[0]?.text || "").trim())
      .filter(Boolean)
      .slice(-3);
    if (recent.length) {
      const merged = await parseReminderWithAI(recent.join("\n") + "\n" + prompt);
      if (merged && merged.ok) parsed = merged;
    }
  }
  if (!parsed || !parsed.ok) return null; // không phải nhắc rõ ràng → để coaching xử lý
  // Chuẩn hoá về MẢNG buổi (tương thích cả dạng cũ {when,content}). Mỗi buổi có giờ bắt đầu + thời lượng.
  let events = Array.isArray(parsed.events) && parsed.events.length ? parsed.events : (parsed.when ? [{ when: parsed.when, content: parsed.content, durationMinutes: parsed.durationMinutes }] : []);
  events = events
    .map((e) => ({ when: new Date(e.when).getTime(), content: e.content || parsed.content || "(không rõ nội dung)", durationMin: Math.max(15, Number(e.durationMinutes) || 60) }))
    .filter((e) => e.when && e.when >= Date.now() - 60000)
    .sort((a, b) => a.when - b.when)
    .slice(0, 12);
  if (!events.length) return "Mình chưa rõ thời điểm nhắc, hoặc thời điểm đã qua. Bạn nói lại rõ hơn nhé (vd: 7h sáng mai).";
  if (reminders.filter((r) => r.userId === senderId).length + events.length > REMINDER_MAX_PER_USER) return `Nhiều lịch quá (vượt ${REMINDER_MAX_PER_USER} lời nhắc). Sếp xoá bớt rồi đặt lại nhé.`;
  // Nhắc CẢ NHÓM: khi trong nhóm và câu có "cả nhóm/mọi người/tất cả" → lúc tới giờ sẽ tag @Tất cả
  const isGroupReminder = msgType === ThreadType.Group || msgType === 1;
  const tagAll = isGroupReminder && /cả\s*nhóm|mọi\s*người|tất\s*cả|toàn\s*(bộ|nhóm)|@all/i.test(prompt);
  // C2: lời nhắc LẶP LẠI — interval (phút, tối thiểu 10) hoặc daily/weekdays/weekly
  let intervalMinutes = Number(parsed.intervalMinutes) || 0;
  if (intervalMinutes && intervalMinutes < 10) intervalMinutes = 10; // chặn spam
  let repeat = ["daily", "weekdays", "weekly"].includes(parsed.repeat) ? parsed.repeat : "none";
  if (intervalMinutes) repeat = "interval";
  const fmtVN = (ms) => new Date(ms).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
  const fmtStart = (ms) => new Date(ms).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", weekday: "short", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
  const fmtTime = (ms) => new Date(ms).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit" });
  // LỊCH ("đặt lịch"): nhắc Zalo TRƯỚC 30' (lead) + tạo sự kiện Calendar đúng giờ-đúng thời lượng (popup 30'). Nhắc thường: đúng giờ.
  const isCalEvent = isCalCmd_ && repeat !== "interval";
  if (isCalEvent && OWNER_UID && senderId === OWNER_UID) calCtx.set(senderId, Date.now()); // vừa tạo lịch → "liệt kê/xóa số N" tiếp theo hiểu là Calendar
  const CAL_LEAD_MIN = 30;
  const meetUrl = isCalEvent ? (((prompt || "").match(URL_RE) || [])[0] || "") : "";
  const cleanName = (c) => meetUrl ? (String(c).split(meetUrl).join(" ").replace(/\s{2,}/g, " ").replace(/[-–—:,\s]+$/g, "").trim() || "Lịch họp online") : String(c);
  const repLabel = repeat === "interval" ? ` (lặp mỗi ${intervalMinutes >= 60 ? Math.round(intervalMinutes / 60) + " tiếng" : intervalMinutes + " phút"})` : repeat === "daily" ? " (mỗi ngày)" : repeat === "weekdays" ? " (các ngày trong tuần)" : repeat === "weekly" ? " (mỗi tuần)" : "";
  let calOk = 0, calFail = 0, calOff = false;
  const lines = [];
  const conflictWarns = [];
  for (const ev of events) {
    const title = cleanName(ev.content);
    const fireWhen = isCalEvent ? Math.max(Date.now() + 30000, ev.when - CAL_LEAD_MIN * 60000) : ev.when;
    const hasLead = isCalEvent && fireWhen < ev.when - 60000;
    const linkSuffix = meetUrl ? `\n🔗 ${meetUrl}` : "";
    const content = (hasLead ? `(trước 30 phút) ${title} — lúc ${fmtVN(ev.when)}` : title) + linkSuffix;
    reminders.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, userId: senderId, name: senderName, threadId, threadType: msgType, when: fireWhen, content, tagAll, repeat, intervalMinutes, fires: 0, createdAt: Date.now() });
    if (isCalEvent) {
      const cal = await pushCalendar({ title, start: new Date(ev.when).toISOString(), durationMin: ev.durationMin, reminderMin: CAL_LEAD_MIN, repeat, location: meetUrl, description: (meetUrl ? `Link họp: ${meetUrl}\n` : "") + `Đặt từ Zalo bởi ${senderName}` });
      if (cal.ok) {
        calOk++;
        if (cal.conflicts && cal.conflicts.length) conflictWarns.push(`• "${title}" (${fmtTime(ev.when)}–${fmtTime(ev.when + ev.durationMin * 60000)} ${_vn(ev.when, { day: "2-digit", month: "2-digit" })}) TRÙNG với: ${cal.conflicts.map((c) => `${c.title} (${fmtTime(new Date(c.start).getTime())}–${fmtTime(new Date(c.end).getTime())})`).join("; ")}`);
      } else if (cal.reason === "off") calOff = true; else calFail++;
    }
    lines.push(`• ${fmtStart(ev.when)}–${fmtTime(ev.when + ev.durationMin * 60000)} ${title}`);
  }
  saveReminders();
  let calNote = "";
  if (isCalEvent) {
    calNote = calOff ? `\n(Google Calendar chưa bật — mình mới nhắc qua Zalo thôi.)`
      : calFail ? `\n🗓️ Đã thêm ${calOk}/${events.length} sự kiện vào Google Calendar (${calFail} chưa được, sẽ không tự thử lại — Sếp đặt lại giúp nhé).`
      : `\n🗓️ Đã thêm ${calOk} sự kiện vào Google Calendar (nhắc trước 30'${meetUrl ? ", kèm link họp" : ""}).`;
  }
  const warnNote = conflictWarns.length ? `\n\n⚠️ TRÙNG LỊCH (vẫn đã thêm, Sếp kiểm tra/dời nếu cần):\n${conflictWarns.join("\n")}` : "";
  const head = events.length > 1 ? `⏰ Ok, mình đã đặt ${events.length} lịch${repLabel}${tagAll ? " (tag cả nhóm)" : ""}:` : `⏰ Ok, mình đã ghi lịch${repLabel}${tagAll ? " (tag cả nhóm)" : ""}:`;
  return `${head}\n${lines.join("\n")}${calNote}${warnNote}`;
}

// ═══════════ SỔ NGƯỜI QUEN (chỉ OWNER ghi/sửa) ═══════════
const PEOPLE_FILE = "people.json";
let people = {};
try { people = JSON.parse(fs.readFileSync(PEOPLE_FILE, "utf-8")) || {}; } catch (e) { people = {}; }
const savePeople = () => { try { fs.writeFileSync(PEOPLE_FILE, JSON.stringify(people)); } catch (e) {} };

function lookupPerson(name) {
  const k = normName(name);
  if (!k) return null;
  if (people[k]) return people[k];
  // khớp mềm: tên trong sổ là một phần của tên người gửi hoặc ngược lại
  for (const key of Object.keys(people)) { if (key && (k.includes(key) || key.includes(k))) return people[key]; }
  return null;
}

// Lệnh sổ người quen (chỉ OWNER). Trả chuỗi phản hồi nếu đã xử lý, null nếu không phải.
function handlePeople(text) {
  const t = (text || "").trim();
  // Đặt XƯNG HÔ: "gọi Tên là cách gọi" | "xưng hô Tên là cách gọi" | "Tên xưng là cách gọi"
  let m = t.match(/^\s*(?:gọi|xưng\s*hô|xưng)\s+(.{1,40}?)\s+(?:là|thành)\s+(.{1,30})\s*$/i);
  if (m) {
    const name = m[1].trim(), addr = m[2].trim().replace(/[.!,]+$/, ""); const k = normName(name);
    if (!k || !addr) return null;
    if (!people[k]) people[k] = { name, notes: [] };
    people[k].name = name; people[k].address = addr; people[k].updatedAt = Date.now(); savePeople();
    return `Ok, từ giờ mình gọi ${name} là "${addr}" nhé.`;
  }
  // Ghi: "ghi sổ Tên - ghi chú" | "sổ Tên: ghi chú"
  m = t.match(/^\s*(?:ghi\s*sổ|sổ)\s*[:\-]?\s*([^\-:]{1,40})\s*[-:]\s*(.+)/i);
  if (m) {
    const name = m[1].trim(), note = m[2].trim(); const k = normName(name);
    if (!k || !note) return null;
    if (!people[k]) people[k] = { name, notes: [] };
    people[k].name = name;
    if (!people[k].notes.some((n) => normName(n.note) === normName(note))) people[k].notes.push({ note, at: new Date().toISOString() });
    people[k].updatedAt = Date.now(); savePeople();
    return `Đã ghi vào sổ về ${name}: "${note}".`;
  }
  // Xoá: "xoá sổ Tên" | "quên Tên"
  m = t.match(/^\s*(?:xoá|xóa)\s*sổ\s+(.+)|^\s*quên\s+(.+)/i);
  if (m) { const name = (m[1] || m[2]).trim(); const k = normName(name); if (people[k]) { delete people[k]; savePeople(); return `Đã xoá ${name} khỏi sổ.`; } return `Trong sổ chưa có ${name}.`; }
  // Liệt kê: "sổ người quen"
  if (/^\s*(sổ người quen|danh sách người quen|liệt kê sổ|xem sổ)\b/i.test(t)) {
    const names = Object.values(people).map((p) => p.name);
    return names.length ? `Sổ người quen (${names.length}): ${names.join(", ")}.` : "Sổ người quen còn trống.";
  }
  // Tra: "nhớ gì về Tên" | "sổ về Tên" | "Tên là ai"
  m = t.match(/^\s*(?:nhớ gì về|sổ về|thông tin về|nhớ về)\s+(.+)/i) || t.match(/^\s*(.{1,30})\s+là ai\s*\??\s*$/i);
  if (m) {
    const p = lookupPerson(m[1].trim());
    if (!p) return null; // không có trong sổ → để coaching/hội thoại thường trả lời
    return `Sổ về ${p.name}:\n` + p.notes.map((n) => `- ${n.note}`).join("\n");
  }
  return null;
}

// ═══════════ TÓM TẮT NHÓM (chỉ OWNER, chỉ nhóm opt-in) ═══════════
// Lệnh tóm tắt — nhận cả khi "tóm tắt" KHÔNG ở đầu câu (vd "còn nhóm X thì sao, tóm tắt...", "kiểm tra toàn bộ nhóm này").
const isSummaryCmd = (t) => {
  const s = t || "";
  if (/(tóm\s*tắt|tổng\s*hợp|tóm\s*lược|tổng\s*kết)/i.test(s) && /\bnhóm\b/i.test(s)) return true;      // "...tóm tắt...nhóm..." bất kỳ vị trí
  if (/^\s*(tóm\s*tắt|tổng\s*hợp|tóm\s*lược|tổng\s*kết)\b/i.test(s)) return true;                        // "tóm tắt..." đầu câu
  if (/(chi tiết|kể|cụ thể|kiểm tra|xem\s*lại|đọc\s*lại|điểm\s*lại)\b[^\n]{0,30}\bnhóm\b/i.test(s)) return true; // "kiểm tra...nhóm", "chi tiết về nhóm"
  if (/\bnhóm\b[^\n]{0,20}\b(bàn|nói gì|thảo luận|có gì|nói chuyện gì)\b/i.test(s)) return true;
  return false;
};
// Câu NỐI TIẾP sau khi vừa tóm tắt (khớp CẢ câu để không nhầm câu coaching). Vd: "chi tiết hơn", "sao ngắn vậy", "bạn tự tóm tắt đi".
const isSummaryFollowup = (t) => {
  const s = (t || "").trim();
  if (/^(bạn |anh |em )?(tự |cứ )?(cho (mình|tôi|toi|xin) )?(tóm\s*tắt|tổng\s*hợp|chi tiết|kỹ|rõ|cụ thể|đầy đủ|nói (thêm|rõ)|liệt kê|còn|thêm)( (lại|hơn|gì|ai|nữa|đi|xem|nào|chút|thông tin))*[\s?.!]*$/i.test(s)) return true;
  // Than phiền ngắn ("sao ngắn vậy", "sơ sài quá", "thiếu rồi"...) → cũng là muốn tóm kỹ hơn
  if (s.split(/\s+/).length <= 6 && /\b(ngắn|sơ ?sài|sài quá|thiếu|chưa đủ|ít quá|ít vậy|nhiều hơn|chi tiết|tóm\s*tắt)\b/i.test(s)) return true;
  // "đi sâu / phân tích thêm / vào chi tiết..." (chỉ tính khi vừa tóm tắt xong — hàm này chỉ gọi khi lastActive) → tóm sâu hơn
  if (/(đi\s*s[âa]u|s[âa]u\s*h[ơo]n|chuy[êe]n\s*s[âa]u|v[àa]o\s*chi\s*ti[ếe]t|m[ổo]\s*x[ẻe]|ph[âa]n\s*t[íi]ch\s*(th[êe]m|k[ỹy]|s[âa]u|r[õo])|l[àa]m\s*r[õo]\s*(h[ơo]n|th[êe]m))/i.test(s)) return true;
  return false;
};
// Trích "chủ đề quan tâm riêng" khỏi câu tóm tắt (bỏ từ lệnh + tên nhóm). Rỗng nếu không có yêu cầu cụ thể.
function summaryFocusResidual(text, gname = "") {
  let f = " " + normName(text) + " ";
  for (const w of ["tom tat", "tong hop", "tom luoc", "nhom", "group", "giup", "xem", "dum", "lai", "hom nay", "hnay", "ca ngay", "cua", "cho minh", "cho toi"]) f = f.split(" " + w + " ").join(" ");
  for (const t of normName(gname).split(/\s+/)) if (t.length >= 2) f = f.split(" " + t + " ").join(" ");
  f = f.replace(/\d+\s*(tieng|gio|h|ngay)/g, " ").replace(/\s+/g, " ").trim();
  return f.length >= 4 ? f : "";
}
function parseWindowHours(t) {
  const n = normName(t);
  const m = n.match(/(\d+)\s*(tieng|gio|h|ngay|tuan)/);
  if (m) { let h = Number(m[1]); if (/ngay/.test(m[2])) h *= 24; else if (/tuan/.test(m[2])) h *= 168; return Math.min(720, Math.max(1, h)); }
  if (/toan bo|tat ca|moi noi dung|tu dau|ke tu (dau|lan|hom|ngay)|day du het|het nhe|lau nay/.test(n)) return 720; // "toàn bộ/kể từ lần cuối" → tối đa 30 ngày (cap 500 tin ở dưới)
  if (/tuan (nay|qua|vua|roi)|may ngay|gan day|dao nay|thoi gian qua/.test(n)) return 168; // ~1 tuần
  if (/hom nay|hnay|ca ngay/.test(n)) return 24;
  return 12; // mặc định 12 giờ
}

async function summarizeGroup(threadId, hours, focus = "") {
  let used = hours;
  let msgs = messagesSince(String(threadId), Date.now() - used * 3600 * 1000, 1000); // thẳng từ SQLite — mọi nhóm
  // Nhóm dạo này VẮNG (khung mặc định ≤12h quá ít tin) → tự nới rộng dần để có nội dung đủ
  if (used <= 12 && msgs.length < 15) {
    for (const h of [24, 48, 72, 168, 336, 720]) {
      const w = messagesSince(String(threadId), Date.now() - h * 3600 * 1000, 1000);
      used = h; msgs = w;
      if (w.length >= 20) break;
    }
  }
  // B3: kho SQLite ít tin (vd bot mới vào nhóm / bỏ lỡ) → lấy BÙ lịch sử qua API Zalo rồi gộp
  if (msgs.length < 15 && _api?.getGroupChatHistory) {
    try {
      const cutoff = Date.now() - used * 3600 * 1000;
      const hist = await _api.getGroupChatHistory(String(threadId), 100);
      const apiRows = (hist?.groupMsgs || [])
        .filter((gm) => !gm.isSelf)
        .map((gm) => ({ sender_name: gm.data?.dName || "", text: typeof gm.data?.content === "string" ? gm.data.content : "", ts: Number(gm.data?.ts) || 0 }))
        .filter((r) => r.text && r.ts >= cutoff);
      if (apiRows.length) {
        const seen = new Set(msgs.map((r) => `${r.ts}|${r.sender_name}|${r.text}`));
        for (const r of apiRows) { const k = `${r.ts}|${r.sender_name}|${r.text}`; if (!seen.has(k)) { msgs.push(r); seen.add(k); } }
        msgs.sort((a, b) => a.ts - b.ts);
        console.log(`📜 B3 bù ${apiRows.length} tin từ API cho nhóm ${threadId} (SQLite ít).`);
      }
    } catch (e) { console.error("B3 getGroupChatHistory lỗi:", e.message); }
  }
  if (!msgs.length) return `Mình chưa có tin nào của nhóm này để tóm tắt.`;
  hours = used; // header hiển thị đúng khung thực tế đã dùng
  const span = hours >= 168 ? `${Math.round(hours / 168)} tuần` : hours >= 48 ? `${Math.round(hours / 24)} ngày` : `${hours} giờ`;
  const recent = msgs.slice(-500);
  const transcript = recent.map((r) => `[${new Date(r.ts).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit" })}] ${r.sender_name}: ${r.text}`).join("\n").slice(0, 12000);
  const focusLine = focus ? `\n\nNGƯỜI DÙNG QUAN TÂM RIÊNG: "${focus}". Hãy ƯU TIÊN gom các chi tiết liên quan tới yêu cầu này; nếu nhóm không nhắc tới thì nói thẳng là chưa thấy, KHÔNG bịa.` : "";
  // Format cho ZALO: Zalo KHÔNG hiển thị markdown → cấm ###, **, *. Học cách trình bày gọn của các bot tốt trong nhóm.
  const sys = `Bạn tóm tắt một đoạn thảo luận NHÓM chat trên Zalo cho chủ nhóm đọc nhanh.
CÁCH TRÌNH BÀY (BẮT BUỘC, vì Zalo không hiển thị markdown):
- TUYỆT ĐỐI KHÔNG dùng ký hiệu markdown: không "#", không "*", không "**" (in đậm), không dấu sao nào.
- Mỗi mục lớn mở đầu bằng MỘT emoji + tiêu đề ngắn viết HOA, ví dụ: "🏃 CUNG ĐƯỜNG & THỜI TIẾT".
- Trong mỗi mục, mỗi ý một dòng bắt đầu bằng "• " (dấu chấm tròn), gọn.
- Tên người giữ nguyên, nêu ai cần/chốt/pass gì kèm số liệu (giá, cự ly, size...) nếu có.
- Tiếng Việt có dấu, tự nhiên, không lê thê. KHÔNG bịa điều không có trong nội dung.${focusLine}`;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_SMART}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      // maxOutputTokens PHẢI lớn hơn thinkingBudget nhiều — token "suy nghĩ" tính chung vào hạn mức,
      // để 800/512 thì nghĩ xong là hết token, nội dung bị cắt cụt (finishReason=MAX_TOKENS).
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `Tóm tắt ${recent.length} tin trong khoảng ~${span} qua:\n\n${transcript}` }] }], systemInstruction: { parts: [{ text: sys }] }, generationConfig: { temperature: 0.3, maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 256 } } })
    });
    const d = await res.json();
    let txt = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").trim();
    txt = stripMarkdown(txt); // chốt chặn: gỡ mọi markdown còn sót cho sạch trên Zalo
    return txt ? `📋 Tóm tắt nhóm (~${span} qua, ${recent.length} tin):\n\n${txt}` : "Xin lỗi, mình chưa tóm tắt được lúc này.";
  } catch (e) { return "Xin lỗi, có trục trặc khi tóm tắt, bạn thử lại sau nhé."; }
}

// Tổng hợp tình hình SỨC KHOẺ từ KHO DỮ LIỆU của bot (SQLite) — KHÔNG cần đọc Google Sheet.
async function summarizeHealth() {
  const rows = recentMeasurements(60);
  if (!rows.length) return `Mình chưa có dữ liệu đo nào của ${MEASURE_PERSON} để tổng hợp. Sếp (hoặc mẹ vợ) gửi ảnh máy đo vào nhóm để mình bắt đầu ghi nhé.`;
  const data = rows.map((r) => {
    const when = r.measured_at || new Date(r.ts).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
    const bp = r.sys && r.dia ? `HA ${r.sys}/${r.dia}${r.pulse ? ` nhịp ${r.pulse}` : ""}` : "";
    const gl = r.glucose != null ? `ĐH ${r.glucose} ${r.unit}` : "";
    return `${when}: ${[bp, gl].filter(Boolean).join(", ")}`;
  }).join("\n");
  const sys = `Bạn là trợ lý theo dõi sức khoẻ. Dưới đây là các lần đo HUYẾT ÁP / ĐƯỜNG HUYẾT thật của ${MEASURE_PERSON}. Hãy TỔNG HỢP NGẮN GỌN.
NỘI DUNG cần có (mỗi phần một MỤC): gần nhất; khoảng dao động (cao/thấp nhất); xu hướng; lần ĐÁNG LO (HA ≥160/100 hoặc đường huyết ≥250 mg/dL hoặc <70); lời khuyên NHẸ (theo dõi, nên khám bác sĩ) — TUYỆT ĐỐI không chẩn đoán/kê thuốc.
CÁCH TRÌNH BÀY (BẮT BUỘC, Zalo không hiển thị markdown):
- Mỗi MỤC mở đầu bằng MỘT emoji + tiêu đề ngắn viết HOA, vd "📍 GẦN NHẤT", "📊 DAO ĐỘNG", "📈 XU HƯỚNG", "⚠️ ĐÁNG LO", "💡 LỜI KHUYÊN". DÒNG TIÊU ĐỀ KHÔNG có dấu "•".
- Trong mỗi mục, mỗi ý một dòng bắt đầu bằng "• ".
- KHÔNG dùng "#", "*", "**". Tiếng Việt có dấu. CHỈ dựa trên số liệu, KHÔNG bịa.`;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_SMART}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `Dữ liệu ${rows.length} lần đo (cũ → mới):\n${data}` }] }], systemInstruction: { parts: [{ text: sys }] }, generationConfig: { temperature: 0.3, maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 256 } } })
    });
    const d = await res.json();
    let txt = stripMarkdown((d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").trim());
    return txt ? `🩺 TÌNH HÌNH SỨC KHOẺ ${MEASURE_PERSON.toUpperCase()} (${rows.length} lần đo)\n\n${txt}` : "Mình chưa tổng hợp được lúc này, sếp thử lại sau nhé.";
  } catch (e) { return "Có trục trặc khi tổng hợp, sếp thử lại sau nhé."; }
}

// Đọc "DD-MM-YYYY HH:MM" (hoặc DD/MM) → mốc thời gian để sắp xếp biểu đồ; không đọc được thì dùng ts ghi.
function parseMeasuredAt(s, fallbackTs) {
  const m = String(s || "").match(/(\d{1,2})[-/](\d{1,2})(?:[-/](\d{2,4}))?[\sT]+(\d{1,2}):(\d{2})/);
  if (m) { const yy = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : new Date().getFullYear(); return new Date(yy, +m[2] - 1, +m[1], +m[4], +m[5]).getTime(); }
  return fallbackTs || 0;
}
// Xếp các lần đo thành KHUNG "ngày × 2 buổi" (Sáng <12h, Chiều ≥12h); buổi thiếu để null. Cắt còn maxDays ngày gần nhất.
function buildHealthSlots(rows, maxDays = 14, throughDate = null) {
  if (!rows.length) return [];
  const parsed = rows.map((r) => {
    const d = new Date(parseMeasuredAt(r.measured_at, r.ts));
    return { t: d.getTime(), d, dayKey: `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`, part: d.getHours() < 12 ? "S" : "C", sys: r.sys, dia: r.dia, pulse: r.pulse, glucose: r.glucose };
  }).sort((a, b) => a.t - b.t);
  const lastD = parsed[parsed.length - 1].d, firstD = parsed[0].d;
  let start = new Date(firstD.getFullYear(), firstD.getMonth(), firstD.getDate());
  let end = new Date(lastD.getFullYear(), lastD.getMonth(), lastD.getDate());
  // Kéo dài khung tới 1 ngày chỉ định (vd Chủ nhật) để buổi CHƯA đo vẫn hiện "chưa đo"
  if (throughDate) { const td = new Date(throughDate.getFullYear(), throughDate.getMonth(), throughDate.getDate()); if (td > end) end = td; }
  const minStart = new Date(end); minStart.setDate(minStart.getDate() - (maxDays - 1));
  if (start < minStart) start = minStart;
  const slots = [];
  for (const cur = new Date(start); cur <= end; cur.setDate(cur.getDate() + 1)) {
    const dk = `${cur.getFullYear()}-${cur.getMonth()}-${cur.getDate()}`;
    const dayLabel = `${String(cur.getDate()).padStart(2, "0")}/${String(cur.getMonth() + 1).padStart(2, "0")}`;
    for (const part of ["S", "C"]) {
      const mm = parsed.filter((p) => p.dayKey === dk && p.part === part);
      const m = mm.length ? mm[mm.length - 1] : null; // lần mới nhất trong buổi
      slots.push({ dayLabel, part, sys: m?.sys ?? null, dia: m?.dia ?? null, pulse: m?.pulse ?? null, glucose: m?.glucose ?? null });
    }
  }
  return slots;
}
// Vẽ biểu đồ sức khoẻ → PNG buffer kèm KÍCH THƯỚC (tại VPS, không gửi dữ liệu ra ngoài). Trả {buffer,width,height,count} hoặc null.
async function renderHealthChartPng(throughDate = null, range = null) {
  let rows = recentMeasurements(range ? 600 : 80);
  if (range) rows = rows.filter((r) => { const t = parseMeasuredAt(r.measured_at, r.ts); return t >= range.fromTs && t <= range.toTs; });
  if (!rows.length) return null;
  const slots = buildHealthSlots(rows, range ? 31 : 14, throughDate);
  try {
    const { Resvg } = await import("@resvg/resvg-js");
    const rendered = new Resvg(buildHealthChartSVG(slots, MEASURE_PERSON), { background: "white" }).render();
    return { buffer: rendered.asPng(), width: rendered.width, height: rendered.height, count: rows.length, label: range?.label || "" };
  } catch (e) { console.error("Lỗi vẽ biểu đồ:", e.message); return null; }
}

// Render BẢNG (so sánh) ra PNG buffer. Trả {buffer,width,height} hoặc null.
async function renderTablePng(data) {
  try {
    const svg = buildTableSVG(data);
    if (!svg) return null;
    const { Resvg } = await import("@resvg/resvg-js");
    const r = new Resvg(svg, { background: "white" }).render();
    return { buffer: r.asPng(), width: r.width, height: r.height };
  } catch (e) { console.error("Lỗi vẽ bảng:", e.message); return null; }
}

// Render BẢNG CHẤM ĐIỂM ra PNG. Trả {buffer,width,height} hoặc null.
async function renderScoreTablePng(data) {
  try {
    const svg = buildScoreTableSVG(data);
    if (!svg) return null;
    const { Resvg } = await import("@resvg/resvg-js");
    const r = new Resvg(svg, { background: "white" }).render();
    return { buffer: r.asPng(), width: r.width, height: r.height };
  } catch (e) { console.error("Lỗi vẽ bảng điểm:", e.message); return null; }
}

// Dùng Gemini CHẤM ĐIỂM các phương án từ yêu cầu + ngữ cảnh. Trả {title,max,criteria,options,scores} hoặc null.
async function buildScoreTable(request, ctx) {
  const sys = `Bạn CHẤM ĐIỂM/đánh giá các phương án dựa trên ngữ cảnh hội thoại. Trả về DUY NHẤT JSON:
{"title":"<tiêu đề ngắn>","max":10,"criteria":["Tiêu chí 1",...],"options":["Phương án A",...],"scores":[[điểm,...],...]}
- scores[i][j] = điểm của TIÊU CHÍ i cho PHƯƠNG ÁN j, số nguyên 0..max (max thường 10).
- 2–6 phương án (options), 3–8 tiêu chí (criteria). Chấm hợp lý, có phân hoá, bám ngữ cảnh, KHÔNG bịa phương án.
- Nếu KHÔNG đủ dữ liệu, trả {"criteria":[],"options":[]}.`;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_SMART}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `NGỮ CẢNH HỘI THOẠI:\n${ctx || "(trống)"}\n\nYÊU CẦU: ${request}` }] }], systemInstruction: { parts: [{ text: sys }] }, generationConfig: { temperature: 0.2, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 256 } } })
    });
    const d = await res.json();
    const txt = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").replace(/```json|```/gi, "").trim();
    const obj = JSON.parse(txt);
    if (obj && Array.isArray(obj.criteria) && Array.isArray(obj.options) && obj.criteria.length && obj.options.length && Array.isArray(obj.scores)) return obj;
    return null;
  } catch (e) { console.error("buildScoreTable lỗi:", e.message); return null; }
}

// Ngữ cảnh hội thoại cho các tác vụ "nặng" (vẽ sơ đồ / bảng so sánh / chấm điểm): lấy SÂU hơn chat thường.
// Lý do: trong một buổi brainstorm dài, phần MÔ TẢ ý tưởng người dùng cần vẽ thường đã trôi khỏi vài tin gần nhất
// (toàn "vẽ lại đi / đâu rồi..."), khiến model tưởng "không có thông tin" rồi hỏi lại hoặc trả KHONG. Lấy ~40 tin.
function brainstormCtx(threadId, n = 40) {
  return recentMessages(threadId, n).map((m) => `${m.is_bot ? "Sơn AI" : (m.sender_name || "?")}: ${m.text}`).join("\n").slice(-6000);
}

// CHỐT trước khi vẽ: nhờ Gemini tóm tắt NGẮN "sẽ vẽ gì" để xác nhận với người dùng. Trả chuỗi (gạch đầu dòng) hoặc null.
async function buildDrawSpec(request, ctx) {
  const sys = `Người dùng muốn bạn VẼ một sơ đồ/hình minh hoạ (thường là CẤU TẠO/MẶT CẮT của một vật/máy họ đang mô tả trong buổi trao đổi). Dựa vào NGỮ CẢNH + yêu cầu, quyết định:

ƯU TIÊN VẼ. Nếu trong ngữ cảnh đã nêu được một vài BỘ PHẬN/CHI TIẾT VẬT LÝ cụ thể (vd: có khoang chứa nước ở giữa, nước tự chảy xuống khay, tự ngắt khi đầy, có vách ngăn...) → coi là ĐỦ RÕ để vẽ CẤU TẠO. Trả về 2–5 gạch đầu dòng tiếng Việt (mỗi dòng "- "): tên vật/máy + các bộ phận sẽ thể hiện. CHỈ nêu điều ĐÃ RÕ, ưu tiên mô tả MỚI NHẤT, BỎ hẳn phần người dùng đã phủ nhận/loại (vd họ đã bỏ yếu tố thú cưng thì KHÔNG nhắc nữa). KHÔNG bịa thêm bộ phận.
- Việc CHƯA biết sản phẩm "dùng để làm gì / bán cho ai" KHÔNG cản trở vẽ cấu tạo — cứ vẽ phần cơ cấu đã mô tả; nếu cần có thể thêm 1 dòng "- (Công năng/định vị: chưa chốt)".
- Một chi tiết người dùng đã SỬA hoặc BỎ coi như đã chốt theo bản mới, KHÔNG tính là mâu thuẫn.

CHỈ hỏi lại (trả về "HOI: " + 1 câu tóm đang hiểu gì + chỉ rõ chỗ chưa khớp + đúng 1 câu hỏi để chốt) khi: còn MÂU THUẪN CHƯA ai giải quyết về CHÍNH VẬT sẽ vẽ (hai mô tả ngược nhau mà chưa chốt), HOẶC hoàn toàn KHÔNG có một chi tiết vật lý nào để vẽ.

KHÔNG vẽ, KHÔNG xuất SVG ở bước này. Nếu hoàn toàn chưa có thông tin gì, trả về đúng từ: KHONG`;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_SMART}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(20000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `NGỮ CẢNH:\n${ctx || "(trống)"}\n\nYÊU CẦU: ${request}` }] }], systemInstruction: { parts: [{ text: sys }] }, generationConfig: { temperature: 0.2, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 128 } } })
    });
    const d = await res.json();
    const txt = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").trim();
    if (!txt || /^KHONG\b/i.test(txt)) return null;
    return txt.slice(0, 600);
  } catch (e) { console.error("buildDrawSpec lỗi:", e.message); return null; }
}

// Vẽ SƠ ĐỒ MINH HOẠ: nhờ Gemini sinh mã SVG sạch cho nội dung mô tả → render PNG. Trả {buffer,width,height} hoặc null.
async function drawDiagram(request, ctx) {
  const sys = `Bạn vẽ một SƠ ĐỒ / HÌNH MINH HOẠ đơn giản, rõ ràng bằng SVG cho nội dung người dùng mô tả (dựa cả vào ngữ cảnh hội thoại).
BÁM ĐÚNG Ý NGƯỜI DÙNG (QUAN TRỌNG NHẤT):
- Vẽ ĐÚNG theo MÔ TẢ của chính NGƯỜI DÙNG trong ngữ cảnh (ưu tiên mô tả MỚI NHẤT; nếu họ đã sửa/bỏ chi tiết nào thì theo bản đã sửa).
- CHỈ vẽ những bộ phận/chi tiết ĐÃ ĐƯỢC NÓI RÕ. TUYỆT ĐỐI KHÔNG tự bịa thêm bộ phận, không vẽ theo phỏng đoán của trợ lý nếu người dùng đã nói đó là sai.
- Nếu mô tả còn mơ hồ, chỉ vẽ phần đã rõ, đơn giản; đừng cố thêm thắt cho "đầy đủ".

KHUNG và BỐ CỤC (RẤT QUAN TRỌNG — tránh tràn/cắt chữ):
- Canvas: width="820" height="560", có viewBox="0 0 820 560", nền trắng (<rect x="0" y="0" width="820" height="560" fill="#ffffff"/>).
- MỌI nét vẽ và MỌI chữ phải nằm GỌN trong khung, chừa lề an toàn tối thiểu 20px mỗi cạnh: không có toạ độ x < 20 hoặc x > 800, y < 20 hoặc y > 540. TUYỆT ĐỐI không để chữ/nhãn bị cắt ở mép.
- Tiêu đề: ở trên, CĂN GIỮA (text-anchor="middle", x="410"), font-size tối đa 22. Tiêu đề dài thì RÚT GỌN cho vừa 1 dòng hoặc tách 2 dòng.
- Hình chính đặt ở giữa khung (vùng x khoảng 250–570) để chừa chỗ hai bên cho nhãn chú thích.
- Nhãn chú thích: đặt chữ GẦN bộ phận, có thể kẻ đường dẫn mảnh từ bộ phận tới chữ. Nhãn bên TRÁI dùng text-anchor="end" kết thúc trước x=200; nhãn bên PHẢI dùng text-anchor="start" bắt đầu sau x=600 và toàn bộ chữ vẫn kết thúc trước x=800. Giữ nhãn NGẮN (≤ 4–5 từ); dài thì tách 2 dòng.

YÊU CẦU KỸ THUẬT:
- Trả về DUY NHẤT mã SVG hợp lệ: bắt đầu bằng "<svg" và kết thúc "</svg>". KHÔNG kèm giải thích, KHÔNG markdown, KHÔNG \`\`\`.
- Chỉ dùng hình cơ bản: rect, circle, ellipse, line, polyline, polygon, path, text. font-family="Arial". KHÔNG dùng <image>, <script>, <foreignObject>, CSS ngoài.
- Trong thuộc tính và trong chữ KHÔNG dùng ký tự "&" trần (cần "và" thì viết chữ "và"). Mọi thẻ phải đóng đúng.
- Nhãn chữ TIẾNG VIỆT rõ ràng, chú thích các bộ phận. Bố cục gọn, cân đối, dễ hiểu. Dùng màu nhẹ nhàng.
- Nếu không đủ thông tin để vẽ, trả về đúng một từ: KHONG`;
  // Một lần sinh SVG → trả chuỗi SVG đã cắt gọn + làm sạch, hoặc null nếu không hợp lệ.
  const genOnce = async () => {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_SMART}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(40000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `NGỮ CẢNH:\n${ctx || "(trống)"}\n\nVẼ: ${request}` }] }], systemInstruction: { parts: [{ text: sys }] }, generationConfig: { temperature: 0.3, maxOutputTokens: 8192, thinkingConfig: { thinkingBudget: 256 } } })
    });
    const d = await res.json();
    let svg = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").replace(/```svg|```xml|```/gi, "").trim();
    const i = svg.indexOf("<svg"), j = svg.lastIndexOf("</svg>");
    if (i < 0 || j < 0) return null;
    svg = svg.slice(i, j + 6);
    if (/<\s*(script|foreignObject|image)\b/i.test(svg) || svg.length > 80000) return null; // chặn SVG lạ/nặng
    // Làm sạch ký tự "&" trần (nguyên nhân thường gặp khiến resvg báo "unknown token") → &amp; mà không đụng entity hợp lệ.
    svg = svg.replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/g, "&amp;");
    return svg;
  };
  // Render SVG → PNG (resvg có thể ném nếu SVG lỗi cú pháp). Thử tối đa 2 lần vì sinh SVG có yếu tố ngẫu nhiên.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const svg = await genOnce();
      if (!svg) continue;
      const { Resvg } = await import("@resvg/resvg-js");
      const r = new Resvg(svg, { background: "white" }).render();
      return { buffer: r.asPng(), width: r.width, height: r.height };
    } catch (e) { console.error(`drawDiagram lỗi (lần ${attempt + 1}):`, e.message); }
  }
  return null;
}

// Dùng Gemini sinh DỮ LIỆU bảng so sánh từ yêu cầu + ngữ cảnh hội thoại. Trả {title,columns,rows} hoặc null.
async function buildComparisonTable(request, ctx) {
  const sys = `Bạn tạo BẢNG SO SÁNH/ĐÁNH GIÁ từ yêu cầu + ngữ cảnh hội thoại. Trả về DUY NHẤT JSON:
{"title":"<tiêu đề ngắn>","columns":["Cột 1","Cột 2",...],"rows":[["ô","ô",...],...]}
- Cột đầu thường là TIÊU CHÍ, hoặc tên mục được so sánh. Mỗi ô NGẮN GỌN (vài từ, tối đa ~14 từ), không markdown.
- 2–6 cột, 2–12 dòng. Bám đúng nội dung đã bàn trong ngữ cảnh, KHÔNG bịa.
- Nếu KHÔNG đủ dữ liệu để lập bảng, trả {"columns":[],"rows":[]}.`;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL_SMART}:generateContent`, {
      method: "POST", signal: AbortSignal.timeout(30000),
      headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `NGỮ CẢNH HỘI THOẠI:\n${ctx || "(trống)"}\n\nYÊU CẦU: ${request}` }] }], systemInstruction: { parts: [{ text: sys }] }, generationConfig: { temperature: 0.2, maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 256 } } })
    });
    const d = await res.json();
    const txt = (d.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "").replace(/```json|```/gi, "").trim();
    const obj = JSON.parse(txt);
    if (obj && Array.isArray(obj.columns) && Array.isArray(obj.rows) && obj.columns.length && obj.rows.length) return obj;
    return null;
  } catch (e) { console.error("buildComparisonTable lỗi:", e.message); return null; }
}

// 5. Khởi chạy Bot Zalo
async function main() {
  const zalo = new Zalo();

  const CRED_FILE = "credentials.json";
  let api = null;

  // Thử đăng nhập bằng phiên đã lưu để khỏi quét QR mỗi lần restart
  if (fs.existsSync(CRED_FILE)) {
    try {
      const cred = JSON.parse(fs.readFileSync(CRED_FILE, "utf-8"));
      api = await zalo.login(cred);
      console.log("✅ Đăng nhập bằng phiên đã lưu (không cần QR).");
    } catch (e) {
      console.error("⚠️ Phiên đã lưu không dùng được, chuyển sang quét QR:", e.message);
      api = null;
    }
  }

  // Không có phiên hợp lệ → quét QR
  if (!api) {
    api = await zalo.loginQR();
  }

  // Lưu/cập nhật phiên (chmod 600) để lần sau khỏi quét QR
  try {
    const ctx = (typeof api.getContext === "function" ? api.getContext() : api.ctx) || {};
    if (ctx.imei && ctx.cookie && ctx.userAgent) {
      const cred = {
        imei: ctx.imei,
        userAgent: ctx.userAgent,
        language: ctx.language || "vi",
        cookie: typeof ctx.cookie.toJSON === "function" ? ctx.cookie.toJSON() : ctx.cookie
      };
      fs.writeFileSync(CRED_FILE, JSON.stringify(cred));
      try { fs.chmodSync(CRED_FILE, 0o600); } catch (e) {}
      console.log("💾 Đã lưu phiên đăng nhập vào " + CRED_FILE + " (chmod 600).");
    }
  } catch (e) {
    console.error("⚠️ Không lưu được phiên:", e.message);
  }

  loadSessions(); // #1c: khôi phục context ngắn hạn từ lần chạy trước (nếu còn hạn)

  _api = api; // cho các hàm cấp module (summarizeGroup…) dùng
  const myId = String(api.ctx?.uid || BOT_UID_FALLBACK);
  console.log("✅ Bot đã sẵn sàng! UID của bot là: " + myId);
  resolveFamilyGroupName(); // nạp tên nhóm gia đình (fire-and-forget, không chặn khởi động)

  // ── Gom ảnh nhóm với câu hỏi có tag (Zalo tách ảnh + chữ thành nhiều tin riêng) ──
  const groupPending = new Map(); // key `${threadId}:${senderId}` -> bộ đệm gom tin
  const GROUP_WINDOW = 90_000;    // ảnh không-tag chỉ được ghép nếu có tag trong 90s
  const GROUP_GRACE = 4000;       // có tag nhưng chưa có ảnh: chờ tối đa 4s xem ảnh gửi kèm có tới không
  const GROUP_DEBOUNCE = 2000;    // khi ảnh đã bắt đầu tới: gom trọn loạt trong 2s rồi trả lời 1 lần

  const sendTyping = (threadId, msgType) => { try { api.sendTypingEvent(threadId, msgType)?.catch?.(() => {}); } catch (e) {} };
  // Kênh cảnh báo riêng cho chủ (vd Gemini hết credit) — dùng qua alertOwner() với throttle.
  if (OWNER_UID) _ownerAlert = (text) => { try { api.sendMessage({ msg: text }, OWNER_UID, ThreadType.User); } catch (e) {} };
  // Thi thoảng gửi kèm STICKER cho sinh động (chỉ trong nhóm, tình huống vui, theo xác suất STICKER_CHANCE)
  const _stickerCache = new Map();
  const STICKER_KW = { HAHA: "cười", LOVE: "thương", WOW: "bất ngờ", COOL: "đỉnh", THANKS: "cảm ơn", OK: "ok", HELLO: "chào", LIKE: "vui" };
  const STICKER_FUN = new Set(["HAHA", "LOVE", "WOW", "COOL", "THANKS", "OK", "HELLO", "LIKE"]);
  const sendStickerByKeyword = async (threadId, msgType, kw) => {
    try {
      let list = _stickerCache.get(kw);
      if (list === undefined) {
        const res = await api.searchSticker(kw);
        const arr = Array.isArray(res) ? res : (res?.result || res?.items || []);
        list = arr
          .map((t) => ({ id: Number(t.sticker_id ?? t.id), cateId: Number(t.cate_id ?? t.cateId ?? 0), type: Number(t.type ?? 0) }))
          .filter((s) => s.id)
          .slice(0, 12); // giữ tối đa 12 cái để xoay vòng
        _stickerCache.set(kw, list);
        console.log(`🎨 searchSticker("${kw}") → ${list.length} sticker`);
      }
      if (list && list.length) {
        const s = list[Math.floor(Math.random() * list.length)]; // chọn ngẫu nhiên → đa dạng, không lặp
        await api.sendSticker(s, threadId, msgType);
        console.log(`🎨 Đã gửi sticker id ${s.id} (kw "${kw}").`);
        return true;
      }
    } catch (e) { console.error("🎨 Sticker lỗi:", e.message); }
    return false;
  };
  const maybeSendSticker = async (threadId, msgType, cat, isGroup) => {
    if (STICKER_CHANCE <= 0 || !isGroup || !STICKER_FUN.has(cat)) return;
    if (Math.random() * 100 >= STICKER_CHANCE) return;
    await sendStickerByKeyword(threadId, msgType, STICKER_KW[cat] || "vui");
  };
  // Gửi tin bền: kèm quote + mentions (tag) + styles (đậm/màu); nếu quote lỗi (tin `webchat`) → gửi lại KHÔNG quote (vẫn giữ tag+styles)
  const safeSend = async (msgText, threadId, msgType, quoteData = null, mentions = null, styles = null) => {
    const base = { msg: msgText };
    if (mentions && mentions.length) base.mentions = mentions;
    if (styles && styles.length) base.styles = styles;
    try { await api.sendMessage(quoteData ? { ...base, quote: quoteData } : base, threadId, msgType); return true; }
    catch (e) {
      try { await api.sendMessage(base, threadId, msgType); return true; }
      catch (e2) { console.error("Gửi tin thất bại:", e2.message); return false; }
    }
  };
  // Bot CHỦ ĐỘNG nhắn CHỦ (báo cáo sáng, hỏi duyệt cảnh báo, nhắc…): gửi DM + GHI vào lịch sử hội thoại
  // của chính DM đó, để lượt sau model nhớ mình vừa nói gì (fix "trả lời có/ok mà bot không nhớ context").
  const ownerDMKey = OWNER_UID ? `${OWNER_UID}:${OWNER_UID}` : "";
  const dmOwner = async (text, remember = true) => {
    if (!OWNER_UID || !text) return false;
    const ok = await safeSend(text, OWNER_UID, ThreadType.User);
    if (remember && ok) { try { appendBotHistory(ownerDMKey, text); } catch {} }
    return ok;
  };
  // Dựng phần "@Tên @Tên2 " ở đầu tin + mảng mentions {uid,pos,len} tương ứng (để tag lại người user đã tag)
  const buildMentionsPrefix = (list) => {
    let prefix = ""; const mentions = [];
    const seen = new Set();
    for (const m of list) {
      const tag = (m.text || "").trim();
      if (!tag || !m.uid || seen.has(String(m.uid))) continue;
      seen.add(String(m.uid));
      mentions.push({ uid: String(m.uid), pos: prefix.length, len: tag.length });
      prefix += tag + " ";
    }
    return { prefix, mentions };
  };

  // Lấy danh sách thành viên nhóm (tên + uid), cache 1 giờ (thành viên ít đổi)
  const _memberCache = new Map();
  const getGroupMembers = async (threadId) => {
    const k = String(threadId);
    const hit = _memberCache.get(k);
    if (hit && Date.now() - hit.at < 3600000) return hit.members;
    try {
      const info = await api.getGroupInfo(k);
      const g = info?.gridInfoMap?.[k];
      const ids = (g?.memVerList || []).map((x) => String(x).split("_")[0]).filter(Boolean);
      if (!ids.length) return hit?.members || [];
      const prof = await api.getGroupMembersInfo(ids);
      const members = Object.values(prof?.profiles || {})
        .map((p) => ({ uid: String(p.id || p.globalId || ""), name: (p.displayName || p.zaloName || "").trim() }))
        .filter((m) => m.uid && m.name.length >= 2);
      _memberCache.set(k, { members, at: Date.now() });
      return members;
    } catch (e) { console.error("getGroupMembers lỗi:", e.message); return hit?.members || []; }
  };
  // Tên nhóm (cache 1h) — để tóm tắt/khớp tên nhóm khi chủ nhắn từ DM.
  const _gnameCache = new Map();
  const groupNameOf = async (threadId) => {
    const k = String(threadId || "");
    if (!k) return "";
    const c = _gnameCache.get(k);
    if (c && Date.now() - c.at < 3600000) return c.name;
    try {
      const info = await api.getGroupInfo(k);
      const name = (info?.gridInfoMap?.[k]?.name || "").trim() || `nhóm …${k.slice(-4)}`;
      _gnameCache.set(k, { name, at: Date.now() });
      return name;
    } catch (e) { return `nhóm …${k.slice(-4)}`; }
  };
  // Từ câu lệnh DM "tóm tắt nhóm <tên/biệt danh>", khớp ra nhóm bot đang ở. Trả {threadId,name} | "MULTI" | null.
  const resolveGroupByName = async (text) => {
    const gs = groupThreads(); if (!gs.length) return null;
    // Ưu tiên BÍ DANH ("gia đình", "family"...) — khớp trước theo cụm dài nhất
    if (GROUP_ALIASES.size) {
      const q = " " + normName(text) + " ";
      let best = null;
      for (const [alias, tid] of GROUP_ALIASES) if (q.includes(" " + alias + " ") && (!best || alias.length > best.alias.length)) best = { alias, tid };
      if (best) return { threadId: best.tid, name: await groupNameOf(best.tid) };
    }
    // Lấy tên các nhóm SONG SONG (getGroupInfo cache lạnh sau restart → nối tiếp 10 nhóm rất chậm,
    // làm lệnh "tóm tắt" trả chậm và lỡ nhịp khi chủ nhắn tiếp tên nhóm ở tin sau).
    const named = await Promise.all(gs.map(async (g) => ({ threadId: String(g.thread_id), name: await groupNameOf(g.thread_id) })));
    return pickGroupByName(text, named);
  };
  const listGroupsForOwner = async () => {
    const gs = groupThreads();
    const names = (await Promise.all(gs.slice(0, 12).map((g) => groupNameOf(g.thread_id)))).filter(Boolean);
    return names.length ? "Các nhóm mình đang theo: " + names.join(", ") : "(chưa có nhóm nào)";
  };
  // Tìm thành viên nhóm được NHẮC TÊN trong câu (để tag họ). Khớp theo 1-2 từ đầu của tên (≥3 ký tự).
  const membersMentionedIn = (promptText, members, excludeUids) => {
    const p = " " + normName(promptText).replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ") + " ";
    const out = [];
    for (const m of members) {
      if (excludeUids.has(String(m.uid))) continue;
      const words = normName(m.name).split(/\s+/).slice(0, 2).filter((w) => w.length >= 3);
      if (words.some((w) => p.includes(" " + w + " "))) out.push({ uid: m.uid, text: "@" + m.name });
    }
    return out;
  };

  // "Đã xem" (best-effort) — nhiều field lấy từ gói tin gốc; lỗi thì bỏ qua im lặng
  const markSeen = (msg) => {
    try {
      const d = msg.data || {};
      if (!d.msgId) return;
      api.sendSeenEvent(
        { msgId: d.msgId, cliMsgId: d.cliMsgId, uidFrom: d.uidFrom, idTo: d.idTo, msgType: d.msgType, st: d.st, at: d.at, cmd: d.cmd, ts: d.ts },
        msg.type
      )?.catch?.(() => {});
    } catch (e) {}
  };

  async function traLoi(ctx) {
    const { threadId, msgType, quoteMsg, reactMsg, senderId, senderName, chatScope, prompt, imageUrls, isGroup, quotedText, quotedImageUrl, forwardMentions } = ctx;
    // Nhóm: history CHUNG theo thread (bám mạch nhiều người). 1-1: riêng theo người.
    const historyKey = isGroup ? `group:${threadId}` : `${senderId}:${threadId}`;
    const groupSpeaker = isGroup ? senderName : "";
    const cmdText = stripLeadingBotName(prompt); // "Sơn tóm tắt..." → "tóm tắt..." để nhận lệnh đúng dù có gọi tên

    // Lệnh SỔ NGƯỜI QUEN + TÓM TẮT NHÓM (chỉ OWNER) và NHẮC HẸN (mọi người) — xử lý trước, không cần LLM chính
    try {
      const inHealthGroup = isGroup && HEALTH_GROUPS.includes(String(threadId)) && MEASURE_SENDERS.has(senderId);
      const healthAllowed = (OWNER_UID && senderId === OWNER_UID) || inHealthGroup;
      // Chỉ GỬI dữ liệu sức khoẻ ở nơi riêng tư: DM với chủ, hoặc trong nhóm gia đình.
      // Nếu chủ lỡ gọi ở nhóm KHÁC → gửi riêng vào DM của chủ, chỉ để lại ghi chú trung lập ở nhóm đó (không lộ số liệu).
      const healthInPlace = !isGroup || inHealthGroup;
      const hOutThread = healthInPlace ? threadId : OWNER_UID;
      const hOutType = healthInPlace ? msgType : ThreadType.User;
      // BIỂU ĐỒ xu hướng sức khoẻ (vẽ tại VPS, gửi ảnh)
      // "vẽ / vẽ lại" trơ ngay sau khi vừa bàn biểu đồ/số đo sức khoẻ cũng tính là lệnh vẽ biểu đồ
      // (vd chủ nhắn "cái ngày 27/10 sao không vẽ lại" — không có chữ "biểu đồ" nên trước đây lọt).
      let wantHealthChart = isHealthChartCmd(cmdText);
      if (!wantHealthChart && healthAllowed) {
        const recentHist = (getUserHistory(historyKey) || []).slice(-6).map((h) => h?.parts?.[0]?.text || "").join("\n");
        if (isRedrawChartHint(cmdText, recentHist)) wantHealthChart = true;
      }
      if (wantHealthChart && healthAllowed) {
        sendTyping(hOutThread, hOutType);
        const chartRange = parseChartRange(cmdText);
        const chart = await renderHealthChartPng(null, chartRange);
        if (!chart) { await safeSend(chartRange ? `Mình chưa có số đo nào trong ${chartRange.label} để vẽ, Sếp ơi.` : "Mình chưa có dữ liệu đo để vẽ biểu đồ, hoặc đang trục trặc chút. Sếp thử lại sau nhé.", hOutThread, hOutType); return; }
        try {
          await api.sendMessage({ msg: `📈 Biểu đồ sức khoẻ ${MEASURE_PERSON}${chart.label ? " — " + chart.label : ""} (${chart.count} lần đo)`, attachments: [{ data: chart.buffer, filename: "bieu-do-suc-khoe.png", metadata: { totalSize: chart.buffer.length, width: chart.width, height: chart.height } }] }, hOutThread, hOutType);
          if (!healthInPlace) await safeSend("Mình gửi biểu đồ sức khoẻ riêng cho Sếp rồi nhé 👍", threadId, msgType, quoteMsg);
        } catch (e) { console.error("Lỗi gửi biểu đồ:", e.message); await safeSend("Mình vẽ được biểu đồ nhưng gửi ảnh chưa được, sếp thử lại nhé.", hOutThread, hOutType); }
        return;
      }
      // TỔNG HỢP SỨC KHOẺ (từ kho dữ liệu bot) — ưu tiên trước "tóm tắt nhóm". Cho chủ (DM) + người gửi chỉ số (trong nhóm sức khoẻ).
      if (isHealthSummaryCmd(cmdText) && healthAllowed) {
        sendTyping(hOutThread, hOutType);
        const s = await summarizeHealth();
        const full = `${s}${MEASURE_SHEET_VIEW_URL ? `\n\n📊 Bảng chi tiết: ${MEASURE_SHEET_VIEW_URL}` : ""}`;
        const parts = chunkForChat(full, 1800, 4);
        for (let i = 0; i < parts.length; i++) { if (i > 0) await new Promise((r) => setTimeout(r, 500)); await safeSend(parts[i], hOutThread, hOutType, (healthInPlace && i === 0) ? quoteMsg : null, null, styleHeaders(parts[i])); }
        if (!healthInPlace) await safeSend("Mình gửi tình hình sức khoẻ riêng cho Sếp rồi nhé 👍", threadId, msgType, quoteMsg);
        return;
      }
      if (OWNER_UID && senderId === OWNER_UID) {
        // Đang chờ chủ trả lời "tóm tắt nhóm nào?" (trong 3 phút) → tin kế tiếp coi như TÊN NHÓM, dù không có chữ "tóm tắt"
        const pend = !isGroup ? pendingSummary.get(senderId) : null;
        const pendActive = pend && (Date.now() - pend.at < 180000);
        const lastSum = !isGroup ? lastSummaryGroup.get(senderId) : null;
        const lastActive = lastSum && (Date.now() - lastSum.at < 300000);       // nhớ nhóm vừa tóm trong 5 phút
        const followup = lastActive && isSummaryFollowup(cmdText);                // "chi tiết hơn", "còn gì nữa"... → tóm tiếp nhóm cũ
        if (isSummaryCmd(cmdText) || pendActive || followup) {
          const sendChunks = async (msgText) => { sendTyping(threadId, msgType); const parts = chunkForChat(msgText, 1800, 4); for (let i = 0; i < parts.length; i++) { if (i > 0) await new Promise((r) => setTimeout(r, 600)); await safeSend(parts[i], threadId, msgType, i === 0 ? quoteMsg : null, null, styleHeaders(parts[i])); } try { logMsg({ threadId, isGroup, senderId: "", senderName: "Sơn AI", text: msgText, isBot: true }); } catch {} };
          if (isGroup) {
            // Trong nhóm: tóm tắt thẳng nhóm này từ SQLite (không cần bật opt-in nữa)
            const focusG = summaryFocusResidual(cmdText) ? cmdText.trim() : "";
            await sendChunks(await summarizeGroup(String(threadId), parseWindowHours(cmdText), focusG));
            return;
          }
          // DM: xác định nhóm theo TÊN; câu nối ("chi tiết hơn") hoặc "nhóm này/đó" → dùng lại nhóm VỪA tóm
          // Câu NỐI TIẾP thuần ("đi sâu/chi tiết hơn", KHÔNG nêu tên nhóm mới) → BÁM nhóm vừa tóm, KHÔNG dò tên
          // (câu "đi sâu hơn" dễ khớp nhầm token sang nhóm khác nếu đem đi resolve).
          let g;
          if (followup && !isSummaryCmd(cmdText) && lastSum) {
            g = { threadId: lastSum.threadId, name: lastSum.name };
          } else {
            g = await resolveGroupByName(cmdText);
            if ((!g || g === "MULTI") && (followup || (lastActive && /\bnhóm (này|đó|đấy|trên|kia|nay|do|ay)\b/i.test(cmdText)))) g = { threadId: lastSum.threadId, name: lastSum.name };
          }
          if (!g || g === "MULTI") {
            if (isSummaryCmd(cmdText)) {
              // Là lệnh tóm tắt nhưng chưa rõ nhóm → hỏi lại + NHỚ ngữ cảnh (kèm chủ đề quan tâm để lần sau dùng lại)
              pendingSummary.set(senderId, { at: Date.now(), focus: (pend && pend.focus) || (summaryFocusResidual(cmdText) ? cmdText.trim() : "") });
              await sendChunks(g === "MULTI" ? `Có nhiều nhóm khớp, bạn nói rõ tên hơn nhé. ${await listGroupsForOwner()}` : `Bạn muốn tóm tắt nhóm nào? ${await listGroupsForOwner()}`);
              return;
            }
            pendingSummary.delete(senderId); // đang chờ nhưng tin này không phải tên nhóm → thả ra, để trả lời như thường
          } else {
            pendingSummary.delete(senderId);
            const ownFocus = summaryFocusResidual(cmdText, g.name) ? cmdText.trim() : "";
            // Câu nối thuần ("đi sâu hơn") KHÔNG nêu chủ đề mới → GIỮ chủ đề của lần tóm trước (vd "tình trạng ba"),
            // tránh bị trôi sang tóm tắt chung chung mọi người.
            const baseFocus = ownFocus || (pend && pend.focus) || ((followup && lastSum && lastSum.focus) ? lastSum.focus : "");
            const detail = followup
              ? (baseFocus ? ` Lần này ĐÀO SÂU HƠN đúng trọng tâm "${baseFocus}": chi tiết, đầy đủ hơn, BÁM SÁT chủ đề này, KHÔNG lan sang chuyện/người khác.` : " Lần này CHI TIẾT, ĐẦY ĐỦ hơn: nêu rõ từng người và từng việc cụ thể.")
              : "";
            const s = await summarizeGroup(g.threadId, parseWindowHours(cmdText), baseFocus + detail);
            lastSummaryGroup.set(senderId, { threadId: g.threadId, name: g.name || String(g.threadId), at: Date.now(), focus: baseFocus }); // nhớ nhóm + CHỦ ĐỀ để câu "đi sâu hơn" sau bám đúng
            await sendChunks(`📋 (Nhóm: ${g.name || g.threadId})\n\n${s.replace(/^📋[^\n]*\n\n/, "")}`); return;
          }
        }
        const pr = handlePeople(cmdText);
        if (pr) { await safeSend(pr, threadId, msgType, quoteMsg); return; }
      }
      // #2 Bình chọn (poll) — chỉ trong nhóm (Zalo poll là tính năng nhóm)
      const pv = parsePoll(cmdText);
      if (pv) {
        if (!isGroup) { await safeSend("Bình chọn chỉ tạo được trong nhóm nha. Bạn vào nhóm rồi nhờ mình tạo giúp nhé!", threadId, msgType, quoteMsg); return; }
        if (pv.help) { await safeSend('Mình tạo bình chọn giúp bạn nhé. Cú pháp: "tạo poll: Câu hỏi | Lựa chọn 1 | Lựa chọn 2 | ..."', threadId, msgType, quoteMsg); return; }
        try {
          await api.createPoll({ question: pv.question, options: pv.options, allowMultiChoices: false }, threadId);
          await safeSend(`✅ Đã tạo bình chọn "${pv.question}" (${pv.options.length} lựa chọn) trong nhóm rồi nha!`, threadId, msgType, quoteMsg);
        } catch (e) {
          console.error("Lỗi tạo poll:", e.message);
          await safeSend("Ui mình tạo bình chọn chưa được, bạn thử lại giúp mình nhé!", threadId, msgType, quoteMsg);
        }
        return;
      }
      // Gửi link bảng theo dõi sức khoẻ (Google Sheet) + vài chỉ số gần nhất
      if (isHealthSheetCmd(cmdText)) {
        const rows = recentMeasurements(5);
        let body = MEASURE_SHEET_VIEW_URL ? `📊 Bảng theo dõi sức khoẻ:\n${MEASURE_SHEET_VIEW_URL}` : "Mình chưa được nối Google Sheet. Sếp đưa link Sheet để mình gắn nhé.";
        if (rows.length) {
          body += "\n\nMấy lần đo gần nhất:";
          for (const r of rows) {
            const p = [];
            if (r.sys && r.dia) p.push(`HA ${r.sys}/${r.dia}`);
            if (r.pulse) p.push(`nhịp ${r.pulse}`);
            if (r.glucose != null) p.push(`ĐH ${r.glucose}${r.unit ? " " + r.unit : ""}`);
            body += `\n• ${new Date(r.ts).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" })} — ${r.person || "?"}: ${p.join(", ")}`;
          }
        }
        await safeSend(body, threadId, msgType, quoteMsg);
        return;
      }
      const rr = await handleReminder({ prompt: cmdText, senderId, senderName, threadId, msgType });
      if (rr) { await safeSend(rr, threadId, msgType, quoteMsg); try { logMsg({ threadId, isGroup, senderId: "", senderName: "Sơn AI", text: rr, isBot: true }); } catch {} return; }
      // "GHI NHẬN" số đo — người nhà HỎI trực tiếp (trong nhóm sức khoẻ hoặc chủ DM)
      if (isAckCmd(cmdText) && ((isGroup && HEALTH_GROUPS.includes(String(threadId))) || (!isGroup && OWNER_UID && String(senderId) === String(OWNER_UID)))) {
        // Nếu user TAG/REPLY vào một tấm ảnh (hoặc gửi kèm ảnh) → ĐỌC ảnh đó rồi ghi nhận đúng số trong ảnh
        const imgToRead = (imageUrls && imageUrls[0]) || quotedImageUrl;
        if (imgToRead) {
          sendTyping(threadId, msgType);
          const part = await urlToBase64(imgToRead).catch(() => null);
          const { isDevice, readings } = part ? await extractMeasurements([part], cmdText) : { isDevice: false, readings: [] };
          if (readings && readings.length) {
            const m = { kind: "", sys: null, dia: null, pulse: null, glucose: null, unit: "", measured_at: "", note: "" };
            const kinds = new Set();
            for (const rd of readings) {
              if (rd.sys && m.sys == null) { m.sys = rd.sys; m.dia = rd.dia ?? m.dia; }
              if (rd.pulse && m.pulse == null) m.pulse = rd.pulse;
              if (rd.glucose != null && m.glucose == null) { m.glucose = rd.glucose; if (rd.unit) m.unit = rd.unit; }
              if (rd.measured_at && !m.measured_at) m.measured_at = rd.measured_at;
              if (rd.kind) kinds.add(rd.kind);
            }
            if (!m.measured_at) m.measured_at = new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
            if (!m.unit) m.unit = m.glucose != null ? "mg/dL" : "mmHg";
            m.kind = [...kinds].join(" + ");
            const person = personFromText(cmdText, MEASURE_PERSON);
            // Chống GHI TRÙNG: tấm này có thể đã tự động ghi khi gửi lần đầu → cùng chỉ số trong ~6h thì chỉ xác nhận, không lưu lại
            const dup = recentMeasurements(12).find((x) => (x.sys ?? null) === (m.sys ?? null) && (x.dia ?? null) === (m.dia ?? null) && (x.glucose ?? null) === (m.glucose ?? null) && (m.sys != null || m.glucose != null) && (Date.now() - x.ts) < 6 * 3600 * 1000);
            const ev = evalMeasurement(m);
            const saved = dup ? null : await pushMeasurement(m, person);
            const sum = dup ? [m.sys && m.dia ? `huyết áp ${m.sys}/${m.dia}` : "", m.pulse ? `nhịp ${m.pulse}` : "", m.glucose != null ? `đường huyết ${m.glucose}${m.unit ? " " + m.unit : ""}` : ""].filter(Boolean).join(", ") : saved.summary;
            let txt = `${dup ? "✅ Số này mình đã ghi nhận rồi nhé" : "✅ Đã ghi nhận"}: ${sum}${m.measured_at ? `\n🕒 Đo lúc: ${m.measured_at}` : ""} — ${person}${dup ? "" : `\n(${sheetSaveStatus(saved.sheet)}.)`}`;
            if (ev.level === "warning") txt += `\n⚠️ ${ev.notes.join("; ")}. Theo dõi thêm nhé.`;
            else if (ev.level === "critical") txt += `\n🚨 ${ev.notes.join("; ")}! Nên đo lại và hỏi bác sĩ sớm.`;
            await safeSend(txt, threadId, msgType, quoteMsg);
            return;
          }
          if (isDevice) { await safeSend("Mình thấy đây là ảnh máy đo nhưng đọc số chưa rõ 😅 Sếp chụp lại rõ nét (đủ ánh sáng, không lóa) rồi gửi/ tag lại giúp mình nhé.", threadId, msgType, quoteMsg); return; }
          await safeSend("Tấm này mình không thấy là ảnh máy đo huyết áp/đường huyết. Sếp tag đúng ảnh máy đo để mình ghi nhé 🙂", threadId, msgType, quoteMsg); return;
        }
        // Không kèm/không tag ảnh → xác nhận số đo GẦN NHẤT đã lưu trong sổ
        const rows = recentMeasurements(3);
        if (!rows.length) { await safeSend("Mình chưa thấy số đo nào gần đây. Gửi/ tag ảnh máy đo (huyết áp/đường huyết) để mình ghi nhận giúp nhé 🙂", threadId, msgType, quoteMsg); return; }
        const r = rows[rows.length - 1];
        const p = [];
        if (r.sys && r.dia) p.push(`huyết áp ${r.sys}/${r.dia}`);
        if (r.pulse) p.push(`nhịp ${r.pulse}`);
        if (r.glucose != null) p.push(`đường huyết ${r.glucose}${r.unit ? " " + r.unit : ""}`);
        const when = r.measured_at || new Date(r.ts).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
        await safeSend(`✅ Số đo gần nhất của ${r.person || MEASURE_PERSON} mình đã lưu:\n• ${when} — ${p.join(", ")}\n(Nếu muốn ghi tấm mới, Sếp tag vào đúng ảnh máy đo nhé.)`, threadId, msgType, quoteMsg);
        return;
      }
      // D4: KIỂM TRA LINK an toàn (zca-js scanURL) — lấy URL trong câu hoặc tin được trích dẫn
      if (isScanCmd(cmdText)) {
        const urls = [...new Set([...(prompt || "").matchAll(URL_RE), ...(quotedText || "").matchAll(URL_RE)].map((m) => m[0]))].slice(0, 5);
        if (!urls.length) { await safeSend("Bạn gửi kèm đường link (hoặc trả lời vào tin có link) để mình kiểm tra giúp nhé.", threadId, msgType, quoteMsg); return; }
        sendTyping(threadId, msgType);
        const lines = [];
        for (const u of urls) {
          try { const r = await api.scanURL(u); lines.push(`${r?.isSafe ? "✅ An toàn" : "⚠️ KHÔNG an toàn"}: ${u}`); }
          catch (e) { lines.push(`❓ Chưa kiểm tra được: ${u}`); }
        }
        const anyBad = lines.some((l) => l.startsWith("⚠️"));
        await safeSend(lines.join("\n") + (anyBad ? "\n\nCó link đáng ngờ — cẩn thận đừng bấm/đăng nhập nhé." : ""), threadId, msgType, quoteMsg);
        return;
      }
      // B2: CHỦ duyệt kết bạn thủ công — "duyệt kb <uid>"
      if (OWNER_UID && senderId === OWNER_UID) {
        const mkb = (cmdText || "").match(/^(duy[eệ]t|đ[ồo]ng\s*ý)\s*(k[ếe]t\s*b[ạa]n|kb)\s*(\d{6,})/i);
        if (mkb) {
          try { await api.acceptFriendRequest(mkb[3]); await safeSend(`✅ Đã đồng ý kết bạn với ${mkb[3]}.`, threadId, msgType, quoteMsg); }
          catch (e) { await safeSend("Duyệt kết bạn chưa được (có thể lời mời đã hết hạn), thử lại nhé.", threadId, msgType, quoteMsg); }
          return;
        }
      }
    } catch (e) { console.error("Lỗi lệnh nhắc/sổ/link:", e.message); }

    // Yêu cầu gửi STICKER trực tiếp → gửi luôn (không cần LLM, không tự nhận "không gửi được")
    if (/\b(sticker|nhãn dán)\b|thả (cái |1 |một )?(sticker|icon)|g[ửu]i (cho )?(m[ìi]nh |xin )?(c[áa]i |1 |m[ộo]t )?(sticker|nh[ãa]n d[áa]n|icon)/i.test(prompt || "")) {
      const kws = ["vui", "cười", "chào", "thương", "ok", "đỉnh"];
      const ok = await sendStickerByKeyword(threadId, msgType, kws[Math.floor(Math.random() * kws.length)]);
      await safeSend(ok ? "Sticker đây nha 😄" : "Ui mình lục mãi chưa ra cái ưng, để lát nữa nha 😅", threadId, msgType, quoteMsg);
      return;
    }

    // CHẤM ĐIỂM các phương án → dựng BẢNG CHẤM ĐIỂM (ma trận có màu + TỔNG) thành ảnh.
    if (isScoreCmd(cmdText)) {
      sendTyping(threadId, msgType);
      const ctxRecent = brainstormCtx(threadId);
      const data = await buildScoreTable(cmdText, ctxRecent);
      if (data) {
        const png = await renderScoreTablePng(data);
        if (png) {
          try {
            await api.sendMessage({ msg: data.title ? `📊 ${data.title}` : "📊 Bảng chấm điểm", attachments: [{ data: png.buffer, filename: "cham-diem.png", metadata: { totalSize: png.buffer.length, width: png.width, height: png.height } }] }, threadId, msgType);
            console.log(`📊 Đã gửi bảng chấm điểm (${data.options.length} phương án × ${data.criteria.length} tiêu chí).`);
            return;
          } catch (e) { console.error("Gửi bảng điểm lỗi:", e.message); await safeSend("Mình chấm điểm xong nhưng gửi ảnh chưa được, thử lại giúp mình nhé.", threadId, msgType, quoteMsg); return; }
        }
      }
      // không đủ dữ liệu → để hội thoại thường trả lời
    }

    // VẼ BẢNG SO SÁNH → dựng bảng thành ẢNH (từ ngữ cảnh hội thoại). Không dựng được → rơi xuống trả lời text.
    if (isDrawTableCmd(cmdText)) {
      sendTyping(threadId, msgType);
      const ctxRecent = brainstormCtx(threadId);
      const tbl = await buildComparisonTable(cmdText, ctxRecent);
      if (tbl) {
        const png = await renderTablePng(tbl);
        if (png) {
          try {
            await api.sendMessage({ msg: tbl.title ? `📊 ${tbl.title}` : "📊 Bảng so sánh", attachments: [{ data: png.buffer, filename: "bang-so-sanh.png", metadata: { totalSize: png.buffer.length, width: png.width, height: png.height } }] }, threadId, msgType);
            console.log(`📊 Đã gửi bảng so sánh (${tbl.columns.length} cột × ${tbl.rows.length} dòng).`);
            return;
          } catch (e) { console.error("Gửi bảng lỗi:", e.message); await safeSend("Mình dựng được bảng nhưng gửi ảnh chưa được, thử lại giúp mình nhé.", threadId, msgType, quoteMsg); return; }
        }
      }
      // không đủ dữ liệu lập bảng → để hội thoại thường trả lời (text)
    }

    // PHẢN HỒI cho lần "chốt vẽ" trước đó (xác nhận "vẽ đi/đúng" hoặc chỉnh thêm) → GIỜ MỚI VẼ.
    {
      const _pd = pendingDraw.get(String(threadId));
      if (_pd && Date.now() - _pd.at < 180000 && !isScoreCmd(cmdText) && !isDrawTableCmd(cmdText)) {
        pendingDraw.delete(String(threadId));
        const confirmed = /^\s*(đ[úu]ng|ok|oke|chu[ẩa]n|ch[ốô]t|đ[uư][ợo]c|v[ẽe]\s*đi|đ[úu]ng\s*r[ồô]i|ch[íi]nh\s*x[áa]c|chu[ẩa]n\s*r[ồô]i|yes|ừ|uh|um|ờ)\b/i.test(cmdText.trim());
        const desc = _pd.spec + (confirmed ? "" : `\nĐiều chỉnh/bổ sung của người dùng: ${cmdText}`);
        sendTyping(threadId, msgType);
        const ctxR = brainstormCtx(threadId);
        const dg = await drawDiagram(desc, ctxR);
        if (dg) {
          try { await api.sendMessage({ msg: "🖼️ Sơ đồ mình vẽ theo ý đã chốt nè. Sai chỗ nào bạn nói mình sửa nhé.", attachments: [{ data: dg.buffer, filename: "so-do.png", metadata: { totalSize: dg.buffer.length, width: dg.width, height: dg.height } }] }, threadId, msgType); console.log(`🖼️ Đã vẽ sau khi chốt (${dg.width}x${dg.height}).`); return; }
          catch (e) { console.error("Gửi sơ đồ lỗi:", e.message); }
        }
        await safeSend("Mình vẽ chưa được, bạn mô tả rõ thêm chút rồi mình vẽ nhé.", threadId, msgType, quoteMsg); return;
      }
    }

    // VẼ SƠ ĐỒ / MINH HOẠ / "cho ảnh" → CHỐT "sẽ vẽ gì" để xác nhận TRƯỚC, chưa vẽ ngay (tránh vẽ sai ý rồi vẽ lại).
    if (isDrawDiagramCmd(cmdText)) {
      sendTyping(threadId, msgType);
      const ctxRecent = brainstormCtx(threadId);
      const spec = await buildDrawSpec(cmdText, ctxRecent);
      if (spec) {
        // Ý tưởng mơ hồ/mâu thuẫn → HỎI CHO RÕ trước, CHƯA chốt vẽ (user nói rõ xong rồi bảo "vẽ" lại)
        if (/^HOI\s*:/i.test(spec)) { await safeSend(spec.replace(/^HOI\s*:\s*/i, ""), threadId, msgType, quoteMsg); return; }
        pendingDraw.set(String(threadId), { spec, at: Date.now() });
        await safeSend(`Trước khi vẽ mình chốt cho chắc nhé — mình sẽ vẽ:\n${spec}\n\nĐúng ý chưa? Đúng thì bảo "vẽ đi", còn thiếu/sai chỗ nào thì nói mình chỉnh rồi vẽ.`, threadId, msgType, quoteMsg);
        return;
      }
      // không chốt được spec (thiếu thông tin) → thử vẽ thẳng; không được thì để hội thoại thường
      const dg = await drawDiagram(cmdText, ctxRecent);
      if (dg) { try { await api.sendMessage({ msg: "🖼️ Sơ đồ mình vẽ nè. Sai chỗ nào bạn nói mình sửa nhé.", attachments: [{ data: dg.buffer, filename: "so-do.png", metadata: { totalSize: dg.buffer.length, width: dg.width, height: dg.height } }] }, threadId, msgType); return; } catch (e) { console.error("Gửi sơ đồ lỗi:", e.message); } }
    }

    // ── C1: TOOL-CALLING (lưới dự phòng) — câu có vẻ yêu cầu hành động mà regex phía trên bỏ sót → để model chọn công cụ ──
    if (TOOLCALL_ON && _actionRe.test(cmdText || "")) {
      try {
        const tools = [{ function_declarations: [
          { name: "dat_nhac", description: "Đặt lời nhắc / hẹn giờ / đặt lịch cho người dùng (một lần hoặc lặp lại).", parameters: { type: "object", properties: {} } },
          { name: "tom_tat_nhom", description: "Tóm tắt nội dung một nhóm chat Zalo.", parameters: { type: "object", properties: { ten_nhom: { type: "string", description: "tên nhóm nếu người dùng có nêu" } } } },
          { name: "kiem_tra_link", description: "Kiểm tra một đường link (URL) có an toàn không.", parameters: { type: "object", properties: {} } },
          { name: "tong_hop_suc_khoe", description: "Tổng hợp tình hình sức khỏe (huyết áp/đường huyết) đã ghi của người thân.", parameters: { type: "object", properties: {} } },
          { name: "bieu_do_suc_khoe", description: "Vẽ biểu đồ xu hướng sức khỏe.", parameters: { type: "object", properties: {} } },
          { name: "gui_sticker", description: "Gửi một sticker cho vui.", parameters: { type: "object", properties: { tu_khoa: { type: "string" } } } },
        ] }];
        const sys = "Phân loại ý định người dùng Zalo. Nếu họ muốn một trong các việc có hàm thì GỌI đúng 1 hàm; nếu chỉ trò chuyện bình thường thì KHÔNG gọi hàm nào.";
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODELS[0]}:generateContent`, {
          method: "POST", signal: AbortSignal.timeout(12000),
          headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: cmdText }] }], systemInstruction: { parts: [{ text: sys }] }, tools, generationConfig: { temperature: 0, maxOutputTokens: 256, thinkingConfig: { thinkingBudget: 128 } } })
        });
        const d = await res.json();
        const fc = (d.candidates?.[0]?.content?.parts || []).map((p) => p.functionCall).find(Boolean);
        if (fc?.name) {
          console.log(`🛠️ C1 tool-call: ${fc.name} ${JSON.stringify(fc.args || {})}`);
          const chunkSend = async (txt) => { sendTyping(threadId, msgType); const parts = chunkForChat(txt, 1800, 4); for (let i = 0; i < parts.length; i++) { if (i > 0) await new Promise((r) => setTimeout(r, 500)); await safeSend(parts[i], threadId, msgType, i === 0 ? quoteMsg : null, null, styleHeaders(parts[i])); } };
          const healthAllowedC1 = (OWNER_UID && senderId === OWNER_UID) || (isGroup && HEALTH_GROUPS.includes(String(threadId)) && MEASURE_SENDERS.has(senderId));
          if (fc.name === "dat_nhac") {
            const rr = await handleReminder({ prompt: cmdText, senderId, senderName, threadId, msgType });
            if (rr) { await safeSend(rr, threadId, msgType, quoteMsg); return; }
          } else if (fc.name === "gui_sticker") {
            await sendStickerByKeyword(threadId, msgType, fc.args?.tu_khoa || "vui");
            await safeSend("Sticker đây nha 😄", threadId, msgType, quoteMsg); return;
          } else if (fc.name === "kiem_tra_link") {
            const urls = [...new Set([...(prompt || "").matchAll(URL_RE), ...(quotedText || "").matchAll(URL_RE)].map((m) => m[0]))].slice(0, 5);
            if (urls.length) {
              sendTyping(threadId, msgType);
              const lines = [];
              for (const u of urls) { try { const r = await api.scanURL(u); lines.push(`${r?.isSafe ? "✅ An toàn" : "⚠️ KHÔNG an toàn"}: ${u}`); } catch { lines.push(`❓ Chưa kiểm tra được: ${u}`); } }
              await safeSend(lines.join("\n"), threadId, msgType, quoteMsg); return;
            }
          } else if (fc.name === "tom_tat_nhom" && OWNER_UID && senderId === OWNER_UID) {
            if (isGroup) { await chunkSend(await summarizeGroup(String(threadId), parseWindowHours(cmdText), summaryFocusResidual(cmdText) ? cmdText.trim() : "")); return; }
            const g = await resolveGroupByName(fc.args?.ten_nhom || cmdText);
            if (g && g !== "MULTI") { const s = await summarizeGroup(g.threadId, parseWindowHours(cmdText), summaryFocusResidual(cmdText, g.name) ? cmdText.trim() : ""); lastSummaryGroup.set(senderId, { threadId: g.threadId, name: g.name || String(g.threadId), at: Date.now() }); await chunkSend(`📋 (Nhóm: ${g.name || g.threadId})\n\n${s.replace(/^📋[^\n]*\n\n/, "")}`); return; }
          } else if (fc.name === "tong_hop_suc_khoe" && healthAllowedC1) {
            await chunkSend(`${await summarizeHealth()}${MEASURE_SHEET_VIEW_URL ? `\n\n📊 Bảng chi tiết: ${MEASURE_SHEET_VIEW_URL}` : ""}`); return;
          } else if (fc.name === "bieu_do_suc_khoe" && healthAllowedC1) {
            const chartRange = parseChartRange(cmdText);
            const chart = await renderHealthChartPng(null, chartRange);
            if (chart) { try { await api.sendMessage({ msg: `📈 Biểu đồ sức khoẻ ${MEASURE_PERSON}${chart.label ? " — " + chart.label : ""} (${chart.count} lần đo)`, attachments: [{ data: chart.buffer, filename: "bieu-do-suc-khoe.png", metadata: { totalSize: chart.buffer.length, width: chart.width, height: chart.height } }] }, threadId, msgType); return; } catch (e) { console.error("C1 chart lỗi:", e.message); } }
          }
          // Không khớp / không đủ quyền / handler trả null → rơi xuống trả lời trò chuyện bình thường
        }
      } catch (e) { console.error("C1 tool-call lỗi:", e.message); }
    }

    let typingTimer = null;
    try {
      const MAX_IMAGES = 6;
      const urls = imageUrls.slice(0, MAX_IMAGES);
      const capped = imageUrls.length > MAX_IMAGES ? ` (giới hạn ${MAX_IMAGES}/${imageUrls.length})` : "";
      console.log(`📩 [${chatScope}] ${senderName}: ${prompt || "[Gửi hình ảnh]"}${urls.length ? ` (+${urls.length} ảnh)${capped}` : ""}`);

      // "Đang soạn tin…" trong lúc xử lý (gia hạn định kỳ vì tín hiệu hết hạn sau vài giây)
      const started = Date.now();
      sendTyping(threadId, msgType);
      typingTimer = setInterval(() => sendTyping(threadId, msgType), 4000);

      if (urls.length) console.log(`📸 Đang tải & giải mã ${urls.length} ảnh từ Zalo...`);
      const imageParts = (await Promise.all(urls.map((u) => urlToBase64(u)))).filter(Boolean);
      // ĐỌC LINK: nếu tin (hoặc tin được reply) có URL → bot tự tải & đọc (PDF/ảnh → Gemini đọc; web → bóc text). Tối đa 2 link.
      let linkText = "";
      try {
        let linkUrls = [...new Set([...(prompt || "").matchAll(URL_RE), ...(quotedText || "").matchAll(URL_RE)].map((m) => m[0]))].slice(0, 2);
        // Câu bảo "đọc/xem/mở/tóm tắt..." mà không kèm link → lấy LINK MỚI NHẤT trong vài tin gần đây của cuộc
        if (!linkUrls.length && /(đọc|xem|m[ởơ]|t[óo]m\s*t[ắa]t|ph[âa]n\s*t[íi]ch|n[ộo]i\s*dung|t[àa]i\s*li[ệe]u|file|pdf|link|đư[ờơ]ng\s*d[ẫa]n|c[áa]i\s*n[àa]y|c[áa]i\s*tr[êe]n|n[óo])/i.test(prompt || "")) {
          const recent = recentMessages(threadId, 8);
          for (let i = recent.length - 1; i >= 0; i--) { const u = [...String(recent[i].text || "").matchAll(URL_RE)].map((x) => x[0]); if (u.length) { linkUrls = [u[u.length - 1]]; break; } }
        }
        for (const lu of linkUrls) {
          const got = await fetchLinkContent(lu);
          if (!got) { linkText += `\n[Link: ${lu} — mình chưa mở/đọc được nội dung này.]`; continue; }
          if (got.part) { imageParts.push(got.part); linkText += `\n[Đã đính kèm ${got.label} từ link để đọc: ${lu}]`; console.log(`🔗 Đọc link (${got.label}): ${lu.slice(0, 80)}`); }
          else if (got.text) { linkText += `\n[Nội dung ${got.label} từ link ${lu}]:\n${got.text}`; console.log(`🔗 Đọc link (${got.label}, ${got.text.length} ký tự): ${lu.slice(0, 80)}`); }
        }
      } catch (e) { console.error("Lỗi xử lý link:", e.message); }
      const promptWithLinks = prompt + linkText;
      const kbText = isGroup ? await groupKnowledgeBlock(threadId, prompt) : "";
      const recentGroupText = (isGroup ? recentGroupBlock(threadId, prompt) + groupSkillBlock(threadId) + kbText : "") + recentHealthBlock(threadId, senderId, isGroup);
      // HYBRID: lượt NẶNG (nhóm brainstorm / câu phân tích / câu dài / có ảnh / có nội dung link) → dùng Pro cho sâu.
      const heavyTurn = (isGroup && REPLY_ALL_GROUPS.includes(String(threadId)))
        || /(ph[âa]n\s*t[íi]ch|đ[áa]nh\s*gi[áa]|so\s*s[áa]nh|t[óo]m\s*(t[ắa]t|l[uượ]+c)|[ýy]\s*t[uưở]+ng|brainstorm|chi[ếe]n\s*l[uượ]+c|k[ếe]\s*ho[ạa]ch|gi[ảa]i\s*th[íi]ch|v[ìi]\s*sao|t[ạa]i\s*sao|l[àa]m\s*r[õo]|n[êe]n\s*l[àa]m|đ[áa]nh\s*gi[áa]|t[uư]\s*v[ấa]n)/i.test(cmdText || "")
        || (prompt || "").length > 140 || imageParts.length > 0 || !!linkText;
      let ans = await hoiGemini(senderId, senderName, promptWithLinks, imageParts, historyKey, groupSpeaker, quotedText || "", recentGroupText, heavyTurn);
      ans = stripMarkdown(ans); // gỡ markdown (### ** * `code`) cho hiển thị sạch trên Zalo

      // Reaction do model chọn (đọc đúng đùa/đồng cảm...); fallback từ khoá nếu model quên thẻ
      let reactCat = null;
      try {
        const rk = pendingReaction.get(historyKey); pendingReaction.delete(historyKey);
        reactCat = rk && rk !== "NONE" ? rk : pickReactionKey(prompt || "");
        if (reactMsg && reactCat && reactCat !== "NONE") {
          const name = pickReactionName(reactCat); // chọn icon cụ thể trong nhóm (có biến hoá)
          await api.addReaction(Reactions[name] || Reactions.LIKE, reactMsg);
        }
      } catch (e) {}

      // #3 Nhịp trễ theo độ khó: nếu tạo quá nhanh, đợi thêm chút cho tự nhiên (typing vẫn hiện)
      let target = Math.min(3000, 700 + (prompt ? prompt.length * 8 : 0));
      // Nhóm: thêm độ trễ NGẪU NHIÊN giống người gõ (bài học AI Vibe — bot rep tức thì & rep-mọi-tin là lộ ngay,
      // con bot được nể nhất là con "lúc này lúc kia"). 1-1 với sếp thì giữ nhanh, không làm chậm.
      if (isGroup) target = Math.max(target, 2500 + Math.floor(Math.random() * 7000)); // ~2.5–9.5s
      const elapsed = Date.now() - started;
      if (elapsed < target) {
        sendTyping(threadId, msgType);
        await new Promise((r) => setTimeout(r, target - elapsed));
      }

      clearInterval(typingTimer); typingTimer = null;

      // Gửi kiểu nhắn tin giống người: chia theo đoạn (tối đa 3 tin), trễ "giống gõ" giữa các tin
      const parts = chunkForChat(ans, 2000, 3);
      // Gộp: người user tag sẵn (forward) + người được NHẮC TÊN khi user nhờ "tag" (tra thành viên nhóm)
      let mentionList = (forwardMentions && forwardMentions.length) ? [...forwardMentions] : [];
      if (isGroup && /\btag\b/i.test(prompt || "")) {
        try {
          const members = await getGroupMembers(threadId);
          mentionList = mentionList.concat(membersMentionedIn(prompt, members, new Set([myId, senderId])));
        } catch (e) {}
      }
      const fwd = mentionList.length ? buildMentionsPrefix(mentionList) : null;
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) {
          sendTyping(threadId, msgType);
          await new Promise((r) => setTimeout(r, typingDelayMs(parts[i])));
        }
        if (i === 0 && fwd && fwd.mentions.length) {
          // tin đầu có tag người khác: dời vị trí style theo độ dài tiền tố "@Tên " để tô đúng chữ
          const off = fwd.prefix.length;
          const styles = styleHeaders(parts[i]).map((s) => ({ ...s, start: s.start + off }));
          await safeSend(fwd.prefix + parts[i], threadId, msgType, quoteMsg, fwd.mentions, styles);
        } else {
          await safeSend(parts[i], threadId, msgType, i === 0 ? quoteMsg : null, null, styleHeaders(parts[i]));
        }
      }
      maybeSendSticker(threadId, msgType, reactCat, isGroup); // thi thoảng thả sticker cho vui (không await)
      // LƯỚI AN TOÀN: nếu bot vừa HỨA sẽ vẽ/tạo hình/sơ đồ (mà lượt này không có handler vẽ nào chạy) → TỰ vẽ sơ đồ từ ngữ cảnh rồi gửi, đừng hứa suông.
      try {
        const promisedDraw = !pendingDraw.has(String(threadId)) // đang chờ CHỐT vẽ thì đừng tự vẽ
          && /(v[ẽe]|t[ạa]o|ph[áa]c\s*th[ảa]o|render)[^.!?\n]{0,30}(h[ìi]nh|ảnh|s[ơo]\s*đ[ồô]|m[ôo]\s*h[ìi]nh|m[ôo]\s*ph[ỏo]ng)/i.test(ans)
          && !/(kh[ôo]ng|ch[ưươ]a)\s*(th[ểe]\s*)?(v[ẽe]|g[ửu]i|t[ạa]o)/i.test(ans);
        if (promisedDraw) {
          const ctxR = brainstormCtx(threadId);
          const dg = await drawDiagram(prompt || "vẽ lại sơ đồ/mô hình theo nội dung vừa bàn", ctxR);
          if (dg) { await api.sendMessage({ msg: "🖼️ Sơ đồ mình vẽ theo ý vừa bàn nè. Sai chỗ nào bạn nói mình sửa nhé.", attachments: [{ data: dg.buffer, filename: "so-do.png", metadata: { totalSize: dg.buffer.length, width: dg.width, height: dg.height } }] }, threadId, msgType); console.log("🖼️ (lưới an toàn) đã vẽ sau khi bot hứa."); }
        }
      } catch (e) { console.error("Lưới an toàn vẽ lỗi:", e.message); }
      console.log(`💬 Đã phản hồi thành công!${parts.length > 1 ? ` (${parts.length} tin)` : ""}${imageParts.length ? ` [${imageParts.length} ảnh]` : ""}`);
      logToGoogleSheet(chatScope, senderName, senderId, prompt || "[Hình ảnh]", ans);
      logMsg({ threadId, isGroup, senderId: "", senderName: "Sơn AI", text: ans, isBot: true }); // lưu câu bot trả lời vào SQLite
      autoExtractMemory(senderId, prompt); // #3 (không await — chạy nền; chỉ dùng tin người dùng)
    } catch (err) {
      console.error("Lỗi xử lý:", err.message);
    } finally {
      if (typingTimer) clearInterval(typingTimer);
    }
  }

  // ── C4: GỘP TIN đến giữa lúc đang trả lời — không chạy song song, không trả lời chồng ──
  // Mỗi cuộc (DM theo người, nhóm theo thread) chỉ tạo 1 trả lời tại một thời điểm; tin mới tới trong lúc đó
  // được gộp lại và trả lời chung ở lượt kế. Tránh "double-answer" và tiết kiệm token.
  const _genBusy = new Map();    // key → đang tạo trả lời
  const _genPending = new Map(); // key → {prompts:[], imageUrls:[], base}
  const genKey = (ctx) => ctx.isGroup ? `group:${ctx.threadId}` : `${ctx.senderId}:${ctx.threadId}`;
  async function traLoiGuarded(ctx) {
    const k = genKey(ctx);
    if (_genBusy.get(k)) {
      const pend = _genPending.get(k) || { prompts: [], imageUrls: [] };
      if (ctx.prompt) pend.prompts.push(ctx.prompt);
      if (ctx.imageUrls?.length) pend.imageUrls.push(...ctx.imageUrls);
      pend.base = ctx; // giữ ctx mới nhất (quoteMsg/reactMsg/forwardMentions...)
      _genPending.set(k, pend);
      console.log(`🔗 Gộp tin đến giữa lúc đang trả lời (${k}).`);
      return;
    }
    _genBusy.set(k, true);
    try {
      await traLoi(ctx);
      for (let i = 0; i < 3; i++) { // xử lý các tin gộp (tối đa 3 vòng để không lặp vô hạn)
        const pend = _genPending.get(k); _genPending.delete(k);
        if (!pend || (!pend.prompts.length && !pend.imageUrls.length)) break;
        const merged = { ...pend.base, prompt: pend.prompts.join("\n").trim(), imageUrls: pend.imageUrls.slice(0, 6) };
        await traLoi(merged);
      }
    } catch (e) { console.error("traLoiGuarded lỗi:", e.message); }
    finally { _genBusy.delete(k); _genPending.delete(k); }
  }

  // ── BIỂU ĐỒ TỔNG KẾT TUẦN (Chủ nhật) → gửi vào nhóm gia đình ──
  // Gửi SAU lần đo chiều/tối CN; nếu 23h CN vẫn chưa có → vẽ luôn (coi như CN chiều/tối không đo).
  const WEEKLY_FILE = ".weekly-chart"; // nhớ đã gửi tuần nào, sống sót restart (khoá theo NGÀY Chủ nhật)
  let weeklySentKey = ""; try { weeklySentKey = fs.readFileSync(WEEKLY_FILE, "utf-8").trim(); } catch {}
  const sendWeeklyChart = async (sundayKey, throughDate, reason) => {
    if (!sundayKey || weeklySentKey === sundayKey) return false; // đã gửi tuần này rồi
    const grp = HEALTH_GROUPS[0];
    if (!grp) return false;
    const chart = await renderHealthChartPng(throughDate);
    if (!chart) return false;
    try {
      await api.sendMessage({ msg: `📈 Tổng kết sức khoẻ tuần — ${MEASURE_PERSON} (${chart.count} lần đo)`, attachments: [{ data: chart.buffer, filename: "bieu-do-suc-khoe-tuan.png", metadata: { totalSize: chart.buffer.length, width: chart.width, height: chart.height } }] }, grp, ThreadType.Group);
      weeklySentKey = sundayKey; try { fs.writeFileSync(WEEKLY_FILE, sundayKey); } catch {}
      console.log(`🗓️ Đã gửi biểu đồ tuần vào nhóm gia đình (${reason}).`);
      return true;
    } catch (e) { console.error("Lỗi gửi biểu đồ tuần:", e.message); return false; }
  };
  // Giờ VN (UTC+7): dời +7h rồi đọc trường UTC để lấy "giờ treo tường" VN dù server chạy UTC.
  const vnShift = () => new Date(Date.now() + 7 * 3600 * 1000);
  // Hẹn giờ dự phòng: mỗi 5' kiểm tra, nếu là CN và đã ≥23h mà chưa gửi → gửi (khung kéo tới hết CN).
  setInterval(() => {
    const sh = vnShift();
    if (sh.getUTCDay() !== 0 || sh.getUTCHours() < 23) return; // chỉ Chủ nhật, sau 23h
    const key = `${sh.getUTCFullYear()}-${sh.getUTCMonth()}-${sh.getUTCDate()}`;
    const vnSunday = new Date(sh.getUTCFullYear(), sh.getUTCMonth(), sh.getUTCDate());
    sendWeeklyChart(key, vnSunday, "23h CN — mặc định chiều/tối không đo").catch(() => {});
  }, 5 * 60 * 1000).unref();

  // NHẮC CHẠY /self-fix (review sâu L3) — tối Chủ nhật ~21h, DM CHỦ 1 lần/tuần (vì L3 cần chạy khi mở Code tab).
  const NUDGE_FILE = ".selffix-nudge";
  let nudgeKey = ""; try { nudgeKey = fs.readFileSync(NUDGE_FILE, "utf-8").trim(); } catch {}
  setInterval(() => {
    const sh = vnShift();
    if (sh.getUTCDay() !== 0 || sh.getUTCHours() < 21) return; // Chủ nhật, từ 21h
    const key = `${sh.getUTCFullYear()}-${sh.getUTCMonth()}-${sh.getUTCDate()}`;
    if (nudgeKey === key || !OWNER_UID) return;
    nudgeKey = key; try { fs.writeFileSync(NUDGE_FILE, key); } catch {}
    api.sendMessage({ msg: "🔧 Chủ nhật rồi Sếp ơi — nên chạy REVIEW SÂU (L3) cho bot tuần này.\nSếp mở Claude Code tab rồi gõ: /self-fix\n(Bot sẽ tự đọc lỗi, vá code, test, báo lại cho Sếp.)" }, OWNER_UID, ThreadType.User).catch(() => {});
    console.log("🔧 Đã nhắc CHỦ chạy /self-fix (Chủ nhật).");
  }, 10 * 60 * 1000).unref();

  // Gom nhiều ẢNH của CÙNG MỘT lần đo (gửi sát nhau) → ghi CHUNG 1 dòng; chờ 30s không có ảnh mới thì chốt.
  const healthPending = new Map(); // threadId → {readings, person, msgType, quoteMsg, timer}
  let pendingGroupAlert = null;    // {text, groupThreadId, at}: chờ CHỦ duyệt báo cảnh báo nguy hiểm vào nhóm
  const flushHealth = async (threadId) => {
    const p = healthPending.get(threadId); healthPending.delete(threadId);
    if (!p || !p.readings.length) return;
    const merged = { kind: "", sys: null, dia: null, pulse: null, glucose: null, unit: "", measured_at: "", note: "" };
    const kinds = new Set();
    for (const r of p.readings) {
      if (r.sys && merged.sys == null) { merged.sys = r.sys; merged.dia = r.dia ?? merged.dia; }
      if (r.pulse && merged.pulse == null) merged.pulse = r.pulse;
      if (r.glucose != null && merged.glucose == null) { merged.glucose = r.glucose; if (r.unit) merged.unit = r.unit; }
      if (r.measured_at && !merged.measured_at) merged.measured_at = r.measured_at; // timestamp ĐÓNG DẤU trên ảnh
      if (r.kind) kinds.add(r.kind);
    }
    // Ảnh KHÔNG có timestamp đóng dấu → dự phòng lấy lúc gửi ảnh
    if (!merged.measured_at) merged.measured_at = new Date(p.measuredTs || Date.now()).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
    // GIỮ NGUYÊN giá trị + đơn vị như máy hiển thị (KHÔNG quy đổi)
    if (!merged.unit) merged.unit = merged.glucose != null ? "mg/dL" : "mmHg";
    merged.kind = [...kinds].join(" + ");
    const sumText = measureSummary(merged);
    // CHỐNG GHI TRÙNG (ảnh cũ bị gửi lại) — cùng mốc đo + người + chỉ số đã có trong sổ thì KHÔNG ghi thêm.
    if (isDuplicateMeasurement(recentMeasurements(60), merged, p.person)) {
      console.log(`🩺 Bỏ qua ảnh TRÙNG (đã có trong sổ): ${p.person} ${merged.measured_at} ${sumText}`);
      const note = `ℹ️ Số này mình ghi từ trước rồi nên không ghi trùng nữa nhé: ${sumText}${merged.measured_at ? `\n🕒 Đo lúc: ${merged.measured_at}` : ""} — ${p.person}`;
      if (p.msgType === ThreadType.Group || p.msgType === 1) { if (OWNER_UID) await dmOwner(note); }
      else await safeSend(note, threadId, p.msgType, p.quoteMsg);
      return;
    }
    const saved = await pushMeasurement(merged, p.person);
    const ev = evalMeasurement(merged); // đánh giá ngưỡng
    let confirm = `✅ ${sheetSaveStatus(saved.sheet)}: ${saved.summary}${merged.measured_at ? `\n🕒 Đo lúc: ${merged.measured_at}` : ""} — ${p.person}`;
    if (ev.level === "warning") confirm += `\n⚠️ Lưu ý: ${ev.notes.join("; ")}. Nên theo dõi thêm nhé.`;
    else if (ev.level === "critical") confirm += `\n🚨 CẢNH BÁO: ${ev.notes.join("; ")}!\nSếp nên cho đo lại cho chắc, và hỏi ý kiến bác sĩ sớm. (Mình chỉ báo chỉ số, không thay bác sĩ nhé.)`;
    const isGrp = p.msgType === ThreadType.Group || p.msgType === 1;
    if (isGrp && OWNER_UID) {
      // Từ NHÓM → báo riêng cho CHỦ (DM), KHÔNG loan "đã ghi" vào nhóm
      const gname = await groupNameOf(threadId).catch(() => "");
      await dmOwner(`${confirm}${gname ? `\n(nguồn: ${gname})` : ""}`);
    } else {
      // Từ DM → báo ngay tại DM đó
      await safeSend(confirm, threadId, p.msgType, p.quoteMsg);
    }
    // NGUY HIỂM → hỏi chủ có muốn báo vào nhóm gia đình không (chủ duyệt mới gửi)
    if (ev.level === "critical" && OWNER_UID) {
      const grpId = isGrp ? threadId : (HEALTH_GROUPS[0] || "");
      if (grpId) {
        pendingGroupAlert = { at: Date.now(), groupThreadId: grpId, text: `🚨 CẢNH BÁO SỨC KHOẺ — ${p.person}: ${ev.notes.join("; ")} (lúc ${merged.measured_at}). Cả nhà lưu ý theo dõi và hỗ trợ nhé.` };
        await dmOwner(`❓ Chỉ số này ở mức NGUY HIỂM. Sếp có muốn mình báo vào nhóm gia đình để mọi người biết không? Trả lời "có" để gửi, "thôi" để bỏ.`);
      }
    }
    console.log(`🩺 Chỉ số (gộp ${p.readings.length} ảnh) [${ev.level}]: ${p.person} ${sumText}`);
    // Nếu là lần đo CHIỀU/TỐI (giờ ≥12) ngày CHỦ NHẬT trong nhóm sức khoẻ → gửi biểu đồ tổng kết tuần luôn.
    try {
      const md = new Date(parseMeasuredAt(merged.measured_at, p.measuredTs || Date.now()));
      if (isGrp && HEALTH_GROUPS.includes(String(threadId)) && md.getDay() === 0 && md.getHours() >= 12) {
        const key = `${md.getFullYear()}-${md.getMonth()}-${md.getDate()}`;
        await sendWeeklyChart(key, md, "sau lần đo chiều/tối Chủ nhật");
      }
    } catch {}
  };
  const queueHealth = (threadId, msgType, quoteMsg, readings, person, msgTs) => {
    let p = healthPending.get(threadId);
    if (!p) { p = { readings: [], person, msgType, quoteMsg, timer: null, measuredTs: msgTs || Date.now() }; healthPending.set(threadId, p); }
    p.readings.push(...readings);
    if (person && person !== MEASURE_PERSON) p.person = person; // ưu tiên người nêu rõ trong ghi chú
    p.msgType = msgType; p.quoteMsg = quoteMsg;
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => flushHealth(threadId).catch(() => {}), 30000);
  };

  api.listener.on("message", async (msg) => {
    if (msg.isSelf) return;

    // Trích chữ + URL ảnh từ gói tin (bot-lib)
    const { text, imageUrl } = extractContent(msg.data);

    // Nếu không có cả chữ lẫn ảnh thì bỏ qua
    if (!text && !imageUrl) return;

    const isGroup = (typeof ThreadType !== "undefined" && msg.type === ThreadType.Group) || msg.type === 1 || msg.type === "group";
    // "@All / Tất cả" (Zalo dùng uid "-1") CÓ bao gồm bot → coi như bot được gọi, trả lời như khi bị tag.
    const isTagAll = Array.isArray(msg.data?.mentions) && msg.data.mentions.some(m => String(m.uid) === "-1");
    const isTagBot = isTagAll || (Array.isArray(msg.data?.mentions) && msg.data.mentions.some(m => String(m.uid) === myId));
    // Người KHÁC (không phải bot, không phải @all) mà user đã tag → để reply tag lại họ cho nhận thông báo
    const forwardMentions = (Array.isArray(msg.data?.mentions) ? msg.data.mentions : [])
      .filter((m) => String(m.uid) !== myId && String(m.uid) !== "-1" && typeof m.pos === "number" && typeof m.len === "number")
      .map((m) => ({ uid: String(m.uid), text: (typeof msg.data?.content === "string" ? msg.data.content.slice(m.pos, m.pos + m.len) : "").trim() }))
      .filter((m) => m.text);
    const q = msg.data?.quote;
    const isReplyBot = Boolean(q && (String(q.ownerId) === myId || String(q.senderId) === myId || String(q.from) === myId));
    const quotedText = extractQuoteText(q); // nội dung tin được reply → làm ngữ cảnh (kể cả khi history đã reset)
    const quotedImageUrl = extractQuoteImageUrl(q); // ẢNH của tin được reply → để đọc lại (vd reply vào ảnh máy đo rồi "ghi nhận")

    // Xoá phần tag khỏi câu hỏi (bot-lib: pos/len trong mentions, fallback regex)
    const cleanPrompt = stripMentions(text, msg.data?.content, msg.data?.mentions, myId);
    const senderName = msg.senderName || msg.data?.dName || "Thành viên";
    const senderId = String(msg.senderId || msg.data?.uidFrom || msg.data?.from || msg.threadId || "");
    const chatScope = isGroup ? (msg.groupName || `Nhóm ${msg.threadId}`) : "Chat 1-1";
    // Lưu MỌI tin (nhóm + 1:1) vào SQLite — bền, phục vụ ngữ cảnh gần nhất + hồ sơ style sau này
    if (text) logMsg({ threadId: msg.threadId, isGroup, senderId, senderName, text, isBot: false });
    // Nhóm opt-in tóm tắt: ghi lại MỌI tin (kể cả không gọi tới bot) để tổng hợp sau
    if (isGroup && text && SUMMARY_GROUPS.includes(String(msg.threadId))) logGroupMessage(msg.threadId, msg.groupName || chatScope, senderName, senderId, text);

    // ── TỰ BẮT CHỈ SỐ ĐO từ ẢNH — CHỈ ảnh do người trong DANH SÁCH gửi (tiết kiệm token: bỏ qua ảnh người khác) ──
    // Trong nhóm sức khoẻ: ai trong MEASURE_SENDERS (sếp + mẹ vợ); DM: chỉ chủ và khi bật HEALTH_DM. Người đo luôn là "Ba vợ".
    if (imageUrl && (
          (isGroup && HEALTH_GROUPS.includes(String(msg.threadId)) && MEASURE_SENDERS.has(senderId)) ||
          (!isGroup && HEALTH_DM && OWNER_UID && senderId === OWNER_UID)
        )) {
      try {
        const img = await urlToBase64(imageUrl);
        const { isDevice, readings } = img ? await extractMeasurements([img], cleanPrompt) : { isDevice: false, readings: [] };
        if (readings.length) {
          queueHealth(String(msg.threadId), msg.type, msg.data, readings, personFromText(cleanPrompt, MEASURE_PERSON), Number(msg.data?.ts) || Date.now());
          return;
        }
        const saidHealth = cleanPrompt && /huyết\s*áp|đường\s*huyết|nhịp|spo2|\bđo\b|chỉ\s*số|mmhg|mmol|mg\/?dl|máy đo|tiểu đường|huyet ap|duong huyet/i.test(cleanPrompt);
        if (isDevice || saidHealth) {
          // Là ẢNH MÁY ĐO nhưng ĐỌC HỤT → BÁO để chụp lại (từ nhóm thì báo DM chủ, khỏi loan nhóm)
          const warn = "⚠️ Mình thấy ảnh máy đo nhưng chưa đọc rõ được chỉ số (ảnh mờ/lóa/thiếu góc). Sếp chụp lại rõ màn hình máy rồi gửi lại giúp mình nhé 🙏";
          if (isGroup && OWNER_UID) await safeSend(warn, OWNER_UID, ThreadType.User);
          else await safeSend(warn, msg.threadId, msg.type, msg.data);
          console.log("🩺 Ảnh máy đo nhưng đọc hụt → đã báo chụp lại.");
          return;
        }
        // Ảnh THƯỜNG (không phải máy đo) → theo quy tắc chung: trong nhóm chưa tag thì im (gác nhóm lo),
        // còn DM / được tag thì trả lời như trợ lý bình thường → KHÔNG chặn ở đây nữa.
      } catch (e) { console.error("Lỗi bắt chỉ số:", e.message); }
    }
    // Gọi bằng TÊN (không cần tag): chủ nhân gọi thân mật; người khác chỉ nhận "@tên" gõ tay
    const isOwner = OWNER_UID && senderId === OWNER_UID;
    const isNameCall = isGroup && BOT_NAMES.length && isCalledByName(text, BOT_NAMES, isOwner);
    let addressed = isTagBot || isReplyBot || isNameCall;
    // Nhóm "chỉ khi được TAG": bỏ qua gọi tên/reply, chỉ @tag thật mới đánh thức bot (nhóm đông người, đỡ ồn + tiết kiệm token)
    if (isGroup && TAG_ONLY_GROUPS.includes(String(msg.threadId))) addressed = isTagBot;
    // Nhóm LẠ (chưa được duyệt): người KHÁC không đánh thức được bot — chỉ chủ nhân mới gọi được ở nơi lạ.
    // → ai đó tự ý add bot vào nhóm bất kỳ rồi tag/gọi cũng vô hiệu, bot chỉ lặng lẽ ghi log.
    if (isGroup && !isOwner && !TRUSTED_GROUPS.has(String(msg.threadId))) addressed = false;
    // Nhóm "chỉ chủ nhân": người khác tag/gọi cũng không đánh thức bot (chống spam)
    if (isGroup && OWNER_ONLY_GROUPS.includes(String(msg.threadId)) && !isOwner) addressed = false;
    // Nhóm CHỦ ĐỘNG: bot trả lời MỌI tin, không cần tag/gọi tên (nhóm nhỏ brainstorm).
    // NHƯNG nếu tin đang TAG người KHÁC (không tag/gọi/không reply bot) → đó là nói với người đó, bot KHÔNG nhảy vào.
    if (isGroup && REPLY_ALL_GROUPS.includes(String(msg.threadId))) {
      addressed = !(forwardMentions.length && !(isTagBot || isReplyBot || isNameCall));
    }
    // Nhóm nhiều bot: chặn vòng lặp — chủ nhân nói thì reset phanh; người/bot khác khơi thì đếm, quá ngưỡng thì im
    if (isGroup && LOOP_GUARD_GROUPS.includes(String(msg.threadId))) {
      const tk = String(msg.threadId);
      if (isOwner) loopGuard.set(tk, 0);            // chủ nhân lên tiếng → mở lại
      else if (addressed) {
        const c = loopGuard.get(tk) || 0;
        if (c >= LOOP_GUARD_MAX) { addressed = false; if (c === LOOP_GUARD_MAX) { loopGuard.set(tk, c + 1); console.log(`🛑 Loop-guard nhóm …${tk.slice(-4)}: đã ${LOOP_GUARD_MAX} lượt, tạm im tới khi chủ nhân lên tiếng.`); } }
        else loopGuard.set(tk, c + 1);
      }
    }

    // Allowlist (nếu bật): không thuộc danh sách → bỏ qua im lặng
    if (!isAllowed(isGroup, senderId, msg.threadId)) return;

    // "Đã xem" cho tin trực tiếp / tin được gọi tới bot (giống người đang hiện diện)
    if (!isGroup || addressed) markSeen(msg);

    // DUYỆT báo CẢNH BÁO NGUY HIỂM vào nhóm (chỉ OWNER, 1-1). Giữ hiệu lực 3 GIỜ: chủ hay xem/đáp
    // cảnh báo sức khoẻ sau một lúc (lúc rảnh/ngủ dậy), cửa sổ 10 phút cũ làm nhiều lượt "có" bị trôi.
    if (!isGroup && OWNER_UID && senderId === OWNER_UID && pendingGroupAlert && Date.now() - pendingGroupAlert.at < 3 * 60 * 60 * 1000) {
      const t = (cleanPrompt || "").trim();
      if (/^(có|co|ok|oke|okay|g[ửu]i|b[áa]o nh[óo]m|b[áa]o đi|đồng ý|dong y|yes|ừ|u|uh|gửi nhóm|nh[ắa]n\s+(l[êe]n|v[àa]o|cho)?\s*nh[óo]m|nh[ắa]n\s+(l[êe]n|v[àa]o)|l[êe]n\s+nh[óo]m|đăng\s+(l[êe]n\s+)?nh[óo]m|th[ôo]ng\s*b[áa]o\s+(l[êe]n\s+)?nh[óo]m|post\s+nh[óo]m)\b/i.test(t)) {
        const a = pendingGroupAlert; pendingGroupAlert = null;
        await safeSend(a.text, a.groupThreadId, ThreadType.Group);
        await dmOwner("Đã báo cảnh báo vào nhóm gia đình rồi sếp.");
        return;
      }
      if (/^(thôi|thoi|không|khong|đừng|dung|no|bỏ|bo|khỏi|khoi)\b/i.test(t)) {
        pendingGroupAlert = null;
        await dmOwner("Ok, mình không báo nhóm nhé. Chỉ số vẫn đã lưu đầy đủ.");
        return;
      }
      // không rõ có/không → để các xử lý khác lo, không clear vội
    }

    // Lệnh DUYỆT báo cáo sáng (chỉ OWNER, 1-1, chỉ khi có báo cáo đang chờ)
    if (!isGroup && OWNER_UID && senderId === OWNER_UID) {
      const reply = handleOwnerApproval(cleanPrompt);
      if (reply) {
        await safeSend(reply, msg.threadId, msg.type, msg.data);
        return;
      }
    }

    // B1. Lệnh ghi nhớ dài hạn: "nhớ: ...", "ghi nhớ - ...", "remember: ..."
    // (trong nhóm chỉ nhận khi được tag/reply)
    const note = parseRememberCommand(cleanPrompt);
    if (note && (!isGroup || addressed)) {
      if (!passRate(senderId)) return;
      const ok = rememberNote(senderId, note);
      console.log(`🧠 Ghi nhớ cho ${senderName}: ${note.slice(0, 60)}`);
      await safeSend(ok ? "✅ Mình đã ghi nhớ thông tin này rồi nhé!" : "Xin lỗi, mình chưa lưu được, bạn thử lại sau nhé!", msg.threadId, msg.type, msg.data);
      return;
    }

    // Thẻ chia sẻ / link không đọc được (vd "Click to view community information") → trả lời TRUNG LẬP,
    // KHÔNG gọi model (tránh báo "mạng chập chờn"), KHÔNG nhận vơ người gửi là "sếp" (dùng "bạn").
    // Có URL trong tin → KHÔNG chặn ở đây nữa; để traLoi tự TẢI & ĐỌC link (PDF/web/ảnh). Chỉ chặn thẻ card thật (community/profile).
    if (looksLikeShareCard(cleanPrompt) && !URL_RE.test(cleanPrompt) && !imageUrl && (!isGroup || addressed)) {
      if (!passRate(senderId)) return;
      if (!isGroup || addressed) markSeen(msg);
      await safeSend("Mình chưa mở được nội dung từ thẻ chia sẻ này. Bạn nhắn nội dung trực tiếp hoặc dán link đầy đủ giúp mình xem với nhé!", msg.threadId, msg.type, msg.data);
      return;
    }

    // ── Chat 1-1: xử lý ngay (có rate-limit) ──
    if (!isGroup) {
      if (!passRate(senderId)) {
        console.log(`⏳ Bỏ qua (rate-limit): ${senderName}`);
        return;
      }
      await traLoiGuarded({
        threadId: msg.threadId, msgType: msg.type, quoteMsg: msg.data, reactMsg: msg,
        senderId, senderName, chatScope, isGroup: false, quotedText, quotedImageUrl, forwardMentions,
        prompt: cleanPrompt, imageUrls: imageUrl ? [imageUrl] : []
      });
      return;
    }

    // ── Trong nhóm: gom theo từng người để ghép ảnh (tin riêng, không tag) với câu hỏi có tag ──
    // Rate-limit chỉ tính khi có tag/reply (tin thường trong nhóm không tiêu hao hạn mức)
    const engaged = addressed && passRate(senderId);
    const key = `${msg.threadId}:${senderId}`;
    const now = Date.now();
    let p = groupPending.get(key);
    if (!p || now - p.ts > GROUP_WINDOW) {
      p = { urls: [], prompt: "", armed: false, quoteMsg: null, ts: now,
            threadId: msg.threadId, msgType: msg.type, senderId, senderName, chatScope };
      groupPending.set(key, p);
    }
    p.ts = now;
    p.senderName = senderName;
    p.chatScope = chatScope;
    if (imageUrl) p.urls.push(imageUrl);
    if (engaged) {
      p.armed = true;
      if (cleanPrompt) p.prompt = cleanPrompt;
      if (!p.quoteMsg) p.quoteMsg = msg.data;
      if (quotedText) p.quotedText = quotedText; // ngữ cảnh tin được reply
      if (quotedImageUrl) p.quotedImageUrl = quotedImageUrl; // ảnh của tin được reply (vd reply ảnh máy đo + "ghi nhận")
      if (forwardMentions && forwardMentions.length) p.forwardMentions = forwardMentions; // người user đã tag → reply tag lại
      p.reactMsg = msg; // react sau khi tạo xong (reaction do model chọn)
    }

    if (p.timer) clearTimeout(p.timer);
    if (p.armed) {
      // Có tag → nếu chưa có ảnh thì chờ lâu hơn (GRACE) cho ảnh gửi kèm kịp tới;
      // khi ảnh đã bắt đầu tới thì gom trọn loạt (DEBOUNCE) rồi trả lời một lần.
      const wait = p.urls.length > 0 ? GROUP_DEBOUNCE : GROUP_GRACE;
      p.timer = setTimeout(() => {
        groupPending.delete(key);
        traLoiGuarded({
          threadId: p.threadId, msgType: p.msgType, quoteMsg: p.quoteMsg, reactMsg: p.reactMsg,
          senderId: p.senderId, senderName: p.senderName, chatScope: p.chatScope, isGroup: true, quotedText: p.quotedText || "", quotedImageUrl: p.quotedImageUrl || null, forwardMentions: p.forwardMentions || [],
          prompt: p.prompt, imageUrls: p.urls
        });
      }, wait);
    } else {
      // Ảnh không tag & chưa có tag → giữ tối đa GROUP_WINDOW chờ tag; hết hạn thì bỏ
      p.timer = setTimeout(() => groupPending.delete(key), GROUP_WINDOW);
    }
  });

  // ── B1: Chào THÀNH VIÊN MỚI vào nhóm + cập nhật hồ sơ tên (chỉ trong nhóm đã duyệt) ──
  api.listener.on("group_event", async (ev) => {
    try {
      const gid = String(ev?.threadId || ev?.data?.groupId || "");
      const members = Array.isArray(ev?.data?.updateMembers) ? ev.data.updateMembers : [];
      for (const m of members) { if (m?.id && m?.dName) upsertProfile({ uid: String(m.id), name: m.dName }); } // làm tươi hồ sơ
      if (!WELCOME_ON || ev?.type !== GroupEventType.JOIN || !gid || !WELCOME_GROUPS.has(gid)) return;
      const newbies = members.filter((m) => m?.id && m?.dName && String(m.id) !== myId);
      if (!newbies.length) return;
      let msg = "👋 Chào mừng ", mentions = [];
      newbies.forEach((m, i) => { if (i) msg += ", "; const at = `@${m.dName}`; mentions.push({ uid: String(m.id), pos: msg.length, len: at.length }); msg += at; });
      msg += " vào nhóm! Mình là trợ lý ở đây, cần gì cứ gọi tên mình nhé 😊";
      await api.sendMessage({ msg, mentions }, gid, ThreadType.Group);
      console.log(`👋 Chào thành viên mới nhóm ${gid}: ${newbies.map((m) => m.dName).join(", ")}`);
    } catch (e) { console.error("group_event lỗi:", e.message); }
  });

  // ── B2: Xin KẾT BẠN → tự duyệt nếu quen/allowlist, còn lại báo CHỦ để tự quyết ──
  api.listener.on("friend_event", async (ev) => {
    try {
      if (ev?.type !== FriendEventType.REQUEST) return;
      const fromUid = String(ev?.data?.fromUid || "");
      if (!fromUid) return;
      const known = FRIEND_ALLOWLIST.has(fromUid) || !!getProfile(fromUid) || !!people[fromUid];
      if (known) {
        await api.acceptFriendRequest(fromUid);
        console.log(`🤝 Tự duyệt kết bạn (quen/allowlist): ${fromUid}`);
        try { await api.sendMessage({ msg: "Chào bạn 👋 Mình vừa đồng ý kết bạn rồi. Cần gì cứ nhắn nhé!" }, fromUid, ThreadType.User); } catch {}
      } else if (OWNER_UID) {
        const note = ev?.data?.message ? ` — lời nhắn: "${ev.data.message}"` : "";
        await api.sendMessage({ msg: `👤 Có người xin kết bạn (uid ${fromUid})${note}.\nDuyệt: nhắn "duyệt kb ${fromUid}". Lạ thì bỏ qua.` }, OWNER_UID, ThreadType.User);
      }
    } catch (e) { console.error("friend_event lỗi:", e.message); }
  });

  // ── #3 Độ bền listener: tự reconnect + phát hiện "chết thầm" ──
  let connected = false;
  let disconnectedSince = Date.now();
  const MAX_DISCONNECTED_MS = 3 * 60 * 1000; // mất kết nối > 3 phút → thoát cho PM2 dựng lại

  api.listener.on("connected", () => {
    connected = true;
    disconnectedSince = 0;
    console.log("🔌 Listener đã kết nối (đang lắng nghe tin).");
  });
  api.listener.on("disconnected", (code, reason) => {
    connected = false;
    if (!disconnectedSince) disconnectedSince = Date.now();
    console.warn(`🔌 Mất kết nối (code ${code})${reason ? " - " + reason : ""} — đang thử kết nối lại...`);
  });
  api.listener.on("error", (e) => {
    console.error("🔌 Listener error:", (e && (e.message || e.reason)) || e);
  });
  api.listener.on("closed", (code, reason) => {
    console.error(`🔌 Listener ĐÓNG HẲN (code ${code})${reason ? " - " + reason : ""} — thoát để PM2 dựng lại.`);
    flushOnExit();
    setTimeout(() => process.exit(1), 3000);
  });

  // Health-check: nếu mất kết nối quá lâu mà không hồi phục → thoát cho PM2 dựng lại (đăng nhập lại bằng phiên lưu)
  setInterval(() => {
    if (!connected && disconnectedSince && Date.now() - disconnectedSince > MAX_DISCONNECTED_MS) {
      console.error(`🩺 Mất kết nối quá ${Math.round((Date.now() - disconnectedSince) / 60000)} phút — thoát để PM2 dựng lại.`);
      flushOnExit();
      process.exit(1);
    }
  }, 60 * 1000);

  // Báo cáo sáng: khi daily-report.txt được cập nhật (cron tạo lúc 6h15) → gửi cho OWNER qua Zalo.
  // Dùng chính phiên đang đăng nhập (không mở phiên thứ 2). Chống gửi trùng bằng mốc mtime đã gửi.
  // Gửi cho OWNER khi file báo cáo có bản mới (báo cáo sáng + bản tự-soi chất lượng L1/L2)
  const OWNER_REPORTS = [
    { file: "daily-report.txt", sent: ".report-sent", label: "báo cáo sáng" },
    { file: "quality-report.txt", sent: ".quality-report-sent", label: "tự soi chất lượng" },
    { file: "l3-report.txt", sent: ".l3-report-sent", label: "review sâu L3" },
  ];
  async function sendOwnerReport(file, sentFile, label) {
    if (!OWNER_UID) return;
    let stat; try { stat = fs.statSync(file); } catch { return; }
    let lastSent = 0; try { lastSent = Number(fs.readFileSync(sentFile, "utf-8")) || 0; } catch {}
    if (stat.mtimeMs <= lastSent) return; // chưa có bản mới
    let body = ""; try { body = fs.readFileSync(file, "utf-8").trim(); } catch { return; }
    if (!body) return;
    body = stripMarkdown(body); // hiển thị sạch trên Zalo
    try {
      const parts = chunkForChat(body, 1800, 5);
      for (let i = 0; i < parts.length; i++) {
        if (i > 0) await new Promise((r) => setTimeout(r, 700));
        const styles = styleHeaders(parts[i]);
        await api.sendMessage(styles.length ? { msg: parts[i], styles } : { msg: parts[i] }, OWNER_UID, ThreadType.User);
      }
      fs.writeFileSync(sentFile, String(stat.mtimeMs));
      try { appendBotHistory(ownerDMKey, body); } catch {} // để model nhớ đã gửi báo cáo gì (chủ hay đáp "ok/xem")
      console.log(`📤 Đã gửi ${label} cho OWNER (…${OWNER_UID.slice(-4)}), ${parts.length} tin.`);
    } catch (e) { console.error(`Lỗi gửi ${label}:`, e.message); }
  }
  setInterval(() => { for (const r of OWNER_REPORTS) sendOwnerReport(r.file, r.sent, r.label).catch(() => {}); }, 3 * 60 * 1000).unref(); // soát mỗi 3 phút
  setTimeout(() => { for (const r of OWNER_REPORTS) sendOwnerReport(r.file, r.sent, r.label).catch(() => {}); }, 15 * 1000); // soát sớm sau khi khởi động

  // ── GIÁM SÁT SỐNG/CHẾT ──
  // Heartbeat: ghi mốc "còn sống" mỗi phút ra file. Lúc khởi động, nếu khoảng ngừng > 5 phút → BÁO CHỦ là bot vừa hồi phục
  // (bắt được crash lâu / VPS reboot). Restart nhanh khi dev (<5 phút) thì im, khỏi spam.
  const HEARTBEAT_FILE = ".heartbeat";
  const HEALTHCHECK_URL = (ENV.HEALTHCHECK_URL || "").trim(); // ping giám sát NGOÀI (vd healthchecks.io) — bắt được cả khi VPS tắt hẳn
  try {
    const lastBeat = Number(fs.readFileSync(HEARTBEAT_FILE, "utf-8")) || 0;
    const downMs = lastBeat ? Date.now() - lastBeat : 0;
    if (OWNER_UID && lastBeat && downMs > 5 * 60 * 1000) {
      const mins = Math.round(downMs / 60000);
      const hhmm = new Date().toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });
      setTimeout(() => { try { api.sendMessage({ msg: `⚠️ Sơn AI vừa HOẠT ĐỘNG TRỞ LẠI lúc ${hhmm}.\nTrước đó bot đã NGỪNG khoảng ${mins} phút. Nếu không phải sếp chủ động restart thì nên kiểm tra VPS (hết tiền?) hoặc credit Gemini nhé.` }, OWNER_UID, ThreadType.User); } catch (e) {} }, 8000);
    }
  } catch (e) {}
  const beat = () => { try { fs.writeFileSync(HEARTBEAT_FILE, String(Date.now())); } catch (e) {} if (HEALTHCHECK_URL) fetch(HEALTHCHECK_URL, { signal: AbortSignal.timeout(8000) }).catch(() => {}); };
  beat();
  setInterval(beat, 60 * 1000).unref(); // nhịp mỗi phút (+ ping giám sát ngoài nếu có)

  // Fire-loop NHẮC HẸN: mỗi 30s gửi các lời nhắc tới hạn (sống sót restart nhờ reminders.json)
  if (reminders.length) console.log(`⏰ ${reminders.length} lời nhắc đang chờ.`);
  const MS_DAY = 86400000;
  // C2: tính thời điểm nhắc KẾ TIẾP cho lời nhắc lặp lại; null = nhắc một lần (xong thì xoá)
  const nextReminderWhen = (r, now) => {
    let w = r.when;
    if (r.repeat === "interval" && r.intervalMinutes) { const step = r.intervalMinutes * 60000; do { w += step; } while (w <= now); return w; }
    if (r.repeat === "daily") { do { w += MS_DAY; } while (w <= now); return w; }
    if (r.repeat === "weekly") { do { w += 7 * MS_DAY; } while (w <= now); return w; }
    if (r.repeat === "weekdays") { do { w += MS_DAY; } while (w <= now || [0, 6].includes(new Date(w).getDay())); return w; } // bỏ T7/CN
    return null;
  };
  setInterval(async () => {
    if (!reminders.length) return;
    const now = Date.now();
    const due = reminders.filter((r) => r.when <= now);
    if (!due.length) return;
    for (const r of due) {
      try {
        const isGrp = r.threadType === ThreadType.Group || r.threadType === 1;
        if (r.tagAll && isGrp) {
          const tag = "@Tất cả";
          await api.sendMessage({ msg: `${tag} ⏰ Nhắc: ${r.content}`, mentions: [{ uid: "-1", pos: 0, len: tag.length }] }, r.threadId, r.threadType); // uid "-1" = tag tất cả (native Zalo)
        } else {
          await api.sendMessage({ msg: `⏰ Nhắc ${r.name || "bạn"}: ${r.content}` }, r.threadId, r.threadType);
        }
        r.fires = (r.fires || 0) + 1;
        console.log(`⏰ Đã nhắc${r.tagAll ? " (tag all)" : ""}${r.repeat && r.repeat !== "none" ? " [lặp]" : ""}: ${r.content}`);
      } catch (e) { console.error("Lỗi gửi nhắc:", e.message); }
    }
    // Lặp lại → dời sang lần kế (chặn chạy vô hạn: tối đa 1000 lần); một lần → bỏ
    const keep = [];
    for (const r of reminders) {
      if (r.when > now) { keep.push(r); continue; }
      const nw = (r.repeat && r.repeat !== "none" && (r.fires || 0) < 1000) ? nextReminderWhen(r, now) : null;
      if (nw) { r.when = nw; keep.push(r); }
    }
    reminders = keep;
    saveReminders();
  }, 30000).unref();

  api.listener.start({ retryOnClose: true });
}

main().catch(console.error);