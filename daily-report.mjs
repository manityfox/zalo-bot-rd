// Daily report — gộp 3 bản soát (learning / greeting / context) thành MỘT báo cáo sáng ngắn gọn.
// Ghi ra daily-report.md (+ daily-report.txt bản gửi Zalo). bot.mjs sẽ tự gửi bản .txt cho OWNER qua Zalo.
// Chạy sau 3 review (cron 6:15). Chạy tay: node daily-report.mjs
import fs from "node:fs";

const today = new Date().toLocaleDateString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", weekday: "long", day: "2-digit", month: "2-digit", year: "numeric" });

// Lấy KHỐI mới nhất (section bắt đầu bằng "# ── ") trong một file candidates
function latestBlock(file) {
  try {
    const txt = fs.readFileSync(file, "utf-8");
    const idx = txt.lastIndexOf("\n# ── ");
    return idx >= 0 ? txt.slice(idx).trim() : "";
  } catch { return ""; }
}

// Đếm nhanh vài chỉ số từ khối để tóm tắt 1 dòng
function summarize(block, re) {
  const m = block.match(re);
  return m ? m[1] : "?";
}

const learn = latestBlock("learning-candidates.md");
const greet = latestBlock("greeting-candidates.md");
const ctx = latestBlock("context-candidates.md");

// Số liệu tóm tắt
const learnGood = (learn.match(/^## \[\d+\/10\] ✅/gm) || []).length;
const greetFramed = (greet.match(/⚠️ ĐÓNG KHUNG/g) || []).length;
const ctxBad = summarize(ctx, /(\d+) đọc sai/);

// Trích các mục đáng chú ý nhất (đọc sai ngữ cảnh) — tối đa 4, cho gọn tin Zalo
function pickContextItems(block, max = 4) {
  const parts = block.split(/\n(?=## \[)/).filter((p) => p.startsWith("## ["));
  const out = [];
  for (const p of parts.slice(0, max)) {
    const head = (p.match(/^## (\[\d+\/10\][^\n]*)/) || [])[1] || "";
    const user = (p.match(/\*\*Người dùng:\*\*\s*([^\n]+)/) || [])[1] || "";
    const issue = (p.match(/\*\*Đọc sai chỗ nào:\*\*\s*([^\n]+)/) || [])[1] || "";
    const better = (p.match(/\*\*Nên đáp:\*\*\s*\n>\s*([^\n]+)/) || [])[1] || "";
    out.push({ head, user, issue, better });
  }
  return out;
}

const ctxItems = pickContextItems(ctx);

// Manifest máy đọc: để bot ánh xạ "ok 3" → mục số 3 khi bạn duyệt qua Zalo
const manifest = ctxItems.map((it, i) => ({
  n: i + 1,
  category: (it.head.match(/⚠️\s*([^\n]+)/) || [])[1]?.trim() || "",
  user: it.user,
  issue: it.issue,
  better: it.better,
  done: false
}));
try { fs.writeFileSync(".report-items.json", JSON.stringify(manifest)); } catch {}

// Bản Markdown đầy đủ (lưu file để xem chi tiết)
let md = `# BÁO CÁO SÁNG — ${today}\n\n`;
md += `**Tóm tắt:** ${learnGood} ứng viên học tốt · ${greetFramed} câu mở đóng khung · ${ctxBad} lượt đọc sai ngữ cảnh.\n\n`;
md += `## 1) Đọc sai ngữ cảnh (ưu tiên xem)\n\n${ctx || "(không có dữ liệu)"}\n\n`;
md += `## 2) Câu mở đầu\n\n${greet || "(không có dữ liệu)"}\n\n`;
md += `## 3) Ứng viên học (example/knowledge)\n\n${learn || "(không có dữ liệu)"}\n`;
fs.writeFileSync("daily-report.md", md);

// Bản NGẮN gửi Zalo (text thuần, không markdown nặng)
let t = `☀️ BÁO CÁO SÁNG — ${today}\n\n`;
t += `Tóm tắt: ${learnGood} ứng viên học tốt · ${greetFramed} câu mở đóng khung · ${ctxBad} lượt bot đọc sai không khí.\n`;
if (ctxItems.length) {
  t += `\n🔎 Đáng xem (bot đọc sai):\n`;
  ctxItems.forEach((it, i) => {
    t += `\n${i + 1}. ${it.head}\n`;
    if (it.user) t += `   User: ${it.user.slice(0, 90)}\n`;
    if (it.issue) t += `   Lỗi: ${it.issue.slice(0, 110)}\n`;
    if (it.better) t += `   Nên đáp: ${it.better.slice(0, 120)}\n`;
  });
} else {
  t += `\n👍 Không phát hiện lượt đọc sai ngữ cảnh nào.\n`;
}
t += `\n───────────\nDUYỆT NHANH (nhắn 1-1 cho mình):\n• "ok" = duyệt tất cả · "ok 1 3" = duyệt mục 1 và 3\n• "bỏ" = bỏ qua hết · "sửa 2 <câu của bạn>" = thay gợi ý mục 2\nMục duyệt sẽ vào danh sách chờ để bạn soát lần cuối.`;
fs.writeFileSync("daily-report.txt", t);

console.log(`✓ Đã tạo daily-report.md + daily-report.txt (${ctxItems.length} mục đọc sai nổi bật).`);
