// 화면 orchestration. 계산은 전부 lib/calc.js (확장과 동일한 파일) 가 한다.
(function () {
  // 개선 요청에 같이 보낼 버전. 앱은 manifest 가 없어 여기 적어 둔다.
  // app/set-version.sh 가 package.json 의 version 으로 고쳐 쓴다 — 손으로 바꾸지 않는다.
  const APP_VER = 'app 1.5.22';
  const T = GW.time;
  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  let viewMonth = T.monthKey(new Date());
  let state = { rows: [], leaves: [], plans: {}, holidays: null, live: null, loading: false, error: null, at: null };
  let selectedKey = null;
  let tick = null;

  const show = (id) => {
    for (const v of ['loginView', 'mainView', 'teamView']) $(v).hidden = v !== id;
  };

  // ── 로그인 ──────────────────────────────────────────────────────────────
  async function doLogin() {
    const id = $('loginId').value.trim();
    const pw = $('loginPw').value;
    if (!id || !pw) { $('loginMsg').textContent = '아이디와 비밀번호를 입력해 주세요.'; return; }
    $('loginBtn').disabled = true;
    $('loginMsg').textContent = '로그인 중…';
    $('diag').hidden = true;
    try {
      await GW.auth.login(id, pw);
      if (!$('remember').checked) await GW.store.clearSession();
      $('loginPw').value = '';
      $('loginMsg').textContent = '';
      enterMain();
      openRoute();
    } catch (e) {
      $('loginMsg').textContent = e.message || '로그인에 실패했습니다.';
      if (e.diag) {
        $('diag').hidden = false;
        $('diagBody').textContent = JSON.stringify(e.diag, null, 1);
      }
    } finally {
      $('loginBtn').disabled = false;
    }
  }

  // ── 데이터 ──────────────────────────────────────────────────────────────
  async function loadHolidays(monthKey) {
    const year = Number(monthKey.slice(0, 4));
    const cached = await GW.store.getCachedHolidays(year);
    if (cached) return cached;
    try {
      const h = await GW.api.getHolidays(year);
      await GW.store.cacheHolidays(year, h);
      return h;
    } catch (_) { return null; }
  }

  async function load({ useCache = true } = {}) {
    state.loading = true;
    if (useCache) {
      const c = await GW.store.getCachedMonth(viewMonth);
      if (c) { state.rows = c.rows; state.leaves = c.leaves || []; }
      await render();
    }
    try {
      const [rows, leaves] = await Promise.all([
        GW.api.getMonth(viewMonth),
        GW.api.getMonthLeaves(viewMonth).catch(() => []),
      ]);
      state.holidays = await loadHolidays(viewMonth);
      await GW.store.cacheMonth(viewMonth, rows, leaves);
      let live = null;
      if (viewMonth === T.monthKey(new Date())) {
        try { live = await GW.api.getComeLeave(T.toKey(new Date())); } catch (_) {}
      }
      Object.assign(state, { rows, leaves, live, error: null, at: Date.now(), liveAt: Date.now() });
      sharePush();
    } catch (e) {
      state.error = e.message;
      if (e instanceof GW.api.AuthError) { await GW.auth.logout(); show('loginView'); $('loginMsg').textContent = e.message; }
    }
    state.loading = false;
    await render();
  }

  // ── 렌더 ────────────────────────────────────────────────────────────────
  function verdict(s) {
    switch (s.feasibility) {
      case 'done': return { c: 'ok', t: `소정근로 충족 (+${T.fmtDuration(-s.remainingMin)})` };
      case 'ok': return { c: 'ok', t: '남은 근무일 매일 6시간이면 충족' };
      case 'tight': return { c: 'warn', t: `매일 6시간으론 부족 · 하루 ${T.fmtDuration(s.avgNeededMin)} 필요` };
      case 'impossible': return { c: 'bad', t: `매일 8시간을 채워도 ${T.fmtDuration(s.remainingMin - s.parCapacity)} 부족` };
      default: return { c: '', t: '' };
    }
  }
  const row = (l, v, cls) => `<div class="row"><span>${l}</span><b class="${cls || ''}">${v}</b></div>`;
  // 반올림을 먼저 한다. 479.7분을 시·분으로 나눈 뒤 분만 반올림하면 7:60 이 된다.
  const short = (v) => { const m = Math.round(v); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
  const shiftMonth = (m, d) => {
    const [y, mm] = m.split('-').map(Number);
    return T.monthKey(new Date(y, mm - 1 + d, 1));
  };

  // 맨 위 큰 숫자. 기본은 남은 시간이고, [누적] 을 고르면 지금까지 일한 시간을 띄운다.
  // 오늘 몫은 타각으로 메우므로 30초마다 다시 그릴 때 같이 올라간다.
  let heroMode = 'left';
  try { if (localStorage.getItem('heroMode') === 'done') heroMode = 'done'; } catch (_) {}
  function setHeroMode(m) {
    heroMode = m;
    try { localStorage.setItem('heroMode', m); } catch (_) {}
    render();
  }
  // 토글이다 — 어느 쪽을 눌러도 다른 쪽으로 넘어간다.
  $('heroLeft').onclick = $('heroDone').onclick = () => setHeroMode(heroMode === 'left' ? 'done' : 'left');

  function paintHero(s, plan, isCur) {
    $('heroLeft').classList.toggle('on', heroMode === 'left');
    $('heroDone').classList.toggle('on', heroMode === 'done');
    if (heroMode === 'left') { $('heroLbl').textContent = '남은 근무시간'; return; }
    const a = GW.calc.accrued(s, plan);
    $('heroLbl').textContent = isCur ? '누적 근무시간 (지금 기준)' : '누적 근무시간';
    $('remaining').textContent = T.fmtDuration(a.totalMin);
    $('remaining').className = 'val';
    $('feasibility').textContent = [
      a.todayMin ? `어제까지 ${T.fmtDuration(a.beforeMin)} + 오늘 ${T.fmtDuration(a.todayMin)}` : '',
      `월 소정 ${T.fmtDuration(s.requiredMin)}`,
    ].filter(Boolean).join(' · ');
    $('feasibility').className = 'sub';
  }

  // 누적 과부족 줄. 하루 단위는 어제까지(마감된 날만), 실시간은 오늘을 지금까지 넣은 값이다.
  // 이번 달을 볼 때만 고를 수 있다 — 지난 달엔 "오늘" 이 없어 둘이 같다.
  let paceMode = 'day';
  try { if (localStorage.getItem('paceMode') === 'live') paceMode = 'live'; } catch (_) {}
  function paceRow(s, plan, isCur) {
    const live = isCur && paceMode === 'live';
    const v = live ? GW.calc.paceNow(s, plan) : s.paceMin;
    const seg = !isCur ? '' : `<span class="paceseg">`
      + `<button data-pace="day" class="${live ? '' : 'on'}">하루 단위</button>`
      + `<button data-pace="live" class="${live ? 'on' : ''}">실시간</button></span>`;
    return row(`${live ? '지금까지' : '어제까지'} 누적${seg}`,
      `${v >= 0 ? '+' : ''}${T.fmtDuration(v)}`, v >= 0 ? 'ok' : 'bad');
  }
  function setPaceMode(m) {
    paceMode = m;
    try { localStorage.setItem('paceMode', m); } catch (_) {}
    render();
  }
  $('rows').addEventListener('click', (e) => {
    // 토글이다 — 어느 쪽을 눌러도 다른 쪽으로 넘어간다.
    if (e.target.closest('.paceseg')) setPaceMode(paceMode === 'live' ? 'day' : 'live');
  });

  async function render() {
    const settings = await GW.store.getSettings();
    state.plans = await GW.store.getPlans();
    const s = GW.calc.summarize(
      { rows: state.rows, leaves: state.leaves, plans: state.plans, holidays: state.holidays },
      settings, viewMonth, new Date());
    const [y, m] = viewMonth.split('-');
    const v = verdict(s);

    $('monthLabel').textContent = `${y}년 ${Number(m)}월`;
    $('remaining').textContent = T.fmtDuration(Math.max(s.remainingMin, 0));
    $('remaining').className = 'val' + (s.remainingMin <= 0 ? ' ok' : '');
    $('feasibility').textContent = v.t;
    $('feasibility').className = 'sub ' + v.c;

    const plan = GW.calc.todayPlan(s, settings, state.live, new Date());
    $('rows').innerHTML = [
      row('이번 달 인정근무', T.fmtDuration(s.workedMin)),
      s.creditMin ? row('휴가 인정 (예정)', T.fmtDuration(s.creditMin)) : '',
      // 휴가 날을 "휴가 + 실제 근무" 로 다시 센 만큼. 서버(아마란스) 값이 틀려 인사팀이
      // 월말·익월 초에 일괄로 고친다 — 고쳐지면 0이 된다.
      s.adjMin ? row('휴가 날 보정', `${s.adjMin > 0 ? '+' : '−'}${T.fmtDuration(Math.abs(s.adjMin))}`) : '',
      // 쉬는 날 근무는 소정을 대체하지 않는다(보상휴가로 나간다). 그래도 한 일이
      // 사라져 보이면 안 되므로 따로 적는다.
      s.offDayWorkMin ? row('쉬는 날 근무', `${T.fmtDuration(s.offDayWorkMin)} (보상휴가)`) : '',
      row('월 소정근로', `${T.fmtDuration(s.requiredMin)} (${s.workdayCount}일)`),
      row('남은 근무일', `${s.remainingWorkdays}일`),
      row('하루 필요', s.avgNeededMin != null ? T.fmtDuration(s.avgNeededMin)
        : s.planBalanceMin == null ? '-'
        : `계획 ${s.planBalanceMin >= 0 ? '초과' : '부족'} ${T.fmtDuration(Math.abs(s.planBalanceMin))}`),
      paceRow(s, plan, viewMonth === T.monthKey(new Date())),
    ].join('');

    paintHero(s, plan, viewMonth === T.monthKey(new Date()));
    // 퇴근 시각 옆에 붙는 "(2시간 12분 남음)". 이미 지났으면 "(충족)".
    const leftLabel = (min) => (min > 0 ? `${T.fmtDuration(min)} 남음` : '충족');
    const isCur = viewMonth === T.monthKey(new Date());
    $('plan').innerHTML = !isCur || !plan ? '' : plan.done
      ? `<div class="ptop"><span class="pl">오늘 근무</span><b class="pt done">${T.fmtDuration(plan.workedMin)}</b>
         <i class="pe">${plan.inAt} → ${plan.outAt}</i></div>`
      : `<div class="ptop"><span class="pl">오늘 출근</span><b class="pt">${plan.inAt}</b>
           <i class="pe">${T.fmtDuration(plan.elapsedMin)} 경과</i></div>
         ${plan.creditMin ? `<div class="planleave">${esc(plan.leaveNames.join(' + '))} ${T.fmtDuration(plan.creditMin)} 인정</div>` : ''}
         ${plan.singleTarget
           ? `<div class="planline hl"><span>오늘 필요 (${T.fmtDuration(plan.needMin)})</span>
                <b>${plan.parOut} <em class="left">(${leftLabel(plan.parLeftMin)})</em></b></div>`
           : `<div class="planline"><span>최소 (${T.fmtDuration(plan.minNeedMin)})</span>
                <b>${plan.minOut} <em class="left">(${leftLabel(plan.minLeftMin)})</em></b></div>
              <div class="planline hl"><span>정량 (${T.fmtDuration(plan.needMin)})</span>
                <b>${plan.parOut} <em class="left">(${leftLabel(plan.parLeftMin)})</em></b></div>`}`;

    renderCalendar(s);
    renderEditor(s);

    const notes = [];
    if (s.anomalies.length) notes.push(`근태 이상 ${s.anomalies.length}일 (${
      s.anomalies.map((a) => `${Number(a.key.slice(5, 7))}/${Number(a.key.slice(8))}`).join(', ')}) — 인정근무 0. 근태조정을 신청하세요.`);
    if (state.error) notes.push(state.error);
    else if (s.estimatedCount) notes.push(`아직 집계 전인 ${s.estimatedCount}일은 ${
      s.holidaySource === 'server' ? '회사 휴일 기준으로' : '공휴일 표로'} 추정했습니다.`);
    $('hint').textContent = notes.join(' ');
    $('hint').className = 'hint' + (state.error || s.anomalies.length ? ' bad' : '');

    $('stamp').textContent = state.loading ? '불러오는 중…'
      : state.at ? `갱신 ${new Date(state.at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}` : '';

    $('daily').value = settings.dailyMinutes / 60;
    $('minFlex').value = settings.minFlexMinutes / 60;
    $('breakMin').value = settings.breakMinutes;
  }

  function renderCalendar(s) {
    const { first, last } = T.monthRange(viewMonth);
    const byKey = Object.fromEntries(s.rows.map((r) => [r.key, r]));
    const cells = [];
    for (let i = 0; i < first.getDay(); i++) cells.push('<button class="blank" disabled></button>');
    for (const d of T.eachDay(first, last)) {
      const key = T.toKey(d);
      const r = byKey[key] || {};
      const past = key < s.todayKey;
      const cls = []; let value = '';
      // 휴가는 지났든 안 지났든 휴가로 보여야 한다. 전에는 지난 날이 전부
      // '마감' 으로 빠져서, 내가 쉰 날이 평범한 지난 근무일과 똑같이 보였다.
      // 서버가 이미 반영한 휴가는 creditMin 이 0 이므로 onLeave 로 가른다.
      if (r.standardMin && (r.creditMin > 0 || r.onLeave)) cls.push('leave');
      if (!r.standardMin) cls.push('off');
      else if (past) { cls.push('done'); value = short(r.workedMin + r.creditMin); }
      else if (r.planMin != null) { cls.push('plan'); value = short(r.planMin); }
      else if (r.creditMin > 0) value = short(Math.max(0, r.standardMin - r.creditMin));
      else if (s.avgNeededMin != null) value = short(s.avgNeededMin);
      if (key === s.todayKey) cls.push('today');
      if (key === selectedKey) cls.push('sel');
      // 지난 날·휴일도 누를 수 있게 둔다 — 그날 누가 쉬었는지는 볼 수 있어야 한다.
      // 계획 편집만 renderEditor 에서 막는다.
      if (!r.standardMin || past) cls.push('noplan');
      const dis = '';
      cells.push(`<button class="${cls.join(' ')}" data-key="${key}"${dis}>` +
        `<span class="d">${d.getDate()}</span><span class="v">${value || '&nbsp;'}</span></button>`);
    }
    $('cal').innerHTML = cells.join('');
  }

  function renderEditor(s) {
    const box = $('caledit');
    const r = s.rows.find((x) => x.key === selectedKey) || {};
    // 마감된 날과 휴일은 계획을 세울 게 없다. 근태 목록만 보여준다.
    const editable = selectedKey && r.standardMin > 0 && selectedKey >= T.toKey(new Date());
    if (!editable) { box.hidden = true; return; }
    box.hidden = false;
    $('editDay').textContent = '근무 계획';
    const fb = r.planMin != null ? r.planMin
      : (r.creditMin > 0 ? Math.max(0, r.standardMin - r.creditMin) : (s.avgNeededMin ?? s.dailyMin));
    $('editHours').value = (fb / 60).toFixed(1);
  }

  // ── 진입/이벤트 ─────────────────────────────────────────────────────────
  function enterMain() {
    show('mainView');
    load();
    clearInterval(tick);
    // 경과 시간·퇴근 시각만 다시 그린다 (서버 호출 없음)
    tick = setInterval(() => {
      if (document.hidden) return;
      render();
      if (Date.now() - (state.liveAt || 0) > PUNCH_EVERY) refreshLive();
    }, 30000);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      if (Date.now() - (state.at || 0) > 10 * 60 * 1000) load({ useCache: false });
      else if (Date.now() - (state.liveAt || 0) > 60 * 1000) refreshLive();
    });
  }

  // 팀에 보이는 내 값은 내 화면이 켜져 있을 때만 갱신된다 — 서버는 그룹웨어에
  // 접근하지 못한다. 그래서 팀 탭을 열지 않아도, 이 페이지가 떠 있는 동안
  // 확장의 그룹웨어 패널처럼 올린다.
  //
  // 월 집계는 다음날 새벽 배치라 낮에 다시 불러도 그대로다. 바뀌는 건 오늘 타각뿐이라
  // 그것만 본다. 퇴근을 찍은 뒤에는 더 볼 게 없다.
  const PUNCH_EVERY = 5 * 60 * 1000;
  async function refreshLive() {
    if (viewMonth !== T.monthKey(new Date())) return;
    if (state.live && state.live.outAt) return;
    state.liveAt = Date.now();
    try {
      state.live = await GW.api.getComeLeave(T.toKey(new Date()));
    } catch (_) { return; }
    await render();
    sharePush();
  }

  // ── 아마란스 화면 열기 ───────────────────────────────────────────────
  //
  // 휴가 상신은 앱이 직접 하지 않는다. 결재선·검증이 화면 안에 있어서
  // API 로 흉내내면 미상신 초안만 쌓인다. 대신 세션을 쿠키로 심고 진짜 화면을 연다.
  //
  // iframe 은 쓰지 않는다 — 앱 WebView 출처(localhost)와 교차 출처라
  // ── 휴가 신청 ────────────────────────────────────────────────────────
  //
  // 확장과 같은 흐름이다 (lib/leave.js 공유):
  //   calculateApplicationDays → validateNew → 확인 → 0hr00011 → create
  //     → GetLinkKey → SetEnageGroup → saveLinkKey → 결재 화면
  // 상신은 하지 않는다. 결재 화면을 띄워 주고 거기서 사용자가 누른다.
  let lvState = null;
  const lvHm = (v) => `${v.slice(0, 2)}:${v.slice(2)}`;

  function lvSyncType() {
    $('lvStart').value = lvHm(GW.leave.TYPES[$('lvType').value].defStart);
    lvSyncSpan();
  }
  function lvSyncSpan() {
    const sp = GW.leave.span($('lvType').value, { startTm: $('lvStart').value });
    $('lvSpan').textContent = `구간 ${lvHm(sp.start)}~${lvHm(sp.end)} · 휴가 ${sp.hours}시간`;
    $('lvPreview').hidden = true; $('lvActions').hidden = true; lvState = null;
  }

  // 대부분 하루짜리다. 시작을 고르면 종료도 같이 맞춰 둔다.
  for (const [a, b] of [['lvDate', 'lvEnd'], ['brDate', 'brEnd']]) {
    $(a).addEventListener('change', () => {
      if (!$(b).value || $(b).value < $(a).value) $(b).value = $(a).value;
    });
  }

  async function lvPreview() {
    const dk = $('lvDate').value;
    const ek = $('lvEnd').value || dk;
    if (!dk) { $('lvMsg').textContent = '날짜를 선택해 주세요.'; return; }
    if (ek < dk) { $('lvMsg').textContent = '종료 날짜가 시작보다 앞섭니다.'; return; }
    $('lvNext').disabled = true; $('lvMsg').textContent = '확인 중…';
    try {
      const pv = await GW.leave.preview($('lvType').value, dk, ek,
        { startTm: $('lvStart').value, reason: $('lvReason').value });
      const sched = await GW.leave.profile();
      const val = await GW.leave.validate(pv, sched);
      lvState = { pv, sched };
      $('lvPreview').hidden = false;
      $('lvPreview').innerHTML =
        `<div class="r"><span>종류</span><b>${esc(pv.type.name)}</b></div>`
        + `<div class="r"><span>날짜</span><b>${pv.startKey === pv.endKey
          ? esc(T.label(T.fromKey(pv.startKey)))
          : `${pv.startKey} ~ ${pv.endKey} (${Number(pv.appDy)}일)`}</b></div>`
        + `<div class="r"><span>시간</span><b>${lvHm(pv.span.start)} ~ ${lvHm(pv.span.end)}</b></div>`
        + `<div class="r"><span>인정 시간</span><b>${T.fmtDuration(pv.appTm)}</b></div>`
        + `<div class="r"><span>연차 차감</span><b>${pv.ycUseCnt}일</b></div>`
        + `<div class="r"><span>비고</span><b>${esc(pv.reason) || '—'}</b></div>`
        + (val.ok ? '' : `<div class="warn">⚠ ${esc(val.problems.join(', '))}</div>`);
      $('lvActions').hidden = false;
      $('lvSubmit').disabled = !val.ok;
      $('lvMsg').textContent = val.ok
        ? '신청서를 만들고 결재 화면을 엽니다. 상신은 그 화면에서 누르세요.'
        : '검증 경고로 진행할 수 없습니다.';
    } catch (e) { $('lvMsg').textContent = e.message || '확인 실패'; }
    finally { $('lvNext').disabled = false; }
  }

  async function lvSubmit() {
    if (!lvState) return;
    $('lvSubmit').disabled = true;

    // 세션을 미리 확인하지 않는다. 교차 출처에서 그 확인을 하면 gw 에 로그인돼
    // 있어도 resultCode -1 이 나온다 — 오탐이었고, 되던 흐름을 막고 있었다.
    // 확장도 안드로이드도 확인 없이 그냥 이동한다. 같게 간다.
    $('lvMsg').textContent = '신청서 만드는 중…';
    try {
      const r = await GW.leave.submit(lvState.pv, lvState.sched);
      $('lvMsg').textContent = '결재 화면을 여는 중…';
      await openApproval(r.approvalHash);
    } catch (e) {
      $('lvMsg').textContent = '실패: ' + (e.message || '');
      $('lvSubmit').disabled = false;
    }
  }

  // WebView 자체를 gw.goorm.io 로 옮긴다. iframe 은 앱 출처(localhost)에 대해
  // 서드파티라 안드로이드가 쿠키를 막지만, 1st-party 이동이면 정상 적용된다.
  // (capacitor.config.json 의 server.allowNavigation 으로 허용)
  //
  // Capacitor 의 document.cookie 세터는 문자열의 domain= 을 파싱해
  // 네이티브 CookieManager 로 넘긴다. 그래서 domain 을 명시하면 앱 출처와
  // 무관하게 gw.goorm.io 쿠키를 심을 수 있다.
  // 네이티브에서만 쿠키를 심는다. Capacitor 의 document.cookie 세터가 domain= 을
  // 파싱해 네이티브 CookieManager 로 넘기고, WebView 는 깨끗한 상태로 시작한다.
  function setGwCookie(key, value) {
    document.cookie = `${key}=${value}; domain=${new URL(GW.api.ORIGIN).hostname}; path=/`;
  }

  function injectSessionCookies() {
    const s = GW.api.getSession();
    if (!s || !s.token) throw new Error('로그인이 필요합니다.');
    setGwCookie('oAuthToken', s.token);
    setGwCookie('signKey', s.signKey);
    setGwCookie('BIZCUBE_AT', s.token);
    setGwCookie('BIZCUBE_HK', s.signKey);
    setGwCookie('BIZCUBE_TYPE', 'WEB');
  }

  const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform
    && window.Capacitor.isNativePlatform());
  // 사용 중 신호 (하루 한 번, 이름 없이). 웹과 APK 를 나눠 센다.
  GW.feedback.ping(isNative() ? 'apk' : 'web', APP_VER.replace(/^app /, ''));

  async function openApproval(hash) {
    // 네이티브는 검증된 경로 그대로 — 두 가지를 다 태운다(v1.1.0 APK 와 동일).
    //   1) 쿠키를 직접 심는다. Capacitor 가 domain= 을 파싱해 네이티브
    //      CookieManager 로 넘기고 WebView 가 그 쿠키통을 쓴다.
    //   2) 서버가 심게 한다. loginType=set-cookie 로 5개를 내려준다.
    if (isNative()) {
      try { injectSessionCookies(); } catch (_) {}
      try { await GW.api.establishWebSession(); } catch (_) {}
    }

    // 브라우저에서 열면 쿠키를 건드리지 않는다. 우리 토큰은 gw 웹 세션으로
    // 인정되지 않고, 오히려 사용자의 진짜 세션을 덮어써서 로그아웃시킨다
    // (README "웹앱은 불가능하다" 참고).
    window.location.href = `${GW.api.ORIGIN}/${hash}`;   // 뒤로가기로 복귀
  }

  $('leaveBtn').onclick = () => {
    $('leaveSheet').hidden = false;
    $('lvDate').value = T.toKey(new Date());
    $('lvEnd').value = $('lvDate').value;
    $('lvReason').value = '';
    $('lvMsg').textContent = '';
    lvSyncType();
  };
  $('lvType').onchange = lvSyncType;
  $('lvStart').onchange = lvSyncSpan;
  $('lvReason').oninput = () => { $('lvPreview').hidden = true; $('lvActions').hidden = true; lvState = null; };
  $('lvNext').onclick = lvPreview;
  $('lvSubmit').onclick = lvSubmit;
  $('lvCancel').onclick = () => { $('lvPreview').hidden = true; $('lvActions').hidden = true; lvState = null; };
  $('lvClose').onclick = () => { $('leaveSheet').hidden = true; };

  // ── 자율휴게 신청 ────────────────────────────────────────────────────
  //
  // 확장과 같은 코드를 쓴다 (lib/break.js). 휴가와 다른 점은 셋 —
  // validateNew 를 부르지 않고, 연차를 쓰지 않고, 사유(appRmkDc)가 들어간다.
  let brState = null;

  function brSyncSpan() {
    const st = $('brStart').value;
    const sp = GW.break.span(st, Number($('brMin').value));
    $('brSpan').textContent = st
      ? `구간 ${lvHm(sp.start)}~${lvHm(sp.end)} · ${sp.minutes}분`
      : '시작 시각을 입력해 주세요.';
    $('brPreview').hidden = true; $('brActions').hidden = true; brState = null;
  }

  // 두 신청서가 같은 시트를 쓴다. 근태 코드도 항목 모양도 같고 결재 양식만 다르다.
  let brKind = 'self';

  async function brPreview() {
    const dk = $('brDate').value, st = $('brStart').value;
    const ek = $('brEnd').value || dk;
    if (!dk || !st) { $('brMsg').textContent = '날짜와 시작 시각을 입력해 주세요.'; return; }
    if (ek < dk) { $('brMsg').textContent = '종료 날짜가 시작보다 앞섭니다.'; return; }
    $('brNext').disabled = true; $('brMsg').textContent = '확인 중…';
    try {
      const pv = await GW.break.preview(brKind, dk, ek, st,
        Number($('brMin').value), $('brReason').value.trim());
      const sched = await GW.leave.profile();
      brState = { pv, sched };
      $('brPreview').hidden = false;
      $('brPreview').innerHTML =
        `<div class="r"><span>날짜</span><b>${pv.startKey === pv.endKey
          ? esc(T.label(T.fromKey(pv.startKey)))
          : `${pv.startKey} ~ ${pv.endKey} (${Number(pv.appDy)}일)`}</b></div>`
        + `<div class="r"><span>시간</span><b>${lvHm(pv.span.start)} ~ ${lvHm(pv.span.end)}`
          + `${pv.startKey === pv.endKey ? '' : ' (매일)'}</b></div>`
        + `<div class="r"><span>인정 시간</span><b>${T.fmtDuration(pv.appTm)}</b></div>`
        + `<div class="r"><span>사유</span><b>${esc(pv.reason) || '—'}</b></div>`;
      $('brActions').hidden = false;
      $('brMsg').textContent = '신청서를 만들고 결재 화면을 엽니다. 상신은 그 화면에서 누르세요.';
    } catch (e) { $('brMsg').textContent = e.message || '확인 실패'; }
    finally { $('brNext').disabled = false; }
  }

  async function brSubmit() {
    if (!brState) return;
    $('brSubmit').disabled = true; $('brMsg').textContent = '신청서 만드는 중…';
    try {
      const r = await GW.break.submit(brState.pv, brState.sched);
      $('brMsg').textContent = '결재 화면을 여는 중…';
      await openApproval(r.approvalHash);
    } catch (e) {
      $('brMsg').textContent = '실패: ' + (e.message || '');
      $('brSubmit').disabled = false;
    }
  }

  function brReset(kind) {
    brKind = kind;
    $('brTitle').textContent = kind === 'meal' ? '식사 휴게 신청' : '자율휴게 신청';
    $('brReason').placeholder = kind === 'meal' ? '예: 중식, 석식' : '예: 운동, 병원';
    $('breakSheet').hidden = false;
    $('brDate').value = T.toKey(new Date());
    $('brEnd').value = $('brDate').value;
    const n = new Date();
    $('brStart').value = `${String(n.getHours()).padStart(2, '0')}:00`;
    $('brMsg').textContent = '';
    $('brPreview').hidden = true;
    $('brActions').hidden = true;
    brState = null;
    brSyncSpan();
  }
  $('breakBtn').onclick = () => brReset('self');
  $('mealBtn').onclick = () => brReset('meal');
  $('brStart').onchange = brSyncSpan;
  $('brMin').oninput = brSyncSpan;
  $('brNext').onclick = brPreview;
  $('brSubmit').onclick = brSubmit;
  $('brCancel').onclick = () => { $('brPreview').hidden = true; $('brActions').hidden = true; brState = null; };
  $('brClose').onclick = () => { $('breakSheet').hidden = true; };

  $('loginBtn').onclick = doLogin;
  $('loginPw').onkeydown = (e) => { if (e.key === 'Enter') doLogin(); };
  $('prevM').onclick = () => { viewMonth = shiftMonth(viewMonth, -1); selectedKey = null; load(); };
  $('nextM').onclick = () => { viewMonth = shiftMonth(viewMonth, 1); selectedKey = null; load(); };
  $('menuBtn').onclick = () => { $('sheet').hidden = false; };
  $('closeSheet').onclick = () => { $('sheet').hidden = true; };
  $('sheet').onclick = (e) => { if (e.target === $('sheet')) $('sheet').hidden = true; };

  // ── 그날 근태 (누가 휴가인지) ────────────────────────────────────────
  //
  // 확장과 같은 흐름이다. 응답이 전사라 우리 팀/전체를 고르고, 날짜별로 한 번만
  // 받아 두고 범위 전환은 클라이언트에서 거른다.
  let dayScope = 'team';
  let dayKey = null;
  const dayCache = new Map();
  const KIND_NM = { leave: '휴가', trip: '출장', field: '외근', etc: '기타' };
  const dHm = (v) => `${v.slice(0, 2)}:${v.slice(2)}`;

  function paintScope() {
    for (const b of $('daySheet').querySelectorAll('[data-scope]')) {
      b.classList.toggle('on', b.dataset.scope === dayScope);
    }
  }

  function renderDay(rows, myDeptSeq) {
    const list = dayScope === 'team' && myDeptSeq
      ? rows.filter((r) => r.deptSeq === String(myDeptSeq))
      : rows;
    $('dayCount').textContent = list.length ? `${list.length}명` : '';
    if (!list.length) {
      $('dayBody').innerHTML = `<div class="dnone">${dayScope === 'team' ? '우리 팀은' : ''} 아무도 없습니다</div>`;
      return;
    }
    $('dayBody').innerHTML = ['leave', 'trip', 'field', 'etc'].map((k) => {
      const g = list.filter((r) => r.kind === k);
      if (!g.length) return '';
      return `<div class="dgrp k-${k}">${KIND_NM[k]}<i>${g.length}명</i></div>`
        + g.map((r) => `<div class="drow">
             <span class="dwho"><b>${esc(r.name)}</b>${
               dayScope === 'all' ? `<i class="ddept">${esc(r.dept)}</i>` : ''}</span>
             <span class="dwhen">${esc(r.atNm)}${
               r.allday ? '' : `<i class="dtime">${dHm(r.from)}~${dHm(r.to)}</i>`}</span>
           </div>`).join('');
    }).join('');
  }

  async function openDay(key) {
    dayKey = key;
    $('daySheet').hidden = false;
    $('dayTitle').textContent = `${T.label(T.fromKey(key))} 근태`;
    $('dayCount').textContent = '';
    paintScope();
    if (dayCache.has(key)) {
      const c = dayCache.get(key);
      renderDay(c.rows, c.myDeptSeq);
      return;
    }
    $('dayBody').textContent = '불러오는 중…';
    try {
      const rows = await GW.api.getDayAttendance(key);
      const myDeptSeq = (GW.api.getSession() || {}).deptSeq;
      dayCache.set(key, { rows, myDeptSeq });
      if (dayKey === key) renderDay(rows, myDeptSeq);
    } catch (e) {
      $('dayBody').innerHTML = `<div class="dbad">${esc(e.message || '조회 실패')}</div>`;
    }
  }

  $('daySheet').querySelector('.dayscope').onclick = (ev) => {
    const b = ev.target.closest('[data-scope]');
    if (!b || b.dataset.scope === dayScope) return;
    dayScope = b.dataset.scope;
    paintScope();
    const hit = dayCache.get(dayKey);
    if (hit) renderDay(hit.rows, hit.myDeptSeq);
    GW.store.setSettings({ dayScope }).catch(() => {});
  };
  $('dayClose').onclick = () => { $('daySheet').hidden = true; };
  $('daySheet').onclick = (e) => { if (e.target === $('daySheet')) $('daySheet').hidden = true; };

  $('cal').onclick = (e) => {
    const b = e.target.closest('button[data-key]');
    if (!b || b.disabled) return;
    selectedKey = b.dataset.key === selectedKey ? null : b.dataset.key;
    render();
    if (selectedKey) openDay(selectedKey);
  };
  $('editApply').onclick = async () => {
    const h = Number($('editHours').value);
    if (!selectedKey || !Number.isFinite(h)) return;
    await GW.store.setPlan(selectedKey, Math.round(h * 60));
    render();
  };
  $('editClear').onclick = async () => {
    if (selectedKey) { await GW.store.setPlan(selectedKey, null); render(); }
  };
  $('clearPlans').onclick = async () => {
    await GW.store.clearPlans(viewMonth); selectedKey = null; render();
  };
  $('save').onclick = async () => {
    await GW.store.setSettings({
      dailyMinutes: Math.round(Number($('daily').value || 8) * 60),
      minFlexMinutes: Math.round(Number($('minFlex').value || 6) * 60),
      breakMinutes: Math.round(Number($('breakMin').value || 0)),
    });
    $('sheet').hidden = true;
    render();
  };
  $('logout').onclick = async () => {
    await GW.auth.logout();
    clearInterval(tick);
    $('sheet').hidden = true;
    show('loginView');
  };


  // ── 근무시간 공유 (우리 팀 · 친구) ──────────────────────────────────────
  //
  // 확장의 팝업과 같은 구조다. 서버는 둘을 구분하지 않는다 —
  // 어느 쪽이든 "주소 + 열쇠" 한 쌍일 뿐이다.
  //
  //   우리 팀 : 그룹웨어 부서에서 주소가 나온다. 고를 수 있는 게 없다.
  //   친구    : 무작위 코드에서 주소가 나온다. 코드를 주고받은 사람끼리 모인다.
  //
  // 자리(selfId)는 사번에서 만든다 — 기기마다 새로 만들면 확장과 앱에서 각각
  // 한 줄씩 생기고 다시 켤 때마다 유령이 쌓인다.
  let tmTab = 'team';
  let teamCfg = null;
  let frCfg = null;        // { rooms: [{ code, label, on }], active, myName }
  let mySelf = null;
  let lastPush = { team: 0, friend: 0 };

  const tmMsg = (t, bad) => {
    $('tmMsg').textContent = t || '';
    $('tmMsg').className = 'msg' + (bad ? ' bad' : '');
  };
  const cfgOf = () => (tmTab === 'team' ? teamCfg : frCfg);

  // 방 목록을 고칠 때는 언제 고쳤는지 같이 남긴다 — 기기끼리 맞출 때 기준이 된다.
  async function saveRooms(next) {
    frCfg = await GW.store.setFriends({ ...next, at: Date.now() });
    tmSelf(frCfg)
      .then((self) => GW.team.pushRooms(self, frCfg.rooms || [], frCfg.at))
      .catch(() => {});
    return frCfg;
  }
  // 친구 탭에서 지금 보고 있는 방
  const activeRoom = () =>
    (frCfg && (frCfg.rooms || []).find((r) => r.code === frCfg.active)) || null;
  // 공유 체크박스가 가리키는 대상: 우리 팀은 팀 설정, 친구는 "이 방"
  const shareTarget = () => (tmTab === 'team' ? teamCfg : activeRoom());
  const sess = () => GW.api.getSession() || {};

  async function tmSelf(cfg) {
    const s = sess();
    if (s.compSeq && s.empSeq) {
      if (!mySelf) mySelf = await GW.team.selfFrom(s.compSeq, s.empSeq);
      return mySelf;
    }
    if (cfg && cfg.selfId) return cfg;
    return GW.team.newSelf();
  }

  async function tmIds() {
    if (tmTab === 'friend') {
      const r = activeRoom();
      return r ? GW.team.room(r.code) : null;
    }
    const s = sess();
    if (!s.compSeq || !s.deptSeq) throw new Error('부서 정보가 없습니다. 로그아웃 후 다시 로그인해 주세요.');
    return GW.team.derive(s);
  }

  function tmPaintTabs() {
    for (const b of $('tmTabs').querySelectorAll('[data-tab]')) {
      b.classList.toggle('on', b.dataset.tab === tmTab);
    }
    const rooms = (frCfg && frCfg.rooms) || [];
    const joined = tmTab === 'team' || rooms.length > 0;
    $('frRooms').hidden = tmTab !== 'friend' || !rooms.length;
    $('frJoin').hidden = tmTab !== 'friend' || rooms.length > 0;
    $('tmBar').hidden = !joined;
    for (const id of ['frAdd', 'frCopy', 'frLeave']) $(id).hidden = tmTab !== 'friend' || !joined;
    if (tmTab === 'friend') {
      // 켜 둔 방은 앞에 점을 찍는다 — 어디에 올라가고 있는지 한눈에 보이게.
      $('frRooms').innerHTML = rooms.map((r) => {
        const cls = ['frchip'];
        if (r.code === frCfg.active) cls.push('on');
        if (r.on) cls.push('live');
        return `<button type="button" class="${cls.join(' ')}" data-code="${esc(r.code)}">`
          + `${esc(r.label || GW.team.pretty(r.code))}</button>`;
      }).join('');
    }
    // 설정이 없으면 켜진 것으로 본다. 꺼 둔 사람은 그대로 꺼진 채다 —
    // 다만 이름을 못 읽어 못 켠 경우에는 켜진 척하지 않는다.
    const t = shareTarget();
    $('tmOn').checked = t ? !!t.on : !tmNeedsName;
  }

  // 표시 이름. 로그인 정보에서 읽히면 그대로 쓰고, 안 되면 전에 쓰던 값이나 입력칸을 본다.
  function nameFrom() {
    const s = sess();
    return s.userName || (teamCfg && teamCfg.myName) || (frCfg && frCfg.myName)
      || ($('tmName').value || '').trim();
  }

  // 아직 설정이 없으면 켜진 상태로 시작한다. 화면에 체크가 보이는데 실제로는
  // 안 올라가면 안 되므로, 여기서 설정을 만든다.
  let tmNeedsName = false;
  let tmForced = false;

  // 로드될 때 한 번 켠다. 끄는 건 그 다음 로드까지만이다 —
  // 꺼 둔 채로 잊는 사람이 많아서, 꺼짐이 쌓이지 않게 한다.
  async function tmDefaultOn() {
    const s = sess();
    const myName = nameFrom();
    if (!myName) { tmNeedsName = !teamCfg; return; }
    tmNeedsName = false;
    if (tmForced && teamCfg) return;      // 이 로드에서는 한 번만
    tmForced = true;

    if (!teamCfg || !teamCfg.on || teamCfg.myName !== myName) {
      const base = teamCfg || (s.compSeq && s.empSeq ? {} : GW.team.newSelf());
      teamCfg = await GW.store.setTeam({
        ...base, teamName: (teamCfg && teamCfg.teamName) || s.deptName || '우리 팀',
        myName, on: true,
      });
    }
    const rooms = frCfg.rooms || [];
    if (rooms.some((r) => !r.on) || (rooms.length && !frCfg.myName)) {
      frCfg = await GW.store.setFriends({
        ...frCfg, myName: frCfg.myName || myName,
        rooms: rooms.map((r) => (r.on ? r : { ...r, on: true })),
        at: Date.now(),
      });
    }
  }

  async function tmShow() {
    show('teamView');
    tmMsg('');
    teamCfg = await GW.store.getTeam();
    // 예전 판본은 방을 하나만 들고 있었다. 목록 구조로 옮겨 담는다.
    frCfg = GW.team.migrateRooms(await GW.store.getFriends());
    await tmDefaultOn();
    if (tmNeedsName) {
      $('tmNameWrap').hidden = false;
      tmMsg('표시 이름을 넣고 공유를 켜 주세요.', true);
    }
    tmPaintTabs();
    // 다른 기기에서 들어간 방을 가져온다. 안 돼도 이 기기 것으로 그냥 쓴다.
    try {
      const merged = await GW.team.syncRooms(await tmSelf(frCfg), frCfg);
      if (merged !== frCfg) {
        frCfg = await GW.store.setFriends(merged);
        if (!frCfg.active && (frCfg.rooms || []).length) {
          frCfg = await GW.store.setFriends({ ...frCfg, active: frCfg.rooms[0].code });
        }
        tmPaintTabs();
      }
    } catch (_) { /* 연동은 부가 기능이다 */ }
    await tmRefresh();
  }

  async function sharePush() {
    // 지난 달을 보고 있으면 state 가 이번 달이 아니다
    if (viewMonth !== T.monthKey(new Date()) || !state.rows.length) return;
    try {
      if (!teamCfg) teamCfg = await GW.store.getTeam();
      if (!frCfg) frCfg = GW.team.migrateRooms(await GW.store.getFriends());
      await tmDefaultOn();
      const self = await tmSelf(teamCfg);
      if (teamCfg && teamCfg.on && teamCfg.myName && sess().compSeq && sess().deptSeq) {
        const ids = await GW.team.derive(sess());
        await GW.team.ensure(ids, ids.root || teamCfg.teamName);
        await GW.team.publish(ids, self, await tmPayload(teamCfg.myName));
        lastPush.team = Date.now();
      }
      for (const r of (frCfg && frCfg.rooms) || []) {
        if (!r.on || !frCfg.myName) continue;
        const ids = await GW.team.room(r.code);
        await GW.team.ensure(ids, '친구');
        await GW.team.publish(ids, self, await tmPayload(frCfg.myName));
      }
      lastPush.friend = Date.now();
    } catch (_) { /* 본 기능은 막지 않는다 — 다음 주기에 다시 올린다 */ }
  }

  async function tmPayload(name) {
    const settings = await GW.store.getSettings();
    const plans = await GW.store.getPlans();
    const now = new Date();
    const s = GW.calc.summarize(
      { rows: state.rows, leaves: state.leaves, plans, holidays: state.holidays },
      settings, T.monthKey(now), now);
    const plan = GW.calc.todayPlan(s, settings, state.live, now);
    return GW.team.summarize(s, plan, {
      name: name || (cfgOf() || {}).myName, dept: sess().deptName || '',
    });
  }

  async function tmPushMaybe(force) {
    const cfg = cfgOf();
    const t = shareTarget();
    if (!cfg || !t || !t.on || !cfg.myName || !state.rows.length) return;
    if (!force && Date.now() - lastPush[tmTab] < 2 * 60 * 1000) return;
    lastPush[tmTab] = Date.now();
    try {
      const ids = await tmIds();
      if (!ids) return;
      await GW.team.ensure(ids, tmTab === 'team' ? ids.root || cfg.teamName : '친구');
      await GW.team.publish(ids, await tmSelf(cfg), await tmPayload());
    } catch (_) { /* 본 기능은 막지 않는다 */ }
  }

  async function tmRefresh() {
    const cfg = cfgOf();
    if (tmTab === 'friend' && !activeRoom()) {
      $('tmTitle').textContent = '친구';
      $('tmCount').textContent = '';
      $('tmList').innerHTML = '';
      return;
    }
    $('tmList').textContent = '불러오는 중…';
    try {
      const ids = await tmIds();
      let nm;
      if (tmTab === 'team') {
        // 묶인 이름(뿌리)을 제목으로 쓴다 — 하위 조직이 한 방에 모이기 때문이다.
        nm = ids.root || sess().deptName || (cfg && cfg.teamName) || '우리 팀';
        if (cfg && cfg.teamName !== nm) teamCfg = await GW.store.setTeam({ ...cfg, teamName: nm });
      } else {
        const r = activeRoom();
        nm = r.label || GW.team.pretty(r.code);
      }
      $('tmTitle').textContent = nm;
      await GW.team.ensure(ids, tmTab === 'team' ? nm : '친구');
      const t = shareTarget();
      if (t && t.on && cfg.myName && state.rows.length) {
        lastPush[tmTab] = Date.now();
        await GW.team.publish(ids, await tmSelf(cfg), await tmPayload());
      }
      tmRender((await GW.team.fetchTeam(ids)).members || [], await tmSelf(cfg));
      tmFetchedAt = Date.now();
    } catch (e) {
      $('tmList').innerHTML = `<div class="dbad">${esc(e.message)}</div>`;
    }
  }

  // 마지막으로 받은 목록. 시계가 흐르는 값은 받은 값이 아니라 지금 시각으로
  // 다시 계산하므로, 새로 받지 않아도 30초마다 다시 그려 준다.
  let tmLast = null;
  let tmFetchedAt = 0;
  let tmTick = null;

  function tmStartTick() {
    clearInterval(tmTick);
    tmTick = setInterval(async () => {
      if ($('teamView').hidden || !tmLast) { clearInterval(tmTick); tmTick = null; return; }
      if (document.hidden) return;
      // 남이 올린 값은 열 때 한 번 받고 끝이었다. 켜 둔 동안 1분마다 다시 받는다.
      if (Date.now() - tmFetchedAt > 60 * 1000) {
        tmFetchedAt = Date.now();
        const tab = tmTab;
        try {
          const ids = await tmIds();
          const data = ids && await GW.team.fetchTeam(ids);
          if (data && tab === tmTab && !$('teamView').hidden) tmLast.members = data.members || [];
        } catch (_) { /* 다음 주기에 */ }
      }
      tmRender(tmLast.members, tmLast.self);
    }, 30 * 1000);
  }

  function tmRender(members, self) {
    tmLast = { members, self };
    if (!tmTick) tmStartTick();
    // 예전 판본이 기기마다 자리를 새로 만들어서 같은 사람이 여러 줄로 남아 있을 수
    // 있다. 이름이 같으면 가장 최근 것만 남긴다.
    const byName = new Map();
    for (const m of members) {
      const k = m.name || m.id;
      const cur = byName.get(k);
      if (!cur || (m.at || 0) > (cur.at || 0)) byName.set(k, m);
    }
    const list = [...byName.values()];
    $('tmCount').textContent = list.length ? `${list.length}명` : '';
    if (!list.length) {
      $('tmList').innerHTML = '<div class="dnone">아직 아무도 공유하지 않았습니다</div>';
      return;
    }
    const today = T.toKey(new Date());
    const myId = self && self.selfId;
    $('tmList').innerHTML = list.map((m) => {
      const fresh = T.toKey(new Date(m.at)) === today;
      // 올라온 값은 5분마다 찍히는 스냅샷이다. 그대로 쓰면 5분에 한 번 훌쩍 뛰고
      // 그 사이에는 멈춰 있다 — 지금 시각으로 다시 센다.
      const now = GW.team.live(m, new Date());
      let right = '<i class="tmstale">오늘 기록 없음</i>';
      if (m.leaveNm && !m.outAt) right = `<i class="tmleave">${esc(m.leaveNm)}</i>`;
      else if (fresh && m.outAt) {
        // "퇴근" 은 실제로 타각을 찍었을 때만이다. 목표 시간을 채운 것과 구분한다 —
        // 8시간을 채웠다고 퇴근으로 찍으면 아직 일하는 사람이 간 것처럼 보인다.
        // (예전 판본은 done 을 안 보내므로 그때는 "충족" 으로 떨어진다)
        const label = m.done ? '퇴근'
          : now.leftMin == null ? ''
            : now.leftMin <= 0 ? '충족' : `${T.fmtDuration(now.leftMin)} 남음`;
        right = `<b class="tmout${m.done ? ' done' : ''}">${esc(m.outAt)}</b><i>${label}</i>`;
      }
      const sub = [
        fresh && m.inAt ? `출근 ${esc(m.inAt)}` : null,
        fresh && now.workedMin != null ? `경과 ${short(now.workedMin)}` : null,
        m.monthLeftMin == null ? null
          : m.monthLeftMin <= 0 ? '이달 충족' : `이달 ${short(m.monthLeftMin)}`,
      ].filter(Boolean).join(' · ');
      // 부서는 이름 옆에 둔다. 아래 줄에 붙이면 "이달 …" 이 밀려 잘린다.
      // 제목과 같은 부서면 군더더기라 뺀다.
      const dept = m.dept && m.dept !== $('tmTitle').textContent ? `<i>${esc(m.dept)}</i>` : '';
      return `<div class="tmrow${m.id === myId ? ' me' : ''}">
          <span class="tmwho">
            <span class="tmnm"><b>${esc(m.name)}</b>${dept}</span>
            ${sub ? `<em>${sub}</em>` : ''}</span>
          <span class="tmright">${right}</span>
        </div>`;
    }).join('');
  }

  $('teamBtn').onclick = tmShow;
  $('tmBack').onclick = () => show('mainView');

  $('tmTabs').onclick = async (ev) => {
    const b = ev.target.closest('[data-tab]');
    if (!b || b.dataset.tab === tmTab) return;
    tmTab = b.dataset.tab;
    tmMsg('');
    tmPaintTabs();
    await tmRefresh();
  };

  $('tmOn').onchange = async () => {
    // 친구 탭에서는 방마다 따로 켜고 끈다.
    const save = (v) => (tmTab === 'team'
      ? GW.store.setTeam(v).then((x) => (teamCfg = x))
      : GW.store.setFriends(v).then((x) => (frCfg = x)));
    const setOn = (on) => (tmTab === 'team'
      ? save({ ...teamCfg, on })
      : saveRooms({
        ...frCfg,
        rooms: (frCfg.rooms || []).map((r) => (r.code === frCfg.active ? { ...r, on } : r)),
      }));
    const cfg = cfgOf();
    if (!$('tmOn').checked) {
      try {
        const ids = await tmIds();
        if (ids) await GW.team.withdraw(ids, await tmSelf(cfg));
      } catch (_) {}
      await setOn(false);
      $('tmNameWrap').hidden = true;
      tmMsg('공유를 껐습니다. 올려 둔 내 기록도 지웠습니다.');
      return tmRefresh();
    }
    try {
      if (!(await tmIds())) throw new Error('먼저 코드를 만들거나 참여해 주세요.');
    } catch (e) { $('tmOn').checked = false; return tmMsg(e.message, true); }
    const s = sess();
    const myName = s.userName || (cfg && cfg.myName)
      || (teamCfg && teamCfg.myName) || (frCfg && frCfg.myName) || ($('tmName').value || '').trim();
    if (!myName) {
      $('tmNameWrap').hidden = false;
      $('tmName').focus();
      $('tmOn').checked = false;
      return tmMsg('표시 이름을 넣고 다시 켜 주세요.', true);
    }
    $('tmNameWrap').hidden = true;
    if (tmTab === 'team') {
      const base = teamCfg || (s.compSeq && s.empSeq ? {} : GW.team.newSelf());
      await save({ ...base, teamName: (teamCfg && teamCfg.teamName) || '우리 팀', myName, on: true });
    } else {
      await save({ ...frCfg, myName });
      await setOn(true);
    }
    tmMsg('공유를 켰습니다.');
    await tmPushMaybe(true);
    tmRefresh();
  };

  // ── 친구 방 ────────────────────────────────────────────────────────────
  //
  // 방은 여러 개 만들 수 있다. 각 방은 따로 켜고 끈다 —
  // 켜 둔 방마다 내 근무시간이 올라간다.
  $('frNew').onclick = async () => {
    // 서버에 자리를 먼저 잡고, 성공한 뒤에만 목록에 넣는다.
    // 거절당했는데 "만들었습니다" 라고 해 두면 없는 방이 칩으로 남는다.
    const code = GW.team.newCode();
    $('frNew').disabled = true;
    tmMsg('만드는 중…');
    try {
      await GW.team.ensure(await GW.team.room(code), '친구');
    } catch (e) {
      $('frNew').disabled = false;
      return tmMsg(e.message, true);
    }
    $('frNew').disabled = false;
    // 만들자마자 켜진다. 꺼 두면 켜는 걸 잊는다.
    await saveRooms({
      ...frCfg, myName: frCfg.myName || nameFrom(),
      rooms: [...(frCfg.rooms || []), { code, label: '', on: true }], active: code,
    });
    tmPaintTabs();
    tmMsg('방을 만들었습니다. 코드를 복사해 보내세요.');
    await tmRefresh();
  };

  $('frAdd').onclick = () => {
    $('frJoin').hidden = false;
    $('frInput').focus();
  };

  $('frJoinBtn').onclick = async () => {
    const code = GW.team.normCode($('frInput').value);
    if (code.length < 8) { tmMsg('코드가 올바르지 않습니다.', true); return; }
    if ((frCfg.rooms || []).some((r) => r.code === code)) {
      frCfg = await GW.store.setFriends({ ...frCfg, active: code });
      $('frInput').value = '';
      tmPaintTabs();
      tmMsg('이미 참여 중인 방입니다.');
      return tmRefresh();
    }
    $('frJoinBtn').disabled = true;
    tmMsg('확인 중…');
    try {
      const data = await GW.team.fetchTeam(await GW.team.room(code));
      await saveRooms({
        ...frCfg, myName: frCfg.myName || nameFrom(),
        rooms: [...(frCfg.rooms || []), { code, label: '', on: true }], active: code,
      });
      $('frInput').value = '';
      tmPaintTabs();
      tmMsg(`참여했습니다 (${(data.members || []).length}명).`);
      await tmRefresh();
    } catch (e) { tmMsg(e.message, true); }
    $('frJoinBtn').disabled = false;
  };

  $('frRooms').onclick = async (ev) => {
    const b = ev.target.closest('[data-code]');
    if (!b || b.dataset.code === frCfg.active) return;
    // 어느 방을 보고 있느냐는 기기마다 다른 것이라 올리지 않는다.
    frCfg = await GW.store.setFriends({ ...frCfg, active: b.dataset.code });
    tmMsg('');
    tmPaintTabs();
    await tmRefresh();
  };

  $('frCopy').onclick = async () => {
    const r = activeRoom();
    if (!r) return;
    const c = GW.team.pretty(r.code);
    try {
      await navigator.clipboard.writeText(c);
      tmMsg('코드를 복사했습니다. 이 코드를 가진 사람은 서로의 근무시간을 봅니다.');
    } catch (_) { tmMsg(c); }
  };

  $('frLeave').onclick = async () => {
    const r = activeRoom();
    if (!r) return;
    try { await GW.team.withdraw(await GW.team.room(r.code), await tmSelf(frCfg)); } catch (_) {}
    const rooms = (frCfg.rooms || []).filter((x) => x.code !== r.code);
    await saveRooms({ ...frCfg, rooms, active: rooms.length ? rooms[0].code : null });
    tmPaintTabs();
    tmMsg('방에서 나왔습니다. 올려 둔 내 기록도 지웠습니다.');
    await tmRefresh();
  };

  // ── 바뀐 점 ────────────────────────────────────────────────────────────
  // 확장과 같은 notes.json 을 쓴다. 아래 "바뀐 점" 으로 언제든 다시 볼 수 있고,
  // 버전업 뒤 한 번 띄우는 건 거들 뿐이다.
  let notesDoc = null;
  async function loadNotes() {
    if (notesDoc) return notesDoc;
    let n;
    try { n = await (await fetch('/notes.json', { cache: 'no-store' })).json(); }
    catch (_) { return null; }
    if (!n || !n.version || !(n.items || []).length) return null;
    notesDoc = n;
    return notesDoc;
  }
  function paintNotes(n) {
    $('noteTitle').textContent = `${n.title || '바뀐 점'} · v${n.version}`;
    $('noteList').innerHTML = n.items.map((t) => `<li>${esc(t)}</li>`).join('');
    $('noteSheet').hidden = false;
  }
  // 본 것으로 적는 건 닫을 때다 — 띄우자마자 적으면 읽어 보기도 전에 사라진다.
  // 처음 들어온 사람에게는 띄우지 않는다.
  async function showNotesOnce() {
    const n = await loadNotes();
    if (!n) return;
    let seen;
    try { seen = localStorage.getItem('seenNotes'); } catch (_) { return; }
    if (seen === n.version) return;
    if (!seen) { try { localStorage.setItem('seenNotes', n.version); } catch (_) {} return; }
    paintNotes(n);
  }
  function closeNotes() {
    $('noteSheet').hidden = true;
    if (notesDoc) { try { localStorage.setItem('seenNotes', notesDoc.version); } catch (_) {} }
  }
  $('noteOk').onclick = closeNotes;
  $('noteOpen').onclick = async () => {
    const n = await loadNotes();
    if (n) paintNotes(n);
  };

  // ── 개선 요청 ──────────────────────────────────────────────────────────
  // 설정 시트 안에만 있으면 아무도 못 찾는다. 메인 화면 위쪽에도 버튼으로 둔다.
  $('fbOpen').onclick = $('fbOpenTop').onclick = () => {
    $('sheet').hidden = true;
    $('fbSheet').hidden = false;
    $('fbMsg').textContent = '';
    $('fbText').focus();
  };
  $('fbClose').onclick = () => { $('fbSheet').hidden = true; };

  $('fbSend').onclick = async () => {
    const text = $('fbText').value.trim();
    if (!text) { $('fbMsg').textContent = '내용을 적어 주세요.'; return; }
    $('fbSend').disabled = true;
    $('fbMsg').textContent = '보내는 중…';
    try {
      const s = GW.api.getSession() || {};
      await GW.feedback.send(text, { name: s.userName || '', dept: s.deptName || '', ver: APP_VER });
      $('fbText').value = '';
      $('fbMsg').textContent = '보냈습니다. 고맙습니다.';
    } catch (e) {
      $('fbMsg').textContent = e.message || '보내지 못했습니다.';
    }
    $('fbSend').disabled = false;
  };

  // ── 키보드 · 뒤로가기 ──────────────────────────────────────────────────
  // 시트를 여닫는 코드가 곳곳에서 hidden 을 직접 바꾼다. 그걸 다 고치는 대신
  // hidden 이 바뀌는 걸 지켜보다가 기록(history)을 맞춘다.
  //
  // 무엇이든 하나 열려 있으면 기록을 한 칸 쌓아 두고, 뒤로가기가 오면 맨 위
  // 하나를 닫는다(아직 열린 게 남으면 다시 한 칸 쌓는다). 코드가 전부 닫으면
  // 쌓아 둔 칸을 걷어 낸다. 시트끼리 갈아탈 때(설정 → 개선 요청)는 닫힘과 열림이
  // 같은 틱에 일어나 관찰자가 한 번에 보므로 칸이 흔들리지 않는다.
  //
  // 맨 위부터. 닫을 때는 각자의 닫기 버튼을 누른다 — 바뀐 점은 닫을 때 "본 것" 으로
  // 적는 등 닫기마다 하는 일이 따로 있다.
  const LAYERS = [
    ['noteSheet', 'noteOk'], ['fbSheet', 'fbClose'], ['leaveSheet', 'lvClose'],
    ['breakSheet', 'brClose'], ['daySheet', 'dayClose'], ['sheet', 'closeSheet'],
    ['teamView', 'tmBack'],
  ];
  const openLayers = () => LAYERS.filter(([id]) => !$(id).hidden);
  const closeTop = () => { const top = openLayers()[0]; if (top) $(top[1]).click(); };

  // 다른 페이지(그룹웨어 결재 화면)에 갔다가 돌아오면 쌓아 둔 칸이 남아 있다.
  if (history.state && history.state.ov) history.replaceState(null, '');
  let stacked = false, skipPop = false;
  function syncHistory() {
    const n = openLayers().length;
    if (n && !stacked) { history.pushState({ ov: 1 }, ''); stacked = true; }
    else if (!n && stacked) { stacked = false; skipPop = true; history.back(); }
  }
  const watch = new MutationObserver(syncHistory);
  for (const [id] of LAYERS) watch.observe($(id), { attributes: true, attributeFilter: ['hidden'] });
  window.addEventListener('popstate', () => {
    if (skipPop) { skipPop = false; return; }
    stacked = false;
    closeTop();
    syncHistory();   // 닫을 게 없었거나 아직 남았으면 칸을 다시 맞춘다
  });

  const visible = (el) => el && !el.disabled && !el.closest('[hidden]');
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (openLayers().length) { e.preventDefault(); closeTop(); }
      return;
    }
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;   // 한글 조합 중 Enter 는 글자 확정이다
    const t = e.target;
    // 개선 요청은 여러 줄이라 Enter 는 줄바꿈이다. Ctrl/⌘+Enter 로 보낸다.
    if (t.id === 'fbText') {
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); $('fbSend').click(); }
      return;
    }
    if (t.tagName !== 'INPUT' || t.type === 'checkbox') return;
    // 칸 옆에 붙은 버튼이 있으면 그것(코드 → 참여, 시간 → 적용), 아니면 시트의 첫 주 버튼.
    // 휴가·휴게는 첫 주 버튼이 [확인] 이다 — Enter 로 신청서까지 만들지는 않는다.
    const scope = t.closest('.erow') || t.closest('.sheetcard');
    const btn = scope && [...scope.querySelectorAll('button.primary')].find(visible);
    if (btn) { e.preventDefault(); btn.click(); }
    else if (t.closest('#teamView')) t.blur();   // 누를 버튼이 없으면 폰 키보드만 닫는다
  });

  // subPath 로 바로 열기. 아이폰 홈 화면에 /leave · /break 를 따로 추가하면
  // 두 번 탭에 신청서가 뜬다. nginx 가 모든 경로를 index.html 로 떨어뜨린다.
  //
  // 로그인 전에 들어와도 경로를 기억했다가 로그인 뒤에 연다.
  const ROUTES = { '/leave': 'leaveBtn', '/break': 'breakBtn', '/meal': 'mealBtn', '/team': 'teamBtn' };

  function openRoute() {
    const btn = ROUTES[location.pathname.replace(/\/+$/, '') || '/'];
    if (btn && $(btn)) $(btn).click();
  }

  (async () => {
    const s = await GW.auth.restore();
    if (s) { enterMain(); openRoute(); showNotesOnce(); } else { show('loginView'); }
  })();
})();
