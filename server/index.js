// worktime 공유 API.
//
// 계정도 로그인도 없다. 팀 주소(teamId)와 열쇠(joinKey)는 클라이언트가
// 회사 열쇠와 부서로부터 계산해 온다 (lib/team.js 의 derive 참고).
// 서버는 그게 어떻게 나온 값인지 모른 채 "이 주소에 이 열쇠" 만 확인한다 —
// 회사 열쇠도, 그룹웨어 토큰도 여기로 오지 않는다.
//
// worktime.goorm.io 는 인터넷에서 닿으므로 열쇠 없는 접근은 전부 막는다.
//
//   PUT  /api/teams/:id                  { joinKey, name? } → 있으면 확인, 없으면 생성
//                                        name 을 보내면 이름이 바뀐다 (모두에게 보인다)
//   GET  /api/teams/:id?k=<joinKey>                      → { name, members[] }
//   PUT  /api/teams/:id/me?k=<joinKey>   { id, writeKey, name, ... }
//   DELETE /api/teams/:id/me?k=<joinKey> { id, writeKey }
//
//   POST /api/feedback                    { text, name?, dept?, ver? }
//   GET    /api/feedback?k=<FEEDBACK_KEY>              → { items[] }  관리자만
//   DELETE /api/feedback?k=…&at=<ts>  또는 &all=1       읽고 처리한 것 지우기
//   SLACK_WEBHOOK 이 있으면 요청이 올 때마다 거기로도 쏜다 (DM 받기용).
//
//   POST /api/ping                        { u, v, p }  사용 중 신호. 기기마다 무작위 ID, 하루 한 번
//   GET  /api/usage?k=<FEEDBACK_KEY>                   → { d1, d7, d30, ... }  관리자만
//
//   GET  /api/me?u=<selfId>&k=<writeKey>              → { rooms[], at }
//   PUT  /api/me?u=<selfId>&k=<writeKey>  { rooms[], at }
//
// /api/me 는 기기 간 방 목록 맞추기다. selfId·writeKey 는 사번에서 나오므로
// 같은 사람의 PC 와 폰이 같은 값을 계산한다 — 맞출 거리가 따로 필요 없다.
//
// writeKey 는 각자 브라우저에서 만든 값이고 서버 밖으로 나가지 않는다 —
// 자기 칸만 갱신할 수 있게 하는 용도다.
'use strict';
const http = require('http');
const crypto = require('crypto');
const { Store, MAX_ROOMS } = require('./store');

const PORT = Number(process.env.PORT || 8081);
// 개선 요청을 읽는 열쇠. 안 주면 읽기가 아예 막힌다 — 받기만 한다.
const FEEDBACK_KEY = String(process.env.FEEDBACK_KEY || '');
// 개선 요청이 오면 여기로도 쏜다. 안 주면 안 쏜다 — 저장만 한다.
// 슬랙 Incoming Webhook 과 Workflow Builder 웹훅 둘 다 받을 수 있게 보낸다
// (전자는 text 를, 후자는 이름 붙은 칸을 읽는다).
const SLACK_WEBHOOK = String(process.env.SLACK_WEBHOOK || '');

async function notifySlack(item) {
  if (!SLACK_WEBHOOK) return;
  const who = [item.name, item.dept].filter(Boolean).join(' · ') || '이름 없음';
  const head = `개선 요청 — ${who}${item.ver ? ` (v${item.ver})` : ''}`;
  // 슬랙 웹훅 트리거는 선언한 변수가 본문에 없으면 거절한다. 빈 값도 위험하니
  // 자리를 비우지 않는다 — 부서를 못 읽은 사람 때문에 알림이 통째로 날아가면 안 된다.
  const body = {
    text: `${head}\n${item.text}`,       // 변수를 하나만 쓸 거면 이것만 끼우면 된다
    name: item.name || '이름 없음',
    dept: item.dept || '-',
    ver: item.ver || '-',
    message: item.text,
  };
  // 보내는 쪽을 붙잡아 두면 안 된다. 실패해도 저장은 이미 끝났다.
  const t = AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined;
  try {
    const res = await fetch(SLACK_WEBHOOK, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: t,
    });
    if (!res.ok) console.error('[slack] 실패:', res.status);
  } catch (e) {
    console.error('[slack] 실패:', e.message);
  }
}
const DATA = process.env.DATA_FILE || '/data/teams.json';
const store = new Store(DATA);

// 팀 생성만 IP 단위로 제한한다. 인터넷에 열려 있어서, 안 막으면 아무나 MAX_TEAMS 를
// 채워 남이 팀을 못 만들게 할 수 있다. 읽기·쓰기는 키가 있어야 하므로 제외.
// 사무실이 한 공인 IP 를 쓰면 동료들 것까지 한 계정으로 합산된다. 10회는
// 팀 주소 규칙을 한 번 바꾸거나 방 몇 개 만들면 바로 넘는다(실제로 넘었다).
// 팀·방은 한 번 만들면 계속 쓰므로 평상시 생성은 0에 가깝다. 넉넉히 둔다.
const CREATE_PER_HOUR = 60;
// 개선 요청. 사람이 손으로 적는 것이라 자주 보낼 일이 없다.
const FEEDBACK_PER_HOUR = 20;
// 사용 중 신호. 기기당 하루 한 번이지만 사무실은 공인 IP 하나를 같이 쓴다.
const PING_PER_HOUR = 600;
// 키를 틀리는 건 정상 사용에서 거의 없는 일이다. 반복되면 찍어 보는 중이다.
// 키가 18바이트라 맞힐 가능성은 없지만, 두들기는 것 자체를 막는다.
// 생성이 막히면 그 방 조회가 "없는 방" 이 되어 이 계정까지 갉아먹는다.
// 한쪽이 막혔다고 읽기까지 막히면 안 되므로 여유를 둔다.
const BAD_KEY_PER_HOUR = 120;

const buckets = { create: new Map(), badKey: new Map(), feedback: new Map(), ping: new Map() };
function tooMany(kind, ip, limit) {
  const m = buckets[kind];
  const now = Date.now(), hour = 60 * 60 * 1000;
  if (m.size > 5000) m.clear();                // 메모리가 무한정 늘지 않게
  const list = (m.get(ip) || []).filter((t) => now - t < hour);
  list.push(now);
  m.set(ip, list);
  return list.length > limit;
}
// ALB 뒤라서 remoteAddress 는 전부 ALB 주소다. 실제 클라이언트는 XFF 맨 앞.
const clientIp = (req) =>
  String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
  req.socket.remoteAddress || '?';
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// 키 비교는 길이에 따라 빨리 끝나면 안 된다. 앞자리부터 맞춰 나가는 공격을 막는다.
function timingSafeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  if (x.length !== y.length) { crypto.timingSafeEqual(y, y); return false; }
  return crypto.timingSafeEqual(x, y);
}

// 확장(chrome-extension://…)과 웹앱 양쪽에서 부른다. 출처가 제각각이라 열어 두되,
// 자격증명은 안 쓴다(키가 본문·쿼리로 오므로 쿠키가 필요 없다).
function cors(res, origin) {
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Max-Age', '600');
  res.setHeader('Vary', 'Origin');
}

// 팀이 없을 때와 열쇠가 틀렸을 때를 한 곳에서 같은 응답으로 돌려준다 —
// 열쇠 없이 팀 존재 여부를 알아낼 수 없게. 반복해서 틀리면 막는다.
const badKey = (req, res) =>
  (tooMany('badKey', clientIp(req), BAD_KEY_PER_HOUR)
    ? send(res, 429, { error: '잠시 후 다시 시도해 주세요' })
    : send(res, 403, { error: '접근할 수 없습니다' }));

const send = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

function readBody(req, limit = 8 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = []; let over = false;
    req.on('data', (c) => {
      if (over) return;
      n += c.length;
      // 끊지 않고 마저 받아 넘긴다. 연결을 죽이면 클라이언트는 이유를 못 본다.
      if (n > limit) { over = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) { const e = new Error('본문이 너무 큽니다'); e.code = 413; return reject(e); }
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(new Error('JSON 이 아닙니다')); }
    });
    req.on('error', reject);
  });
}

// 게시 내용은 우리가 정한 모양으로만 받는다. 남이 보낸 것을 그대로 저장하지 않는다.
function sanitize(b) {
  const num = (v) => (Number.isFinite(v) ? Math.round(v) : null);
  return {
    id: str(b.id, 64),
    writeKey: str(b.writeKey, 64),
    name: str(b.name, 24),
    dept: str(b.dept, 40),
    // 공유 범위는 보내는 쪽이 정한다. 없으면 없는 대로 둔다.
    outAt: str(b.outAt, 5) || null,        // 예상 퇴근 "18:30"
    inAt: str(b.inAt, 5) || null,          // 출근
    workedMin: num(b.workedMin),           // 오늘 인정근무
    leftMin: num(b.leftMin),               // 퇴근까지 남은
    monthLeftMin: num(b.monthLeftMin),     // 이번 달 남은
    leaveNm: str(b.leaveNm, 20) || null,   // 휴가면 그 이름
    done: !!b.done,                        // 실제 퇴근 타각을 찍었는지
    brkMin: num(b.brkMin),                 // 보는 쪽이 경과를 시계로 계산할 때 쓴다
  };
}

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  cors(res, req.headers.origin);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // ALB 의 healthcheck-path 는 인그레스 하나에 하나뿐이라 웹(/healthz)과 같은 길을 쓴다.
  if (url.pathname === '/api/healthz' || url.pathname === '/healthz') {
    return send(res, 200, { ok: true });
  }

  // ── 사용 중 신호 ──────────────────────────────────────────────────
  if (url.pathname === '/api/ping' && req.method === 'POST') {
    if (tooMany('ping', clientIp(req), PING_PER_HOUR)) return send(res, 429, { error: 'too many' });
    let b;
    try { b = await readBody(req, 1024); } catch (e) { return send(res, 400, { error: 'bad request' }); }
    const u = str(b.u, 64);
    if (!/^[\w-]{16,64}$/.test(u)) return send(res, 400, { error: 'bad request' });
    const p = ['ext', 'web', 'apk'].includes(b.p) ? b.p : '?';
    const ok = store.ping(u, str(b.v, 16), p);
    return send(res, ok ? 200 : 409, { ok });
  }
  if (url.pathname === '/api/usage' && req.method === 'GET') {
    const k = str(url.searchParams.get('k'), 64);
    if (!(FEEDBACK_KEY && timingSafeEq(k, FEEDBACK_KEY))) return badKey(req, res);
    return send(res, 200, store.usage());
  }

  // ── 개선 요청 ──────────────────────────────────────────────────────
  if (url.pathname === '/api/feedback') {
    if (req.method === 'POST') {
      if (tooMany('feedback', clientIp(req), FEEDBACK_PER_HOUR)) {
        return send(res, 429, { error: '잠시 후 다시 시도해 주세요' });
      }
      const b = await readBody(req);
      const text = str(b.text, 1000).trim();
      if (!text) return send(res, 400, { error: '내용을 적어 주세요' });
      const name = str(b.name, 24).trim();
      // 이름이 없으면 로그인이 안 된 화면에서 보낸 것이다. 누군지 모르면 되물을 수 없다.
      // 화면은 고치지 않는다 — 확장·웹앱 모두 서버의 error 문구를 그대로 띄운다.
      if (!name) return send(res, 400, { error: '그룹웨어 로그인이 확인되지 않아 보낼 수 없습니다. gw.goorm.io 에 로그인한 뒤 다시 보내 주세요.' });
      const item = { at: Date.now(), text,
        name, dept: str(b.dept, 40), ver: str(b.ver, 16) };
      const n = store.addFeedback(item);
      notifySlack(item);          // 기다리지 않는다
      return send(res, 200, { ok: true, count: n });
    }
    // 읽기·지우기는 열쇠가 있어야 한다. 열쇠를 안 걸어 두면 아무나 남이 보낸
    // 글을 읽는다 — 그래서 열쇠가 없으면 아예 막는다.
    const k = str(url.searchParams.get('k'), 64);
    const admin = FEEDBACK_KEY && timingSafeEq(k, FEEDBACK_KEY);

    if (req.method === 'GET') {
      if (!admin) return badKey(req, res);
      return send(res, 200, { items: store.feedback() });
    }
    if (req.method === 'DELETE') {
      if (!admin) return badKey(req, res);
      // at 하나만 지우거나, all=1 로 전부 비운다.
      const at = Number(url.searchParams.get('at'));
      const all = url.searchParams.get('all') === '1';
      if (!all && !Number.isFinite(at)) return send(res, 400, { error: 'at 또는 all=1 이 필요합니다' });
      return send(res, 200, { ok: true, removed: store.dropFeedback(all ? null : at) });
    }
    return send(res, 405, { error: 'method not allowed' });
  }

  // ── 기기 간 방 목록 ────────────────────────────────────────────────
  if (url.pathname === '/api/me') {
    const id = str(url.searchParams.get('u'), 64);
    const key = str(url.searchParams.get('k'), 64);
    if (!id || key.length < 16) return send(res, 400, { error: '잘못된 요청입니다' });

    if (req.method === 'GET') {
      const p = store.person(id, key);
      if (p === 'forbidden') return badKey(req, res);
      return send(res, 200, p || { rooms: [], at: 0 });
    }
    if (req.method === 'PUT') {
      const b = await readBody(req);
      // 우리가 정한 모양으로만 받는다. 남이 보낸 것을 그대로 저장하지 않는다.
      const rooms = (Array.isArray(b.rooms) ? b.rooms : []).slice(0, MAX_ROOMS).map((r) => ({
        code: str(r && r.code, 32),
        label: str(r && r.label, 24),
        on: !!(r && r.on),
      })).filter((r) => r.code);
      const at = Number.isFinite(b.at) ? Math.round(b.at) : Date.now();
      const r = store.putPerson(id, key, rooms, at);
      if (r === 'forbidden') return badKey(req, res);
      if (r === 'full') return send(res, 409, { error: '자리가 가득 찼습니다' });
      return send(res, 200, { ok: true, at });
    }
    return send(res, 405, { error: 'method not allowed' });
  }

  const m = url.pathname.match(/^\/api\/teams(?:\/([\w-]{1,64}))?(\/me)?$/);
  if (!m) return send(res, 404, { error: 'not found' });
  const [, teamId, isMe] = m;

  try {
    // 팀은 전부 부서에서 파생된다 (teamId·joinKey 를 클라이언트가 계산한다).
    // 무작위로 팀을 만들어 주던 POST /api/teams 는 없앴다 — 쓰이지 않는데
    // 인터넷에 열려 있으면 아무나 팀 한도를 채울 수 있다.
    if (!teamId) return send(res, 404, { error: 'not found' });
    const team = store.team(teamId);

    // 부서에서 파생한 팀. id 와 joinKey 를 클라이언트가 회사 열쇠로 계산해 오므로
    // 서버가 새로 만들어 줄 게 없다 — 있으면 확인만, 없으면 그대로 만든다.
    // 열쇠를 모르면 id 자체를 계산할 수 없어서 남의 부서 자리를 선점할 수 없다.
    if (req.method === 'PUT' && !isMe) {
      const b = await readBody(req);
      const joinKey = str(b.joinKey, 64);
      // 이름은 선택이다. 안 보내면 쓰던 이름을 그대로 둔다 — 매번 보내게 하면
      // 방 이름을 바꿔 둔 사람과 안 바꾼 사람이 서로 덮어쓴다.
      const name = str(b.name, 40);
      if (joinKey.length < 16) return send(res, 400, { error: '열쇠가 올바르지 않습니다' });
      if (team) {
        if (!timingSafeEq(joinKey, team.joinKey)) return badKey(req, res);
        if (name) store.renameTeam(teamId, name);
        return send(res, 200, { name: team.name });
      }
      if (tooMany('create', clientIp(req), CREATE_PER_HOUR)) {
        return send(res, 429, { error: '잠시 후 다시 시도해 주세요' });
      }
      const nm = name || '팀';
      store.createTeam({ id: teamId, joinKey, name: nm });
      return send(res, 200, { name: nm });
    }

    const key = url.searchParams.get('k') || '';
    // 팀이 없을 때와 키가 틀렸을 때를 같은 응답으로 돌려준다 — 팀 존재 여부를
    // 키 없이 알아낼 수 없게. 반복해서 틀리면 막는다.
    if (!team || !timingSafeEq(key, team.joinKey)) return badKey(req, res);

    if (req.method === 'GET' && !isMe) {
      return send(res, 200, { name: team.name, members: store.members(teamId) });
    }

    if (req.method === 'PUT' && isMe) {
      const me = sanitize(await readBody(req));
      if (!me.id || !me.writeKey || !me.name) return send(res, 400, { error: '필수 값이 없습니다' });
      const r = store.putMember(teamId, me);
      if (r === 'forbidden') return send(res, 403, { error: '다른 사람이 쓰는 자리입니다' });
      if (r === 'full') return send(res, 409, { error: '팀 인원이 가득 찼습니다' });
      return send(res, 200, { ok: true });
    }

    if (req.method === 'DELETE' && isMe) {
      const b = await readBody(req);
      const ok = store.removeMember(teamId, str(b.id, 64), str(b.writeKey, 64));
      return send(res, ok ? 200 : 403, ok ? { ok: true } : { error: '지울 수 없습니다' });
    }

    return send(res, 405, { error: 'method not allowed' });
  } catch (e) {
    return send(res, e.code === 413 ? 413 : 400, { error: e.message || 'bad request' });
  }
}

// 어느 경로든 예외가 새면 프로세스가 죽는다 (Node 22 는 처리 안 된 reject 에서 종료).
// 실제로 2026-12-14 19:31 KST 에 깨진 JSON 본문 하나로 API 가 죽고 재시작됐다 —
// /api/feedback · /api/me 의 readBody 가 try 밖에 있었다. 여기서 한 번에 받는다.
const server = http.createServer(async (req, res) => {
  try {
    await route(req, res);
  } catch (e) {
    if (res.headersSent) { res.end(); return; }
    send(res, e.code === 413 ? 413 : 400, { error: (e && e.message) || 'bad request' });
  }
});

server.listen(PORT, () => console.log(`worktime-api :${PORT}  data=${DATA}`));

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { store.flush(); server.close(() => process.exit(0)); });
}
