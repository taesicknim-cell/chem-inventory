const express = require('express');
const Database = require('better-sqlite3');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 1122;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── DB 초기화 ───────────────────────────────────────────────────────────────
const db = new Database(path.join(__dirname, 'chemicals.db'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS chemicals (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    barcode     TEXT DEFAULT '',
    type        TEXT DEFAULT '드럼',
    unit        TEXT DEFAULT '개',
    stock       INTEGER DEFAULT 0,
    min_stock   INTEGER DEFAULT 2,
    location    TEXT DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now','localtime'))
  );
  CREATE TABLE IF NOT EXISTS transactions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    chem_id    TEXT NOT NULL,
    chem_name  TEXT,
    type       TEXT NOT NULL,
    qty        INTEGER NOT NULL,
    worker     TEXT DEFAULT '기사',
    note       TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime'))
  );
`);

// barcode 컬럼이 없으면 추가 (기존 DB 호환)
try {
  db.prepare("SELECT barcode FROM chemicals LIMIT 1").get();
} catch(e) {
  db.exec("ALTER TABLE chemicals ADD COLUMN barcode TEXT DEFAULT ''");
  console.log('✅ barcode 컬럼 추가 완료');
}

// ── 시드 데이터 (없음 — 바코드 등록으로 직접 추가) ──────────────────────────

// ── API ─────────────────────────────────────────────────────────────────────

// 전체 약품 목록
app.get('/api/chemicals', (req, res) => {
  res.json(db.prepare('SELECT * FROM chemicals ORDER BY name').all());
});

// 스캔 조회 (ID → 바코드 순서로 조회)
app.get('/api/scan/:code', (req, res) => {
  const code = req.params.code;
  let c = db.prepare('SELECT * FROM chemicals WHERE id=?').get(code);
  if (!c) c = db.prepare('SELECT * FROM chemicals WHERE barcode=?').get(code);
  if (!c) return res.status(404).json({ error: '미등록', scanned: code });
  res.json(c);
});

// 단일 약품
app.get('/api/chemicals/:id', (req, res) => {
  const c = db.prepare('SELECT * FROM chemicals WHERE id=?').get(req.params.id);
  if (!c) return res.status(404).json({ error: '등록되지 않은 약품입니다' });
  res.json(c);
});

// 약품 등록 (바코드 포함)
app.post('/api/chemicals', (req, res) => {
  const { name, barcode, type, unit, stock, min_stock, location } = req.body;
  if (!name) return res.status(400).json({ error: '약품명 필수' });
  if (barcode) {
    const dup = db.prepare('SELECT id,name FROM chemicals WHERE barcode=?').get(barcode);
    if (dup) return res.status(400).json({ error: `이미 등록된 바코드입니다 (${dup.name})` });
  }
  const id = 'C' + Date.now().toString().slice(-6);
  db.prepare('INSERT INTO chemicals (id,name,barcode,type,unit,stock,min_stock,location) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, name, barcode||'', type||'드럼', unit||'개', Number(stock)||0, Number(min_stock)||2, location||'');
  res.json(db.prepare('SELECT * FROM chemicals WHERE id=?').get(id));
});

// 약품 수정 (바코드 포함)
app.put('/api/chemicals/:id', (req, res) => {
  const { name, barcode, type, unit, stock, min_stock, location } = req.body;
  if (barcode) {
    const dup = db.prepare('SELECT id,name FROM chemicals WHERE barcode=? AND id!=?').get(barcode, req.params.id);
    if (dup) return res.status(400).json({ error: `이미 등록된 바코드입니다 (${dup.name})` });
  }
  db.prepare('UPDATE chemicals SET name=?,barcode=?,type=?,unit=?,stock=?,min_stock=?,location=? WHERE id=?')
    .run(name, barcode||'', type, unit, Number(stock), Number(min_stock), location, req.params.id);
  res.json(db.prepare('SELECT * FROM chemicals WHERE id=?').get(req.params.id));
});

// 약품 삭제
app.delete('/api/chemicals/:id', (req, res) => {
  db.prepare('DELETE FROM chemicals WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// 출고 처리
app.post('/api/out', (req, res) => {
  const { chem_id, qty, worker, note } = req.body;
  const q = Number(qty) || 1;
  const c = db.prepare('SELECT * FROM chemicals WHERE id=?').get(chem_id);
  if (!c) return res.status(404).json({ error: '약품 없음' });
  if (c.stock < q) return res.status(400).json({ error: `재고 부족 (현재 ${c.stock}${c.unit})` });

  db.prepare('UPDATE chemicals SET stock=stock-? WHERE id=?').run(q, chem_id);
  db.prepare('INSERT INTO transactions (chem_id,chem_name,type,qty,worker,note) VALUES (?,?,?,?,?,?)')
    .run(chem_id, c.name, 'out', q, worker||'기사', note||'');

  const updated = db.prepare('SELECT * FROM chemicals WHERE id=?').get(chem_id);
  console.log(`[출고] ${c.name} -${q}${c.unit} → 잔여: ${updated.stock}${c.unit}`);
  res.json({ ok: true, chemical: updated });
});

// 입고 처리
app.post('/api/in', (req, res) => {
  const { chem_id, qty, worker, note } = req.body;
  const q = Number(qty) || 1;
  const c = db.prepare('SELECT * FROM chemicals WHERE id=?').get(chem_id);
  if (!c) return res.status(404).json({ error: '약품 없음' });

  db.prepare('UPDATE chemicals SET stock=stock+? WHERE id=?').run(q, chem_id);
  db.prepare('INSERT INTO transactions (chem_id,chem_name,type,qty,worker,note) VALUES (?,?,?,?,?,?)')
    .run(chem_id, c.name, 'in', q, worker||'관리자', note||'');

  const updated = db.prepare('SELECT * FROM chemicals WHERE id=?').get(chem_id);
  console.log(`[입고] ${c.name} +${q}${c.unit} → 재고: ${updated.stock}${c.unit}`);
  res.json({ ok: true, chemical: updated });
});

// 이력 조회
app.get('/api/transactions', (req, res) => {
  const limit = req.query.limit || 200;
  const type  = req.query.type;
  let sql = 'SELECT * FROM transactions';
  if (type) sql += ` WHERE type='${type === 'out' ? 'out' : 'in'}'`;
  sql += ` ORDER BY created_at DESC LIMIT ${Number(limit)}`;
  res.json(db.prepare(sql).all());
});

// ── 서버 시작 ────────────────────────────────────────────────────────────────
app.listen(PORT, '0.0.0.0', () => {
  const os = require('os');
  const nets = os.networkInterfaces();
  let ip = 'localhost';
  for (const iface of Object.values(nets)) {
    for (const alias of iface) {
      if (alias.family === 'IPv4' && !alias.internal) { ip = alias.address; break; }
    }
    if (ip !== 'localhost') break;
  }
  console.log('');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('  🧪 약품 재고 관리 시스템 가동 중');
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log(`  PC 접속:     http://localhost:${PORT}`);
  console.log(`  📱 모바일:   http://${ip}:${PORT}`);
  console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
  console.log('');
});
