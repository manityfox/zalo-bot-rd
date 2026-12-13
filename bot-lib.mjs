// bot-lib.mjs — các hàm thuần (không side-effect) tách ra để test được.
// Dùng chung bởi bot.mjs (production) và bot.test.mjs.

// Số byte UTF-8 (Zalo chặn theo BYTE, không chỉ theo ký tự: chữ có dấu 2-3 byte, emoji 4 byte,
// vượt ~3437 byte là bị "Lỗi không xác định". Dùng 3000 chừa khoảng an toàn.)
const byteLen = (s) => Buffer.byteLength(s || "", "utf8");

// Cắt câu trả lời dài thành nhiều tin — thoả CẢ giới hạn ký tự LẪN ngân sách byte của Zalo.
export function splitMessage(text, limit = 2000, maxBytes = 3000) {
  const parts = [];
  let remaining = (text || "").trim();
  const fits = (s) => s.length <= limit && byteLen(s) <= maxBytes;
  while (remaining && !fits(remaining)) {
    // Cửa sổ cắt tối đa theo ký tự, rồi co lại cho lọt ngân sách byte
    let hi = Math.min(limit, remaining.length);
    let guard = 0;
    while (byteLen(remaining.slice(0, hi)) > maxBytes && hi > 1 && guard++ < 8) {
      hi = Math.max(1, Math.floor(hi * maxBytes / byteLen(remaining.slice(0, hi))));
    }
    while (byteLen(remaining.slice(0, hi)) > maxBytes && hi > 1) hi--; // an toàn tuyến tính
    // Ưu tiên cắt ở ranh giới đọc được trong cửa sổ
    let cut = remaining.lastIndexOf("\n\n", hi);
    if (cut < hi * 0.6) cut = remaining.lastIndexOf("\n", hi);
    if (cut < hi * 0.6) cut = remaining.lastIndexOf(" ", hi);
    if (cut < hi * 0.6) cut = hi;
    // Không cắt giữa cặp surrogate (emoji) → lùi 1 nếu đang ở low surrogate
    if (cut > 0 && cut < remaining.length) {
      const c = remaining.charCodeAt(cut);
      if (c >= 0xDC00 && c <= 0xDFFF) cut--;
    }
    if (cut < 1) cut = 1;
    parts.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

// Đảm bảo mỗi phần lọt cả ký tự lẫn byte (cắt lại phần nào vượt)
function enforceBudget(list, limit, maxBytes) {
  const out = [];
  for (const g of list) {
    if (g.length <= limit && byteLen(g) <= maxBytes) out.push(g);
    else out.push(...splitMessage(g, limit, maxBytes));
  }
  return out;
}

// Chia câu trả lời để gửi kiểu "nhắn tin" giống người: theo đoạn, nhưng giới hạn số tin.
// Trước hết cắt theo giới hạn độ dài, rồi tách theo đoạn (\n\n), gộp lại còn tối đa maxMsgs tin.
export function chunkForChat(text, limit = 2000, maxMsgs = 3, maxBytes = 3000) {
  const hard = splitMessage(text, limit, maxBytes);
  const paras = [];
  for (const h of hard) {
    for (const p of h.split(/\n{2,}/)) {
      const t = p.trim();
      if (t) paras.push(t);
    }
  }
  if (paras.length <= 1) return paras.length ? enforceBudget(paras, limit, maxBytes) : hard;
  if (paras.length <= maxMsgs) return enforceBudget(paras, limit, maxBytes);
  // Nhiều đoạn hơn maxMsgs → gộp các đoạn liền kề thành maxMsgs nhóm (rồi vẫn ép ngân sách)
  const per = Math.ceil(paras.length / maxMsgs);
  const groups = [];
  for (let i = 0; i < paras.length; i += per) groups.push(paras.slice(i, i + per).join("\n\n"));
  return enforceBudget(groups, limit, maxBytes);
}

// Độ trễ "giống gõ" trước khi gửi một tin: theo độ dài, có min/max
export function typingDelayMs(text, perChar = 22, min = 450, max = 2600) {
  return Math.min(max, Math.max(min, Math.round((text || "").length * perChar)));
}

// Trích chữ + URL ảnh từ msg.data của một gói tin Zalo
export function extractContent(msgData) {
  let text = "";
  let imageUrl = null;
  const content = msgData?.content;
  if (typeof content === "string") {
    text = content;
  } else if (content && typeof content === "object") {
    imageUrl = content.href || content.url || content.oriUrl || content.normalUrl || content.hdUrl || content.thumbUrl || content.thumb || null;
    text = content.description || content.title || "";
    if (!imageUrl && typeof content.params === "string") {
      try {
        const p = JSON.parse(content.params);
        imageUrl = p.href || p.oriUrl || p.normalUrl || p.hdUrl || p.thumbUrl || p.thumb || null;
      } catch (e) {}
    }
  }
  if (!imageUrl && msgData?.url) imageUrl = msgData.url;
  return { text: text || "", imageUrl: imageUrl || null };
}

// Trích nội dung CHỮ của tin được quote (khi người dùng reply vào một tin) — làm ngữ cảnh.
// Cấu trúc quote của zca-js khác nhau tuỳ loại tin → thử nhiều trường.
export function extractQuoteText(q) {
  if (!q || typeof q !== "object") return "";
  let t = "";
  if (typeof q.msg === "string") t = q.msg;
  else if (typeof q.content === "string") t = q.content;
  else if (q.content && typeof q.content === "object") t = q.content.title || q.content.description || "";
  if (!t && typeof q.title === "string") t = q.title;
  if (!t && typeof q.attach === "string") {
    try { const a = JSON.parse(q.attach); t = a.title || a.description || a.caption || ""; } catch (e) {}
  }
  return (t || "").replace(/\s+/g, " ").trim().slice(0, 400);
}

// Trích URL ẢNH của tin được quote (khi người dùng reply vào một tấm hình) — để đọc lại nội dung ảnh đó.
// Ảnh trong quote nằm ở q.attach (chuỗi JSON) với các trường href/oriUrl/hdUrl/thumb…
export function extractQuoteImageUrl(q) {
  if (!q) return null;
  const pick = (o) => o && (o.href || o.url || o.oriUrl || o.normalUrl || o.hdUrl || o.thumbUrl || o.thumb) || null;
  if (typeof q.attach === "string") { try { return pick(JSON.parse(q.attach)); } catch (e) {} }
  if (q.attach && typeof q.attach === "object") return pick(q.attach);
  return null;
}

// Xử lý tag trong câu: xoá HẲN tag của BOT (selfUid), nhưng GIỮ TÊN người khác (chỉ bỏ ký tự "@")
// để câu không mất nghĩa (vd "nhà @A và @B" → "nhà A và B", không thành "nhà và").
export function stripMentions(text, content, mentions, selfUid = null) {
  let stripped = text || "";
  if (typeof content === "string" && Array.isArray(mentions) && mentions.length) {
    for (const m of [...mentions].sort((a, b) => b.pos - a.pos)) {
      if (typeof m.pos !== "number" || typeof m.len !== "number" || m.pos < 0) continue;
      const seg = stripped.slice(m.pos, m.pos + m.len);
      if (selfUid != null && String(m.uid) === String(selfUid)) {
        stripped = stripped.slice(0, m.pos) + stripped.slice(m.pos + m.len);       // bỏ hẳn tag bot
      } else {
        stripped = stripped.slice(0, m.pos) + seg.replace(/^@/, "") + stripped.slice(m.pos + m.len); // giữ tên người khác
      }
    }
  }
  // Fallback khi thiếu dữ liệu mentions: chỉ gỡ tag bot dạng chữ, không đụng tên thường
  return stripped.replace(/@bot\b/gi, "").replace(/@[Ss]ơn Digital Assistant/g, "").replace(/\s{2,}/g, " ").trim();
}

// Allowlist: trống = cho phép tất cả
export function isAllowed(isGroup, senderId, threadId, allowedUsers = [], allowedGroups = []) {
  if (allowedUsers.length && !allowedUsers.includes(String(senderId))) return false;
  if (isGroup && allowedGroups.length && !allowedGroups.includes(String(threadId))) return false;
  return true;
}

// Rate-limiter theo từng người: giãn cách tối thiểu + trần trong cửa sổ trượt.
// Trả về hàm pass(id, now?) và kèm .store (Map) để dọn định kỳ.
export function makeRateLimiter({ cooldown = 2500, max = 8, window = 60000 } = {}) {
  const store = new Map();
  function pass(id, now = Date.now()) {
    let r = store.get(id);
    if (!r) { r = { times: [] }; store.set(id, r); }
    r.times = r.times.filter((t) => now - t < window);
    if (r.times.length && now - r.times[r.times.length - 1] < cooldown) return false;
    if (r.times.length >= max) return false;
    r.times.push(now);
    return true;
  }
  pass.store = store;
  pass.window = window;
  return pass;
}

// Lệnh ghi nhớ dài hạn: "nhớ: ...", "ghi nhớ - ...", "remember: ..." → trả về note hoặc null
export function parseRememberCommand(text) {
  const m = (text || "").match(/^(?:nhớ|ghi nhớ|remember)\s*[:\-]\s*(.+)/is);
  return m ? m[1].trim() : null;
}

// Phát hiện tín hiệu căng thẳng/tiêu cực trong tin người dùng (heuristic, để điều chỉnh tone).
// Khớp theo RANH GIỚI TỪ (không phải substring) để tránh bắt nhầm: "số/so sánh"→"sợ", "thời gian"→"giận"...
const DISTRESS_KWS = ["met moi", "met qua", "kiet suc", "ap luc", "cang thang", "stress", "lo lang", "lo qua",
  "so hai", "lo so", "hoang mang", "buon", "chan nan", "chan qua", "buc xuc", "tuc gian", "phat gian",
  "that vong", "be tac", "roi qua", "roi tung", "khong biet lam sao", "khong on", "kho khan", "qua tai",
  "overwhelm", "burnout", "tuyet vong", "mat dong luc"];
const DISTRESS_RE = new RegExp(
  "(^|[^a-z0-9])(" + DISTRESS_KWS.map((k) => k.replace(/ /g, "[^a-z0-9]+")).join("|") + ")([^a-z0-9]|$)"
);
export function detectDistress(text) {
  return DISTRESS_RE.test(normalizeText(text));
}

// Câu hỏi có khả năng cần TRA WEB thời gian thực (để bật search + nâng thinking budget)
export function needsWeb(text) {
  const t = normalizeText(text);
  const kws = [
    "thoi tiet", "nhiet do", "du bao", "gia vang", "gia xang", "gia dau", "ty gia", "ti gia",
    "chung khoan", "co phieu", "bitcoin", "tien dien tu", "ket qua", "ty so", "ti so", "xo so",
    "tin tuc", "tin moi", "moi nhat", "cap nhat", "hien nay", "xu huong moi", "vua ra mat",
    "phien ban moi", "gia hien tai", "gia bao nhieu", "bao nhieu tien", "su kien sap", "lich chieu",
    "lich thi dau", "dang dien ra", "gan day", "nam 2025", "nam 2026",
    // giá cả hàng hoá / thị trường
    "gia thit", "gia ca", "gia rau", "gia ca thi truong", "gia thi truong", "gia thuc pham", "bao nhieu 1 kg", "bao nhieu 1kg", "gia moi kg",
    // thể thao / lịch phát sóng / giờ giấc sự kiện
    "tran bong", "bong da", "da bong", "tran dau", "gio da", "may gio da", "lich phat song", "phat song", "truc tiep", "lich chieu phim",
    // yêu cầu TRA WEB trực tiếp
    "search", "google", "tra google", "tra cuu", "tra giup", "tra gium", "tra thu tren", "len mang", "tim tren mang", "tim kiem tren", "khong search", "sao khong search", "search internet", "tra mang"
  ];
  return kws.some((k) => t.includes(k));
}

// Danh mục cảm xúc → nhóm Reaction (chọn ngẫu nhiên trong nhóm cho cảm giác "người thật").
// Chỉ dùng tên có trong zca-js. Model gắn thẻ [[R:<danh mục>]]; keyword fallback cũng trả về danh mục.
export const REACTION_POOLS = {
  HAHA: ["HAHA", "TEARS_OF_JOY", "BIG_SMILE", "BIG_LAUGH"],
  LOVE: ["LOVE", "KISS", "LOVE_YOU", "ROSE"],
  HEART: ["HEART"],
  WOW: ["WOW", "SURPRISE", "SUNGLASSES"],
  COOL: ["COOL", "HANDCLAP", "SUNGLASSES"],
  THANKS: ["THANKS", "PRAY", "ROSE"],
  SAD: ["SAD", "CRY", "BROKEN_HEART"],
  ANGRY: ["ANGRY"],
  THINK: ["CONFUSED", "NERD"],
  OK: ["OK", "PUNCH", "SUN"],
  BIRTHDAY: ["BIRTHDAY", "ROSE", "LOVE"],
  HELLO: ["PEACE", "WINK", "BIG_SMILE", "SUN"],
  LIKE: ["LIKE", "OK", "BIG_SMILE"]
};

// Trả về TÊN reaction cụ thể (ngẫu nhiên trong nhóm của danh mục). Không rõ danh mục → LIKE.
export function pickReactionName(key) {
  const pool = REACTION_POOLS[String(key || "").toUpperCase()] || REACTION_POOLS.LIKE;
  return pool[Math.floor(Math.random() * pool.length)];
}

// Bot có đang được GỌI BẰNG TÊN không (không cần @tag). Chủ nhân gọi thân mật được;
// người khác chỉ nhận tag gõ tay "@tên". Có chặn nhầm tên trùng từ thường (vd "sơn nhà").
const NAME_CALL_WORDS = new Set("oi ei a ah nhe nhi dau day ha hey alo nay ne coi voi ê ei".split(" "));
// Động từ RA LỆNH cho trợ lý (đã bỏ dấu): "Sơn <verb>..." = chủ đang sai bảo bot (phân biệt với "sơn nhà" = sơn tường)
const COMMAND_WORDS = new Set(("tao lap tom tong giup gui tim nhac nhan kiem len dat viet dich phan xem tra traloi lam soan bao doc lay mo tinh ve hoi tracuu liet goi de ke giai huong sua doi them bot chuyen check tao1 note nho danh chao gioi moi keu noi hat ghi luu show dua quang bat tat chay dung tu thu phan tich dang post comment reply rep tag thong ho oi").split(" "));
export function isCalledByName(text, names = [], isOwner = false) {
  const low = normalizeText(text).trim();
  if (!low) return false;
  const nm = [...new Set((names || []).map((n) => normalizeText(n).trim()).filter((n) => n.length >= 2))];
  if (!nm.length) return false;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  for (const n of nm) if (low.includes(`@${n}`)) return true; // tag gõ tay dạng chữ "@tên" — ai cũng dùng
  if (!isOwner) return false;                                  // gọi tên trơ chỉ dành cho chủ nhân
  for (const n of nm) {
    if (low === n) return true;                                                       // "Sơn"
    const cmd = low.match(new RegExp(`^${esc(n)}\\s+([a-z0-9]+)`));
    if (cmd && COMMAND_WORDS.has(cmd[1])) return true;                                 // "Sơn tạo/tóm/giúp/gửi/tìm/nhắc..." (KHÔNG bắt "sơn nhà")
    if (new RegExp(`^(chao|nho|hoi)\\s+${esc(n)}\\b`).test(low)) return true;          // "chào/nhờ/hỏi Sơn"
    const m = low.match(new RegExp(`(?:^|\\W)${esc(n)}\\s+([a-z]+)`));
    if (m && NAME_CALL_WORDS.has(m[1])) return true;                                   // "Sơn ơi", "Sơn đâu"
    if (new RegExp(`(?:^|\\W)${esc(n)}\\s*[?!.,]`).test(low)) return true;             // "Sơn?", "Sơn!"
  }
  return false;
}

// Chọn DANH MỤC reaction theo ngữ cảnh câu chữ (fallback khi model không gắn thẻ). Mặc định LIKE.
export function pickReactionKey(text) {
  const t = normalizeText(text);
  if (/(cam on|thank|tks|biet on)/.test(t)) return "THANKS";
  if (/(haha|hihi|hehe|kkk|=\)\)|:\)\)|buon cuoi|vui qua|hai huoc|\blol\b)/.test(t)) return "HAHA";
  if (/(\bdinh\b|dinh qua|xuat sac|tuyet voi|gioi qua|qua gioi|\bpro\b|\bvip\b|qua hay|hay qua|\bxin\b)/.test(t)) return "COOL";
  if (/(\bwow\b|troi oi|that a|khong ngo|bat ngo|ghe qua|kho tin)/.test(t)) return "WOW";
  if (/(\byeu\b|thuong |quy men|de thuong|dang yeu|dep trai|dep gai|\bxinh\b|xinh dep|dep qua|cute)/.test(t)) return "LOVE";
  if (/(sinh nhat|chuc mung|nam moi|\btet\b)/.test(t)) return "BIRTHDAY";
  if (/(^chao| chao |^hello|xin chao|^hey|^hi\b)/.test(t)) return "HELLO";
  if (detectDistress(text)) return "HEART"; // đồng cảm khi căng thẳng/mệt
  if (/(tai sao|vi sao|nghia la gi|the nao|lam sao)/.test(t)) return "THINK";
  if (/(^ok\b|nhat tri|\btrien\b|lam di|dong y)/.test(t)) return "OK";
  return "LIKE";
}

// Bỏ dấu + thường hoá để đối chiếu từ khoá
export function normalizeText(s) {
  return (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d");
}

// Tách file examples.md thành từng block ví dụ (để retrieval theo tình huống)
export function parseExamples(md) {
  if (!md) return [];
  const parts = md.split(/\n(?=## Example )/);
  const blocks = [];
  for (const p of parts) {
    const titleM = p.match(/^## Example[^\n]*/);
    if (!titleM) continue;
    const inputM = p.match(/\*\*User input\*\*\s*\n+>?\s*([^\n]+)/i);
    const modeM = p.match(/\*\*Mode chính\*\*\s*\n+([A-Za-zÀ-Ỹ /]+)/i);
    const title = titleM[0].replace(/^##\s*/, "").trim();
    blocks.push({
      title,
      mode: modeM ? modeM[1].trim() : "",
      query: `${title} ${inputM ? inputM[1] : ""}`, // trường để so khớp (tiêu đề + câu người dùng)
      text: p.trim()
    });
  }
  return blocks;
}

// Tách một file markdown thành các section theo H2 (## ...), gắn kèm H1 cha làm ngữ cảnh.
// Dùng để retrieval knowledge: chỉ nạp section liên quan thay vì cả file.
export function parseSections(md) {
  if (!md) return [];
  const lines = md.split(/\r?\n/);
  const out = [];
  let curH1 = "", cur = null;
  const flush = () => {
    if (!cur) return;
    const body = cur.body.join("\n").trim();
    if (body) {
      out.push({
        title: cur.title,
        h1: cur.h1,
        query: `${cur.h1} ${cur.title}\n${body}`,       // tiêu đề + nội dung (tiếng Việt) để so khớp
        text: `## ${cur.h1 ? cur.h1 + " — " : ""}${cur.title}\n${body}`
      });
    }
    cur = null;
  };
  for (const line of lines) {
    const h1 = line.match(/^#\s+(.+)/);
    const h2 = line.match(/^##\s+(.+)/);
    if (h1) { flush(); curH1 = h1[1].trim(); continue; }
    if (h2) { flush(); cur = { h1: curH1, title: h2[1].trim(), body: [] }; continue; }
    if (cur) cur.body.push(line);
  }
  flush();
  return out;
}

// Điểm liên quan (so khớp từ khoá, bỏ dấu). Khớp ở TIÊU ĐỀ được cộng thêm điểm (ưu tiên đúng chủ đề).
export function scoreExample(block, query) {
  const qWords = [...new Set(normalizeText(query).split(/[^a-z0-9]+/).filter((w) => w.length >= 4))];
  if (!qWords.length) return 0;
  const src = normalizeText(block.query || block.text || "");
  const titleSrc = normalizeText(`${block.h1 || ""} ${block.title || ""}`);
  let hits = 0, titleHits = 0;
  for (const w of qWords) {
    if (src.includes(w)) hits++;
    if (titleSrc.includes(w)) titleHits++;
  }
  return hits / qWords.length + 0.5 * (titleHits / qWords.length);
}

// Lấy k ví dụ liên quan nhất (bỏ ví dụ điểm 0). Rỗng nếu không có gì bám.
export function retrieveExamples(blocks, query, k = 2, minScore = 0.12) {
  return (blocks || [])
    .map((b) => ({ b, s: scoreExample(b, query) }))
    .filter((x) => x.s >= minScore)
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map((x) => x.b);
}

// Chỉ bắt tin CHẮC CHẮN là spam/chào-hàng/bot-tự-giới-thiệu — loại NGAY để đỡ tốn call chấm.
// CỐ Ý HẸP: các chủ đề coaching (giá, khuyến mãi, dịch vụ, marketing...) KHÔNG bị chặn ở đây —
// phần tinh tế đó để chính AI chấm phân biệt (xem SYS trong các review script). Thà lọt còn hơn loại nhầm coaching.
export function looksLikeNonCoaching(text) {
  const t = normalizeText(text);
  if (!t) return true;
  const kws = [
    "don vi tien phong", "kinh gui quy khach", "dang ky ngay de", "lien he hotline", "goi hotline",
    "em la bot", "minh la bot", "em la tro ly ao", "ho tro tra cuu thong tin", "digital assistant", "rat vui duoc giao luu voi"
  ];
  return kws.some((k) => t.includes(k));
}

// "Vẽ / vẽ lại" TRƠ (không kèm chữ "biểu đồ") khi NGỮ CẢNH gần đây đang bàn biểu đồ/số đo sức khoẻ
// → coi như lệnh vẽ lại biểu đồ sức khoẻ. Vd: ngay sau khi ai đó xin "biểu đồ số đo",
// chủ nhắn "cái ngày 27/10 sao không vẽ lại" — câu này không có chữ "biểu đồ" nên các cổng
// nhận diện cũ bỏ sót. recentText là vài lượt hội thoại gần nhất (user + bot) ghép lại.
export function isRedrawChartHint(cmd, recentText) {
  const hasDraw = /(^|\s)vẽ(\s|$|[,.!?])/i.test(cmd || "");
  const healthCtx = /(biểu\s*đồ|đồ\s*thị|chart|số\s*đo|đường\s*huyết|huyết\s*áp|chỉ\s*số|sức\s*kh[oỏ]e)/i.test(recentText || "");
  return hasDraw && healthCtx;
}

// Phân tích phạm vi THÁNG cho yêu cầu vẽ biểu đồ: "vẽ tháng 10", "tháng 10/2026",
// "tháng này", "tháng trước". Trả {fromTs, toTs, label} hoặc null (→ vẽ mặc định toàn bộ).
export function parseChartRange(cmd, now = new Date()) {
  const s = cmd || "";
  let y, m; // m: 1-12
  const mm = s.match(/th[áa]ng\s*(\d{1,2})(?:\s*[/-]\s*(\d{4}))?/i);
  if (mm) {
    m = +mm[1];
    if (m < 1 || m > 12) return null;
    y = mm[2] ? +mm[2] : now.getFullYear();
    if (!mm[2] && (m - 1) > now.getMonth()) y -= 1; // tháng ở "tương lai" mà không ghi năm → hiểu là năm ngoái
  } else if (/th[áa]ng\s*(n[àa]y|hi[ệe]n\s*t[ạa]i)/i.test(s)) {
    y = now.getFullYear(); m = now.getMonth() + 1;
  } else if (/th[áa]ng\s*(tr[ưươ]ớc|r[ồô]i|v[ừư]a\s*r[ồô]i|qua)/i.test(s)) {
    const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    y = d.getFullYear(); m = d.getMonth() + 1;
  } else return null;
  const fromTs = new Date(y, m - 1, 1, 0, 0, 0, 0).getTime();
  const toTs = new Date(y, m, 1, 0, 0, 0, 0).getTime() - 1;
  return { fromTs, toTs, label: `tháng ${m}/${y}` };
}

// Tóm tắt 1 chỉ số thành chuỗi người đọc được (dùng cho báo + log).
export function measureSummary(m) {
  const bits = [];
  if (m.sys && m.dia) bits.push(`huyết áp ${m.sys}/${m.dia}`);
  if (m.pulse) bits.push(`nhịp ${m.pulse}`);
  if (m.glucose != null) bits.push(`đường huyết ${m.glucose}${m.unit ? " " + m.unit : ""}`);
  if (!bits.length && (m.kind || m.unit)) bits.push(`${m.kind || "chỉ số"}`);
  return bits.join(", ") || "chỉ số";
}

// Chống GHI TRÙNG số đo: ảnh cũ bị gửi lại → cùng MỐC ĐO (đóng dấu trên ảnh) + người + chỉ số đã có trong sổ
// thì coi là trùng, KHÔNG ghi thêm. Khóa theo measured_at (danh tính ổn định của lần đo), không theo giờ nhập,
// nên bắt được ảnh gửi lại dù cách nhau nhiều ngày. measured_at rỗng (ảnh không dấu) → KHÔNG chặn (tránh chặn nhầm).
export function isDuplicateMeasurement(rows, m, person) {
  const ma = (m.measured_at || "").trim();
  if (!ma) return false;
  const eq = (a, b) => (a ?? null) === (b ?? null);
  return (rows || []).some((x) =>
    (x.person || "") === (person || "") &&
    (x.measured_at || "").trim() === ma &&
    eq(x.sys, m.sys) && eq(x.dia, m.dia) && eq(x.glucose, m.glucose));
}

// Câu báo trạng thái lưu số đo — TRUNG THỰC theo kết quả ghi Sheet thật (không khẳng định bừa "đã ghi Sheet").
// sheet: "ok" = đã lên Sheet | "queued" = mới lưu local, đang chờ gửi lại | "off"/khác = chưa nối Sheet.
export function sheetSaveStatus(sheet) {
  if (sheet === "ok") return "Đã lưu vào sổ & Google Sheet";
  if (sheet === "queued") return "Đã lưu vào sổ, đang đồng bộ lên Google Sheet (sẽ tự gửi lại)";
  return "Đã lưu vào sổ (chưa nối Google Sheet)";
}

// Thẻ chia sẻ / thiệp / link mà bot KHÔNG đọc được nội dung (Zalo chỉ đưa placeholder tiếng Anh).
// Vd: "Click to view community information." → không đẩy vào model (kẻo trả "mạng chập chờn"), trả lời trung lập.
export function looksLikeShareCard(text) {
  const t = (text || "").trim();
  if (!t) return false;
  if (/click to view (community|group|profile|contact|channel)/i.test(t)) return true;
  if (/xem thông tin (cộng đồng|nhóm|trang|liên hệ|kênh)/i.test(t)) return true;
  // Chỉ là 1 URL trần, không kèm chữ nào khác → cũng không có gì để "đọc"
  if (/^https?:\/\/\S+$/i.test(t)) return true;
  return false;
}

// #2 Bình chọn (poll): "tạo poll: Câu hỏi | Lựa chọn 1 | Lựa chọn 2 | ..." (ngăn cách bằng | hoặc xuống dòng).
// Trả { question, options } nếu hợp lệ; { help:true } nếu là lệnh poll nhưng thiếu lựa chọn; null nếu không phải lệnh poll.
export function parsePoll(text) {
  const t = (text || "").trim();
  const KW = "poll|bình\\s*chọn|binh\\s*chon|khảo\\s*sát|khao\\s*sat|vote|bình\\s*bầu|binh\\s*bau";
  // Nhận lệnh khi: có ĐỘNG TỪ dẫn ("tạo/lập/mở…"), HOẶC từ khoá đứng đầu + dấu ":" (rõ ý ra lệnh) — tránh bắt nhầm câu nói thường.
  const m = t.match(new RegExp(`^\\s*(?:(?:tạo|lập|mở|tao|lap|mo)\\s*(?:1\\s*|một\\s*)?(?:${KW})\\b[:\\-–\\s]*|(?:${KW})\\s*[:\\-–]\\s*)`, "i"));
  if (!m) return null;
  const rest = t.slice(m[0].length).trim();
  if (!rest) return { help: true };
  let parts = rest.split(/\s*\|\s*|\s*\n\s*/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3) {
    const alt = rest.split(/\s*;\s*/).map((s) => s.trim()).filter(Boolean);
    if (alt.length > parts.length) parts = alt;
  }
  if (parts.length < 3) return { help: true };            // cần câu hỏi + ≥2 lựa chọn
  const question = parts[0].slice(0, 200);
  const options = [...new Set(parts.slice(1).map((o) => o.slice(0, 100)))].slice(0, 20);
  if (options.length < 2) return { help: true };
  return { question, options };
}

// Dựng BIỂU ĐỒ SỨC KHOẺ (SVG thuần) theo KHUNG "ngày × 2 buổi" (Sáng/Chiều). Buổi thiếu → để trống, KHÔNG nối đường qua.
// slots: [{dayLabel:"03/10", part:"S"|"C", sys,dia,pulse,glucose}] theo thời gian tăng dần.
// Dựng BẢNG CHẤM ĐIỂM (ma trận đánh giá) → SVG. data = {title, max, criteria:[...], options:[...], scores:[[...]]}.
// scores[i][j] = điểm tiêu chí i cho phương án j. Ô tô màu theo điểm; có dòng TỔNG, tô nổi phương án điểm cao nhất.
export function buildScoreTableSVG(data = {}) {
  const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const title = String(data.title || "Bảng chấm điểm");
  const max = Number(data.max) > 0 ? Number(data.max) : 10;
  const crit = (Array.isArray(data.criteria) ? data.criteria : []).map((c) => String(c == null ? "" : c));
  const opts = (Array.isArray(data.options) ? data.options : []).map((o) => String(o == null ? "" : o));
  if (!crit.length || !opts.length) return null;
  const sc = crit.map((_, i) => opts.map((__, j) => { const v = Number(data.scores?.[i]?.[j]); return isFinite(v) ? Math.max(0, Math.min(max, v)) : 0; }));
  const totals = opts.map((_, j) => sc.reduce((a, row) => a + (row[j] || 0), 0));
  const bestTotal = Math.max(...totals);
  const fs = 14, charW = 7.6, headCharW = 8.5, pad = 10, lineH = 20, scoreCW = 84, minCritW = 120, maxCritW = 260;
  const wrap = (text, mc) => { const words = String(text).split(/\s+/).filter(Boolean); const lines = []; let cur = ""; for (let w of words) { while (w.length > mc) { if (cur) { lines.push(cur); cur = ""; } lines.push(w.slice(0, mc)); w = w.slice(mc); } if (!cur) cur = w; else if ((cur + " " + w).length <= mc) cur += " " + w; else { lines.push(cur); cur = w; } } if (cur) lines.push(cur); return lines.length ? lines : [""]; };
  const heat = (v) => { const r = v / max; return r >= 0.8 ? "#bbf7d0" : r >= 0.6 ? "#dcfce7" : r >= 0.4 ? "#fef9c3" : r >= 0.2 ? "#fed7aa" : "#fecaca"; };
  // cột tiêu chí (bọc chữ) + các cột phương án (rộng cố định, bọc tên)
  let critMaxLen = "Tiêu chí".length; for (const c of crit) critMaxLen = Math.max(critMaxLen, c.length);
  const critW = Math.min(maxCritW, Math.max(minCritW, Math.round(critMaxLen * charW) + 2 * pad));
  const critChars = Math.max(6, Math.floor((critW - 2 * pad) / charW));
  const optChars = Math.max(5, Math.floor((scoreCW - 2 * pad) / headCharW));
  const headOpt = opts.map((o) => wrap(o, optChars));
  const headH = Math.max(1, "Tiêu chí".length > critChars ? 2 : 1, ...headOpt.map((l) => l.length)) * lineH + 2 * pad;
  const critLines = crit.map((c) => wrap(c, critChars));
  const rowH = critLines.map((l) => Math.max(1, l.length) * lineH + 2 * pad);
  const totalH = lineH + 2 * pad;
  const tableW = critW + opts.length * scoreCW;
  const titleH = 40;
  const W = tableW + 2, H = titleH + headH + rowH.reduce((a, b) => a + b, 0) + totalH + 2;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Arial, Helvetica, sans-serif"><rect width="${W}" height="${H}" fill="#ffffff"/>`;
  s += `<text x="${(W / 2).toFixed(1)}" y="20" font-size="17" font-weight="bold" text-anchor="middle" fill="#15803d">${esc(title)}</text>`;
  s += `<text x="${(W / 2).toFixed(1)}" y="35" font-size="11" text-anchor="middle" fill="#6b7280">thang điểm ${max} • ô càng xanh càng cao</text>`;
  const y0 = titleH;
  // header
  s += `<rect x="1" y="${y0}" width="${tableW}" height="${headH}" fill="#15803d"/>`;
  wrap("Tiêu chí", critChars).forEach((ln, li) => { s += `<text x="${(1 + pad).toFixed(1)}" y="${(y0 + pad + (li + 1) * lineH - 5).toFixed(1)}" font-size="${fs}" font-weight="bold" fill="#ffffff">${esc(ln)}</text>`; });
  opts.forEach((o, j) => { const cx = 1 + critW + j * scoreCW; headOpt[j].forEach((ln, li) => { s += `<text x="${(cx + scoreCW / 2).toFixed(1)}" y="${(y0 + pad + (li + 1) * lineH - 5).toFixed(1)}" font-size="${fs}" font-weight="bold" text-anchor="middle" fill="#ffffff">${esc(ln)}</text>`; }); });
  // body
  let y = y0 + headH;
  critLines.forEach((lines, i) => {
    const h = rowH[i];
    lines.forEach((ln, li) => { s += `<text x="${(1 + pad).toFixed(1)}" y="${(y + pad + (li + 1) * lineH - 5).toFixed(1)}" font-size="${fs}" fill="#1f2937">${esc(ln)}</text>`; });
    opts.forEach((_, j) => { const cx = 1 + critW + j * scoreCW; const v = sc[i][j]; s += `<rect x="${cx}" y="${y}" width="${scoreCW}" height="${h}" fill="${heat(v)}"/><text x="${(cx + scoreCW / 2).toFixed(1)}" y="${(y + h / 2 + 5).toFixed(1)}" font-size="${fs}" font-weight="bold" text-anchor="middle" fill="#374151">${v}</text>`; });
    y += h;
  });
  // dòng TỔNG
  s += `<rect x="1" y="${y}" width="${critW}" height="${totalH}" fill="#111827"/><text x="${(1 + pad).toFixed(1)}" y="${(y + totalH / 2 + 5).toFixed(1)}" font-size="${fs}" font-weight="bold" fill="#ffffff">TỔNG</text>`;
  opts.forEach((_, j) => { const cx = 1 + critW + j * scoreCW; const win = totals[j] === bestTotal; s += `<rect x="${cx}" y="${y}" width="${scoreCW}" height="${totalH}" fill="${win ? "#fde68a" : "#f3f4f6"}"/><text x="${(cx + scoreCW / 2).toFixed(1)}" y="${(y + totalH / 2 + 5).toFixed(1)}" font-size="${fs}" font-weight="bold" text-anchor="middle" fill="${win ? "#92400e" : "#374151"}">${totals[j]}${win ? " ★" : ""}</text>`; });
  y += totalH;
  // khung + kẻ dọc
  s += `<rect x="1" y="${y0}" width="${tableW}" height="${(y - y0).toFixed(1)}" fill="none" stroke="#cfd4dc"/>`;
  for (let j = 0; j <= opts.length; j++) { const gx = 1 + critW + j * scoreCW; if (j < opts.length || true) s += `<line x1="${gx}" y1="${y0}" x2="${gx}" y2="${y}" stroke="#cfd4dc"/>`; }
  s += `<line x1="1" y1="${y0 + headH}" x2="${tableW + 1}" y2="${y0 + headH}" stroke="#cfd4dc"/>`;
  let ly = y0 + headH; for (const h of rowH) { ly += h; s += `<line x1="1" y1="${ly}" x2="${tableW + 1}" y2="${ly}" stroke="#e5e7eb"/>`; }
  return s + `</svg>`;
}

// Dựng BẢNG (so sánh/đánh giá) thành SVG để render ra ảnh PNG gửi Zalo. data = {title, columns:[...], rows:[[...]]}.
export function buildTableSVG(data = {}) {
  const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const title = String(data.title || "");
  const cols = (Array.isArray(data.columns) ? data.columns : []).map((c) => String(c == null ? "" : c));
  if (!cols.length) return null;
  let rows = (Array.isArray(data.rows) ? data.rows : []).map((r) => Array.isArray(r) ? r.map((x) => String(x == null ? "" : x)) : []);
  rows = rows.map((r) => { const a = r.slice(0, cols.length); while (a.length < cols.length) a.push(""); return a; });
  const fs = 14, charW = 7.6, headCharW = 8.5, pad = 10, lineH = 20, minCW = 64, maxCW = 300;
  const wrap = (text, mc) => {
    const words = String(text).split(/\s+/).filter(Boolean); const lines = []; let cur = "";
    for (let w of words) {
      while (w.length > mc) { if (cur) { lines.push(cur); cur = ""; } lines.push(w.slice(0, mc)); w = w.slice(mc); }
      if (!cur) cur = w; else if ((cur + " " + w).length <= mc) cur += " " + w; else { lines.push(cur); cur = w; }
    }
    if (cur) lines.push(cur); return lines.length ? lines : [""];
  };
  // độ rộng cột: header chữ ĐẬM rộng hơn → tính riêng để không bị cắt
  const colW = cols.map((h, ci) => { let bm = 0; for (const r of rows) bm = Math.max(bm, (r[ci] || "").length); return Math.min(maxCW, Math.max(minCW, Math.round(Math.max(h.length * headCharW, bm * charW)) + 2 * pad)); });
  const headMaxChars = colW.map((w) => Math.max(4, Math.floor((w - 2 * pad) / headCharW)));
  const bodyMaxChars = colW.map((w) => Math.max(4, Math.floor((w - 2 * pad) / charW)));
  const headLines = cols.map((h, ci) => wrap(h, headMaxChars[ci]));
  const bodyLines = rows.map((r) => r.map((c, ci) => wrap(c, bodyMaxChars[ci])));
  const headH = Math.max(1, ...headLines.map((l) => l.length)) * lineH + 2 * pad;
  const rowH = bodyLines.map((r) => Math.max(1, ...r.map((l) => l.length)) * lineH + 2 * pad);
  const tableW = colW.reduce((a, b) => a + b, 0);
  const titleH = title ? 34 : 8;
  const W = tableW + 2, H = titleH + headH + rowH.reduce((a, b) => a + b, 0) + 2;
  let s = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Arial, Helvetica, sans-serif"><rect width="${W}" height="${H}" fill="#ffffff"/>`;
  if (title) s += `<text x="${(W / 2).toFixed(1)}" y="23" font-size="17" font-weight="bold" text-anchor="middle" fill="#15803d">${esc(title)}</text>`;
  const y0 = titleH;
  s += `<rect x="1" y="${y0}" width="${tableW}" height="${headH}" fill="#15803d"/>`;
  let x = 1;
  cols.forEach((h, ci) => { headLines[ci].forEach((ln, li) => { s += `<text x="${(x + pad).toFixed(1)}" y="${(y0 + pad + (li + 1) * lineH - 5).toFixed(1)}" font-size="${fs}" font-weight="bold" fill="#ffffff">${esc(ln)}</text>`; }); x += colW[ci]; });
  let y = y0 + headH;
  bodyLines.forEach((r, ri) => {
    const h = rowH[ri];
    if (ri % 2 === 1) s += `<rect x="1" y="${y}" width="${tableW}" height="${h}" fill="#f3f7f4"/>`;
    let cx = 1;
    r.forEach((cellLines, ci) => { cellLines.forEach((ln, li) => { s += `<text x="${(cx + pad).toFixed(1)}" y="${(y + pad + (li + 1) * lineH - 5).toFixed(1)}" font-size="${fs}" fill="#1f2937">${esc(ln)}</text>`; }); cx += colW[ci]; });
    y += h;
  });
  s += `<rect x="1" y="${y0}" width="${tableW}" height="${(H - y0 - 1).toFixed(1)}" fill="none" stroke="#cfd4dc"/>`;
  let gx = 1; for (let ci = 0; ci < colW.length - 1; ci++) { gx += colW[ci]; s += `<line x1="${gx}" y1="${y0}" x2="${gx}" y2="${H - 1}" stroke="#cfd4dc"/>`; }
  let ly = y0 + headH; s += `<line x1="1" y1="${ly}" x2="${tableW + 1}" y2="${ly}" stroke="#cfd4dc"/>`;
  for (const h of rowH) { ly += h; s += `<line x1="1" y1="${ly}" x2="${tableW + 1}" y2="${ly}" stroke="#eceff3"/>`; }
  return s + `</svg>`;
}

export function buildHealthChartSVG(slots, person = "") {
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const ns = Math.max(slots.length, 1);
  const mL = 58, mR = 120, mT = 100, panelH = 286, gap = 96;
  const plotW = Math.max(680, (ns - 1) * 62);       // mỗi slot ~62px, tối thiểu 680
  const W = mL + plotW + mR;
  const H = mT + panelH + gap + panelH + 58;
  const xAt = (i) => slots.length <= 1 ? mL + plotW / 2 : mL + (plotW * i / (slots.length - 1));

  function panel(yTop, title, series, yMin, yMax, thresholds) {
    const yAt = (v) => yTop + panelH - ((v - yMin) / (yMax - yMin)) * panelH;
    let s = `<text x="${mL}" y="${yTop - 22}" font-size="17" font-weight="bold" fill="#111827">${esc(title)}</text>`;
    let lx = mL + 230;
    for (const ser of series) { s += `<circle cx="${lx}" cy="${yTop - 26}" r="4.5" fill="${ser.color}"/><text x="${lx + 9}" y="${yTop - 22}" font-size="12" fill="#374151">${esc(ser.name)}</text>`; lx += 20 + ser.name.length * 7.5 + 16; }
    for (let k = 0; k <= 4; k++) { const v = yMin + (yMax - yMin) * k / 4; const y = yAt(v); s += `<line x1="${mL}" y1="${y.toFixed(1)}" x2="${W - mR}" y2="${y.toFixed(1)}" stroke="#eceff3"/><text x="${mL - 8}" y="${(y + 4).toFixed(1)}" font-size="11" text-anchor="end" fill="#6b7280">${Math.round(v)}</text>`; }
    for (const t of thresholds) { const y = yAt(t.v); s += `<line x1="${mL}" y1="${y.toFixed(1)}" x2="${W - mR}" y2="${y.toFixed(1)}" stroke="${t.color}" stroke-dasharray="6 4" stroke-width="1.2"/><text x="${W - mR + 6}" y="${(y + 4).toFixed(1)}" font-size="10" fill="${t.color}">${esc(t.label)}</text>`; }
    // trục X: buổi S/C dưới mỗi slot + NGÀY in đậm ở giữa 2 buổi
    for (let i = 0; i < slots.length; i++) s += `<text x="${xAt(i).toFixed(1)}" y="${yTop + panelH + 18}" font-size="11" text-anchor="middle" fill="#9ca3af">${slots[i].part === "C" ? "Chiều" : "Sáng"}</text>`;
    for (let i = 0; i < slots.length; i += 2) { const j = Math.min(i + 1, slots.length - 1); const cx = (xAt(i) + xAt(j)) / 2; s += `<line x1="${(xAt(i) - 2).toFixed(1)}" y1="${yTop + panelH + 26}" x2="${(xAt(j) + 2).toFixed(1)}" y2="${yTop + panelH + 26}" stroke="#d1d5db"/><text x="${cx.toFixed(1)}" y="${yTop + panelH + 40}" font-size="12" font-weight="bold" text-anchor="middle" fill="#374151">${esc(slots[i].dayLabel)}</text>`; }
    // Buổi CHƯA CÓ dữ liệu → dải mờ + nhãn "chưa đo" nằm ngang, dễ đọc
    for (let i = 0; i < slots.length; i++) { const sl = slots[i]; if (sl.sys == null && sl.dia == null && sl.pulse == null && sl.glucose == null) { const x = xAt(i), yc = yTop + panelH / 2, bw = 52, bh = 20; s += `<rect x="${(x - (ns > 1 ? plotW / (ns - 1) : 40) / 2).toFixed(1)}" y="${yTop}" width="${(ns > 1 ? plotW / (ns - 1) : 40).toFixed(1)}" height="${panelH}" fill="#f4f5f7" opacity="0.6"/><rect x="${(x - bw / 2).toFixed(1)}" y="${(yc - bh / 2).toFixed(1)}" width="${bw}" height="${bh}" rx="10" fill="#ffffff" stroke="#cfd4dc"/><text x="${x.toFixed(1)}" y="${(yc + 4).toFixed(1)}" font-size="12" font-weight="600" fill="#8a909c" text-anchor="middle">chưa đo</text>`; } }
    // đường + điểm theo series (buổi trống bắc cầu). Nhãn số VẼ SAU + chống chồng (xem ghi chú dưới).
    const labels = []; // {x, yp, v, color, i}
    for (const ser of series) {
      const pts = [];
      for (let i = 0; i < slots.length; i++) { const v = ser.data[i]; if (v == null) continue; pts.push([xAt(i), yAt(v), v, i]); }
      if (!pts.length) continue;
      if (pts.length > 1) s += `<path d="${pts.map((p, idx) => (idx ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ")}" fill="none" stroke="${ser.color}" stroke-width="2.5"/>`;
      for (const p of pts) { s += `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="3.8" fill="${ser.color}"/>`; labels.push({ x: p[0], yp: p[1], v: p[2], color: ser.color, i: p[3] }); }
    }
    // CHỐNG CHỒNG SỐ: gom nhãn theo slot, sắp từ trên xuống, nhãn nào sát nhau thì đẩy xuống đủ minGap.
    // Điểm ở mép trái/phải canh lề vào trong để số không đè lên số trục tung. (Lưu ý giữ cho mọi lần vẽ sau.)
    const minGap = 13, byIdx = new Map();
    for (const L of labels) { (byIdx.get(L.i) || byIdx.set(L.i, []).get(L.i)).push(L); }
    for (const grp of byIdx.values()) {
      grp.sort((a, b) => a.yp - b.yp);
      let lastY = -Infinity;
      for (const L of grp) { let ly = L.yp - 9; if (ly - lastY < minGap) ly = lastY + minGap; lastY = ly; L._ly = ly; }
    }
    for (const L of labels) {
      const edge = L.i === 0 ? "start" : (L.i === slots.length - 1 ? "end" : "middle");
      const tx = L.i === 0 ? L.x + 2 : (L.i === slots.length - 1 ? L.x - 2 : L.x);
      // viền trắng (halo) để số luôn đọc được dù nằm trên đường kẻ/đường biểu đồ
      s += `<text x="${tx.toFixed(1)}" y="${L._ly.toFixed(1)}" font-size="10" font-weight="bold" text-anchor="${edge}" fill="${L.color}" stroke="#ffffff" stroke-width="3" paint-order="stroke" stroke-linejoin="round">${L.v}</text>`;
    }
    return s;
  }

  const sys = slots.map((r) => (r.sys != null ? r.sys : null));
  const dia = slots.map((r) => (r.dia != null ? r.dia : null));
  const pulse = slots.map((r) => (r.pulse != null ? r.pulse : null));
  const bpVals = [...sys, ...dia, ...pulse].filter((v) => v != null);
  const bpMin = Math.min(50, ...bpVals) - 5, bpMax = Math.max(190, ...bpVals) + 8;
  const glu = slots.map((r) => (r.glucose != null ? r.glucose : null));
  const gVals = glu.filter((v) => v != null);
  const gMax = Math.max(350, ...gVals) + 15, gMin = 0;

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Arial, Helvetica, sans-serif"><rect width="${W}" height="${H}" fill="#ffffff"/>`;
  svg += `<text x="${W / 2}" y="32" font-size="20" font-weight="bold" text-anchor="middle" fill="#15803d">BIỂU ĐỒ SỨC KHOẺ ${esc(person.toUpperCase())}</text>`;
  if (slots.length) { const d0 = slots[0].dayLabel, d1 = slots[slots.length - 1].dayLabel; const range = d0 === d1 ? `Ngày ${d0}` : `Từ ${d0} đến ${d1}`; svg += `<text x="${W / 2}" y="52" font-size="13" text-anchor="middle" fill="#6b7280">${esc(range)}</text>`; }
  svg += panel(mT, "Huyết áp (mmHg)", [{ data: sys, color: "#dc2626", name: "Tâm thu" }, { data: dia, color: "#2563eb", name: "Tâm trương" }, { data: pulse, color: "#16a34a", name: "Nhịp" }], bpMin, bpMax, [{ v: 160, color: "#f59e0b", label: "cao 160" }, { v: 180, color: "#dc2626", label: "nguy hiểm 180" }]);
  svg += panel(mT + panelH + gap, "Đường huyết (mg/dL)", [{ data: glu, color: "#ea580c", name: "Đường huyết" }], gMin, gMax, [{ v: 250, color: "#f59e0b", label: "cao 250" }, { v: 300, color: "#dc2626", label: "rất cao 300" }, { v: 70, color: "#2563eb", label: "thấp 70" }]);
  svg += `</svg>`;
  return svg;
}

// Bỏ ký hiệu Markdown để tin hiển thị SẠCH trên Zalo (Zalo không render ### / ** / *).
export function stripMarkdown(text) {
  return String(text || "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")                       // ### Tiêu đề → Tiêu đề
    .replace(/\*\*(.+?)\*\*/g, "$1")                           // **đậm** → đậm
    .replace(/__(.+?)__/g, "$1")
    .replace(/`{1,3}([^`]*)`{1,3}/g, "$1")                     // `code` → code
    .replace(/^\s*[\*\-]\s+/gm, "• ")                          // bullet * / - đầu dòng → •
    .replace(/(^|[\s(])\*(?!\s)([^*\n]+?)\*(?=[\s).,!?]|$)/g, "$1$2") // *nghiêng* → nghiêng
    .replace(/\*/g, "")                                        // dấu * còn sót
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Tạo "styles" cho sendMessage của Zalo: BÔI ĐẬM + TÔ MÀU các dòng TIÊU ĐỀ (dòng không phải "• ").
// start/len theo KÝ TỰ (code-unit) giống mention. st: "b"=đậm, "c_15a85f"=xanh lá.
export function styleHeaders(text, { color = "c_15a85f" } = {}) {
  const styles = [];
  let offset = 0;
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    const isBullet = /^[•\-*]/.test(trimmed);
    const len = line.replace(/\s+$/, "").length; // không tô phần khoảng trắng cuối dòng
    if (trimmed && !isBullet && len > 0) {
      styles.push({ start: offset, len, st: "b" });
      if (color) styles.push({ start: offset, len, st: color });
    }
    offset += line.length + 1; // +1 cho ký tự "\n"
  }
  return styles;
}

// Khớp nhóm cần tóm tắt theo TÊN dựa trên TOKEN trùng (chịu được câu có thêm chữ mô tả).
// groups: [{threadId, name}]. Trả {threadId,name} | "MULTI" | null.
export function pickGroupByName(query, groups = []) {
  if (!groups.length) return null;
  const STOP = new Set(["tom","tat","tong","hop","luoc","nhom","group","qua","hom","nay","hnay","giup","xem","dum","lai","cuoc","hoi","thoai","thao","luan","ca","ngay","gio","tieng"]);
  const toks = (s) => normalizeText(s).split(/[^a-z0-9]+/).filter(Boolean);
  const q = new Set(toks(query).filter((w) => w.length >= 2 && !STOP.has(w)));
  if (!q.size) return groups.length === 1 ? groups[0] : "MULTI";
  let best = [], bestScore = 0;
  for (const g of groups) {
    const nameToks = toks(g.name).filter((w) => w.length >= 2);
    let score = 0;
    for (const t of nameToks) if (q.has(t)) score += (t.length >= 4 ? 2 : 1); // token dài (sapa, 2026) tính mạnh hơn
    if (score > bestScore) { bestScore = score; best = [g]; }
    else if (score === bestScore && score > 0) best.push(g);
  }
  if (bestScore === 0) return null;
  return best.length === 1 ? best[0] : "MULTI";
}

// Màng lọc chống bịa: ghi chú chỉ được nhận nếu bám vào chữ người dùng thực sự nói.
// Giữ note khi >= `minRatio` số từ nội dung (>=4 ký tự) của note xuất hiện trong nguồn.
export function isGrounded(note, sourceText, minRatio = 0.4) {
  const src = normalizeText(sourceText);
  const words = [...new Set(normalizeText(note).split(/[^a-z0-9]+/).filter((w) => w.length >= 4))];
  if (!words.length) return false; // không có từ nội dung đủ dài → không đủ cơ sở → loại
  const hit = words.filter((w) => src.includes(w)).length;
  return hit / words.length >= minRatio;
}
