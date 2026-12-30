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
// เก็บ raw body ไว้ตรวจลายเซ็นของ LINE webhook
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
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

// เพิ่มคอลัมน์เดลิเวอรี่ให้ฐานข้อมูลเดิม (ออเดอร์เก่าบน Railway ไม่หาย)
{
  const cols = db.prepare('PRAGMA table_info(orders)').all().map(c => c.name);
  const add = (n, t) => { if (!cols.includes(n)) db.exec(`ALTER TABLE orders ADD COLUMN ${n} ${t}`); };
  add('subtotal', 'INTEGER');        // ค่าสินค้า (ยังไม่รวมค่าส่ง)
  add('delivery_fee', 'INTEGER DEFAULT 0');
  add('address', 'TEXT');
  add('phone', 'TEXT');
  add('lat', 'REAL');
  add('lng', 'REAL');
  add('rider_name', 'TEXT');
  add('distance_km', 'REAL');
  add('kind', "TEXT DEFAULT 'drink'");   // drink | bean
  add('postcode', 'TEXT');
  add('tracking_no', 'TEXT');
  const mcols = db.prepare('PRAGMA table_info(menu_items)').all().map(c => c.name);
  if (!mcols.includes('kind')) db.exec("ALTER TABLE menu_items ADD COLUMN kind TEXT DEFAULT 'drink'");
}

// ---------- เมล็ดกาแฟ (ข้อมูลจาก data/beans.json) ----------
const BEANS = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'beans.json'), 'utf8'));
const SHIP = {
  fee: Number(process.env.SHIPPING_FEE || 50),            // ค่าส่งพัสดุ
  free_min: Number(process.env.SHIPPING_FREE_MIN || 1000), // ซื้อครบเท่านี้ส่งฟรี (0 = ไม่มีส่งฟรี)
};
// ใส่เมล็ดกาแฟลงตาราง menu_items ด้วย (ใช้เปิด/ปิดของหมด และให้ order_items อ้างอิงได้)
{
  const up = db.prepare(`INSERT INTO menu_items (id,name,category,description,base_price,has_milk,is_coffee,is_drink,sort,kind)
    VALUES (?,?,?,?,?,0,0,0,?, 'bean') ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description,
    base_price=excluded.base_price, sort=excluded.sort, kind='bean'`);
  BEANS.beans.forEach((b, i) => up.run('bean:' + b.id, b.name, 'เมล็ดกาแฟ', b.headline || '', Math.min(...b.sizes.map(x => x.price)), 1000 + i));
}
const beanAvail = id => db.prepare('SELECT is_available FROM menu_items WHERE id = ?').get('bean:' + id)?.is_available !== 0;

// ---------- ค่าส่งตามระยะทาง (ตั้งใน Railway Variables) ----------
// SHOP_LAT, SHOP_LNG  พิกัดร้าน (คลิกขวาที่ร้านใน Google Maps แล้วก๊อปตัวเลข)
// DELIVERY_BASE_KM=3  DELIVERY_BASE_FEE=20  DELIVERY_PER_KM=5  DELIVERY_MAX_KM=7
// DELIVERY_ROAD_FACTOR=1.3  ระยะเส้นตรงคูณค่านี้ ให้ใกล้ระยะถนนจริง (ใส่ 1 = ใช้ระยะเส้นตรง)
const numEnv = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && process.env[k] !== '' ? v : d; };
const DLV = {
  shop: { lat: numEnv('SHOP_LAT', NaN), lng: numEnv('SHOP_LNG', NaN) },
  base_km: numEnv('DELIVERY_BASE_KM', 3),
  base_fee: numEnv('DELIVERY_BASE_FEE', 20),
  per_km: numEnv('DELIVERY_PER_KM', 5),
  max_km: numEnv('DELIVERY_MAX_KM', 7),
  road_factor: numEnv('DELIVERY_ROAD_FACTOR', 1.3),
};
DLV.enabled = Number.isFinite(DLV.shop.lat) && Number.isFinite(DLV.shop.lng);
if (!DLV.enabled) console.log('เดลิเวอรี่ปิดอยู่: ยังไม่ได้ตั้ง SHOP_LAT / SHOP_LNG');

function distanceKm(lat, lng) {
  const R = 6371, rad = x => x * Math.PI / 180;
  const dLat = rad(lat - DLV.shop.lat), dLng = rad(lng - DLV.shop.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(DLV.shop.lat)) * Math.cos(rad(lat)) * Math.sin(dLng / 2) ** 2;
  const straight = 2 * R * Math.asin(Math.sqrt(a));
  return Math.round(straight * DLV.road_factor * 10) / 10;
}
const feeFor = km => km <= DLV.base_km ? DLV.base_fee : DLV.base_fee + Math.ceil(km - DLV.base_km) * DLV.per_km;

// ข้อมูลเริ่มต้น (แก้เมนู/ราคาได้ตามร้านจริง)
if (db.prepare("SELECT COUNT(*) c FROM menu_items WHERE COALESCE(kind,'drink') = 'drink'").get().c === 0) {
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

const STATUSES = ['received', 'preparing', 'ready', 'delivering', 'done', 'cancelled'];
const ORDER_TYPES = ['dine_in', 'takeaway', 'delivery', 'shipping'];

// ลำดับสถานะของแต่ละแบบ และปุ่มขั้นถัดไป
const flowOf = o => o.order_type === 'delivery' ? ['received', 'preparing', 'ready', 'delivering', 'done']
  : o.order_type === 'shipping' ? ['received', 'preparing', 'delivering', 'done']
  : ['received', 'preparing', 'ready', 'done'];
const NEXT_LABEL = { preparing: 'เริ่มทำ', ready: 'ทำเสร็จ', delivering: 'ออกไปส่ง', done: 'ลูกค้ารับแล้ว' };
const SHIP_LABEL = { preparing: 'เริ่มแพ็ก', delivering: 'ส่งพัสดุแล้ว', done: 'ลูกค้าได้รับแล้ว' };
function nextOf(o) {
  const f = flowOf(o), i = f.indexOf(o.status);
  if (i < 0 || i === f.length - 1) return null;
  const to = f[i + 1];
  if (o.order_type === 'shipping') return [to, SHIP_LABEL[to]];
  return [to, o.order_type === 'delivery' && to === 'done' ? 'ส่งถึงแล้ว' : NEXT_LABEL[to]];
}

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

// ---------- หน้าเมล็ดกาแฟ ----------
app.get('/beans', (req, res) => res.sendFile(path.join(__dirname, 'public', 'beans.html')));
app.get('/api/beans', (req, res) => {
  res.json({
    grinds: BEANS.grinds,
    beans: BEANS.beans.map(b => ({ ...b, available: beanAvail(b.id) })),
    shipping: SHIP,
    delivery: DLV,
  });
});

// ---------- Customer API ----------
app.get('/api/menu', (req, res) => {
  const items = db.prepare("SELECT * FROM menu_items WHERE COALESCE(kind,'drink') = 'drink' ORDER BY sort").all()
    .map(m => ({ ...m, groups: groupsFor(m) }));
  const options = db.prepare('SELECT * FROM options ORDER BY sort').all();
  res.json({ items, options, delivery: DLV });
});

app.post('/api/orders', (req, res) => {
  const { customer_name, order_type, payment_method, items, note, address, phone, lat, lng, postcode } = req.body || {};
  const name = String(customer_name || '').trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: 'กรุณาใส่ชื่อ' });
  if (!ORDER_TYPES.includes(order_type)) return res.status(400).json({ error: 'รูปแบบรับไม่ถูกต้อง' });

  if (!Array.isArray(items) || !items.length || items.length > 30) return res.status(400).json({ error: 'ตะกร้าว่าง' });
  const kind = items.some(i => i && i.bean_id) ? 'bean' : 'drink';
  if (items.some(i => !!(i && i.bean_id) !== (kind === 'bean'))) return res.status(400).json({ error: 'สั่งเครื่องดื่มกับเมล็ดกาแฟแยกออเดอร์กัน' });
  if (order_type === 'shipping' && kind !== 'bean') return res.status(400).json({ error: 'ส่งพัสดุได้เฉพาะเมล็ดกาแฟ' });
  if (order_type === 'dine_in' && kind === 'bean') return res.status(400).json({ error: 'รูปแบบรับไม่ถูกต้อง' });
  if (order_type === 'shipping' && payment_method !== 'promptpay') return res.status(400).json({ error: 'ส่งพัสดุชำระด้วยพร้อมเพย์เท่านั้น' });

  // ข้อมูลจัดส่ง
  let addr = null, tel = null, la = null, ln = null, km = null, fee = 0, zip = null;
  const telOk = () => { tel = String(phone || '').replace(/[^0-9]/g, ''); return /^0\d{8,9}$/.test(tel); };
  if (order_type === 'shipping') {
    addr = String(address || '').trim().slice(0, 400);
    if (addr.length < 10) return res.status(400).json({ error: 'กรุณาใส่ที่อยู่จัดส่งให้ครบ' });
    zip = String(postcode || '').trim();
    if (!/^\d{5}$/.test(zip)) return res.status(400).json({ error: 'รหัสไปรษณีย์ไม่ถูกต้อง' });
    if (!telOk()) return res.status(400).json({ error: 'เบอร์โทรไม่ถูกต้อง' });
  }
  if (order_type === 'delivery') {
    if (!DLV.enabled) return res.status(400).json({ error: 'ร้านยังไม่เปิดเดลิเวอรี่' });
    la = Number(lat); ln = Number(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180 || (!la && !ln))
      return res.status(400).json({ error: 'กรุณาปักหมุดตำแหน่งจัดส่ง' });
    km = distanceKm(la, ln);
    if (km > DLV.max_km) return res.status(400).json({ error: `ไกลเกินระยะส่ง (${km} กม. ส่งได้ไม่เกิน ${DLV.max_km} กม.)` });
    fee = feeFor(km);
    addr = String(address || '').trim().slice(0, 300);
    if (addr.length < 5) return res.status(400).json({ error: 'กรุณาใส่ที่อยู่จัดส่ง' });
    tel = String(phone || '').replace(/[^0-9]/g, '');
    if (!/^0\d{8,9}$/.test(tel)) return res.status(400).json({ error: 'เบอร์โทรไม่ถูกต้อง' });
  }
  if (!['promptpay', 'cash'].includes(payment_method)) return res.status(400).json({ error: 'วิธีชำระเงินไม่ถูกต้อง' });
  const getItem = db.prepare('SELECT * FROM menu_items WHERE id = ?');
  const getOpt = db.prepare('SELECT * FROM options WHERE id = ?');
  const lines = [];
  // คำนวณราคาที่ฝั่งเซิร์ฟเวอร์เสมอ ไม่เชื่อราคาจากเบราว์เซอร์
  for (const it of items) {
    if (kind === 'bean') {
      const b = BEANS.beans.find(x => x.id === String(it.bean_id));
      if (!b) return res.status(400).json({ error: 'ไม่พบสินค้า' });
      if (!beanAvail(b.id)) return res.status(409).json({ error: `${b.name} หมดแล้ว` });
      const sz = b.sizes.find(x => x.size === String(it.size));
      if (!sz) return res.status(400).json({ error: `เลือกขนาดของ ${b.name}` });
      const gid = b.grind_fixed || String(it.grind || '');
      const g = BEANS.grinds.find(x => x.id === gid);
      if (!g) return res.status(400).json({ error: `เลือกการบดของ ${b.name}` });
      const qty = Math.min(Math.max(parseInt(it.qty, 10) || 1, 1), 50);
      lines.push({ m: { id: 'bean:' + b.id, name: b.name }, qty, price: sz.price, text: `${sz.size} · ${g.name}` });
      continue;
    }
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
  const subtotal = lines.reduce((s, l) => s + l.price * l.qty, 0);
  if (order_type === 'shipping') fee = SHIP.free_min > 0 && subtotal >= SHIP.free_min ? 0 : SHIP.fee;
  const total = subtotal + fee;

  const order = tx(() => {
    const n = db.prepare(`SELECT COUNT(*) c FROM orders WHERE date(created_at) = date('now','localtime')`).get().c + 1;
    const queue_no = ({ delivery: 'D', shipping: 'P' }[order_type] || 'A') + String(n).padStart(3, '0');
    const token = crypto.randomBytes(12).toString('hex');
    const r = db.prepare(`INSERT INTO orders (token,queue_no,customer_name,order_type,payment_method,subtotal,delivery_fee,total,note,
      distance_km,address,phone,lat,lng,kind,postcode) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      token, queue_no, name, order_type, payment_method, subtotal, fee, total, String(note || '').slice(0, 200),
      km, addr, tel, la, ln, kind, zip);
    const ins = db.prepare('INSERT INTO order_items (order_id,menu_item_id,name,qty,unit_price,options_text) VALUES (?,?,?,?,?,?)');
    lines.forEach(l => ins.run(r.lastInsertRowid, l.m.id, l.m.name, l.qty, l.price, l.text));
    return getOrder('id', r.lastInsertRowid);
  });

  io.to('staff').emit('order:new', order);
  if (LINE_GROUP_ID) linePush(LINE_GROUP_ID, [orderFlex(order)]);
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
  const png = await QRCode.toBuffer(payload, { width: 280, margin: 1, color: { dark: '#111113', light: '#ffffff' } });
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
  const { status, paid, rider_name, tracking_no } = req.body || {};
  if (status !== undefined) {
    if (!STATUSES.includes(status) || (status !== 'cancelled' && !flowOf(o).includes(status)))
      return res.status(400).json({ error: 'สถานะไม่ถูกต้อง' });
    db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(status, o.id);
    // ไรเดอร์ส่งถึงแล้ว + เก็บเงินปลายทาง = ได้เงินแล้ว
    if (status === 'done' && o.order_type === 'delivery' && o.payment_method === 'cash')
      db.prepare('UPDATE orders SET paid = 1 WHERE id = ?').run(o.id);
  }
  if (tracking_no !== undefined) db.prepare('UPDATE orders SET tracking_no = ? WHERE id = ?').run(String(tracking_no).trim().slice(0, 60) || null, o.id);
  if (rider_name !== undefined) db.prepare('UPDATE orders SET rider_name = ? WHERE id = ?').run(String(rider_name).trim().slice(0, 40) || null, o.id);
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

// ---------- LINE: แจ้งออเดอร์ใหม่เข้ากลุ่มพนักงาน + กดเปลี่ยนสถานะในแชท ----------
// ตั้งค่าใน Railway Variables:
//   LINE_CHANNEL_ACCESS_TOKEN, LINE_CHANNEL_SECRET  (จาก LINE Developers Console → Messaging API)
//   LINE_GROUP_ID  (เชิญบอทเข้ากลุ่ม แล้วบอทจะตอบ Group ID มาให้)
const LINE_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
const LINE_SECRET = process.env.LINE_CHANNEL_SECRET || '';
const LINE_GROUP_ID = process.env.LINE_GROUP_ID || '';

const TYPE_TH = { dine_in: 'ทานที่ร้าน', takeaway: 'รับที่ร้าน', delivery: 'เดลิเวอรี่', shipping: 'ส่งพัสดุ' };
const PAY_TH = { promptpay: 'พร้อมเพย์', cash: 'เงินสด' };
const STATUS_TH = { received: 'รับออเดอร์', preparing: 'กำลังทำ', ready: 'พร้อมรับ', delivering: 'กำลังจัดส่ง', done: 'รับแล้ว', cancelled: 'ยกเลิก' };

async function lineCall(kind, body) {
  if (!LINE_TOKEN) return;
  try {
    const r = await fetch('https://api.line.me/v2/bot/message/' + kind, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + LINE_TOKEN },
      body: JSON.stringify(body),
    });
    if (!r.ok) console.error('LINE', kind, r.status, await r.text());
  } catch (e) { console.error('LINE', kind, e.message); }
}
const linePush = (to, messages) => lineCall('push', { to, messages });
const lineReply = (replyToken, messages) => lineCall('reply', { replyToken, messages });
const lineText = text => ({ type: 'text', text });

// การ์ดออเดอร์ในแชท พร้อมปุ่มขั้นถัดไป
function orderFlex(o) {
  const next = nextOf(o);
  const t = (text, extra = {}) => ({ type: 'text', text: String(text).slice(0, 1000), wrap: true, ...extra });
  return {
    type: 'flex',
    altText: `${o.queue_no} · ${o.customer_name} · ฿${o.total} · ${STATUS_TH[o.status]}`,
    contents: {
      type: 'bubble', size: 'kilo',
      header: { type: 'box', layout: 'vertical', backgroundColor: '#111113', paddingAll: '14px', contents: [
        t(`${o.queue_no} · ${o.customer_name}`, { color: '#ffffff', weight: 'bold', size: 'lg' }),
        t(`${TYPE_TH[o.order_type]} · ${PAY_TH[o.payment_method]} · ฿${o.total}${o.paid ? ' · จ่ายแล้ว' : ''}`, { color: '#b4b4ba', size: 'sm' }),
      ] },
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        ...o.items.map(i => t(`${i.qty}× ${i.name}${i.options_text ? '\n' + i.options_text : ''}`, { size: 'sm' })),
        ...(o.note ? [t('หมายเหตุ: ' + o.note, { size: 'xs', color: '#888888' })] : []),
        ...(o.order_type === 'delivery' ? [t(`ส่ง: ${o.distance_km ?? '-'} กม. · ${o.address} · ${o.phone}`, { size: 'xs', color: '#888888' })] : []),
        t('สถานะ: ' + STATUS_TH[o.status], { size: 'sm', weight: 'bold', color: o.status === 'ready' ? '#3a3a40' : '#555555' }),
      ] },
      ...(next ? { footer: { type: 'box', layout: 'vertical', contents: [{
        type: 'button', style: 'primary', color: '#3a3a40', height: 'md',
        action: { type: 'postback', label: next[1], data: `id=${o.id}&to=${next[0]}`, displayText: `${o.queue_no}: ${next[1]}` },
      }] } } : {}),
    },
  };
}

app.post('/line/webhook', (req, res) => {
  if (!LINE_SECRET) return res.status(404).end();
  const want = crypto.createHmac('sha256', LINE_SECRET).update(req.rawBody || Buffer.alloc(0)).digest();
  const got = Buffer.from(req.get('x-line-signature') || '', 'base64');
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return res.status(401).end();
  res.json({ ok: true }); // ตอบ LINE ทันที แล้วค่อยทำงานต่อ
  for (const ev of req.body?.events || []) handleLineEvent(ev);
});

function handleLineEvent(ev) {
  const gid = ev.source?.groupId;
  const tellId = () => lineReply(ev.replyToken, [lineText(
    `Group ID ของกลุ่มนี้คือ\n${gid}\n\nเอาไปใส่ตัวแปร LINE_GROUP_ID ใน Railway แล้วออเดอร์ใหม่จะเด้งเข้ากลุ่มนี้`)]);

  if (ev.type === 'join' && gid) return tellId();
  if (ev.type === 'message' && ev.message?.type === 'text' && gid) {
    const msg = ev.message.text.trim().toLowerCase();
    if (msg === 'groupid') return tellId();
    if (msg === 'คิว' && gid === LINE_GROUP_ID) {
      const act = db.prepare(`SELECT id FROM orders WHERE status IN ('received','preparing','ready','delivering')
        AND date(created_at) = date('now','localtime') ORDER BY id LIMIT 5`).all();
      if (!act.length) return lineReply(ev.replyToken, [lineText('ตอนนี้ไม่มีออเดอร์ค้าง ☕')]);
      return lineReply(ev.replyToken, act.map(r => orderFlex(getOrder('id', r.id))));
    }
    return;
  }
  if (ev.type === 'postback') {
    if (!LINE_GROUP_ID || gid !== LINE_GROUP_ID) return; // กดได้เฉพาะในกลุ่มพนักงาน
    const p = new URLSearchParams(ev.postback?.data || '');
    const o = getOrder('id', Number(p.get('id')));
    const to = p.get('to');
    if (!o) return;
    if (nextOf(o)?.[0] !== to) {
      return lineReply(ev.replyToken, [lineText(`${o.queue_no} ตอนนี้สถานะ "${STATUS_TH[o.status]}" อยู่แล้ว`)]);
    }
    db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(to, o.id);
    const u = getOrder('id', o.id);
    emitUpdate(u); // หน้าเว็บบาริสต้าและลูกค้าอัปเดตตาม
    return lineReply(ev.replyToken, [orderFlex(u)]);
  }
}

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