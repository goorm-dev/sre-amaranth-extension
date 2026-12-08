// 개선 요청 보내기.
//
// 쓰는 사람이 화면에서 바로 적어 보낸다. 읽는 건 관리자뿐이다 —
// 서버가 FEEDBACK_KEY 를 가진 요청에만 목록을 준다.
//
// 보내는 값은 적은 글과 이름·부서·버전뿐이다. 누가 어떤 화면에서
// 겪었는지를 알아야 고칠 수 있어서 이름을 같이 보낸다 (화면에도 그렇게 적는다).
(function (root) {
  const GW = (root.GW = root.GW || {});
  const URL_ = 'https://worktime.goorm.io/api/feedback';

  async function send(text, who) {
    const body = String(text || '').trim();
    if (!body) throw new Error('내용을 적어 주세요.');
    let res;
    try {
      res = await fetch(URL_, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: body.slice(0, 1000),
          name: (who && who.name) || '',
          dept: (who && who.dept) || '',
          ver: (who && who.ver) || '',
        }),
      });
    } catch (_) {
      throw new Error('서버에 연결하지 못했습니다.');
    }
    let d = {};
    try { d = await res.json(); } catch (_) { /* 본문이 없을 수도 있다 */ }
    if (!res.ok) throw new Error(d.error || `보내지 못했습니다 (${res.status})`);
    return d;
  }

  // ── 사용 중 신호 ─────────────────────────────────────────────────────
  //
  // 몇 명이 쓰는지만 센다. 기기마다 무작위 ID 를 하나 만들어 하루 한 번 보낸다.
  // 이름·사번·부서는 보내지 않는다 — ID 는 사번에서 나온 값이 아니라 누군지 알 수 없다.
  // 보내는 것: { u: 무작위 ID, v: 버전, p: 'ext' | 'web' | 'apk' }.
  // 실패해도 아무것도 하지 않는다. 다음에 열 때 다시 보낸다.
  const PING_URL = 'https://worktime.goorm.io/api/ping';
  const KEY = 'usagePing';
  const hasChrome = typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  const load = async () => {
    try {
      if (hasChrome) return (await chrome.storage.local.get(KEY))[KEY] || null;
      return JSON.parse(localStorage.getItem(KEY) || 'null');
    } catch (_) { return null; }
  };
  const save = async (v) => {
    try {
      if (hasChrome) await chrome.storage.local.set({ [KEY]: v });
      else localStorage.setItem(KEY, JSON.stringify(v));
    } catch (_) { /* 저장이 안 되면 다음에 또 보낸다 */ }
  };
  const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  };

  async function ping(platform, ver) {
    try {
      const cur = (await load()) || {};
      if (cur.day === today() && cur.v === ver) return;
      const u = cur.u || (crypto.randomUUID ? crypto.randomUUID()
        : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));
      // 먼저 적어 둔다 — 팝업과 그룹웨어 화면이 동시에 열려도 한 번만 나가게.
      await save({ u, day: today(), v: ver });
      const res = await fetch(PING_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ u, v: String(ver || ''), p: platform }),
      });
      if (!res.ok) await save({ u });   // 못 보냈으면 다음에 다시
    } catch (_) { /* 조용히 넘어간다 */ }
  }

  GW.feedback = { send, ping, URL: URL_ };
})(typeof window !== 'undefined' ? window : globalThis);
