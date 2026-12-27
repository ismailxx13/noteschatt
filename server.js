const express = require('express'), http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { Server } = require('socket.io');
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data'), UP = path.join(DIR, 'uploads'), DB = path.join(DIR, 'db.json');
fs.mkdirSync(UP, { recursive: true });
const db = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : { users: {}, tokens: {}, msgs: {}, emoji: {} };
let timer; const save = () => { clearTimeout(timer); timer = setTimeout(() => fs.writeFileSync(DB, JSON.stringify(db)), 300); };
const CHANNELS = ['general', 'ideas', 'gaming', 'random'];
const app = express(), server = http.createServer(app), io = new Server(server);
app.use(express.json()); for (const [route, f] of [['/', 'index.html'], ['/style.css', 'style.css'], ['/app.js', 'app.js']]) app.get(route, (req, res) => res.sendFile(path.join(__dirname, f)));
app.use('/u', express.static(UP, { setHeaders(res, f) {
  res.set('X-Content-Type-Options', 'nosniff');
  if (!/\.(png|jpe?g|gif|webp|mp4|webm|mp3|ogg|wav)$/i.test(f)) res.set('Content-Disposition', 'attachment');
} }));
const hash = (p, s) => crypto.scryptSync(p, s, 32).toString('hex');
const online = () => new Set([...io.sockets.sockets.values()].map(s => s.name));
const people = () => { const on = online(); return Object.entries(db.users).map(([name, u]) => ({ name, ...u.profile, online: on.has(name) })); };
app.post('/auth', (req, res) => {
  let { mode, username = '', email = '', password = '' } = req.body;
  username = String(username).trim(); email = String(email).trim().toLowerCase(); password = String(password);
  let name = username;
  if (mode === 'guest') name = 'guest_' + crypto.randomBytes(3).toString('hex');
  if (mode === 'login') {
    name = Object.keys(db.users).find(n => n === username || (email && db.users[n].email === email));
    const u = db.users[name];
    if (!u?.hash || hash(password, u.salt) !== u.hash) return res.status(401).json({ error: 'Wrong username or password.' });
  } else {
    if (!/^\w{2,20}$/.test(name) || /^(__proto__|constructor|prototype)$/.test(name)) return res.status(400).json({ error: 'Username: 2-20 letters, numbers or _.' });
    if (Object.hasOwn(db.users, name)) return res.status(400).json({ error: 'That username is taken.' });
    if (mode === 'signup' && (password.length < 6 || !email.includes('@'))) return res.status(400).json({ error: 'Enter an email and a password of 6+ characters.' });
    const salt = crypto.randomBytes(16).toString('hex');
    db.users[name] = { email, salt, hash: mode === 'signup' ? hash(password, salt) : null, saved: [], profile: { status: 'online' } };
  }
  const token = crypto.randomBytes(24).toString('hex'); db.tokens[token] = name; save();
  res.json({ token });
});
app.post('/upload', (req, res) => {
  if (!db.tokens[req.query.token]) return res.sendStatus(401);
  if (+req.headers['content-length'] > 200e6) return res.sendStatus(413);
  const file = crypto.randomUUID() + path.extname(String(req.query.name || '')).toLowerCase().replace(/[^.a-z0-9]/g, '');
  const out = fs.createWriteStream(path.join(UP, file));
  req.pipe(out); out.on('finish', () => res.json({ url: '/u/' + file }));
});
const canUse = (name, room) => typeof room === 'string' && (CHANNELS.includes(room.slice(1)) && room[0] === '#' || room.startsWith('dm:') && room.split(':').slice(1).includes(name));
const emit = (room, ev, data) => { for (const s of io.sockets.sockets.values()) if (canUse(s.name, room)) s.emit(ev, data); };
const url = v => /^\/u\/[\w.-]+$/.test(v) ? v : '';
io.use((s, next) => { s.name = db.tokens[s.handshake.auth.token]; s.name ? next() : next(new Error('auth')); });
io.on('connection', s => {
  const me = () => db.users[s.name];
  const sync = () => io.emit('state', { people: people(), emoji: db.emoji });
  const leave = () => { if (s.call) { s.to('call' + s.call).emit('left', s.id); s.leave('call' + s.call); s.call = null; } };
  s.emit('hello', { name: s.name, channels: CHANNELS, saved: me().saved }); sync();
  s.on('history', room => canUse(s.name, room) && s.emit('history', { room, list: (db.msgs[room] || []).slice(-200) }));
  s.on('send', d => {
    if (!d || !canUse(s.name, d.room)) return;
    const m = { id: crypto.randomUUID(), room: d.room, from: s.name, text: String(d.text || '').slice(0, 4000), file: url(d.file), fname: String(d.fname || '').slice(0, 100), reply: String(d.reply || '').slice(0, 100), at: Date.now(), reacts: {} };
    (db.msgs[d.room] ||= []).push(m); save(); emit(d.room, 'msg', m);
  });
  s.on('act', d => {
    if (!d || !canUse(s.name, d.room)) return;
    const m = db.msgs[d.room]?.find(x => x.id === d.id); if (!m) return;
    if (d.type === 'pin') m.pinned = !m.pinned;
    if (d.type === 'save') { const u = me(), i = u.saved.findIndex(x => x.id === m.id); i < 0 ? u.saved.push(m) : u.saved.splice(i, 1); save(); return s.emit('saved', u.saved); }
    if (d.type === 'react') { const e = String(d.emoji).slice(0, 30); const a = new Set(Object.hasOwn(m.reacts, e) ? m.reacts[e] : []); a.has(s.name) ? a.delete(s.name) : a.add(s.name); if (a.size) m.reacts[e] = [...a]; else delete m.reacts[e]; }
    save(); emit(d.room, 'update', m);
  });
  s.on('typing', room => canUse(s.name, room) && emit(room, 'typing', { room, name: s.name }));
  s.on('profile', p => {
    if (!p) return; const o = me().profile;
    for (const k of ['status', 'activity', 'badge']) if (k in p) o[k] = String(p[k]).slice(0, 40);
    for (const k of ['avatar', 'banner']) if (url(p[k])) o[k] = p[k];
    if (/^#[0-9a-f]{6}$/i.test(p.color)) o.color = p.color;
    save(); sync();
  });
  s.on('emoji', d => { if (/^\w{2,20}$/.test(d?.name) && url(d.url)) { db.emoji[d.name] = d.url; save(); sync(); } });
  s.on('join', room => { if (!canUse(s.name, room)) return; leave(); s.call = room;
    s.emit('peers', [...(io.sockets.adapter.rooms.get('call' + room) || [])]); s.join('call' + room);
    emit(room, 'ring', { room, name: s.name }); });
  s.on('leave', leave);
  s.on('sig', d => { if (s.call && io.sockets.sockets.get(d?.to)?.call === s.call) io.to(d.to).emit('sig', { from: s.id, name: s.name, desc: d.desc, ice: d.ice }); });
  s.on('disconnecting', leave); s.on('disconnect', sync);
});
exports.ready = new Promise(r => server.listen(process.env.PORT || 3000, process.env.HOST, r));
