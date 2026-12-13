// Test cho các hàm thuần của bot (bot-lib.mjs). Chạy: node --test bot.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  splitMessage,
  extractContent,
  extractQuoteText,
  extractQuoteImageUrl,
  stripMentions,
  isAllowed,
  makeRateLimiter,
  parseRememberCommand,
  normalizeText,
  isGrounded,
  parseExamples,
  retrieveExamples,
  chunkForChat,
  typingDelayMs,
  detectDistress,
  pickReactionKey,
  pickReactionName,
  REACTION_POOLS,
  isCalledByName,
  looksLikeNonCoaching,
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
  needsWeb
} from "./bot-lib.mjs";

test("isCalledByName: chủ nhân gọi tên không cần tag; người khác phải tag", () => {
  const names = ["Sơn", "Sơn AI"];
  // Chủ nhân gọi thân mật → true
  assert.equal(isCalledByName("Sơn ơi cho hỏi", names, true), true);
  assert.equal(isCalledByName("chào Sơn", names, true), true);
  assert.equal(isCalledByName("nhờ Sơn xem giúp", names, true), true);
  assert.equal(isCalledByName("Sơn đâu rồi", names, true), true);
  assert.equal(isCalledByName("Sơn?", names, true), true);
  assert.equal(isCalledByName("Sơn tạo nhắc lịch họp cả nhóm 15:00", names, true), true); // "Sơn + lệnh"
  assert.equal(isCalledByName("Sơn tóm tắt nhóm vmm sapa", names, true), true);
  // Không nhầm từ thường "sơn nhà"
  assert.equal(isCalledByName("sơn nhà màu gì đẹp", names, true), false);
  // Người khác (không phải chủ nhân) gọi tên trơ → false; nhưng "@tên" gõ tay → true
  assert.equal(isCalledByName("Sơn ơi", names, false), false);
  assert.equal(isCalledByName("@Sơn AI giúp em", names, false), true);
  // Không cấu hình tên → false
  assert.equal(isCalledByName("Sơn ơi", [], true), false);
});

test("looksLikeNonCoaching: chỉ loại spam/bot-intro RÕ; KHÔNG chặn coaching về sales", () => {
  // Spam/chào hàng/bot-intro rõ ràng → loại
  assert.equal(looksLikeNonCoaching("Đơn vị tiên phong cung cấp dịch vụ điện toán đám mây"), true);
  assert.equal(looksLikeNonCoaching("em là bot hỗ trợ tra cứu thông tin"), true);
  // Coaching THẬT dù có nói giá/khuyến mãi/dịch vụ → KHÔNG bị chặn (để AI chấm phân biệt)
  assert.equal(looksLikeNonCoaching("em định làm chương trình khuyến mãi tri ân khách hàng mà team không đồng thuận"), false);
  assert.equal(looksLikeNonCoaching("báo giá cho khách thế nào để không bị ép giá anh nhỉ"), false);
  assert.equal(looksLikeNonCoaching("công ty em cung cấp dịch vụ spa, dạo này vắng khách quá"), false);
  assert.equal(looksLikeNonCoaching("mình mệt quá, áp lực công việc nhiều"), false);
});

test("looksLikeShareCard: nhận diện thẻ chia sẻ/link không đọc được, KHÔNG chặn tin thường", () => {
  assert.equal(looksLikeShareCard("Click to view community information."), true);
  assert.equal(looksLikeShareCard("Xem thông tin cộng đồng"), true);
  assert.equal(looksLikeShareCard("https://zalo.me/g/abc123"), true);
  // Tin thường (kể cả có kèm link trong câu) → KHÔNG coi là thẻ
  assert.equal(looksLikeShareCard("anh xem giúp em cái này với https://x.com nhé"), false);
  assert.equal(looksLikeShareCard("chào bạn, hôm nay thế nào"), false);
  assert.equal(looksLikeShareCard(""), false);
});

test("parsePoll: tách câu hỏi + lựa chọn, báo help khi thiếu, bỏ qua tin thường", () => {
  const p = parsePoll("tạo poll: Ăn gì trưa nay | Phở | Bún | Cơm");
  assert.deepEqual(p, { question: "Ăn gì trưa nay", options: ["Phở", "Bún", "Cơm"] });
  assert.deepEqual(parsePoll("bình chọn: Đi đâu cuối tuần | Đà Lạt | Vũng Tàu").options, ["Đà Lạt", "Vũng Tàu"]);
  // Thiếu lựa chọn → help
  assert.equal(parsePoll("tạo poll: chỉ có câu hỏi").help, true);
  assert.equal(parsePoll("tạo bình chọn").help, true);
  // Không phải lệnh poll → null
  assert.equal(parsePoll("hôm nay mình mệt quá"), null);
  assert.equal(parsePoll("cho mình hỏi về vote ở đâu"), null);
});

test("stripMarkdown: gỡ ###, **, *, bullet cho sạch trên Zalo", () => {
  assert.equal(stripMarkdown("### **1. Thời tiết**"), "1. Thời tiết");
  assert.equal(stripMarkdown("* **Thresh:** cần 2 bib"), "• Thresh: cần 2 bib");
  assert.equal(stripMarkdown("bình thường không sao"), "bình thường không sao");
  assert.ok(!stripMarkdown("## Mua bán\n* Ai: pass bib").includes("#"));
  assert.ok(!stripMarkdown("**đậm** và *nghiêng*").includes("*"));
});

test("pickGroupByName: khớp theo token, chịu được câu thừa chữ", () => {
  const gs = [
    { threadId: "1", name: "VMM Sapa 2026" },
    { threadId: "2", name: "CLB BOT ZALO - GIAO LƯU VÀ HỌC HỎI" },
    { threadId: "3", name: "AI Cánh Diều Vàng" },
  ];
  assert.equal(pickGroupByName("tóm tắt nhóm vmm sapa những chỗ ăn ngon cafe đẹp", gs).threadId, "1");
  assert.equal(pickGroupByName("Vmm sapa 2026", gs).threadId, "1");
  assert.equal(pickGroupByName("tóm tắt nhóm cánh diều", gs).threadId, "3");
  assert.equal(pickGroupByName("tóm tắt nhóm không tồn tại xyz", gs), null);
});

test("styleHeaders: tô đậm+màu dòng tiêu đề, bỏ qua dòng bullet", () => {
  const txt = "TIÊU ĐỀ\n• một ý\n• ý hai";
  const st = styleHeaders(txt);
  // Dòng đầu (tiêu đề) → 2 style (đậm + màu) bắt đầu ở 0, dài 7 ("TIÊU ĐỀ")
  assert.equal(st.filter((s) => s.start === 0).length, 2);
  assert.equal(st[0].st, "b");
  assert.equal(st[0].len, "TIÊU ĐỀ".length);
  // Không có style nào trỏ vào dòng "• ..." (bullet)
  assert.ok(st.every((s) => s.start === 0));
  // Không tiêu đề → không style
  assert.deepEqual(styleHeaders("• chỉ toàn bullet\n• nữa"), []);
});

test("needsWeb: câu cần web → true, câu coaching → false", () => {
  assert.equal(needsWeb("thời tiết Sài Gòn 3 ngày tới"), true);
  assert.equal(needsWeb("chiến lược chạy ads tiktok mới nhất"), true);
  assert.equal(needsWeb("giá vàng hôm nay bao nhiêu"), true);
  assert.equal(needsWeb("nhân viên không chủ động mình nên làm gì"), false);
  assert.equal(needsWeb("mình mệt quá"), false);
});

test("needsWeb: giá hàng hoá, thể thao, và yêu cầu search trực tiếp", () => {
  assert.equal(needsWeb("giá thịt bò hôm nay bao nhiêu 1 kg"), true);
  assert.equal(needsWeb("trận bóng tối nay mấy giờ đá vậy anh"), true);
  assert.equal(needsWeb("sao không search internet"), true);
  assert.equal(needsWeb("tra giúp mình xem trận đấu tối nay"), true);
  assert.equal(needsWeb("mình nên delegate task này thế nào"), false);
});

test("detectDistress: bắt tín hiệu căng thẳng", () => {
  assert.equal(detectDistress("mình mệt quá, áp lực công việc nhiều"), true);
  assert.equal(detectDistress("cho tôi 6 ý tưởng social media"), false);
  assert.equal(detectDistress("tôi sợ hãi khi phải nói trước đám đông"), true);
});

test("detectDistress: KHÔNG bắt nhầm số/so sánh/thời gian (false positive cũ)", () => {
  assert.equal(detectDistress("đấy là số cấp trên giao, làm thì làm không làm thì nghỉ"), false);
  assert.equal(detectDistress("so sánh 2 phương án giúp tôi"), false);
  assert.equal(detectDistress("cho tôi số liệu quý này"), false);
  assert.equal(detectDistress("mình cần thêm thời gian"), false);
});

test("pickReactionKey: chọn danh mục reaction theo ngữ cảnh", () => {
  assert.equal(pickReactionKey("cảm ơn bạn nhiều"), "THANKS");
  assert.equal(pickReactionKey("haha vui quá"), "HAHA");
  assert.equal(pickReactionKey("mình mệt quá"), "HEART");
  assert.equal(pickReactionKey("phân tích giúp tôi"), "LIKE");
  assert.equal(pickReactionKey("đỉnh quá anh ơi"), "COOL");
  assert.equal(pickReactionKey("chào bác"), "HELLO");
  assert.equal(pickReactionKey("tại sao lại thế nhỉ"), "THINK");
});

test("pickReactionName: trả về icon nằm trong nhóm của danh mục", () => {
  for (const cat of Object.keys(REACTION_POOLS)) {
    assert.ok(REACTION_POOLS[cat].includes(pickReactionName(cat)), `${cat} phải trả về icon trong nhóm`);
  }
  assert.ok(REACTION_POOLS.LIKE.includes(pickReactionName("KHONG_TON_TAI"))); // danh mục lạ → LIKE
});

test("chunkForChat: 1 đoạn → 1 tin", () => {
  assert.deepEqual(chunkForChat("xin chào bạn", 2000, 3), ["xin chào bạn"]);
});

test("chunkForChat: 2 đoạn → 2 tin", () => {
  const r = chunkForChat("Phản chiếu một câu.\n\nRồi hỏi một câu?", 2000, 3);
  assert.equal(r.length, 2);
});

test("chunkForChat: nhiều đoạn gộp còn tối đa maxMsgs", () => {
  const md = ["a", "b", "c", "d", "e"].map((x) => `Đoạn ${x}`).join("\n\n");
  assert.ok(chunkForChat(md, 2000, 3).length <= 3);
});

test("typingDelayMs: nằm trong [min,max] và tăng theo độ dài", () => {
  assert.ok(typingDelayMs("hi") >= 450);
  assert.ok(typingDelayMs("x".repeat(10000)) <= 2600);
  assert.ok(typingDelayMs("x".repeat(80)) > typingDelayMs("hi"));
});

const SAMPLE_EX = `# EXAMPLES
## Example 01 — Leader đang gánh hết việc
**User input**
> Việc gì cuối cùng cũng quay về tôi, giao team thì sợ chất lượng.
**Mode chính**
COACH
**Phản hồi chuẩn**
Có một vòng lặp...

## Example 02 — Shopee hay TikTok trước
**User input**
> Mình nên bán trên Shopee hay TikTok trước?
**Mode chính**
CONSULTANT
**Phản hồi chuẩn**
Nếu phải chọn...`;

test("parseExamples: tách đúng số block + mode", () => {
  const b = parseExamples(SAMPLE_EX);
  assert.equal(b.length, 2);
  assert.equal(b[0].mode, "COACH");
  assert.equal(b[1].mode, "CONSULTANT");
  assert.match(b[0].query, /gánh hết việc/);
});

test("retrieveExamples: chọn đúng ví dụ liên quan", () => {
  const b = parseExamples(SAMPLE_EX);
  const r = retrieveExamples(b, "mình nên bán shopee hay tiktok", 1);
  assert.equal(r.length, 1);
  assert.match(r[0].title, /Shopee/);
});

test("retrieveExamples: không liên quan → rỗng", () => {
  const b = parseExamples(SAMPLE_EX);
  assert.equal(retrieveExamples(b, "thời tiết hôm nay thế nào nhỉ", 2).length, 0);
});

test("splitMessage: tin ngắn giữ nguyên 1 phần", () => {
  assert.deepEqual(splitMessage("xin chào", 2000), ["xin chào"]);
});

test("splitMessage: chuỗi rỗng → mảng rỗng", () => {
  assert.deepEqual(splitMessage("", 2000), []);
  assert.deepEqual(splitMessage("   ", 2000), []);
});

test("splitMessage: mỗi phần không vượt limit và ghép lại đủ chữ", () => {
  const text = Array.from({ length: 50 }, (_, i) => `Đoạn số ${i} với một ít nội dung.`).join("\n\n");
  const parts = splitMessage(text, 200);
  assert.ok(parts.length > 1, "phải bị cắt thành nhiều phần");
  for (const p of parts) assert.ok(p.length <= 200, `phần dài ${p.length} vượt 200`);
  // không mất chữ (so khớp các token số)
  for (let i = 0; i < 50; i++) assert.ok(parts.join(" ").includes(`Đoạn số ${i} `));
});

test("splitMessage: một từ dài hơn limit vẫn bị cắt cứng", () => {
  const parts = splitMessage("a".repeat(500), 200);
  assert.ok(parts.every((p) => p.length <= 200));
});

test("splitMessage: tôn trọng NGÂN SÁCH BYTE (tiếng Việt/emoji nặng byte)", () => {
  // 1500 ký tự tiếng Việt (mỗi ký tự ~3 byte) → dưới 2000 ký tự nhưng vượt ngân sách byte
  const heavy = "ữ".repeat(1500);
  const parts = splitMessage(heavy, 2000, 3000);
  assert.ok(parts.length > 1, "phải bị cắt vì vượt byte dù dưới giới hạn ký tự");
  for (const p of parts) assert.ok(Buffer.byteLength(p, "utf8") <= 3000, `phần ${Buffer.byteLength(p, "utf8")} byte vượt 3000`);
  assert.equal(parts.join(""), heavy); // không mất chữ
});

test("chunkForChat: mỗi tin lọt ngân sách byte", () => {
  const heavy = Array.from({ length: 6 }, () => "ữ".repeat(400)).join("\n\n");
  const parts = chunkForChat(heavy, 2000, 3, 3000);
  for (const p of parts) assert.ok(Buffer.byteLength(p, "utf8") <= 3000);
});

test("extractContent: content chuỗi → text, không ảnh", () => {
  const r = extractContent({ content: "hello" });
  assert.equal(r.text, "hello");
  assert.equal(r.imageUrl, null);
});

test("extractContent: ảnh chat.photo lấy href", () => {
  const r = extractContent({ content: { title: "", description: "cap", href: "https://x/y.jpg", thumb: "https://t" } });
  assert.equal(r.imageUrl, "https://x/y.jpg");
  assert.equal(r.text, "cap");
});

test("extractContent: fallback thumb khi thiếu href", () => {
  const r = extractContent({ content: { thumb: "https://only-thumb" } });
  assert.equal(r.imageUrl, "https://only-thumb");
});

test("extractContent: URL nằm trong params (JSON)", () => {
  const r = extractContent({ content: { params: JSON.stringify({ oriUrl: "https://ori" }) } });
  assert.equal(r.imageUrl, "https://ori");
});

test("extractContent: không có gì → rỗng", () => {
  const r = extractContent({});
  assert.equal(r.text, "");
  assert.equal(r.imageUrl, null);
});

test("extractQuoteText: lấy text tin được reply từ các trường khác nhau", () => {
  assert.equal(extractQuoteText({ msg: "2. Cấu hình khuyến nghị chạy TTS" }), "2. Cấu hình khuyến nghị chạy TTS");
  assert.equal(extractQuoteText({ content: "nội dung quote" }), "nội dung quote");
  assert.equal(extractQuoteText({ content: { title: "tiêu đề", description: "mô tả" } }), "tiêu đề");
  assert.equal(extractQuoteText({ attach: JSON.stringify({ description: "ảnh lookbook" }) }), "ảnh lookbook");
  assert.equal(extractQuoteText(null), "");
  assert.equal(extractQuoteText({}), "");
});

test("extractQuoteImageUrl: lấy URL ảnh của tin được reply (quote)", () => {
  assert.equal(extractQuoteImageUrl({ attach: JSON.stringify({ hdUrl: "https://z/img-hd.jpg", thumb: "https://z/t.jpg" }) }), "https://z/img-hd.jpg");
  assert.equal(extractQuoteImageUrl({ attach: JSON.stringify({ oriUrl: "https://z/ori.jpg" }) }), "https://z/ori.jpg");
  assert.equal(extractQuoteImageUrl({ attach: { href: "https://z/h.jpg" } }), "https://z/h.jpg");
  assert.equal(extractQuoteImageUrl({ attach: JSON.stringify({ description: "chỉ có chữ" }) }), null);
  assert.equal(extractQuoteImageUrl(null), null);
  assert.equal(extractQuoteImageUrl({}), null);
});

test("stripMentions: xoá HẲN tag bot (selfUid) bằng pos/len", () => {
  const content = "@Bot Digital Assistant tóm lược giúp tôi";
  const mentions = [{ uid: "1", pos: 0, len: 22 }];
  assert.equal(stripMentions(content, content, mentions, "1"), "tóm lược giúp tôi");
});

test("stripMentions: GIỮ tên người khác (chỉ bỏ tag bot) — không làm mất nghĩa câu", () => {
  // "@Bot nhà @Duy Nam và @Trinh Nam" — bot uid=1, hai người uid 2,3
  const content = "@Bot nhà @Duy Nam và @Trinh Nam";
  const mentions = [
    { uid: "1", pos: 0, len: 4 },   // @Bot
    { uid: "2", pos: 9, len: 8 },   // @Duy Nam
    { uid: "3", pos: 21, len: 10 }  // @Trinh Nam
  ];
  assert.equal(stripMentions(content, content, mentions, "1"), "nhà Duy Nam và Trinh Nam");
});

test("stripMentions: fallback gỡ tag bot dạng chữ, giữ tên thường", () => {
  assert.equal(stripMentions("@bot chào Nam", "@bot chào Nam", null, "1"), "chào Nam");
});

test("isAllowed: trống = cho phép tất cả", () => {
  assert.equal(isAllowed(false, "u1", "t1", [], []), true);
  assert.equal(isAllowed(true, "u1", "t1", [], []), true);
});

test("isAllowed: lọc theo user", () => {
  assert.equal(isAllowed(false, "u1", "t1", ["u1"], []), true);
  assert.equal(isAllowed(false, "u2", "t1", ["u1"], []), false);
});

test("isAllowed: lọc theo nhóm chỉ áp cho group", () => {
  assert.equal(isAllowed(true, "u1", "tX", [], ["tA"]), false);
  assert.equal(isAllowed(true, "u1", "tA", [], ["tA"]), true);
  assert.equal(isAllowed(false, "u1", "tX", [], ["tA"]), true); // 1-1 không bị lọc nhóm
});

test("makeRateLimiter: cooldown chặn tin quá gần", () => {
  const pass = makeRateLimiter({ cooldown: 1000, max: 10, window: 60000 });
  assert.equal(pass("u", 0), true);
  assert.equal(pass("u", 500), false); // trong cooldown
  assert.equal(pass("u", 1200), true); // qua cooldown
});

test("makeRateLimiter: trần trong cửa sổ", () => {
  const pass = makeRateLimiter({ cooldown: 0, max: 3, window: 1000 });
  assert.equal(pass("u", 0), true);
  assert.equal(pass("u", 1), true);
  assert.equal(pass("u", 2), true);
  assert.equal(pass("u", 3), false); // đã đạt trần 3
  assert.equal(pass("u", 1001), true); // cửa sổ trượt qua, tin đầu hết hạn
});

test("makeRateLimiter: mỗi người tính riêng", () => {
  const pass = makeRateLimiter({ cooldown: 1000, max: 1, window: 60000 });
  assert.equal(pass("a", 0), true);
  assert.equal(pass("b", 0), true);
  assert.equal(pass("a", 10), false);
});

test("parseRememberCommand: nhận đúng lệnh nhớ", () => {
  assert.equal(parseRememberCommand("nhớ: tôi thích trả lời ngắn"), "tôi thích trả lời ngắn");
  assert.equal(parseRememberCommand("ghi nhớ - ăn chay"), "ăn chay");
  assert.equal(parseRememberCommand("remember: I like short answers"), "I like short answers");
});

test("parseRememberCommand: không phải lệnh → null", () => {
  assert.equal(parseRememberCommand("nhớ giúp tôi tóm tắt"), null); // thiếu dấu :/-
  assert.equal(parseRememberCommand("xin chào"), null);
  assert.equal(parseRememberCommand(""), null);
});

test("normalizeText: bỏ dấu + đ→d + thường hoá", () => {
  assert.equal(normalizeText("Tôi thích Đọc sách"), "toi thich doc sach");
});

test("isGrounded: fact bám nguồn → giữ", () => {
  assert.equal(isGrounded("người dùng thích đọc sách", "Tôi rất thích đọc sách mỗi tối"), true);
});

test("isGrounded: fact bịa không có trong nguồn → loại", () => {
  assert.equal(isGrounded("người dùng là bác sĩ ở Hà Nội", "cho tôi 6 ý tưởng social media"), false);
});

test("isGrounded: khớp kể cả khác dấu", () => {
  assert.equal(isGrounded("thich uong ca phe", "Tôi thích uống cà phê buổi sáng"), true);
});

test("isGrounded: note không có từ nội dung đủ dài → loại", () => {
  assert.equal(isGrounded("a b c", "nội dung bất kỳ"), false);
});

test("isRedrawChartHint: 'vẽ lại' + ngữ cảnh số đo sức khoẻ → true", () => {
  assert.equal(isRedrawChartHint("Cái ngày 27/10 sao không vẽ lại", "gửi chị biểu đồ thống kê số đo từ trước tới nay\nđường huyết sáng 27/10"), true);
});

test("isRedrawChartHint: 'vẽ' trơ nhưng ngữ cảnh KHÔNG về sức khoẻ → false", () => {
  assert.equal(isRedrawChartHint("vẽ lại đi", "bàn về kiến trúc hệ thống và sơ đồ triển khai"), false);
});

test("isRedrawChartHint: không có động từ vẽ → false dù ngữ cảnh sức khoẻ", () => {
  assert.equal(isRedrawChartHint("sai đường huyết rồi", "biểu đồ đường huyết số đo"), false);
});

test("parseChartRange: 'vẽ tháng 10' (đang 11/2026) → đúng khoảng tháng 10/2026", () => {
  const now = new Date(2026, 10, 4); // tháng 11/2026
  const r = parseChartRange("vẽ tháng 10", now);
  assert.equal(r.label, "tháng 10/2026");
  assert.equal(r.fromTs, new Date(2026, 9, 1, 0, 0, 0, 0).getTime());
  assert.equal(r.toTs, new Date(2026, 10, 1, 0, 0, 0, 0).getTime() - 1);
});

test("parseChartRange: có ghi năm 'tháng 10/2025' → đúng năm 2025", () => {
  const r = parseChartRange("biểu đồ tháng 10/2025", new Date(2026, 10, 4));
  assert.equal(r.label, "tháng 10/2025");
});

test("parseChartRange: 'tháng trước' (đang 11/2026) → tháng 10/2026", () => {
  assert.equal(parseChartRange("vẽ tháng trước", new Date(2026, 10, 4)).label, "tháng 10/2026");
});

test("parseChartRange: tháng tương lai không ghi năm → hiểu là năm ngoái", () => {
  assert.equal(parseChartRange("tháng 12", new Date(2026, 10, 4)).label, "tháng 12/2025");
});

test("parseChartRange: không nêu tháng → null (vẽ mặc định)", () => {
  assert.equal(parseChartRange("vẽ biểu đồ sức khoẻ đi", new Date(2026, 10, 4)), null);
});

test("sheetSaveStatus: 'ok' → khẳng định đã lên Sheet", () => {
  assert.match(sheetSaveStatus("ok"), /& Google Sheet/);
});

test("sheetSaveStatus: 'queued' → nói đang đồng bộ, KHÔNG khẳng định đã ghi Sheet", () => {
  const s = sheetSaveStatus("queued");
  assert.match(s, /đang đồng bộ/);
  assert.doesNotMatch(s, /& Google Sheet/);
});

test("sheetSaveStatus: 'off' → báo chưa nối Sheet", () => {
  assert.match(sheetSaveStatus("off"), /chưa nối/);
});

test("measureSummary: gộp huyết áp + nhịp + đường huyết", () => {
  assert.equal(measureSummary({ sys: 144, dia: 83, pulse: 69, glucose: 116, unit: "mg/dL" }), "huyết áp 144/83, nhịp 69, đường huyết 116 mg/dL");
});

test("isDuplicateMeasurement: ảnh gửi lại (cùng mốc đo + người + chỉ số) → true", () => {
  const rows = [{ person: "Ba vợ", measured_at: "27-10-2026 06:46", sys: 144, dia: 83, pulse: 69, glucose: 116 }];
  const m = { measured_at: "27-10-2026 06:46", sys: 144, dia: 83, pulse: 69, glucose: 116 };
  assert.equal(isDuplicateMeasurement(rows, m, "Ba vợ"), true);
});

test("isDuplicateMeasurement: cùng mốc nhưng khác chỉ số → false (không chặn)", () => {
  const rows = [{ person: "Ba vợ", measured_at: "27-10-2026 06:46", sys: 144, dia: 83, glucose: 116 }];
  const m = { measured_at: "27-10-2026 06:46", sys: 144, dia: 83, glucose: 180 };
  assert.equal(isDuplicateMeasurement(rows, m, "Ba vợ"), false);
});

test("isDuplicateMeasurement: không có mốc đo đóng dấu → false (tránh chặn nhầm)", () => {
  const rows = [{ person: "Ba vợ", measured_at: "", glucose: 116 }];
  assert.equal(isDuplicateMeasurement(rows, { measured_at: "", glucose: 116 }, "Ba vợ"), false);
});

test("isDuplicateMeasurement: khác người → false", () => {
  const rows = [{ person: "Ba vợ", measured_at: "27-10-2026 06:46", glucose: 116 }];
  assert.equal(isDuplicateMeasurement(rows, { measured_at: "27-10-2026 06:46", glucose: 116 }, "Mẹ"), false);
});
