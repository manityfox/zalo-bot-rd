// Tính EMBEDDING cho các chunk (semantic search) bằng gemini-embedding-001.
// Dùng:  node scripts/embed_chunks.mjs <chunks.jsonl> <out.emb.json> [--dim 768] [--conc 6]
// Lưu vector ĐÃ CHUẨN HOÁ (unit length) để truy vấn chỉ cần tích vô hướng. taskType=RETRIEVAL_DOCUMENT.
import fs from "node:fs";
const args = process.argv.slice(2);
const pos = args.filter((a) => !a.startsWith("--"));
const getOpt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const IN = pos[0], OUT = pos[1];
const DIM = Number(getOpt("--dim", 768));
const CONC = Number(getOpt("--conc", 6));
if (!IN || !OUT) { console.error("Dùng: node scripts/embed_chunks.mjs <in.jsonl> <out.emb.json>"); process.exit(1); }
const env = fs.readFileSync(".env", "utf-8");
const KEY = (env.match(/HERMES_API_SERVER_KEY=([^\r\n]+)/) || [])[1]?.replace(/["']/g, "").trim();
const MODEL = "gemini-embedding-001";

function normalize(v) { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; return v.map((x) => x / s); }
async function embed(text, taskType) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:embedContent`, {
    method: "POST", signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", "x-goog-api-key": KEY },
    body: JSON.stringify({ model: `models/${MODEL}`, content: { parts: [{ text: text.slice(0, 8000) }] }, taskType, outputDimensionality: DIM })
  });
  const d = await res.json();
  if (d.error) throw new Error(d.error.message?.slice(0, 120));
  const v = d.embedding?.values;
  return Array.isArray(v) ? normalize(v) : null;
}

const rows = fs.readFileSync(IN, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const vecs = new Array(rows.length); let done = 0, failed = 0;
async function worker(start) {
  for (let i = start; i < rows.length; i += CONC) {
    try { vecs[i] = await embed(rows[i].text, "RETRIEVAL_DOCUMENT"); if (!vecs[i]) failed++; }
    catch (e) { vecs[i] = null; failed++; if (failed <= 3) console.error(`  lỗi ${rows[i].id}: ${e.message}`); }
    if (++done % 40 === 0) console.error(`...${done}/${rows.length}`);
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, rows.length) }, (_, k) => worker(k)));

const ids = [], out = [];
for (let i = 0; i < rows.length; i++) { if (vecs[i]) { ids.push(rows[i].id); out.push(vecs[i].map((x) => Math.round(x * 1e6) / 1e6)); } }
fs.writeFileSync(OUT, JSON.stringify({ model: MODEL, dim: DIM, normalized: true, ids, vecs: out }));
console.log(`✅ Ghi ${ids.length}/${rows.length} vector (dim ${DIM}) -> ${OUT}. Lỗi: ${failed}.`);
