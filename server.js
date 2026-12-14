/* 3 Patti 7 online table server. Play chips only.
 * The server deals, keeps every hand secret and decides every result,
 * so players can't see each other's cards. */
'use strict';
const http = require('http');
const { WebSocketServer } = require('ws');
const TP = require('./engine.js');

const PORT = process.env.PORT || 8080;
const TURN_MS = 30000;          // time a player has to act
const AWAY_TURN_MS = 5000;      // time given to a disconnected player
const SIDE_MS = 15000;          // time to answer a side show
const BETWEEN_MS = 7000;        // pause between hands
const START_CHIPS = 10000;
const STAKE_MULT_LIMIT = 64;
const POT_MULT_LIMIT = 1024;
const BOOTS = [10, 50, 100, 500, 1000];
const BOT_NAMES = ['Aarav', 'Meera', 'Kabir', 'Zoya', 'Rohan', 'Isha', 'Vikram', 'Anaya', 'Dev', 'Tara', 'Arjun', 'Neha', 'Sameer', 'Priya', 'Kunal', 'Riya', 'Farhan', 'Sana', 'Nikhil', 'Pooja'];
const COLORS = ['#c0392b', '#2471a3', '#7d3c98', '#d68910', '#148f77', '#a93226', '#1f618d', '#b9770e', '#6c3483', '#117a65', '#c9a227'];
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ABORT = { abort: true };

const rooms = new Map();
let nextId = 1;

const rnd = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const cleanName = (s) => String(s || '').replace(/[<>&"'`]/g, '').trim().slice(0, 12) || 'Player';

// ---------------- rooms & players ----------------
function genCode() {
  let c;
  do { c = ''; for (let i = 0; i < 5; i++) c += pick(CODE_CHARS); } while (rooms.has(c));
  return c;
}
function newRoom(boot) {
  const room = {
    code: genCode(), boot: BOOTS.includes(boot) ? boot : 100, seats: [null, null, null, null, null, null, null],
    hostId: null, phase: 'lobby', running: false, closed: false, handNo: 0, dealer: -1, pot: 0, stake: 0,
    turnSeat: -1, turnEnds: 0, turnTotal: TURN_MS, waiting: null, sideWait: null, closeTimer: null, timers: new Set()
  };
  rooms.set(room.code, room);
  return room;
}
function blankHand(p) {
  Object.assign(p, { inHand: false, cards: [], seen: false, folded: false, allIn: false, spent: 0, revealed: false, peek: new Set(), blindTurns: 0, seenTurns: 0 });
  return p;
}
function makeHuman(name, token, seat) {
  return blankHand({ id: nextId++, token, name: cleanName(name), isBot: false, ws: null, connected: true, chips: START_CHIPS, color: COLORS[seat % COLORS.length], seat, leaving: false, awaySince: 0 });
}
function makeBot(room, seat) {
  const used = room.seats.filter(Boolean).map((p) => p.name);
  const name = pick(BOT_NAMES.filter((n) => !used.includes(n)));
  return blankHand({ id: nextId++, token: null, name, isBot: true, connected: true, chips: Math.round(rnd(room.boot * 60, room.boot * 200) / 10) * 10, color: pick(COLORS), seat, aggr: rnd(0.85, 1.2), leaving: false });
}
const seated = (room) => room.seats.filter(Boolean);
const humans = (room) => seated(room).filter((p) => !p.isBot);
const alive = (room) => seated(room).filter((p) => p.inHand && !p.folded);
const canAct = (p) => p.inHand && !p.folded && !p.allIn;
const isAlive = (p) => p.inHand && !p.folded;
function nextSeat(room, from, test) {
  for (let k = 1; k <= 7; k++) { const i = (from + k + 7) % 7, p = room.seats[i]; if (p && test(p)) return i; }
  return -1;
}
function prevSeat(room, from, test) {
  for (let k = 1; k <= 7; k++) { const i = (from - k + 7) % 7, p = room.seats[i]; if (p && test(p)) return i; }
  return -1;
}
const maxStake = (room) => room.boot * STAKE_MULT_LIMIT;
const callAmt = (room, p) => room.stake * (p.seen ? 2 : 1);
const canRaise = (room) => room.stake < maxStake(room);
function sideTarget(room, p) {
  if (!p.seen || alive(room).length < 3) return null;
  const i = prevSeat(room, p.seat, isAlive);
  const t = i >= 0 ? room.seats[i] : null;
  return t && t.seen && !t.allIn && t !== p ? t : null;
}

// ---------------- messaging ----------------
function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function canSee(room, viewer, p) {
  if (p.revealed) return true;
  if (viewer === p) return p.seen || room.phase !== 'hand';
  return p.peek.has(viewer.id);
}
function snapshot(room, viewer) {
  return {
    t: 'state', code: room.code, you: viewer.seat, isHost: viewer.id === room.hostId, boot: room.boot,
    phase: room.phase, handNo: room.handNo, dealer: room.dealer, pot: room.pot, stake: room.stake || room.boot,
    turnSeat: room.phase === 'hand' ? room.turnSeat : -1,
    turnLeft: room.turnSeat >= 0 ? Math.max(0, room.turnEnds - Date.now()) : 0, turnTotal: room.turnTotal,
    players: room.seats.map((p) => p && {
      name: p.name, isBot: p.isBot, connected: p.connected, isHost: p.id === room.hostId, chips: p.chips, color: p.color,
      inHand: p.inHand, seen: p.seen, folded: p.folded, allIn: p.allIn, spent: p.spent,
      cards: p.inHand ? p.cards.map((c) => (canSee(room, viewer, p) ? c : null)) : []
    })
  };
}
function broadcastState(room) { humans(room).forEach((p) => send(p.ws, snapshot(room, p))); }
function emit(room, ev) { const m = Object.assign({ t: 'ev' }, ev); humans(room).forEach((p) => send(p.ws, m)); }
function say(room, text) { emit(room, { k: 'msg', text }); }

function sleep(room, ms) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => { room.timers.delete(t); room.closed ? rej(ABORT) : res(); }, ms);
    room.timers.add(t);
  });
}

// ---------------- game flow ----------------
function cleanup(room) {
  for (let i = 0; i < 7; i++) {
    const p = room.seats[i];
    if (!p) continue;
    if (p.leaving || (!p.isBot && !p.connected && Date.now() - p.awaySince > 120000)) {
      room.seats[i] = null; say(room, p.name + ' left the table'); continue;
    }
    if (p.isBot && p.chips < room.boot * 10) {
      const nb = makeBot(room, i); room.seats[i] = nb; say(room, p.name + ' left. ' + nb.name + ' sits down.');
    } else if (!p.isBot && p.chips < room.boot) {
      p.chips = START_CHIPS; say(room, p.name + ' got a free refill of ' + START_CHIPS.toLocaleString('en-IN') + ' chips');
    }
  }
  ensureHost(room);
}
function ensureHost(room) {
  const hs = humans(room);
  if (!hs.find((p) => p.id === room.hostId)) {
    const nh = hs.find((p) => p.connected) || hs[0];
    room.hostId = nh ? nh.id : null;
    if (nh) say(room, nh.name + ' is now the host');
  }
}

async function runLoop(room) {
  if (room.running) return;
  room.running = true;
  try {
    while (!room.closed) {
      cleanup(room);
      const ps = seated(room);
      if (ps.length < 2 || !ps.some((p) => !p.isBot && p.connected)) {
        room.phase = 'lobby'; say(room, 'Not enough players. Waiting for the host to start.'); broadcastState(room);
        break;
      }
      await playHand(room);
      room.phase = 'between'; room.turnSeat = -1;
      broadcastState(room);
      await sleep(room, BETWEEN_MS);
    }
  } catch (e) {
    if (e !== ABORT) console.error(e);
  } finally {
    room.running = false;
  }
}

function pay(room, p, amt) {
  if (amt >= p.chips) { amt = p.chips; p.allIn = true; }
  p.chips -= amt; room.pot += amt; p.spent += amt;
  return amt;
}

async function playHand(room) {
  room.handNo++;
  seated(room).forEach((p) => { blankHand(p); p.inHand = true; });
  room.phase = 'hand'; room.pot = 0; room.stake = room.boot; room.turnSeat = -1;
  room.dealer = nextSeat(room, room.dealer, () => true);
  const order = [];
  let idx = room.dealer;
  for (let k = 0; k < seated(room).length; k++) { idx = nextSeat(room, idx, () => true); order.push(room.seats[idx]); }
  order.forEach((p) => pay(room, p, room.boot));
  const deck = TP.shuffle(TP.newDeck());
  for (let r = 0; r < 3; r++) order.forEach((p) => p.cards.push(deck.pop()));
  emit(room, { k: 'deal', order: order.map((p) => p.seat), handNo: room.handNo });
  broadcastState(room);
  await sleep(room, 900 + order.length * 3 * 90);

  let turn = nextSeat(room, room.dealer, canAct);
  for (;;) {
    const al = alive(room);
    if (al.length === 1) return finish(room, al, null);
    if (room.pot >= room.boot * POT_MULT_LIMIT) { say(room, 'Pot limit reached. Showdown!'); await sleep(room, 900); return showdown(room, al, null); }
    if (al.filter((p) => !p.allIn).length <= 1) { say(room, 'All in. Showdown!'); await sleep(room, 700); return showdown(room, al, null); }
    if (turn < 0 || !room.seats[turn] || !canAct(room.seats[turn])) turn = nextSeat(room, turn < 0 ? room.dealer : turn, canAct);
    if (turn < 0) return showdown(room, al, null);

    const p = room.seats[turn];
    room.turnSeat = turn;
    room.turnTotal = p.isBot ? 2000 : (p.connected ? TURN_MS : AWAY_TURN_MS);
    room.turnEnds = Date.now() + room.turnTotal;
    broadcastState(room);
    const act = p.isBot ? await botTurn(room, p) : await humanTurn(room, p);
    if (room.closed) throw ABORT;
    const ended = await applyAction(room, p, act);
    room.turnSeat = -1;
    broadcastState(room);
    if (ended) return;
    turn = nextSeat(room, p.seat, canAct);
    await sleep(room, 250);
  }
}

function humanTurn(room, p) {
  return new Promise((res) => {
    const done = (a) => { clearTimeout(timer); room.waiting = null; res(a); };
    const timer = setTimeout(() => { say(room, p.name + ' ran out of time'); done({ type: 'pack' }); }, room.turnTotal);
    room.waiting = { seat: p.seat, done };
  });
}

async function botTurn(room, p) {
  await sleep(room, rnd(650, 1500));
  const n = alive(room).length;
  const pressure = Math.log2(Math.max(1, room.stake / room.boot));
  if (!p.seen) {
    p.blindTurns++;
    const seeChance = 0.2 + 0.18 * p.blindTurns + (pressure >= 3 ? 0.3 : 0) + (callAmt(room, p) * 2 > p.chips ? 1 : 0);
    if (Math.random() < seeChance) {
      p.seen = true; emit(room, { k: 'bubble', seat: p.seat, text: 'Seen' }); broadcastState(room);
      await sleep(room, rnd(500, 900));
    } else {
      if (n === 2 && p.blindTurns > 3 && Math.random() < 0.2) return { type: 'show' };
      return (canRaise(room) && Math.random() < 0.12 * p.aggr) ? { type: 'raise' } : { type: 'call' };
    }
  }
  const s = TP.strength(p.cards);
  const e = s * p.aggr + rnd(-0.06, 0.06);
  let need = Math.min(0.9, 0.3 + 0.07 * pressure + 0.025 * Math.max(0, n - 2));
  if (callAmt(room, p) >= p.chips) need = Math.max(need, 0.75);
  p.seenTurns++;
  if (e < need) return (Math.random() < 0.07 * p.aggr && pressure < 4) ? { type: 'call' } : { type: 'pack' };
  if (n === 2) {
    const showChance = (e > 0.92 ? 0.15 : 0.2) + 0.12 * p.seenTurns + (pressure >= 4 ? 0.3 : 0);
    if (Math.random() < showChance) return { type: 'show' };
  } else if (sideTarget(room, p) && e < 0.75 && Math.random() < 0.3) return { type: 'side' };
  if (canRaise(room) && ((e > 0.8 && Math.random() < 0.45) || Math.random() < 0.04 * p.aggr)) return { type: 'raise' };
  return { type: 'call' };
}

function askSide(room, from, t) {
  if (t.isBot) {
    return sleep(room, rnd(700, 1300)).then(() => TP.strength(t.cards) > 0.6 || Math.random() < 0.25);
  }
  return new Promise((res) => {
    const ms = t.connected ? SIDE_MS : 2000;
    const done = (ok) => { clearTimeout(timer); room.sideWait = null; send(t.ws, { t: 'sideClose' }); res(!!ok); };
    const timer = setTimeout(() => done(false), ms);
    room.sideWait = { seat: t.seat, done };
    send(t.ws, { t: 'sideAsk', from: from.seat, name: from.name, ms });
  });
}

const fmt = (n) => Math.round(n).toLocaleString('en-IN');
async function applyAction(room, p, act) {
  const n = alive(room).length;
  let type = act && act.type;
  if (!['pack', 'call', 'raise', 'show', 'side'].includes(type)) type = 'pack';
  if (type === 'raise' && !canRaise(room)) type = 'call';
  if (type === 'show' && n !== 2) type = 'call';
  if (type === 'side' && !sideTarget(room, p)) type = 'call';
  let amt;
  if (type === 'pack') {
    p.folded = true; emit(room, { k: 'pack', seat: p.seat }); say(room, p.name + ' packs');
    return false;
  }
  if (type === 'call') {
    amt = pay(room, p, callAmt(room, p));
    emit(room, { k: 'bet', seat: p.seat, text: (p.allIn ? 'All in ' : p.seen ? 'Chaal ' : 'Blind ') + fmt(amt) });
    return false;
  }
  if (type === 'raise') {
    room.stake = Math.min(room.stake * 2, maxStake(room));
    amt = pay(room, p, callAmt(room, p));
    emit(room, { k: 'bet', seat: p.seat, text: (p.allIn ? 'All in ' : 'Raise ') + fmt(amt) });
    say(room, p.name + ' raises. Stake is now ' + fmt(room.stake));
    return false;
  }
  if (type === 'show') {
    amt = pay(room, p, callAmt(room, p));
    emit(room, { k: 'bet', seat: p.seat, text: 'Show ' + fmt(amt) });
    say(room, p.name + ' asks for a show');
    broadcastState(room);
    await sleep(room, 800);
    await showdown(room, alive(room), p);
    return true;
  }
  // side show
  const t = sideTarget(room, p);
  amt = pay(room, p, callAmt(room, p));
  emit(room, { k: 'bet', seat: p.seat, text: 'Side show ' + fmt(amt) });
  say(room, p.name + ' asks ' + t.name + ' for a side show');
  room.turnSeat = -1;
  broadcastState(room);
  const ok = await askSide(room, p, t);
  if (room.closed) throw ABORT;
  if (!ok || t.folded) {
    emit(room, { k: 'bubble', seat: t.seat, text: 'Declined' }); say(room, t.name + ' declines the side show');
    await sleep(room, 700);
    return false;
  }
  emit(room, { k: 'bubble', seat: t.seat, text: 'Accepted' });
  p.peek.add(t.id); t.peek.add(p.id);
  broadcastState(room);
  const loser = TP.compare(p.cards, t.cards) > 0 ? t : p; // tie: the player who asked packs
  await sleep(room, 2600);
  p.peek.delete(t.id); t.peek.delete(p.id);
  loser.folded = true;
  emit(room, { k: 'pack', seat: loser.seat, text: 'Lost side show' });
  say(room, 'Side show: ' + loser.name + ' packs');
  broadcastState(room);
  await sleep(room, 800);
  return false;
}

async function showdown(room, list, requester) {
  list.forEach((p) => { p.revealed = true; });
  broadcastState(room);
  await sleep(room, 1200);
  let best = null, winners = [];
  list.forEach((p) => {
    const sc = TP.evaluate(p.cards).score;
    if (best === null || sc > best) { best = sc; winners = [p]; } else if (sc === best) winners.push(p);
  });
  if (winners.length > 1 && requester && winners.includes(requester)) winners = winners.filter((w) => w !== requester);
  finish(room, winners, list);
}

function finish(room, winners, shown) {
  const pot = room.pot;
  const share = Math.floor(pot / winners.length);
  winners.forEach((w, i) => { w.chips += share + (i === 0 ? pot - share * winners.length : 0); });
  room.pot = 0; room.turnSeat = -1; room.phase = 'between';
  broadcastState(room);
  emit(room, { k: 'result', winners: winners.map((w) => w.seat), shown: shown ? shown.map((p) => p.seat) : null, pot, next: BETWEEN_MS });
}

// ---------------- client messages ----------------
function attach(ws, room, p) {
  if (p.ws && p.ws !== ws) { send(p.ws, { t: 'error', msg: 'You joined from another device', fatal: true }); try { p.ws.close(); } catch (e) { } }
  p.ws = ws; p.connected = true; p.awaySince = 0;
  ws.room = room; ws.player = p;
  if (room.closeTimer) { clearTimeout(room.closeTimer); room.closeTimer = null; }
  send(ws, { t: 'joined', code: room.code, seat: p.seat });
  broadcastState(room);
}

function removeHuman(room, p) {
  if (room.phase === 'hand' && p.inHand) {
    p.leaving = true;
    if (!p.folded) { p.folded = true; emit(room, { k: 'pack', seat: p.seat }); }
    if (room.waiting && room.waiting.seat === p.seat) room.waiting.done({ type: 'pack' });
    if (room.sideWait && room.sideWait.seat === p.seat) room.sideWait.done(false);
  } else {
    room.seats[p.seat] = null;
  }
  p.ws = null; p.connected = false;
  say(room, p.name + ' left the table');
  ensureHost(room);
  if (!humans(room).some((h) => h.connected && !h.leaving)) closeRoom(room);
  else broadcastState(room);
}

function closeRoom(room) {
  room.closed = true;
  room.timers.forEach((t) => clearTimeout(t)); room.timers.clear();
  if (room.waiting) room.waiting.done({ type: 'pack' });
  if (room.sideWait) room.sideWait.done(false);
  rooms.delete(room.code);
}

function handle(ws, m) {
  if (m.t === 'create') {
    if (ws.room) return;
    const room = newRoom(+m.boot);
    const p = makeHuman(m.name, String(m.token || ''), 0);
    room.seats[0] = p; room.hostId = p.id;
    attach(ws, room, p);
    say(room, 'Table ' + room.code + ' created. Share the code with your friends.');
    return;
  }
  if (m.t === 'join') {
    if (ws.room) return;
    const room = rooms.get(String(m.code || '').toUpperCase().trim());
    if (!room) return send(ws, { t: 'error', msg: 'No table with that code. Check the code and try again.' });
    const token = String(m.token || '');
    const existing = token && humans(room).find((p) => p.token === token && !p.leaving);
    if (existing) { attach(ws, room, existing); return; }
    const seat = room.seats.findIndex((s) => !s);
    if (seat < 0) return send(ws, { t: 'error', msg: 'That table is full (7 players).' });
    const p = makeHuman(m.name, token, seat);
    room.seats[seat] = p;
    attach(ws, room, p);
    say(room, p.name + ' joined the table');
    return;
  }
  const room = ws.room, p = ws.player;
  if (!room || !p || room.closed) return;
  const isHost = p.id === room.hostId;
  switch (m.t) {
    case 'addBot': {
      if (!isHost) return;
      const seat = Number.isInteger(m.seat) && m.seat >= 0 && m.seat < 7 && !room.seats[m.seat] ? m.seat : room.seats.findIndex((s) => !s);
      if (seat < 0) return;
      room.seats[seat] = makeBot(room, seat);
      say(room, room.seats[seat].name + ' (computer) sits down');
      broadcastState(room);
      return;
    }
    case 'fillBots':
      if (!isHost) return;
      for (let i = 0; i < 7; i++) if (!room.seats[i]) room.seats[i] = makeBot(room, i);
      broadcastState(room);
      return;
    case 'removeBots':
      if (!isHost) return;
      for (let i = 0; i < 7; i++) {
        const b = room.seats[i];
        if (b && b.isBot) {
          if (room.phase === 'hand' && b.inHand) { b.leaving = true; if (!b.folded) { b.folded = true; emit(room, { k: 'pack', seat: i }); } }
          else room.seats[i] = null;
        }
      }
      broadcastState(room);
      return;
    case 'start':
      if (!isHost || room.running) return;
      if (seated(room).length < 2) return send(ws, { t: 'error', msg: 'You need at least 2 players. Add a computer player or wait for friends.' });
      runLoop(room);
      return;
    case 'see':
      if (room.phase === 'hand' && p.inHand && !p.folded && !p.seen) {
        p.seen = true; emit(room, { k: 'bubble', seat: p.seat, text: 'Seen' }); broadcastState(room);
      }
      return;
    case 'act':
      if (room.waiting && room.waiting.seat === p.seat) room.waiting.done({ type: m.type });
      return;
    case 'sideAnswer':
      if (room.sideWait && room.sideWait.seat === p.seat) room.sideWait.done(!!m.ok);
      return;
    case 'leave':
      ws.room = null; ws.player = null;
      removeHuman(room, p);
      return;
  }
}

function onClose(ws) {
  const room = ws.room, p = ws.player;
  if (!room || !p || p.ws !== ws) return;
  p.connected = false; p.ws = null; p.awaySince = Date.now();
  if (room.waiting && room.waiting.seat === p.seat) {
    // give them a few seconds to come back before packing for them
    const w = room.waiting;
    room.turnEnds = Math.min(room.turnEnds, Date.now() + AWAY_TURN_MS);
    setTimeout(() => { if (room.waiting === w && !p.connected) w.done({ type: 'pack' }); }, AWAY_TURN_MS);
  }
  if (room.sideWait && room.sideWait.seat === p.seat) room.sideWait.done(false);
  ensureHost(room);
  broadcastState(room);
  if (!humans(room).some((h) => h.connected)) {
    room.closeTimer = setTimeout(() => { if (!humans(room).some((h) => h.connected)) closeRoom(room); }, 5 * 60000);
  }
}

// ---------------- server ----------------
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
  res.end('3 Patti 7 server is running. Open tables: ' + rooms.size + '\n');
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });
wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (data) => {
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    try { handle(ws, m); } catch (e) { console.error(e); send(ws, { t: 'error', msg: 'Server error' }); }
  });
  ws.on('close', () => onClose(ws));
});
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false; ws.ping();
  });
}, 25000);
server.listen(PORT, () => console.log('3 Patti 7 server listening on port ' + PORT));
