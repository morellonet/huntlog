// A "cell signal" between the browser and the app: 127.0.0.1:9292 -> 127.0.0.1:9191.
// Control: GET http://127.0.0.1:9393/set?mode=up|down|blackhole&up=<kbps>&down=<kbps>&rtt=<ms>&cut=<bytes>
//  up        pass traffic (optionally rate-limited per direction and delayed)
//  down      refuse new connections and kill open ones (no signal)
//  blackhole accept connections but pass nothing (lie-fi: one bar, nothing gets through)
//  cut=N     in 'up' mode, kill a connection after N bytes have gone upstream (drop mid-upload)
import net from 'net';
import http from 'http';

const st = { mode: 'up', up: 0, down: 0, rtt: 0, cut: 0 };
const conns = new Set();
let stats = { conns: 0, upBytes: 0, downBytes: 0 };

// A paced, delayed pipe: kbps 0 = unlimited.
function pacer(dst, dir) {
  const q = [];
  let busy = false;
  const tick = () => {
    if (st.mode === 'blackhole') { setTimeout(tick, 100); return; }
    if (!q.length) { busy = false; return; }
    const kbps = st[dir];
    const now = Date.now();
    const head = q[0];
    if (head.at > now) { setTimeout(tick, head.at - now); return; }
    const budget = kbps ? Math.max(1, Math.floor((kbps * 1000 / 8) * 0.05)) : Infinity;
    const take = head.buf.subarray(0, Math.min(budget, head.buf.length));
    head.buf = head.buf.subarray(take.length);
    if (!head.buf.length) q.shift();
    if (!dst.destroyed) dst.write(take);
    stats[dir + 'Bytes'] += take.length;
    setTimeout(tick, kbps ? 50 : 0);
  };
  return (buf) => {
    q.push({ buf, at: Date.now() + st.rtt / 2 });
    if (!busy) { busy = true; tick(); }
  };
}

net.createServer((c) => {
  if (st.mode === 'down') return c.destroy();
  stats.conns++;
  const s = net.connect(9191, '127.0.0.1');
  const pair = { c, s };
  conns.add(pair);
  let sent = 0;
  const toServer = pacer(s, 'up'), toClient = pacer(c, 'down');
  c.on('data', (d) => {
    if (st.mode === 'blackhole') return; // swallowed
    sent += d.length;
    if (st.cut && sent > st.cut) { c.destroy(); s.destroy(); return; }
    toServer(d);
  });
  s.on('data', (d) => { if (st.mode !== 'blackhole') toClient(d); });
  const end = () => { c.destroy(); s.destroy(); conns.delete(pair); };
  c.on('error', end); s.on('error', end); c.on('close', end); s.on('close', end);
}).listen(9292, '127.0.0.1');

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/set') {
    for (const k of ['mode', 'up', 'down', 'rtt', 'cut']) if (u.searchParams.has(k)) st[k] = k === 'mode' ? u.searchParams.get(k) : +u.searchParams.get(k);
    if (st.mode === 'down') for (const p of conns) { p.c.destroy(); p.s.destroy(); }
  }
  if (u.pathname === '/reset-stats') stats = { conns: 0, upBytes: 0, downBytes: 0 };
  res.end(JSON.stringify({ ...st, ...stats, open: conns.size }));
}).listen(9393, '127.0.0.1');
console.log('netproxy ready');
