// ระบบร้านกาแฟ — Express + SQLite + Socket.io
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite'); // SQLite ที่มากับ Node (ไม่ต้องคอมไพล์)
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const STAFF_PIN = process.env.STAFF_PIN || '1234'; // เปลี่ยนก่อนใช้งานจริง

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Database ----------
// บน Railway: ถ้ามี Volume จะเก็บฐานข้อมูลไว้ในนั้น ข้อมูลไม่หายตอน deploy ใหม่
const fs = require('fs');
const DB_DIR = process.env.DB_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || __dirname;
fs.mkdirSync(DB_DIR, { recursive: true });
const DB_FILE = path.join(DB_DIR, 'coffee.db');
console.log('ฐานข้อมูล:', DB_FILE);
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// รันหลายคำสั่งเป็นก้อนเดียว ถ้าพังกลางทางจะย้อนกลับทั้งหมด
function tx(fn) {
  db.exec('BEGIN');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}
db.exec(`
CREATE TABLE IF NOT EXISTS menu_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT,
  base_price INTEGER NOT NULL,
  has_milk INTEGER DEFAULT 0,
  is_coffee INTEGER DEFAULT 0,
  is_drink INTEGER DEFAULT 1,
  is_available INTEGER DEFAULT 1,
  sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS options (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  grp TEXT NOT NULL,          -- size | temp | sweet | milk | shot
  name TEXT NOT NULL,
  extra_price INTEGER DEFAULT 0,
  is_default INTEGER DEFAULT 0,
  sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT UNIQUE NOT NULL,  -- ใช้ติดตามออเดอร์ฝั่งลูกค้า (เดาไม่ได้)
  queue_no TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  order_type TEXT NOT NULL,    -- dine_in | takeaway
  payment_method TEXT NOT NULL,-- promptpay | cash
  status TEXT NOT NULL DEFAULT 'received', -- received | preparing | ready | done | cancelled
  paid INTEGER DEFAULT 0,
  total INTEGER NOT NULL,
  note TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  menu_item_id TEXT NOT NULL REFERENCES menu_items(id),
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  unit_price INTEGER NOT NULL,
  options_text TEXT
);
`);

// ข้อมูลเริ่มต้น (แก้เมนู/ราคาได้ตามร้านจริง)
if (db.prepare('SELECT COUNT(*) c FROM menu_items').get().c === 0) {
  const im = db.prepare(`INSERT INTO menu_items (id,name,category,description,base_price,has_milk,is_coffee,is_drink,sort)
    VALUES (?,?,?,?,?,?,?,?,?)`);
  const om = db.prepare('INSERT INTO options (grp,name,extra_price,is_default,sort) VALUES (?,?,?,?,?)');
  tx(() => {
    [
      ['esp', 'เอสเพรสโซ', 'กาแฟ', 'ช็อตเข้ม เมล็ดคั่วกลาง', 55, 0, 1, 1],
      ['ame', 'อเมริกาโน', 'กาแฟ', 'เอสเพรสโซ + น้ำ', 60, 0, 1, 1],
      ['lat', 'ลาเต้', 'กาแฟ', 'นมนุ่ม ฟองบาง', 70, 1, 1, 1],
      ['cap', 'คาปูชิโน', 'กาแฟ', 'ฟองนมหนา โรยโกโก้', 70, 1, 1, 1],
      ['moc', 'มอคค่า', 'กาแฟ', 'ช็อกโกแลต + เอสเพรสโซ', 75, 1, 1, 1],
      ['cb', 'โคลด์บรูว์', 'กาแฟ', 'สกัดเย็น 16 ชม.', 85, 0, 1, 1],
      ['tht', 'ชาไทย', 'ไม่ใช่กาแฟ', 'ชาไทยเข้ม นมสด', 60, 1, 0, 1],
      ['mat', 'มัทฉะลาเต้', 'ไม่ใช่กาแฟ', 'มัทฉะญี่ปุ่น', 80, 1, 0, 1],
      ['coc', 'โกโก้', 'ไม่ใช่กาแฟ', 'โกโก้เข้มข้น', 65, 1, 0, 1],
      ['cro', 'ครัวซองต์เนยสด', 'เบเกอรี่', 'อบใหม่ทุกเช้า', 65, 0, 0, 0],
      ['brw', 'บราวนี่', 'เบเกอรี่', 'ช็อกโกแลตหนึบ', 55, 0, 0, 0],
    ].forEach((r, i) => im.run(...r, i));
    [
      ['size', 'S', 0, 0], ['size', 'M', 10, 1], ['size', 'L', 20, 0],
      ['temp', 'ร้อน', 0, 1], ['temp', 'เย็น', 5, 0], ['temp', 'ปั่น', 15, 0],
      ['sweet', 'หวาน 0%', 0, 0], ['sweet', 'หวาน 25%', 0, 0], ['sweet', 'หวาน 50%', 0, 1], ['sweet', 'หวาน 100%', 0, 0],
      ['milk', 'นมสด', 0, 1], ['milk', 'นมโอ๊ต', 15, 0], ['milk', 'นมอัลมอนด์', 15, 0],
      ['shot', 'ปกติ', 0, 1], ['shot', '+1 ช็อต', 15, 0], ['shot', '+2 ช็อต', 30, 0],
    ].forEach((r, i) => om.run(...r, i));
  });
}

// กลุ่มตัวเลือกที่ใช้กับเมนูแต่ละแบบ
const groupsFor = m => !m.is_drink ? [] :
  ['size', 'temp', 'sweet', ...(m.has_milk ? ['milk'] : []), ...(m.is_coffee ? ['shot'] : [])];

const STATUSES = ['received', 'preparing', 'ready', 'done', 'cancelled'];

function getOrder(where, val) {
  const o = db.prepare(`SELECT * FROM orders WHERE ${where} = ?`).get(val);
  if (!o) return null;
  o.items = db.prepare('SELECT name, qty, unit_price, options_text FROM order_items WHERE order_id = ?').all(o.id);
  return o;
}
const publicOrder = o => { const { id, ...rest } = o; return rest; };

function emitUpdate(o) {
  io.to('staff').emit('order:update', o);
  io.to('order:' + o.token).emit('order:update', publicOrder(o));
}

// ---------- Customer API ----------
app.get('/api/menu', (req, res) => {
  const items = db.prepare('SELECT * FROM menu_items ORDER BY sort').all()
    .map(m => ({ ...m, groups: groupsFor(m) }));
  const options = db.prepare('SELECT * FROM options ORDER BY sort').all();
  res.json({ items, options });
});

app.post('/api/orders', (req, res) => {
  const { customer_name, order_type, payment_method, items, note } = req.body || {};
  const name = String(customer_name || '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'กรุณาใส่ชื่อ' });
  if (!['dine_in', 'takeaway'].includes(order_type)) return res.status(400).json({ error: 'รูปแบบรับไม่ถูกต้อง' });
  if (!['promptpay', 'cash'].includes(payment_method)) return res.status(400).json({ error: 'วิธีชำระเงินไม่ถูกต้อง' });
  if (!Array.isArray(items) || !items.length || items.length > 30) return res.status(400).json({ error: 'ตะกร้าว่าง' });

  const getItem = db.prepare('SELECT * FROM menu_items WHERE id = ?');
  const getOpt = db.prepare('SELECT * FROM options WHERE id = ?');
  const lines = [];
  // คำนวณราคาที่ฝั่งเซิร์ฟเวอร์เสมอ ไม่เชื่อราคาจากเบราว์เซอร์
  for (const it of items) {
    const m = getItem.get(String(it.menu_item_id));
    if (!m) return res.status(400).json({ error: 'ไม่พบเมนู' });
    if (!m.is_available) return res.status(409).json({ error: `${m.name} หมดแล้ว` });
    const qty = Math.min(Math.max(parseInt(it.qty, 10) || 1, 1), 20);
    let price = m.base_price;
    const names = [];
    for (const g of groupsFor(m)) {
      const o = getOpt.get(Number(it.options?.[g]));
      if (!o || o.grp !== g) return res.status(400).json({ error: `ตัวเลือกไม่ครบ (${m.name})` });
      price += o.extra_price;
      names.push(o.name);
    }
    lines.push({ m, qty, price, text: names.join(' · ') });
  }
  const total = lines.reduce((s, l) => s + l.price * l.qty, 0);

  const order = tx(() => {
    const n = db.prepare(`SELECT COUNT(*) c FROM orders WHERE date(created_at) = date('now','localtime')`).get().c + 1;
    const queue_no = 'A' + String(n).padStart(3, '0');
    const token = crypto.randomBytes(12).toString('hex');
    const r = db.prepare(`INSERT INTO orders (token,queue_no,customer_name,order_type,payment_method,total,note)
      VALUES (?,?,?,?,?,?,?)`).run(token, queue_no, name, order_type, payment_method, total, String(note || '').slice(0, 200));
    const ins = db.prepare('INSERT INTO order_items (order_id,menu_item_id,name,qty,unit_price,options_text) VALUES (?,?,?,?,?,?)');
    lines.forEach(l => ins.run(r.lastInsertRowid, l.m.id, l.m.name, l.qty, l.price, l.text));
    return getOrder('id', r.lastInsertRowid);
  });

  io.to('staff').emit('order:new', order);
  res.status(201).json(publicOrder(order));
});

app.get('/api/orders/:token', (req, res) => {
  const o = getOrder('token', req.params.token);
  if (!o) return res.status(404).json({ error: 'ไม่พบออเดอร์' });
  res.json(publicOrder(o));
});

// ---------- ชำระเงินจำลอง (mock) ----------
// QR นี้ไม่ใช่พร้อมเพย์จริง สแกนแล้วได้แค่ข้อความทดสอบ ไม่มีการโอนเงิน
// ภายหลังให้แทนด้วย QR จาก payment gateway และให้ webhook เป็นตัวตั้ง paid = 1
app.get('/api/orders/:token/qr', async (req, res) => {
  const o = getOrder('token', req.params.token);
  if (!o) return res.status(404).end();
  const payload = `MOCKPAY|LITTLE-ROAST|${o.queue_no}|${o.total.toFixed(2)}THB|${o.token}`;
  const png = await QRCode.toBuffer(payload, { width: 280, margin: 1, color: { dark: '#2a1810', light: '#ffffff' } });
  res.type('png').send(png);
});

app.post('/api/orders/:token/mock-pay', (req, res) => {
  const o = getOrder('token', req.params.token);
  if (!o) return res.status(404).json({ error: 'ไม่พบออเดอร์' });
  if (o.status === 'cancelled') return res.status(409).json({ error: 'ออเดอร์ถูกยกเลิกแล้ว' });
  db.prepare('UPDATE orders SET paid = 1 WHERE id = ?').run(o.id);
  const u = getOrder('id', o.id);
  emitUpdate(u);
  res.json(publicOrder(u));
});

// ---------- Staff API (ต้องใส่ PIN) ----------
const staff = (req, res, next) =>
  req.get('x-staff-pin') === STAFF_PIN ? next() : res.status(401).json({ error: 'PIN ไม่ถูกต้อง' });

app.get('/api/staff/orders', staff, (req, res) => {
  const ids = db.prepare(`SELECT id FROM orders WHERE date(created_at) = date('now','localtime') ORDER BY id`).all();
  res.json(ids.map(r => getOrder('id', r.id)));
});

app.patch('/api/staff/orders/:id', staff, (req, res) => {
  const o = getOrder('id', Number(req.params.id));
  if (!o) return res.status(404).json({ error: 'ไม่พบออเดอร์' });
  const { status, paid } = req.body || {};
  if (status !== undefined) {
    if (!STATUSES.includes(status)) return res.status(400).json({ error: 'สถานะไม่ถูกต้อง' });
    db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, o.id);
  }
  if (paid !== undefined) db.prepare('UPDATE orders SET paid = ? WHERE id = ?').run(paid ? 1 : 0, o.id);
  const u = getOrder('id', o.id);
  emitUpdate(u);
  res.json(u);
});

app.patch('/api/staff/menu/:id', staff, (req, res) => {
  const r = db.prepare('UPDATE menu_items SET is_available = ? WHERE id = ?').run(req.body?.is_available ? 1 : 0, req.params.id);
  if (!r.changes) return res.status(404).json({ error: 'ไม่พบเมนู' });
  io.emit('menu:changed');
  res.json({ ok: true });
});

// ---------- Real-time ----------
io.on('connection', socket => {
  socket.on('track', tokens => {
    (Array.isArray(tokens) ? tokens : []).slice(0, 20).forEach(t => socket.join('order:' + String(t)));
  });
  socket.on('staff:join', (pin, cb) => {
    const ok = pin === STAFF_PIN;
    if (ok) socket.join('staff');
    if (typeof cb === 'function') cb(ok);
  });
});

server.listen(PORT, () => {
  console.log(`☕ ร้านกาแฟพร้อมแล้ว`);
  console.log(`   ลูกค้า:   http://localhost:${PORT}`);
  console.log(`   บาริสต้า: http://localhost:${PORT}/barista.html  (PIN: ${STAFF_PIN})`);
});