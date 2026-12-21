/**
 * Benchmark against a RUNNING stack (api + websocket [+ second websocket] + worker + mongo + redis).
 *
 *   MONGO_URI=mongodb://127.0.0.1:27017/syncgrid_bench AUTH_RATE_LIMIT=100000 pnpm local   # stack on a throwaway database
 *   WS_URL_2=ws://localhost:8082 pnpm tsx scripts/bench.ts       # WS_URL_2 optional: a second WebSocket instance
 *
 * The harness seeds 20k messages into the `syncgrid_bench` database of the `syncgrid_dev_mongo` container,
 * so run the stack against that database. The API needs a high AUTH_RATE_LIMIT. Results are printed as JSON at the end.
 * The load generator runs on the same machine as the system under test, so numbers are conservative.
 */
import WebSocket from 'ws';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';

const API = process.env.API_URL ?? 'http://localhost:5000/api';
const WS1 = process.env.WS_URL ?? 'ws://localhost:8080';
const WS2 = process.env.WS_URL_2 ?? '';
const SEED = Number(process.env.SEED_MESSAGES ?? 20000);
const run = Date.now().toString(36);
const results: Record<string, unknown> = {};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function pct(sorted: number[], p: number) {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}
function stats(samples: number[]) {
  const s = [...samples].sort((a, b) => a - b);
  const r = (n: number) => Math.round(n * 100) / 100;
  return {
    n: s.length,
    min: r(s[0]),
    mean: r(s.reduce((a, b) => a + b, 0) / s.length),
    p50: r(pct(s, 50)),
    p95: r(pct(s, 95)),
    p99: r(pct(s, 99)),
    max: r(s[s.length - 1]),
  };
}

async function http(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text() };
}

/** Closed-loop load: `conc` workers each issue requests back-to-back for `durationMs`. */
async function loadTest(name: string, conc: number, durationMs: number, fn: (i: number) => Promise<number>) {
  const lat: number[] = [];
  let errors = 0;
  const end = performance.now() + durationMs;
  const t0 = performance.now();
  let i = 0;
  await Promise.all(
    Array.from({ length: conc }, async () => {
      while (performance.now() < end) {
        const s = performance.now();
        try {
          const status = await fn(i++);
          if (status >= 400) errors++;
          else lat.push(performance.now() - s);
        } catch {
          errors++;
        }
      }
    }),
  );
  const secs = (performance.now() - t0) / 1000;
  const out = { concurrency: conc, rps: Math.round(lat.length / secs), errors, latencyMs: lat.length ? stats(lat) : null };
  console.log(`  ${name.padEnd(34)} c=${String(conc).padEnd(3)} ${String(out.rps).padStart(6)} rps  p50 ${out.latencyMs?.p50}  p95 ${out.latencyMs?.p95}  p99 ${out.latencyMs?.p99} ms  err ${errors}`);
  return out;
}

class Client {
  ws!: WebSocket;
  onFrame: (type: string, payload: any, t: number) => void = () => {};
  raw = 0; // counts frames without parsing (pure listeners)
  lite = false;
  closeCode?: number;
  static async connect(url: string, token: string) {
    const c = new Client();
    c.ws = new WebSocket(`${url}?token=${token}`);
    c.ws.on('message', (d) => {
      const t = performance.now();
      if (c.lite) {
        c.raw++;
        return;
      }
      const f = JSON.parse(d.toString());
      c.onFrame(f.type, f.payload, t);
    });
    c.ws.on('close', (code) => (c.closeCode = code));
    await new Promise<void>((res, rej) => {
      c.ws.once('open', res);
      c.ws.once('error', rej);
    });
    return c;
  }
  send(type: string, payload: unknown) {
    this.ws.send(JSON.stringify({ type, payload }));
  }
}

async function registerMany(n: number, conc = 8) {
  const users: { token: string; id: string; email: string }[] = [];
  const lat: number[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: conc }, async () => {
      while (next < n) {
        const k = next++;
        const email = `bench${k}.${run}@test.dev`;
        const s = performance.now();
        const r = await http('POST', '/auth/register', undefined, { name: `Bench User${k}`, email, password: 'password123' });
        lat.push(performance.now() - s);
        if (r.status !== 201) throw new Error(`register failed ${r.status} ${JSON.stringify(r.body)}`);
        users[k] = { token: r.body.token, id: r.body.user.id, email };
      }
    }),
  );
  return { users, lat };
}

async function main() {
  const sysStart = Date.now();
  // ───────────────────────── Setup
  console.log('\n▸ Setup: register users (bcrypt + JWT)');
  const N_USERS = 300;
  const { users, lat: regLat } = await registerMany(N_USERS, 4);
  results.register = { concurrency: 4, latencyMs: stats(regLat) };
  console.log('  register', results.register);

  const admin = users[0];
  const ws = await http('POST', '/workspaces', admin.token, { name: `Bench ${run}` });
  const wsId = ws.body.workspace?.id ?? ws.body.id;
  const code = ws.body.workspace?.inviteCode ?? ws.body.inviteCode;
  if (!wsId) throw new Error('workspace create: ' + JSON.stringify(ws.body));
  const joinLat: number[] = [];
  let jn = 1;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (jn < N_USERS) {
        const u = users[jn++];
        const s = performance.now();
        const r = await http('POST', '/workspaces/join', u.token, { code });
        joinLat.push(performance.now() - s);
        if (r.status >= 400) throw new Error('join failed ' + JSON.stringify(r.body));
      }
    }),
  );
  const chans = (await http('GET', `/workspaces/${wsId}/channels`, admin.token)).body;
  const general = (chans.channels ?? chans)[0];
  const chId: string = general.id;
  console.log(`  workspace ${wsId}, channel ${chId}, ${N_USERS} members`);

  // ───────────────────────── Seed history directly in MongoDB (realistic documents, 20k in the channel)
  console.log(`\n▸ Seed ${SEED} messages directly in MongoDB`);
  const mongoScript = `
    const d = db.getSiblingDB('syncgrid_bench');
    const ch = ObjectId('${chId}');
    const authors = ${JSON.stringify(users.slice(0, 50).map((u) => u.id))}.map((x) => ObjectId(x));
    const words = ['alpha','beta','gamma','delta','lorem','ipsum','dolor','sit','amet','deploy','review','standup','release','bug','fix'];
    const now = Date.now();
    let batch = [];
    for (let i = 0; i < ${SEED}; i++) {
      const t = new Date(now - (${SEED} - i) * 20000);
      const w = []; for (let k = 0; k < 12; k++) w.push(words[(i * 7 + k * 3) % words.length]);
      batch.push({ channelId: ch, authorId: authors[i % authors.length], authorName: 'Bench User' + (i % 50), content: w.join(' ') + (i % 50 === 0 ? ' needle' : ''),
        parentMessageId: null, attachmentIds: [], mentionedUserIds: [], reactions: [], deliveredTo: [], readBy: [], isEdited: false, isDeleted: false, createdAt: t, updatedAt: t, __v: 0 });
      if (batch.length === 1000) { d.messages.insertMany(batch); batch = []; }
    }
    if (batch.length) d.messages.insertMany(batch);
    print(d.messages.countDocuments({ channelId: ch }));`;
  const out = execFileSync('docker', ['exec', '-i', 'syncgrid_dev_mongo', 'mongosh', '--quiet'], { input: mongoScript }).toString().trim();
  console.log(`  messages in channel: ${out}`);
  await sleep(3000);

  // ───────────────────────── REST
  console.log('\n▸ REST latency (closed loop, keep-alive, 6 s per level, warm-up first)');
  const tk = admin.token;
  const msgsFirst = (await http('GET', `/channels/${chId}/messages?limit=50`, tk)).body;
  const midId = msgsFirst.messages[0].id; // oldest of newest page → deep-ish pagination cursor
  const endpoints: [string, () => Promise<number>][] = [
    ['GET /auth/me', async () => (await fetch(`${API}/auth/me`, { headers: { Authorization: `Bearer ${tk}` } }).then(drain)).status],
    ['GET /workspaces', async () => (await fetch(`${API}/workspaces`, { headers: { Authorization: `Bearer ${tk}` } }).then(drain)).status],
    ['GET /channels/:id/messages?limit=50', async () => (await fetch(`${API}/channels/${chId}/messages?limit=50`, { headers: { Authorization: `Bearer ${tk}` } }).then(drain)).status],
    ['GET …/messages?before=<cursor>&limit=50', async () => (await fetch(`${API}/channels/${chId}/messages?before=${midId}&limit=50`, { headers: { Authorization: `Bearer ${tk}` } }).then(drain)).status],
    ['GET /workspaces/:id/members (300)', async () => (await fetch(`${API}/workspaces/${wsId}/members`, { headers: { Authorization: `Bearer ${tk}` } }).then(drain)).status],
    ['GET /search?q=needle (text index)', async () => (await fetch(`${API}/search?q=needle&workspaceId=${wsId}`, { headers: { Authorization: `Bearer ${tk}` } }).then(drain)).status],
    ['GET /notifications', async () => (await fetch(`${API}/notifications?limit=20`, { headers: { Authorization: `Bearer ${tk}` } }).then(drain)).status],
    ['GET /workspaces/:id/analytics (agg.)', async () => (await fetch(`${API}/workspaces/${wsId}/analytics`, { headers: { Authorization: `Bearer ${tk}` } }).then(drain)).status],
  ];
  const rest: Record<string, unknown[]> = {};
  for (const [name, fn] of endpoints) {
    await loadTest('warmup', 4, 800, fn);
    rest[name] = [];
    for (const c of [1, 16, 64]) rest[name].push(await loadTest(name, c, 6000, fn));
  }
  // login = bcrypt compare (CPU-bound by design)
  const loginFn = (i: number) => http('POST', '/auth/login', undefined, { email: users[i % N_USERS].email, password: 'password123' }).then((r) => r.status);
  rest['POST /auth/login (bcrypt)'] = [];
  for (const c of [1, 8]) rest['POST /auth/login (bcrypt)'].push(await loadTest('POST /auth/login (bcrypt)', c, 6000, loginFn));
  results.rest = rest;

  // ───────────────────────── WebSocket
  const urlFor = (i: number) => (WS2 && i % 2 ? WS2 : WS1);
  const openMany = async (from: number, n: number, lat?: number[]) => {
    const out: Client[] = [];
    for (let b = 0; b < n; b += 50) {
      const cs = await Promise.all(
        Array.from({ length: Math.min(50, n - b) }, async (_, j) => {
          const s = performance.now();
          const c = await Client.connect(urlFor(from + b + j), users[from + b + j].token);
          lat?.push(performance.now() - s);
          return c;
        }),
      );
      out.push(...cs);
    }
    return out;
  };
  const closeAll = async (cs: Client[]) => {
    cs.forEach((c) => c.ws.close());
    await sleep(1500);
  };

  console.log('\n▸ WebSocket connections (JWT verify + revocation check + presence + subscribe)');
  const connLat: number[] = [];
  const all = await openMany(0, N_USERS, connLat);
  await sleep(2000);
  const h1 = await (await fetch(WS1.replace('ws', 'http') + '/health')).json();
  const h2 = WS2 ? await (await fetch(WS2.replace('ws', 'http') + '/health')).json() : null;
  results.wsConnect = { sockets: N_USERS, handshakeMs: stats(connLat), instance1: h1, instance2: h2 };
  console.log('  connect, 50-wide bursts:', JSON.stringify(stats(connLat)), '\n  health:', JSON.stringify(h1), JSON.stringify(h2));
  await closeAll(all);

  console.log('\n▸ WebSocket message latency (open loop, 10 msg/s from one sender; fan-out = every connected workspace member)');
  const fanout: Record<string, unknown> = {};
  for (const R of [1, 25, 100, 299]) {
    const cs = await openMany(0, R + 1);
    await sleep(1000);
    const sender = cs[0];
    const receivers = cs.slice(1);
    const ack: number[] = [];
    const recv: number[] = [];
    const sentAt = new Map<string, number>();
    let recvCount = 0;
    sender.onFrame = (type, p, t) => {
      if (type === 'NEW_MESSAGE' && sentAt.has(p.tempId)) ack.push(t - sentAt.get(p.tempId)!);
    };
    for (const c of receivers)
      c.onFrame = (type, p, t) => {
        if (type === 'NEW_MESSAGE' && typeof p.content === 'string' && p.content.startsWith('lat:')) {
          recv.push(t - Number(p.content.slice(4)));
          recvCount++;
        }
      };
    const MSGS = 200;
    for (let k = 0; k < MSGS; k++) {
      const now = performance.now();
      sentAt.set(`l${R}_${k}`, now);
      sender.send('SEND_MESSAGE', { channelId: chId, content: `lat:${now}`, tempId: `l${R}_${k}` });
      await sleep(100);
    }
    await sleep(2500);
    fanout[`receivers=${R}`] = { sendToAckMs: stats(ack), sendToReceiverMs: recv.length ? stats(recv) : null, delivered: `${recvCount}/${MSGS * R}` };
    console.log(`  R=${R}`, JSON.stringify(fanout[`receivers=${R}`]));
    await closeAll(cs);
  }
  results.wsLatency = fanout;

  console.log('\n▸ WebSocket sustained throughput (S sockets all chatting at 15 msg/s each in one channel; fan-out = S frames per message)');
  const tp: Record<string, unknown>[] = [];
  for (const S of [10, 30, 60, 100]) {
    const senders = await openMany(0, S);
    await sleep(1000);
    let acks = 0;
    let rl = 0;
    const lat: number[] = [];
    const sentAt = new Map<string, number>();
    let frames = 0;
    senders.forEach((c, si) => {
      c.onFrame = (type, p, t) => {
        if (type === 'NEW_MESSAGE') {
          frames++;
          if (typeof p.tempId === 'string' && p.tempId.startsWith(`t${S}_${si}_`)) {
            const st = sentAt.get(p.tempId);
            if (st !== undefined) {
              acks++;
              lat.push(t - st);
            }
          }
        }
        if (type === 'ERROR' && p.code === 'RATE_LIMITED') rl++;
      };
    });
    const DURATION = 10000;
    const rate = 15;
    const t0 = performance.now();
    let sentN = 0;
    await Promise.all(
      senders.map(async (c, si) => {
        let k = 0;
        while (performance.now() - t0 < DURATION) {
          const tick = performance.now();
          const id = `t${S}_${si}_${k++}`;
          sentAt.set(id, performance.now());
          c.send('SEND_MESSAGE', { channelId: chId, content: `tp ${id}`, tempId: id });
          sentN++;
          await sleep(Math.max(0, 1000 / rate - (performance.now() - tick)));
        }
      }),
    );
    const tEnd = performance.now();
    while (acks < sentN - rl && performance.now() - tEnd < 30000) await sleep(100);
    const secs = DURATION / 1000;
    const drainSecs = (performance.now() - tEnd) / 1000;
    const row = {
      senders: S,
      offeredMsgPerSec: Math.round(sentN / secs),
      ackedMsgPerSec: Math.round(acks / (secs + drainSecs)),
      acked: `${acks}/${sentN}`,
      rateLimited: rl,
      drainAfterStopSec: Math.round(drainSecs * 10) / 10,
      ackLatencyMs: lat.length ? stats(lat) : null,
      framesDeliveredPerSec: Math.round(frames / (secs + drainSecs)),
    };
    tp.push(row);
    console.log('  ', JSON.stringify(row));
    await closeAll(senders);
    await sleep(6000);
  }
  results.wsThroughput = tp;

  // ───────────────────────── Resource usage (REST while WS idle)
  results.runSeconds = Math.round((Date.now() - sysStart) / 1000);
  console.log('\n=== RESULTS_JSON ===');
  console.log(JSON.stringify(results, null, 2));
  process.exit(0);
}

async function drain(res: Response) {
  await res.arrayBuffer();
  return res;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
