// 아마란스(WEHAGO) 근태 API 클라이언트.
//
// 요청 규약 — 번들(main.js)에서 확인하고 실제 요청으로 검증했다:
//   Authorization : "Bearer " + cookie.oAuthToken
//   transaction-id: 32자리 랜덤 hex
//   timestamp     : Math.floor(Date.now()/1000)
//   Access-Domain : https://gw.goorm.io
//   menu-code     : 화면 코드
//   wehago-sign   : Base64( HmacSHA256(token + tid + timestamp + pathname, cookie.signKey) )
//                   ※ pathname 만 서명한다 (쿼리스트링 제외)
//
// 사원/회사 코드(empCd/coCd)는 보내지 않아도 서버가 토큰에서 판별한다.
(function (root) {
  const GW = (root.GW = root.GW || {});
  const ORIGIN = 'https://gw.goorm.io';

  // 콘텐츠 스크립트는 document.cookie, 팝업 등 확장 페이지는 chrome.cookies 를 쓴다.
  async function readCookie(name) {
    if (typeof chrome !== 'undefined' && chrome.cookies && chrome.cookies.get) {
      if (!GW.store.alive()) throw new GW.store.ContextGone();
      const c = await chrome.cookies.get({ url: ORIGIN + '/', name });
      return c ? decodeURIComponent(c.value) : null;
    }
    const hit = document.cookie.split('; ').find((c) => c.startsWith(name + '='));
    return hit ? decodeURIComponent(hit.slice(name.length + 1)) : null;
  }

  async function credentials() {
    const [token, signKey] = await Promise.all([readCookie('oAuthToken'), readCookie('signKey')]);
    return { token, signKey };
  }

  function transactionId() {
    const b = new Uint8Array(16);
    crypto.getRandomValues(b);
    return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  }

  async function sign(message, key) {
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const s = await crypto.subtle.sign('HMAC', k, enc.encode(message));
    return btoa(String.fromCharCode(...new Uint8Array(s)));
  }

  class AuthError extends Error {}

  async function call(pathname, body, menuCode) {
    const { token, signKey } = await credentials();
    if (!token || !signKey) {
      throw new AuthError('로그인 세션을 찾지 못했습니다. gw.goorm.io 에 로그인해 주세요.');
    }
    const timestamp = String(Math.floor(Date.now() / 1000));
    const tid = transactionId();

    const res = await fetch(ORIGIN + pathname, {
      method: 'POST',
      headers: {
        'Accept': '*/*',
        'Content-type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'Access-Domain': ORIGIN,
        'menu-code': menuCode || 'HPD0210',
        'use-multilang': 'false',
        'timestamp': timestamp,
        'transaction-id': tid,
        'wehago-sign': await sign(token + tid + timestamp + pathname, signKey),
      },
      body: JSON.stringify(body || {}),
    });

    if (res.status === 401 || res.status === 403) {
      throw new AuthError('세션이 만료되었습니다. gw.goorm.io 에서 다시 로그인해 주세요.');
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    if (!res.ok || !json) throw new Error(`API 오류 ${res.status}`);
    if (json.resultCode !== 0) throw new Error(json.resultMsg || `API 오류 (resultCode ${json.resultCode})`);
    return json.resultData;
  }

  // ── 사원 식별자 ────────────────────────────────────────────────────────
  // 오늘 출퇴근 조회(getTodayComeLeaveInfo)는 empCd/coCd 가 필수다.
  // 근태 조회 응답 행에 둘 다 들어있으므로 거기서 뽑아 캐시한다.
  let identity = null;

  async function loadIdentity() {
    if (identity) return identity;
    const { gwIdentity } = await GW.store.raw('gwIdentity');
    if (gwIdentity) identity = gwIdentity;
    return identity;
  }

  async function rememberIdentity(rows) {
    const hit = (rows || []).find((r) => r.empCd && r.coCd);
    if (!hit) return;
    const next = { empCd: hit.empCd, coCd: hit.coCd };
    if (identity && identity.empCd === next.empCd) return;
    identity = next;
    await GW.store.rawSet({ gwIdentity: next });
  }

  // 캐시가 비어 있으면 최근 근무 기록을 훑어 사원코드를 확보한다.
  async function resolveIdentity() {
    const cached = await loadIdentity();
    if (cached) return cached;
    const today = new Date();
    const keys = [];
    for (let i = 1; i <= 45; i++) keys.push(GW.time.toKey(GW.time.addDays(today, -i)));
    await getWorkTimeList(keys);
    return identity;
  }

  // dateKeys: ["2026-09-01", ...] → 근태 원본 행 배열
  async function getWorkTimeList(dateKeys) {
    const raw = await call(
      '/personal/hpd0210/getWorkTimeList',
      { atDtList: dateKeys.map(GW.time.toApiDate) },
      'HPD0210',
    );
    const rows = raw || [];
    await rememberIdentity(rows);
    return rows.map((r) => ({
      key: GW.time.fromApiDate(r.atDt),
      standardMin: r.selfCommuteStandardWorkTm || 0,  // 그날의 소정근로시간 (휴일이면 0)
      // 인정근무. appworkTm 이 아니라 appworkTotalTm 을 쓴다 —
      // 회사가 얹어 주는 시간(스마트데이 등)이 그 차이로 들어온다.
      //   2026-09-11(스마데)  appworkTm 417 · appworkTotalTm 537   ← 120분 차이
      //   그 외의 날            둘이 같다 (578/578, 485/485, 530/530, 497/497)
      // 체류시간이 아니라는 것도 확인했다 — 2026-09-01 은 체류 698분인데 둘 다 578 이다.
      // 반차·휴가 인정분은 appcomeTm 이 앞당겨져 양쪽에 이미 들어 있다.
      workedMin: r.appworkTotalTm != null ? r.appworkTotalTm : (r.appworkTm || 0),
      basicMin: r.basicworkTm || 0,
      overMin: r.overworkTm || 0,
      breakMin: r.exceptworkTm || 0,                  // 제외근무 = 휴게시간
      inAt: hhmm(r.appcomeTm) || hhmm(r.comeTm),
      outAt: hhmm(r.appleaveTm) || hhmm(r.leaveTm),
      // 실제 타각. 반차 날 inAt(appcomeTm)은 반차 시작으로 당겨져 있어 공백을 못 본다.
      // 서버 기본 인정근무. appworkTotalTm 과의 차이가 회사가 얹어 주는 시간(스마트데이 등)이다.
      baseMin: r.appworkTm != null ? r.appworkTm : null,
      punchIn: hhmm(r.comeTm) || null,
      punchOut: hhmm(r.leaveTm) || null,
      resultNm: r.attresultNm === '-' ? null : r.attresultNm,  // 정상근무 / 휴일 / 지각 / 부족 …
      leaveNm: r.atNm || null,                        // 오전반차 · 휴게 등
      atCd: r.atCd ? String(r.atCd) : null,           // 근태 항목 코드 (무급휴가 1303 등)
      // 휴가인지. atNm 만 보면 "휴게" 도 걸린다 — atCd 앞자리로 가른다
      // (1xxx 휴가 · 5xxx 휴게). 지난 휴가를 달력에 표시하려면 이게 필요하다.
      onLeave: String(r.atCd || '')[0] === '1',
      statusNm: r.worktmNm || null,                   // 승인 / 대기
      holiday: r.holiYn === 'Y',
      workTypeNm: r.workNm || null,                   // 자율출퇴근
      empCd: r.empCd, coCd: r.coCd, deptCd: r.deptCd,
      groupCd: r.groupCd, workTp: r.workTp,
      comeStTm: r.comeStTm, leaveStTm: r.leaveStTm, timeCd: r.timeCd,
    }));
  }

  function hhmm(v) {
    if (!v || !/^\d{4}$/.test(String(v))) return null;
    return `${String(v).slice(0, 2)}:${String(v).slice(2)}`;
  }

  // "202609011439" → "14:39"
  function stampToHhmm(v) {
    const s = String(v || '');
    return /^\d{12}$/.test(s) ? `${s.slice(8, 10)}:${s.slice(10, 12)}` : null;
  }

  // 오늘 실시간 타각. 근태 배치(다음날 새벽)를 기다리지 않고 바로 읽힌다.
  async function getComeLeave(dateKey) {
    const id = await resolveIdentity();
    if (!id) return null;
    const d = await call(
      '/human/common/judgeTimeManagement/getTodayComeLeaveInfo',
      { empCd: id.empCd, coCd: id.coCd, workDt: GW.time.toApiDate(dateKey) },
    );
    if (!d || d.resultCode !== 'SUCCESS') return null;
    return { inAt: stampToHhmm(d.comeTm), outAt: stampToHhmm(d.leaveTm), holiday: d.holidayYn === 'Y' };
  }

  // ── 근태신청(휴가) 조회 ────────────────────────────────────────────────
  // 승인·진행 중인 연차/반차를 가져온다. 근태 배치 전인 오늘·미래 휴가는
  // getWorkTimeList 에 잡히지 않으므로 이쪽으로 보완한다.
  // 병가/휴직(병가(업무외) 1502 등)도 하루를 비우는 휴가다. 빠뜨리면 결재진행 동안
  // 그날들이 통째로 결근으로 잡힌다 (11-03~11-13 병가 9일이 72시간 부족으로 나왔다).
  const RE_LEAVE = /휴가|연차|월차|반차|반일|반휴|공가|경조|휴무|대휴|무급|병가|휴직/;
  // 휴게·외출은 근로시간에서 **빠지는** 신청이다 (atPopupCd 51 / atItemNm "외출" / atNm "휴게").
  // 휴가와 방향이 반대라 따로 분류한다 — 소정근로는 그대로고 퇴근만 밀린다.
  const RE_BREAK = /휴게|외출/;
  const RE_VOID = /반려|취소|취하|반송/;

  function kindOf(name) {
    if (RE_BREAK.test(name)) return 'break';
    if (RE_LEAVE.test(name)) return 'leave';
    return null;   // 출장·시간외 등은 다루지 않는다
  }

  // 신청 구간 길이(분). "0900"~"1400" → 300
  const hhmmMin = (v) => (/^\d{4}$/.test(String(v)) ? Number(String(v).slice(0, 2)) * 60 + Number(String(v).slice(2)) : null);
  function spanOf(startTm, endTm) {
    const p = hhmmMin;
    const a = p(startTm);
    const b = p(endTm);
    if (a == null || b == null) return null;
    return b >= a ? b - a : b + 1440 - a;   // 자정 넘김 방어
  }

  function portionOf(name) {
    if (/반반차|반반일|반반휴/.test(name)) return 0.25;
    if (/반차|반일|반휴/.test(name)) return 0.5;
    return 1;
  }

  // flag 가 조회 기준을 정한다: "1" = 신청일, "2" = 사용일(휴가일).
  // 사용일 기준이라야 "이 달에 쓰는 휴가"가 그대로 나온다.
  // (flag=1 로 9월을 조회하면 9/1에 신청한 8/24 휴가가 딸려 온다)
  async function getLeaveList(startKey, endKey) {
    const d = await call(
      '/personal/hpd0120/0hp00001',
      { startDt: GW.time.toApiDate(startKey), endDt: GW.time.toApiDate(endKey), flag: '2' },
      'HPD0120',
    );
    const apps = ((d && d.atPopUpDetailInfos) || []).flatMap((g) => g.attendApplications || []);
    return apps
      .filter((a) => {
        const name = `${a.atItemNm || ''} ${a.atNm || ''}`;
        if (!kindOf(name)) return false;
        if (a.reportCancYn === 'Y') return false;
        return !RE_VOID.test(a.approStateNm || '');          // 반려·취소 건 제외
      })
      .map((a) => {
        const name = `${a.atItemNm || ''} ${a.atNm || ''}`;
        return {
          kind: kindOf(name),                                // 'leave' | 'break'
          startKey: GW.time.fromApiDate(a.startDt),
          endKey: GW.time.fromApiDate(a.endDt),
          name: a.atNm || a.atItemNm,
          itemNm: a.atItemNm,
          stateNm: a.approStateNm,
          pending: a.approState !== '1',
          spanMin: spanOf(a.startTm, a.endTm),
          startMin: hhmmMin(a.startTm),                      // 분 단위 시각 (반차 공백 계산용)
          endMin: hhmmMin(a.endTm),
          portion: portionOf(name),
        };
      });
  }

  // ── 회사 휴일 ──────────────────────────────────────────────────────────
  // 서버가 연 단위로 내려준다. 법정공휴일뿐 아니라 **회사 자체 휴무일**(창립기념일 등)과
  // 법정공휴일이 아닌 회사 휴무(제헌절 등)까지 들어 있어 내장 표보다 정확하다.
  //
  //   { holiDt:"20260717", holiNm:"제헌절", holiYn:"Y" }
  //
  // holiYn 이 "N" 인 항목은 달력에 등록만 된 기념일이고 휴무일이 아니다 (창립기념일 등).
  // 실제 근태 데이터로 holiYn="Y" → 소정근로 0 인 것을 확인했다.
  async function getHolidays(year) {
    const rows = await call('/human/common/getHolidayList', { year: String(year) }, 'HPD0110');
    const days = {};
    for (const h of rows || []) {
      if (h.holiYn === 'Y' && /^\d{8}$/.test(String(h.holiDt))) {
        days[GW.time.fromApiDate(h.holiDt)] = h.holiNm || '휴일';
      }
    }
    // 아직 그 해 공휴일을 다 등록하지 않은 경우가 있다 (2027년은 3건뿐).
    // 빈약하면 내장 표로 보완해야 하므로 완전성 여부를 함께 넘긴다.
    return { year: Number(year), days, complete: Object.keys(days).length >= 8 };
  }

  async function getMonth(monthKey) {
    const { first, last } = GW.time.monthRange(monthKey);
    return getWorkTimeList(GW.time.eachDay(first, last).map(GW.time.toKey));
  }

  async function getMonthLeaves(monthKey) {
    const { first, last } = GW.time.monthRange(monthKey);
    // 달 경계를 걸친 연차(예: 12/29~1/2)까지 잡으려고 앞뒤로 조금 넓힌 뒤 겹치는 것만 남긴다.
    const rows = await getLeaveList(
      GW.time.toKey(GW.time.addDays(first, -31)),
      GW.time.toKey(GW.time.addDays(last, 31)),
    );
    const from = GW.time.toKey(first);
    const to = GW.time.toKey(last);
    return rows.filter((lv) => lv.startKey <= to && lv.endKey >= from);
  }

  // ── 팀 근태 (누가 휴가인지) ──────────────────────────────────────────
  //
  // /schres/sc111A03 은 일정(UE) 모듈의 근태캘린더다. 화면은 날짜마다 한 번씩
  // 부르므로 우리도 하루씩 부른다(범위가 되는지는 확인된 바 없다).
  //
  // 본문의 companyInfo 는 WEHAGO 식별자다. gw 페이지의 sessionStorage 에서
  // 콘텐츠 스크립트가 캐시해 둔 것을 쓴다.
  const P_TEAM = '/schres/sc111A03';

  async function wehagoIdentity() {
    const { wehagoIdentity: id } = await GW.store.raw('wehagoIdentity');
    if (id && id.groupSeq) return id;
    throw new Error('사원 정보를 찾지 못했습니다. gw.goorm.io 탭을 한 번 열었다가 다시 시도해 주세요.');
  }

  // atCd 앞자리로 갈린다 — 1xxx 휴가, 2xxx 출장, 3xxx 외근.
  const KIND_OF = (atCd) => ({ 1: 'leave', 2: 'trip', 3: 'field' })[String(atCd || '')[0]] || 'etc';

  async function getDayAttendance(dateKey) {
    const id = await wehagoIdentity();
    const d = dateKey.replace(/-/g, '');
    const r = await call(P_TEAM, {
      companyInfo: {
        compSeq: id.compSeq, groupSeq: id.groupSeq, deptSeq: id.deptSeq,
        emailAddr: id.emailAddr, emailDomain: id.emailDomain,
      },
      startDate: d, endDate: d,
      schUserTypeSechYn: 'Y',
      calList: [], tcalList: [], acalList: ['1'],   // 근태캘린더만
      tooltipSechYn: 'Y', mySchYn: 'N', langCode: 'kr',
    }, 'UEA0000');

    const list = (r && r.resultList) || [];
    return list.map((x) => ({
      name: x.partName || x.schUserList || '',
      dept: x.createDeptName || '',
      deptSeq: String((x.schUserAndType || '').match(/deptSeq:\s*(\d+)/)?.[1] || ''),
      atNm: x.atNm || (x.schTitle || '').replace(/[[\]]/g, '').trim(),
      atCd: x.atCd || '',
      kind: KIND_OF(x.atCd),
      allday: x.alldayYn === 'Y',
      // 202609070800 → 08:00
      from: String(x.startDate || '').slice(8, 12),
      to: String(x.endDate || '').slice(8, 12),
    })).sort((a, b) => (a.dept + a.name).localeCompare(b.dept + b.name, 'ko'));
  }

  GW.api = {
    call, getWorkTimeList, getMonth, getLeaveList, getMonthLeaves,
    getComeLeave, getHolidays, resolveIdentity, credentials, AuthError,
    getDayAttendance, wehagoIdentity,
  };
})(typeof window !== 'undefined' ? window : globalThis);
