// db.mjs — kho lưu bền bằng SQLite built-in của Node (node:sqlite, Node ≥22.5). KHÔNG cần cài native.
// Lưu MỌI tin (nhóm + 1:1) + hồ sơ style/facts từng người. Truy vấn nhanh, sống sót restart.
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("bot.db");
db.exec(`
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id   TEXT,
    is_group    INTEGER,
    sender_id   TEXT,
    sender_name TEXT,
    text        TEXT,
    is_bot      INTEGER,
    ts          INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_msg_thread ON messages(thread_id, id);
  CREATE INDEX IF NOT EXISTS idx_msg_sender ON messages(sender_id, id);
  CREATE TABLE IF NOT EXISTS profiles (
    uid        TEXT PRIMARY KEY,
    name       TEXT,
    style      TEXT,   -- mô tả cách nói chuyện của người này (bot mirror cho hợp)
    facts      TEXT,   -- điều đã biết chắc về người này
    updated_at INTEGER
  );
`);

const _ins = db.prepare(
  `INSERT INTO messages (thread_id,is_group,sender_id,sender_name,text,is_bot,ts) VALUES (?,?,?,?,?,?,?)`
);
export function logMsg({ threadId, isGroup, senderId, senderName, text, isBot }) {
  try { _ins.run(String(threadId || ""), isGroup ? 1 : 0, String(senderId || ""), senderName || "", String(text || "").slice(0, 2000), isBot ? 1 : 0, Date.now()); } catch (e) {}
}

const _recent = db.prepare(
  `SELECT sender_name, text, is_bot FROM messages WHERE thread_id=? ORDER BY id DESC LIMIT ?`
);
// N tin gần nhất trong một cuộc (theo thứ tự thời gian tăng dần)
export function recentMessages(threadId, limit = 8) {
  try { return _recent.all(String(threadId || ""), limit).reverse(); } catch (e) { return []; }
}

// Tóm tắt nhóm: lấy tin (người thật) trong khoảng thời gian — thẳng từ SQLite, mọi nhóm bot đang ở.
const _since = db.prepare(
  `SELECT sender_name, text, ts FROM messages WHERE thread_id=? AND ts>=? AND text<>'' AND is_bot=0 ORDER BY id ASC LIMIT ?`
);
export function messagesSince(threadId, sinceTs, limit = 1000) {
  try { return _since.all(String(threadId || ""), Number(sinceTs) || 0, limit); } catch (e) { return []; }
}
// Danh sách nhóm (distinct) có tin trong DB — để liệt kê/khớp tên khi tóm tắt từ DM.
const _groups = db.prepare(`SELECT thread_id, COUNT(*) c, MAX(ts) last FROM messages WHERE is_group=1 GROUP BY thread_id ORDER BY last DESC`);
export function groupThreads() { try { return _groups.all(); } catch (e) { return []; } }

const _getProf = db.prepare(`SELECT uid,name,style,facts,updated_at FROM profiles WHERE uid=?`);
export function getProfile(uid) { try { return _getProf.get(String(uid || "")) || null; } catch (e) { return null; } }

const _upProf = db.prepare(
  `INSERT INTO profiles (uid,name,style,facts,updated_at) VALUES (?,?,?,?,?)
   ON CONFLICT(uid) DO UPDATE SET name=excluded.name, style=excluded.style, facts=excluded.facts, updated_at=excluded.updated_at`
);
export function upsertProfile({ uid, name, style, facts }) {
  try { _upProf.run(String(uid || ""), name || "", style || "", facts || "", Date.now()); } catch (e) {}
}

// Đếm tin để theo dõi (tuỳ chọn)
export function countMessages() { try { return db.prepare("SELECT COUNT(*) c FROM messages").get().c; } catch (e) { return 0; } }

// ── CHỈ SỐ ĐO SỨC KHOẺ (huyết áp/đường huyết...) — nguồn dự phòng song song với Google Sheet ──
db.exec(`CREATE TABLE IF NOT EXISTS measurements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER, person TEXT, kind TEXT,
  sys INTEGER, dia INTEGER, pulse INTEGER,
  glucose REAL, unit TEXT, measured_at TEXT, note TEXT, raw TEXT
)`);
const _insM = db.prepare(`INSERT INTO measurements (ts,person,kind,sys,dia,pulse,glucose,unit,measured_at,note,raw) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
export function logMeasurement(m) {
  try { _insM.run(Date.now(), m.person || "", m.kind || "", m.sys ?? null, m.dia ?? null, m.pulse ?? null, m.glucose ?? null, m.unit || "", m.measured_at || "", m.note || "", m.raw || ""); return true; } catch (e) { return false; }
}
export function recentMeasurements(limit = 50) { try { return db.prepare("SELECT * FROM measurements ORDER BY id DESC LIMIT ?").all(limit).reverse(); } catch (e) { return []; } }

export default db;
