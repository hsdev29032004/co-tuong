// Máy chủ cờ tướng online: phục vụ index.html, chuyển nước đi giữa hai người chơi
// và (tùy chọn) cho phép chơi với máy bằng engine Pikafish.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3002;
const ROOM_TTL = 6 * 60 * 60 * 1000;   // phòng người-người: xóa sau 6 giờ không hoạt động
const AI_TTL = 10 * 60 * 1000;         // phòng chơi với máy: xóa sau 10 phút không ai trong phòng
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const RULE_KEYS = ['advisorFree', 'elephantRiver', 'horseFree', 'extraRow', 'extraCol', 'pawnDiag'];
const START = 'rnbakabnr/9/1c5c1/p1p1p1p1p/9/9/P1P1P1P1P/1C5C1/9/RNBAKABNR w - - 0 1';
const LEVELS = { easy: 'go depth 1', mid: 'go depth 4', hard: 'go movetime 1500' };
const TIME_PRESETS = { none: null, bl10: { base: 600000, inc: 0 }, bl15: { base: 900000, inc: 0 }, s3_2: { base: 180000, inc: 2000 }, m5_3: { base: 300000, inc: 3000 }, m10_5: { base: 600000, inc: 5000 } };
const cleanTime = t => TIME_PRESETS[t] ? t : 'none';
const NOENGINE = 'Chưa tìm thấy engine Pikafish. Hãy đặt file chạy Pikafish và file pikafish.nnue vào thư mục engine/ (hoặc đặt biến môi trường PIKAFISH trỏ tới file chạy).';

const cleanRules = r => Object.fromEntries(RULE_KEYS.map(k => [k, !!(r && r[k])]));
// Thời gian còn lại của mỗi bên; một bên thua khi hết giờ (kiểm tra khi broadcast).
function clockState(room) {
  if (!room.time) return null;
  const turn = room.moves.length % 2 === 0 ? 'r' : 'b';
  const spent = (Date.now() - room.turnStart) / 1000;
  const rem = { r: room.clock.r, b: room.clock.b };
  if (room.moves.length > 0 && !room.flagged) rem[turn] = Math.max(0, rem[turn] - spent);
  return rem;
}
function checkFlag(code, room) {
  if (!room.time || room.flagged || room.moves.length < 1) return;
  const rem = clockState(room);
  const turn = room.moves.length % 2 === 0 ? 'r' : 'b';
  if (rem[turn] <= 0) {
    room.flagged = turn; // bên bị hết giờ thua
    broadcast(code, room);
  }
}
// Xử lý đồng hồ khi 1 nước được đi: trừ thời gian bên vừa đi, cộng tăng.
function clockOnMove(room) {
  if (!room.time) return;
  const now = Date.now(), mover = room.moves.length % 2 === 1 ? 'r' : 'b'; // bên vừa đi
  if (room.moves.length > 0) room.clock[mover] = Math.max(0, room.clock[mover] - (now - room.turnStart) / 1000 + room.time.inc / 1000);
  room.turnStart = now;
}
const dims = rules => ({ rows: 10 + (rules.extraRow ? 2 : 0), cols: 9 + (rules.extraCol ? 2 : 0) });

/* ---------- Pikafish (UCI) ---------- */
function findEngine() {
  if (process.env.PIKAFISH && fs.existsSync(process.env.PIKAFISH)) return process.env.PIKAFISH;
  const dir = path.join(__dirname, 'engine');
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).find(n => /^pikafish/i.test(n) && !/\.nnue$/i.test(n) && fs.statSync(path.join(dir, n)).isFile());
  return f ? path.join(dir, f) : null;
}
const toUci = m => 'abcdefghi'[m[1]] + (9 - m[0]) + 'abcdefghi'[m[3]] + (9 - m[2]);
const fromUci = s => [9 - Number(s[1]), s.charCodeAt(0) - 97, 9 - Number(s[3]), s.charCodeAt(2) - 97];

function startEngine() {
  const bin = findEngine();
  if (!bin) throw new Error('noengine');
  const proc = spawn(bin, [], { cwd: path.dirname(bin) });
  const e = { proc, buf: '', on: null, fail: null };
  proc.stdout.on('data', d => {
    e.buf += d;
    let i;
    while ((i = e.buf.indexOf('\n')) >= 0) {
      const line = e.buf.slice(0, i).trim();
      e.buf = e.buf.slice(i + 1);
      if (e.on) e.on(line);
    }
  });
  proc.on('error', err => { if (e.fail) e.fail(err); });
  proc.on('exit', () => { if (e.fail) e.fail(new Error('engine đã dừng')); });
  proc.stdin.on('error', () => {});
  return e;
}
const waitFor = (e, test, ms) => new Promise((res, rej) => {
  const t = setTimeout(() => { e.on = e.fail = null; rej(new Error('hết thời gian chờ')); }, ms);
  e.fail = err => { clearTimeout(t); e.on = e.fail = null; rej(err); };
  e.on = l => { if (test(l)) { clearTimeout(t); e.on = e.fail = null; res(l); } };
});
function killEngine(room) {
  if (room.engine) { try { room.engine.proc.kill(); } catch {} room.engine = null; }
}
async function ensureEngine(room) {
  if (room.engine) return room.engine;
  const e = startEngine();
  room.engine = e;
  e.proc.on('exit', () => { if (room.engine === e) room.engine = null; });
  try {
    let p = waitFor(e, l => l === 'uciok', 15000);
    e.proc.stdin.write('uci\n');
    await p;
    p = waitFor(e, l => l === 'readyok', 15000);
    e.proc.stdin.write('isready\n');
    await p;
  } catch (err) { killEngine(room); throw err; }
  return e;
}

async function aiMove(code, room) {
  const id = ++room.think;
  room.thinking = true;
  broadcast(code, room);
  try {
    const e = await ensureEngine(room);
    const mv = room.moves.map(m => toUci(m, room.rules)).join(' ');
    e.proc.stdin.write(`position fen ${START}${mv ? ' moves ' + mv : ''}\n`);
    const p = waitFor(e, l => l.startsWith('bestmove'), 60000);
    e.proc.stdin.write(LEVELS[room.level] + '\n');
    const line = await p;
    if (id !== room.think) return;
    const best = line.split(/\s+/)[1];
    if (best && /^[a-i][0-9][a-i][0-9]$/.test(best)) room.moves.push(fromUci(best, room.rules));
  } catch (err) {
    if (id !== room.think) return;
    killEngine(room);
    const msg = err.message === 'noengine' ? NOENGINE : 'Engine Pikafish gặp lỗi: ' + err.message;
    for (const c of room.clients) if (c.readyState === 1) c.send(JSON.stringify({ t: 'err', code: 'engine', msg }));
  }
  if (id === room.think) { room.thinking = false; broadcast(code, room); }
}

/* ---------- HTTP + WebSocket ---------- */
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, data) => {
      if (err) { res.writeHead(500); return res.end('Không đọc được index.html'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  } else { res.writeHead(404); res.end('Not found'); }
});

const wss = new WebSocketServer({ server, maxPayload: 2048 });
const rooms = new Map();

function newCode() {
  let code;
  do { code = Array.from({ length: 6 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join(''); }
  while (rooms.has(code));
  return code;
}
const sideOf = (room, token) => room.red === token ? 'r' : room.black === token ? 'b' : null;

function sendState(ws, code, room) {
  if (ws.readyState !== 1) return;
  const connected = new Set([...room.clients].map(c => c.side));
  const opp = room.ai ? true : ws.side === 'r' ? connected.has('b') : ws.side === 'b' ? connected.has('r') : false;
  checkFlag(code, room);
  ws.send(JSON.stringify({
    t: 'state', code, side: ws.side, moves: room.moves, opp, full: !!room.black,
    rules: room.rules, ai: room.ai, thinking: room.thinking,
    time: room.time ? { key: room.timeKey, base: room.time.base, inc: room.time.inc } : null,
    clock: clockState(room), flagged: room.flagged || null,
    result: room.result || null, drawOffer: room.drawOffer || null
  }));
}
function broadcast(code, room) {
  room.touched = Date.now();
  for (const c of room.clients) sendState(c, code, room);
}
function leave(ws) {
  if (!ws.code) return;
  const room = rooms.get(ws.code), code = ws.code;
  ws.code = null;
  if (room) { room.clients.delete(ws); broadcast(code, room); }
}
function validMove(m, rules) {
  const { rows, cols } = dims(rules);
  return Array.isArray(m) && m.length === 4 && m.every(Number.isInteger) &&
    m[0] >= 0 && m[0] < rows && m[2] >= 0 && m[2] < rows &&
    m[1] >= 0 && m[1] < cols && m[3] >= 0 && m[3] < cols;
}

wss.on('connection', ws => {
  ws.isAlive = true; ws.code = null; ws.side = null;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
    if (!token) return;

    if (msg.t === 'create' || msg.t === 'join') {
      let code, room;
      if (msg.t === 'create') {
        const ai = !!msg.ai;
        if (ai && !findEngine()) return ws.send(JSON.stringify({ t: 'err', code: 'noengine', msg: NOENGINE }));
        leave(ws);
        code = newCode();
        const timeKey = cleanTime(msg.time);
        room = {
          red: token, black: ai ? '__ai__' : null, moves: [], clients: new Set(), touched: Date.now(),
          ai, level: LEVELS[msg.level] ? msg.level : 'mid', think: 0, thinking: false, engine: null,
          rules: cleanRules(ai ? null : msg.rules),
          timeKey, time: TIME_PRESETS[timeKey], clock: TIME_PRESETS[timeKey] ? { r: TIME_PRESETS[timeKey].base / 1000, b: TIME_PRESETS[timeKey].base / 1000 } : null,
          turnStart: Date.now(), flagged: null, result: null, drawOffer: null
        };
        rooms.set(code, room);
      } else {
        code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        room = rooms.get(code);
        if (!room) return ws.send(JSON.stringify({ t: 'err', code: 'nf', msg: 'Không tìm thấy phòng ' + code + '.' }));
        leave(ws);
        if (room.red !== token && !room.black) room.black = token;
      }
      ws.code = code; ws.token = token; ws.side = sideOf(room, token);
      room.clients.add(ws);
      return broadcast(code, room);
    }

    const room = ws.code && rooms.get(ws.code);
    if (!room) return;
    room.touched = Date.now();

    if (msg.t === 'move') {
      const turn = room.moves.length % 2 === 0 ? 'r' : 'b';
      if (ws.side === turn && !room.thinking && validMove(msg.m, room.rules) && !room.flagged && !room.result) {
        room.moves.push(msg.m);
        room.drawOffer = null; // một nước đi mới = từ chối cầu hòa ngầm
        clockOnMove(room);
        if (room.ai) return aiMove(ws.code, room); // máy đi quân Đen
      }
      return broadcast(ws.code, room); // sai lượt thì gửi lại trạng thái chuẩn để máy khách đồng bộ
    }
    if (msg.t === 'undo') {
      if (room.ai) {
        if (!room.thinking && room.moves.length >= 2 && room.moves.length % 2 === 0) room.moves.splice(-2);
      } else {
        const last = room.moves.length ? ((room.moves.length - 1) % 2 === 0 ? 'r' : 'b') : null;
        if (last && last === ws.side) room.moves.pop();
      }
      return broadcast(ws.code, room);
    }
    if (msg.t === 'resign' && ws.side && !room.result) {
      room.think++; room.thinking = false; killEngine(room);
      room.result = { type: 'resign', winner: ws.side === 'r' ? 'b' : 'r' };
      return broadcast(ws.code, room);
    }
    if (msg.t === 'draw' && ws.side && !room.result) {
      if (room.ai) {
        // máy chấp nhận hòa nếu đang lợi thế ít hơn nhiều, đơn giản: luôn từ chối
        room.drawOffer = null;
        return broadcast(ws.code, room);
      }
      if (room.drawOffer && room.drawOffer !== ws.side) {
        room.result = { type: 'draw' }; room.drawOffer = null;
      } else room.drawOffer = ws.side;
      return broadcast(ws.code, room);
    }
    if (msg.t === 'decline' && ws.side && room.drawOffer && room.drawOffer !== ws.side) {
      room.drawOffer = null;
      return broadcast(ws.code, room);
    }
    if (msg.t === 'gameover' && ws.side && !room.result && !room.flagged && (msg.winner === 'r' || msg.winner === 'b')) {
      room.think++;
      room.thinking = false;
      killEngine(room);
      room.result = { type: 'mate', winner: msg.winner };
      return broadcast(ws.code, room);
    }
    if (msg.t === 'reset' && ws.side) {
      // Chỉ bắt đầu ván mới khi server đã nhận trạng thái kết thúc.
      if (!room.result && !room.flagged) return broadcast(ws.code, room);
      room.think++; room.thinking = false; killEngine(room);
      room.moves = [];
      room.flagged = null; room.result = null; room.drawOffer = null;
      if (room.time) { room.clock = { r: room.time.base / 1000, b: room.time.base / 1000 }; room.turnStart = Date.now(); }
      return broadcast(ws.code, room);
    }
    if (msg.t === 'time' && ws.side === 'r' && room.moves.length === 0) {
      const key = cleanTime(msg.time);
      room.timeKey = key; room.time = TIME_PRESETS[key];
      room.clock = room.time ? { r: room.time.base / 1000, b: room.time.base / 1000 } : null;
      room.turnStart = Date.now(); room.flagged = null;
      return broadcast(ws.code, room);
    }
    if (msg.t === 'leave' && ws.code) {
      const code = ws.code, r = rooms.get(code), wasRed = ws.side === 'r';
      leave(ws); // remove khỏi clients, broadcast
      if (r && !r.ai) {
        if (wasRed && r.black && r.black !== '__ai__') r.red = r.black, r.black = null; // chuyển chủ phòng
        else if (wasRed && !r.black) r.red = null;
        else if (ws.side === 'b' || (!wasRed && r.black === null)) { if (r.black === token) r.black = null; }
        broadcast(code, r);
      }
      return;
    }
    if (msg.t === 'rules') {
      // chỉ chủ phòng (Đỏ) đổi luật, chỉ khi chưa đi nước nào và không phải phòng chơi với máy
      if (ws.side === 'r' && !room.ai && room.moves.length === 0) room.rules = cleanRules(msg.rules);
      return broadcast(ws.code, room);
    }
  });

  ws.on('close', () => leave(ws));
});

// Ping định kỳ để Cloudflare Tunnel không ngắt kết nối nhàn rỗi; dọn phòng cũ
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.clients.size === 0 && now - room.touched > (room.ai ? AI_TTL : ROOM_TTL)) {
      killEngine(room);
      rooms.delete(code);
    }
  }
}, 30000);

process.on('exit', () => { for (const room of rooms.values()) killEngine(room); });
process.on('SIGINT', () => process.exit(0));

server.listen(PORT, () => {
  console.log('Cờ tướng online chạy tại http://localhost:' + PORT);
  console.log(findEngine() ? 'Đã thấy engine Pikafish: ' + findEngine() : 'Chưa có engine Pikafish: chế độ chơi với máy chưa dùng được (xem README.md).');
});
