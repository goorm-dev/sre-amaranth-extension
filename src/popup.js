(function () {
  const T = GW.time;
  const $ = (id) => document.getElementById(id);
  let viewMonth = T.monthKey(new Date());
  let state = { rows: [], leaves: [], plans: {}, holidays: null, live: null, loading: false, error: null, at: null };
  GW.feedback.ping('ext', chrome.runtime.getManifest().version);   // 사용 중 신호 (하루 한 번, 이름 없이)

  const shiftMonth = (mKey, d) => {
    const [y, m] = mKey.split('-').map(Number);
    return T.monthKey(new Date(y, m - 1 + d, 1));
  };

  function feasibility(s) {
    switch (s.feasibility) {
      case 'done': return { cls: 'ok', text: `소정근로 충족 (+${T.fmtDuration(-s.remainingMin)})` };
      case 'ok': return { cls: 'ok', text: '남은 근무일 매일 6시간이면 충족' };
      case 'tight': return { cls: 'warn', text: `매일 6시간으론 부족 · 하루 ${T.fmtDuration(s.avgNeededMin)} 필요` };
      case 'impossible': return { cls: 'bad', text: `매일 8시간을 채워도 ${T.fmtDuration(s.remainingMin - s.parCapacity)} 부족` };
      default: return { cls: '', text: '' };
    }
  }

  const row = (l, v, cls) => `<div class="row"><span>${l}</span><b class="${cls || ''}">${v}</b></div>`;

  // 캘린더 칸에 들어갈 짧은 표기: 470 → "7:50"
  const esc = (v) => String(v == null ? '' : v)
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  // 반올림을 먼저 한다. 479.7분을 시·분으로 나눈 뒤 분만 반올림하면 7:60 이 된다.
  const short = (v) => { const min = Math.round(v); return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`; };

  let selectedKey = null;

  // 남은 근무일에 계획/휴가가 없으면 평균 필요 시간을 미리 채워 보여준다.
  function renderCalendar(s) {
    const { first, last } = T.monthRange(viewMonth);
    const byKey = Object.fromEntries(s.rows.map((r) => [r.key, r]));
    const cells = [];
    for (let i = 0; i < first.getDay(); i++) cells.push('<button class="blank" disabled></button>');

    for (const d of T.eachDay(first, last)) {
      const key = T.toKey(d);
      const r = byKey[key] || {};
      const past = key < s.todayKey;
      const cls = ['cal-day'];
      let value = '';

      // 휴가는 지났든 안 지났든 휴가로 보여야 한다. 전에는 지난 날이 전부
      // '마감' 으로 빠져서, 내가 쉰 날이 평범한 지난 근무일과 똑같이 보였다.
      // 서버가 이미 반영한 휴가는 creditMin 이 0 이므로 onLeave 로 가른다.
      const onLeave = r.creditMin > 0 || r.onLeave;
      if (r.standardMin && onLeave) cls.push('leave');

      if (!r.standardMin) {
        cls.push('off');
      } else if (past) {
        cls.push('done');
        // 월 집계와 같은 값이어야 한다 — 미반영 휴게를 뺀 실질 인정근무 + 휴가 크레딧
        value = short(r.workedMin + r.creditMin);
      } else if (r.planMin != null) {
        cls.push('plan');
        value = short(r.planMin);
      } else if (r.creditMin > 0) {
        value = short(Math.max(0, r.standardMin - r.creditMin));
      } else if (s.avgNeededMin != null) {
        value = short(s.avgNeededMin);
      }
      // 휴게·외출은 필요 근무시간을 바꾸지 않고 퇴근만 밀리므로, 값 대신 표식으로 알린다.
      if (key === s.todayKey) cls.push('today');
      if (key === selectedKey) cls.push('sel');

      const tip = [
        r.holidayNm || null,
        r.leaveNames ? `${r.leaveNames.join(', ')} ${T.fmtDuration(r.creditMin)} 인정` : null,
      ].filter(Boolean).join(' · ');
      const title = tip ? ` title="${esc(tip)}"` : '';
      // 지난 날·휴일도 누를 수 있게 둔다 — 그날 누가 쉬었는지는 볼 수 있어야 한다.
      // 계획 편집만 막으면 된다(아래 renderEditor).
      if (!r.standardMin || past) cls.push('noplan');
      const disabled = '';
      cells.push(`<button class="${cls.join(' ')}" data-key="${key}"${disabled}${title}>` +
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
    const fallback = r.planMin != null ? r.planMin
      : (r.creditMin > 0 ? Math.max(0, r.standardMin - r.creditMin) : (s.avgNeededMin ?? s.dailyMin));
    $('editHours').value = (fallback / 60).toFixed(1);
  }

  async function load({ useCache = true } = {}) {
    if (useCache) {
      const cached = await GW.store.getCachedMonth(viewMonth);
      state = {
        rows: cached ? cached.rows : [], leaves: cached ? (cached.leaves || []) : [],
        live: null, loading: true, error: null, at: cached ? cached.at : null,
      };
      await render();
    }
    try {
      const [rows, leaves] = await Promise.all([
        GW.api.getMonth(viewMonth),
        GW.api.getMonthLeaves(viewMonth).catch(() => []),
      ]);
      state.holidays = await loadHolidays(viewMonth);
      await GW.store.cacheMonth(viewMonth, rows, leaves);
      // 오늘 타각은 근태 배치(다음날 새벽) 전이라 월 조회에 없다. 따로 읽는다.
      let live = null;
      if (viewMonth === T.monthKey(new Date())) {
        try { live = await GW.api.getComeLeave(T.toKey(new Date())); } catch (_) {}
      }
      state = { ...state, rows, leaves, live, loading: false, error: null, at: Date.now() };
    } catch (e) {
      state = { ...state, loading: false, error: e.message };
    }
    await render();
  }


  // 회사 휴일. 서버 목록이 1순위고, 실패하면 내장 표로 폴백한다.
  async function loadHolidays(monthKey) {
    const year = Number(monthKey.slice(0, 4));
    const cached = await GW.store.getCachedHolidays(year);
    if (cached) return cached;
    try {
      const h = await GW.api.getHolidays(year);
      await GW.store.cacheHolidays(year, h);
      return h;
    } catch (_) {
      return null;
    }
  }

  // 맨 위 큰 숫자. 기본은 남은 시간이고, [누적] 을 고르면 지금까지 일한 시간을 띄운다.
  // 오늘 몫은 타각으로 메우므로 30초마다 다시 그릴 때 같이 올라간다.
  let heroMode = 'left';
  chrome.storage.local.get('heroMode').then(({ heroMode: m }) => {
    if (m === 'done') { heroMode = 'done'; render(); }
  }).catch(() => {});
  function setHeroMode(m) {
    heroMode = m;
    chrome.storage.local.set({ heroMode: m }).catch(() => {});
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
  chrome.storage.local.get('paceMode').then(({ paceMode: m }) => {
    if (m === 'live') { paceMode = 'live'; render(); }
  }).catch(() => {});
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
    chrome.storage.local.set({ paceMode: m }).catch(() => {});
    render();
  }
  $('rows').addEventListener('click', (e) => {
    // 토글이다 — 어느 쪽을 눌러도 다른 쪽으로 넘어간다.
    if (e.target.closest('.paceseg')) setPaceMode(paceMode === 'live' ? 'day' : 'live');
  });

  async function render() {
    const settings = await GW.store.getSettings();
    state.plans = await GW.store.getPlans();
    const s = GW.calc.summarize({ rows: state.rows, leaves: state.leaves, plans: state.plans, holidays: state.holidays }, settings, viewMonth, new Date());
    const [y, m] = viewMonth.split('-');
    const f = feasibility(s);

    $('monthLabel').textContent = `${y}년 ${Number(m)}월`;
    $('remaining').textContent = T.fmtDuration(Math.max(s.remainingMin, 0));
    $('remaining').className = 'val' + (s.remainingMin <= 0 ? ' ok' : '');
    $('feasibility').textContent = f.text;
    $('feasibility').className = 'sub ' + f.cls;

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
      row('하루 필요', s.avgNeededMin == null
        ? (s.planBalanceMin == null ? '-'
          : `계획 ${s.planBalanceMin >= 0 ? '초과' : '부족'} ${T.fmtDuration(Math.abs(s.planBalanceMin))}`)
        : T.fmtDuration(s.avgNeededMin)),
      paceRow(s, plan, viewMonth === T.monthKey(new Date())),
    ].join('');

    const isCurrent = viewMonth === T.monthKey(new Date());
    paintHero(s, plan, isCurrent);
  // 퇴근 시각 옆에 붙는 "(2시간 12분 남음)". 이미 지났으면 "(충족)".
  const leftLabel = (min) => (min > 0 ? `${T.fmtDuration(min)} 남음` : '충족');

    $('plan').innerHTML = !isCurrent || !plan ? '' : plan.done
      ? `<div class="ptop">
           <span class="pl">오늘 근무</span><b class="pt done">${T.fmtDuration(plan.workedMin)}</b>
           <i class="pe">${plan.inAt} → ${plan.outAt}</i>
         </div>`
      : `<div class="ptop">
           <span class="pl">오늘 출근</span><b class="pt">${plan.inAt}</b>
           <i class="pe">${T.fmtDuration(plan.elapsedMin)} 경과</i>
         </div>
         ${plan.creditMin ? `<div class="planleave">${plan.leaveNames.join(' + ')} ${T.fmtDuration(plan.creditMin)} 인정</div>` : ''}
         ${plan.singleTarget
           ? `<div class="planline hl"><span>오늘 필요 (${T.fmtDuration(plan.needMin)})</span>
                <b>${plan.parOut} <em class="left">(${leftLabel(plan.parLeftMin)})</em></b></div>`
           : `<div class="planline"><span>최소 (${T.fmtDuration(plan.minNeedMin)})</span>
                <b>${plan.minOut} <em class="left">(${leftLabel(plan.minLeftMin)})</em></b></div>
              <div class="planline hl"><span>정량 (${T.fmtDuration(plan.needMin)})</span>
                <b>${plan.parOut} <em class="left">(${leftLabel(plan.parLeftMin)})</em></b></div>`}`;

    const notes = [];
    if (s.anomalies.length) {
      notes.push(`근태 이상 ${s.anomalies.length}일 (${
        s.anomalies.map((a) => `${Number(a.key.slice(5, 7))}/${Number(a.key.slice(8))}`).join(', ')
      }) — 인정근무가 0입니다. 근태조정을 신청하세요.`);
    }
    if (state.error) notes.push(state.error);
    else if (s.estimatedCount) notes.push(`아직 집계 전인 ${s.estimatedCount}일은 ${s.holidaySource === 'server' ? '회사 휴일 기준으로' : '공휴일 표로'} 추정했습니다.`);
    if (!GW.holidays.hasTable(Number(y))) notes.push(`${y}년 공휴일 표가 없습니다.`);
    $('hint').textContent = notes.join(' ');
    $('hint').className = 'hint' + (state.error || s.anomalies.length ? ' bad' : '');

    renderCalendar(s);
    renderEditor(s);

    $('stamp').textContent = state.loading ? '불러오는 중…'
      : state.at ? `갱신 ${new Date(state.at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}` : '';

    $('daily').value = settings.dailyMinutes / 60;
    $('minFlex').value = settings.minFlexMinutes / 60;
    $('breakMin').value = settings.breakMinutes;
    $('holAdd').value = (settings.holidayAdd || []).join(', ');
    $('holRemove').value = (settings.holidayRemove || []).join(', ');
    paintCorners(settings.panelCorner);
    paintPanelToggle(settings.panelHidden);
    $('panelBubble').checked = !!settings.panelBubble;
    dayScope = settings.dayScope || 'team';
  }

  const parseDates = (t) => (t || '').split(/[,\s]+/).map((x) => x.trim()).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x));

  // ── 그날 근태 (누가 휴가인지) ────────────────────────────────────────
  //
  // 달력 날짜를 누르면 뜬다. 응답이 전사라서 우리 팀만 볼지 전체를 볼지 고른다.
  // 날짜별로 한 번만 받아 두고 범위 전환은 클라이언트에서 거른다.
  let dayScope = 'team';
  let dayKey = null;
  const dayCache = new Map();

  function paintScope() {
    for (const b of $('daySheet').querySelectorAll('[data-scope]')) {
      b.classList.toggle('on', b.dataset.scope === dayScope);
    }
  }

  const KIND_NM = { leave: '휴가', trip: '출장', field: '외근', etc: '기타' };

  function renderDay(rows, myDeptSeq) {
    const list = dayScope === 'team' && myDeptSeq
      ? rows.filter((r) => r.deptSeq === String(myDeptSeq))
      : rows;
    // 목록이 잘려도 총원이 제목에 있으면 더 있다는 게 보인다.
    $('dayCount').textContent = list.length ? `${list.length}명` : '';
    if (!list.length) {
      $('dayBody').innerHTML = `<div class="dnone">${dayScope === 'team' ? '우리 팀은' : ''} 아무도 없습니다</div>`;
      return;
    }
    // 휴가 → 출장 → 외근 순으로 묶는다. 궁금한 건 대개 휴가다.
    const order = ['leave', 'trip', 'field', 'etc'];
    $('dayBody').innerHTML = order.map((k) => {
      const g = list.filter((r) => r.kind === k);
      if (!g.length) return '';
      return `<div class="dgrp k-${k}">${KIND_NM[k]}<i>${g.length}명</i></div>`
        + g.map((r) => `<div class="drow">
             <span class="dwho"><b>${esc(r.name)}</b>${
               dayScope === 'all' ? `<i class="ddept">${esc(r.dept)}</i>` : ''}</span>
             <span class="dwhen">${esc(r.atNm)}${
               r.allday ? '' : `<i class="dtime">${hm(r.from)}~${hm(r.to)}</i>`}</span>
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
      const { rows, myDeptSeq } = dayCache.get(key);
      renderDay(rows, myDeptSeq);
      return;
    }
    $('dayBody').textContent = '불러오는 중…';
    try {
      const [rows, id] = await Promise.all([
        GW.api.getDayAttendance(key),
        GW.api.wehagoIdentity().catch(() => null),
      ]);
      const myDeptSeq = id && id.deptSeq;
      dayCache.set(key, { rows, myDeptSeq });
      if (dayKey === key) renderDay(rows, myDeptSeq);
    } catch (e) {
      $('dayBody').innerHTML = `<div class="dbad">${esc(e.message || '조회 실패')}</div>`;
    }
  }

  $('daySheet').querySelector('.dayscope').onclick = async (ev) => {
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

  $('cal').onclick = (ev) => {
    const b = ev.target.closest('button[data-key]');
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
    if (!selectedKey) return;
    await GW.store.setPlan(selectedKey, null);
    render();
  };
  $('clearPlans').onclick = async () => {
    await GW.store.clearPlans(viewMonth);
    selectedKey = null;
    render();
  };

  // 확장은 읽기 전용이다. 신청서 작성은 그룹웨어 화면에서 하도록 이동만 시킨다.
  // 이미 열려 있는 gw.goorm.io 탭이 있으면 그 탭을 재사용한다.
  const openScreen = (code) => openUrl(GW.screens.url(code));

  // 어느 탭으로 갈지. 지금 창의 활성 탭이 1순위다. tabs.query 는 결재 팝업 같은
  // 창의 탭도 돌려주므로, 그냥 첫 번째를 집으면 엉뚱한 창을 움직이게 된다.
  async function pickTab() {
    const match = { url: 'https://gw.goorm.io/*' };
    const [active] = await chrome.tabs.query(Object.assign({ active: true, currentWindow: true }, match));
    if (active) return active;
    const tabs = await chrome.tabs.query(match);
    for (const t of tabs) {
      try { if ((await chrome.windows.get(t.windowId)).type === 'normal') return t; } catch (_) {}
    }
    return tabs[0] || null;
  }

  async function openUrl(url) {
    const tab = await pickTab();
    if (!tab) {
      await chrome.tabs.create({ url });
      return;
    }
    await chrome.tabs.update(tab.id, { url, active: true });
    try { await chrome.windows.update(tab.windowId, { focused: true }); } catch (_) {}
  }
  document.querySelector('.links').onclick = async (ev) => {
    const b = ev.target.closest('[data-open]');
    if (!b) return;
    await openScreen(GW.screens[b.dataset.open]);
    window.close();
  };

  // ── 휴가 신청 ────────────────────────────────────────────────────────
  //
  // calculateApplicationDays → validateNew → 확인 → 0hr00011 → create → 결재 팝업.
  // 상신은 하지 않는다. 결재 화면을 열어 주고 사용자가 거기서 직접 누른다.
  //
  // 결재 팝업의 approkey 는 우리가 만들어 create 에 함께 보낸다(leave.js 참고).
  let lvState = null;
  const lv = (id) => document.getElementById(id);
  const hm = (v) => `${v.slice(0, 2)}:${v.slice(2)}`;

  function lvSyncType() {
    const t = GW.leave.TYPES[lv('lvType').value];
    lv('lvStart').value = hm(t.defStart);
    lvSyncSpan();
  }
  // 대부분 하루짜리다. 시작을 고르면 종료도 같이 맞춰 두고, 필요하면 사용자가 늘린다.
  function followEnd(startId, endId) {
    const a = lv(startId), b = lv(endId);
    a.addEventListener('change', () => { if (!b.value || b.value < a.value) b.value = a.value; });
  }
  followEnd('lvDate', 'lvEnd');
  followEnd('brDate', 'brEnd');

  function lvSyncSpan() {
    const tk = lv('lvType').value;
    const sp = GW.leave.span(tk, { startTm: lv('lvStart').value });
    lv('lvSpan').textContent = `구간 ${hm(sp.start)}~${hm(sp.end)} · 휴가 ${sp.hours}시간`;
    lv('lvPreview').hidden = true; lv('lvActions').hidden = true; lvState = null;
  }

  async function lvPreview() {
    const tk = lv('lvType').value, dk = lv('lvDate').value;
    const ek = lv('lvEnd').value || dk;
    if (!dk) { lv('lvMsg').textContent = '날짜를 선택해 주세요.'; return; }
    if (ek < dk) { lv('lvMsg').textContent = '종료 날짜가 시작보다 앞섭니다.'; return; }
    lv('lvNext').disabled = true; lv('lvMsg').textContent = '확인 중…';
    try {
      const opts = { startTm: lv('lvStart').value, reason: lv('lvReason').value };
      const pv = await GW.leave.preview(tk, dk, ek, opts);
      const sched = await GW.leave.profile();
      const val = await GW.leave.validate(pv, sched);
      lvState = { pv, sched };
      lv('lvPreview').hidden = false;
      lv('lvPreview').innerHTML =
        `<div class="r"><span>제목</span><b>${esc(GW.leave.title(pv))}</b></div>`
        + `<div class="r"><span>기간</span><b>${pv.startKey === pv.endKey ? pv.startKey
          : `${pv.startKey} ~ ${pv.endKey}`} (${Number(pv.appDy)}일)</b></div>`
        + `<div class="r"><span>구간</span><b>${hm(pv.span.start)}~${hm(pv.span.end)}</b></div>`
        + `<div class="r"><span>인정 시간</span><b>${T.fmtDuration(pv.appTm)}</b></div>`
        + `<div class="r"><span>연차 차감</span><b>${pv.ycUseCnt}일</b></div>`
        + `<div class="r"><span>비고</span><b>${esc(pv.reason) || '<span style="opacity:.5">없음</span>'}</b></div>`
        + (val.ok ? '' : `<div class="warn">⚠ ${esc(val.problems.join(', '))}</div>`);
      lv('lvActions').hidden = false;
      lv('lvSubmit').disabled = !val.ok;
      lv('lvMsg').textContent = val.ok
        ? '신청서를 만들고 결재 화면을 새 탭으로 엽니다. 상신은 그 화면에서 누르세요.'
        : '검증 경고로 진행할 수 없습니다.';
    } catch (e) { lv('lvMsg').textContent = e.message || '확인 실패'; }
    finally { lv('lvNext').disabled = false; }
  }

  async function lvSubmit() {
    if (!lvState) return;
    lv('lvSubmit').disabled = true; lv('lvMsg').textContent = '신청서 만드는 중…';
    try {
      const r = await GW.leave.submit(lvState.pv, lvState.sched);
      // 결재 화면이 본문을 못 불러오는 경우를 대비해 응답을 남긴다.
      // 팝업의 "마지막 신청 결과" 에서 그대로 복사할 수 있다.
      await chrome.storage.local.set({
        lastLeave: { at: Date.now(), title: r.titleDc, appSq: r.appSq, appDt: r.appDt,
                     coCd: r.coCd, approKey: r.approKey, linkKey: r.linkKey,
                     url: r.approvalHash },
      });
      await chrome.tabs.create({ url: GW.screens.ORIGIN + '/' + r.approvalHash });
      window.close();
    } catch (e) {
      lv('lvMsg').textContent = '실패: ' + (e.message || '');
      lv('lvSubmit').disabled = false;
    }
  }

  async function lvShowLast() {
    let last;
    try { ({ lastLeave: last } = await chrome.storage.local.get('lastLeave')); } catch (_) {}
    lv('lvLast').hidden = !last;
    if (last) lv('lvLastBody').textContent = JSON.stringify(last, null, 1);
  }

  lv('lvOpen').onclick = () => {
    lv('leaveSheet').hidden = false;
    lv('lvDate').value = T.toKey(new Date());
    lv('lvEnd').value = lv('lvDate').value;
    lv('lvReason').value = '';
    lvSyncType();
    lv('lvMsg').textContent = '';
    lvShowLast();
  };
  lv('lvType').onchange = lvSyncType;
  lv('lvStart').onchange = lvSyncSpan;
  lv('lvReason').oninput = () => { lv('lvPreview').hidden = true; lv('lvActions').hidden = true; lvState = null; };
  lv('lvNext').onclick = lvPreview;
  lv('lvSubmit').onclick = lvSubmit;
  lv('lvBack').onclick = () => { lv('lvPreview').hidden = true; lv('lvActions').hidden = true; lvState = null; };
  lv('lvClose').onclick = () => { lv('leaveSheet').hidden = true; };
  lv('leaveSheet').onclick = (e) => { if (e.target === lv('leaveSheet')) lv('leaveSheet').hidden = true; };

  // ── 자율휴게 신청 ────────────────────────────────────────────────────
  //
  // 휴가와 같은 흐름이다 (lib/break.js). 다른 점은 셋뿐이다 —
  // validateNew 를 부르지 않고, 연차를 쓰지 않고, 사유(appRmkDc)가 들어간다.
  let brState = null;

  function brSyncSpan() {
    const sp = GW.break.span(lv('brStart').value, Number(lv('brMin').value));
    lv('brSpan').textContent = lv('brStart').value
      ? `구간 ${hm(sp.start)}~${hm(sp.end)} · ${sp.minutes}분`
      : '시작 시각을 입력해 주세요.';
    lv('brPreview').hidden = true; lv('brActions').hidden = true; brState = null;
  }

  let brKind = 'self';

  function brOpenSheet(kind) {
    brKind = kind;
    lv('brTitle').textContent = kind === 'meal' ? '식사 휴게 신청' : '자율휴게 신청';
    lv('brReason').placeholder = kind === 'meal' ? '사유 (예: 중식, 석식)' : '사유 (예: 운동, 병원)';
    lv('breakSheet').hidden = false;
  }

  async function brPreview() {
    const dk = lv('brDate').value;
    const ek = lv('brEnd').value || dk;
    const st = lv('brStart').value;
    if (!dk || !st) { lv('brMsg').textContent = '날짜와 시작 시각을 입력해 주세요.'; return; }
    if (ek < dk) { lv('brMsg').textContent = '종료 날짜가 시작보다 앞섭니다.'; return; }
    lv('brNext').disabled = true; lv('brMsg').textContent = '확인 중…';
    try {
      const pv = await GW.break.preview(brKind, dk, ek, st,
        Number(lv('brMin').value), lv('brReason').value.trim());
      const sched = await GW.leave.profile();
      brState = { pv, sched };
      lv('brPreview').hidden = false;
      lv('brPreview').innerHTML =
        `<div class="r"><span>날짜</span><b>${pv.startKey === pv.endKey
          ? esc(T.label(T.fromKey(pv.startKey)))
          : `${pv.startKey} ~ ${pv.endKey} (${Number(pv.appDy)}일)`}</b></div>`
        + `<div class="r"><span>시간</span><b>${hm(pv.span.start)} ~ ${hm(pv.span.end)}</b>`
          + `${pv.startKey === pv.endKey ? '' : ' <i class="dim">매일</i>'}</div>`
        + `<div class="r"><span>인정 시간</span><b>${T.fmtDuration(pv.appTm)}</b></div>`
        + `<div class="r"><span>사유</span><b>${esc(pv.reason) || '<span style="opacity:.5">없음</span>'}</b></div>`;
      lv('brActions').hidden = false;
      lv('brMsg').textContent = '신청서를 만들고 결재 화면을 엽니다. 상신은 그 화면에서 누르세요.';
    } catch (e) { lv('brMsg').textContent = e.message || '확인 실패'; }
    finally { lv('brNext').disabled = false; }
  }

  async function brSubmit() {
    if (!brState) return;
    lv('brSubmit').disabled = true; lv('brMsg').textContent = '신청서 만드는 중…';
    try {
      const r = await GW.break.submit(brState.pv, brState.sched);
      await chrome.storage.local.set({
        lastLeave: { at: Date.now(), kind: '휴게', title: r.titleDc, appSq: r.appSq,
                     appDt: r.appDt, coCd: r.coCd, approKey: r.approKey,
                     linkKey: r.linkKey, url: r.approvalHash },
      });
      await chrome.tabs.create({ url: GW.screens.ORIGIN + '/' + r.approvalHash });
      window.close();
    } catch (e) {
      lv('brMsg').textContent = '실패: ' + (e.message || '');
      lv('brSubmit').disabled = false;
    }
  }

  // 두 신청서가 같은 시트를 쓴다. 근태 코드도 항목 모양도 같고 결재 양식만 다르다.
  function brReset(kind) {
    brOpenSheet(kind);
    lv('brDate').value = T.toKey(new Date());
    lv('brEnd').value = lv('brDate').value;
    const now = new Date();
    lv('brStart').value = `${String(now.getHours()).padStart(2, '0')}:00`;
    lv('brMsg').textContent = '';
    lv('brPreview').hidden = true;
    lv('brActions').hidden = true;
    brState = null;
    brSyncSpan();
  }
  lv('brOpen').onclick = () => brReset('self');
  lv('mlOpen').onclick = () => brReset('meal');
  lv('brStart').onchange = brSyncSpan;
  lv('brMin').oninput = brSyncSpan;
  lv('brNext').onclick = brPreview;
  lv('brSubmit').onclick = brSubmit;
  lv('brBack').onclick = () => { lv('brPreview').hidden = true; lv('brActions').hidden = true; brState = null; };
  lv('brClose').onclick = () => { lv('breakSheet').hidden = true; };
  lv('breakSheet').onclick = (e) => { if (e.target === lv('breakSheet')) lv('breakSheet').hidden = true; };

  // ── 주말(휴일)근무 신청 ─────────────────────────────────────────────
  //
  // 근태신청이 아니라 전자결재 양식 244 다. 결재선은 그룹웨어 기본값에 맡기고
  // 본문만 채운다 — 값을 남겨 두고 새 양식 창을 열면 그 창의 content script 가 채운다.
  const WK = GW.weekend;
  let wkSettings = null;   // 회사 휴일 설정(추가 휴무·해제). 시트를 열 때 읽는다

  function wkSync(touchRest) {
    if (touchRest) lv('wkRest').value = WK.suggestRest(lv('wkStart').value, lv('wkEnd').value);
    const dk = lv('wkDate').value;
    const holiday = dk ? !GW.holidays.isWorkday(dk, wkSettings) : null;
    const r = WK.check(wkValues(), holiday);
    lv('wkSpan').innerHTML = r.error ? ''
      : `근무 ${T.fmtDuration(r.workMin)}${r.warn.length ? `<br><span class="warn">${r.warn.map(esc).join('<br>')}</span>` : ''}`;
  }
  function wkValues() {
    return { date: lv('wkDate').value, kind: lv('wkKind').value, start: lv('wkStart').value,
      end: lv('wkEnd').value, rest: lv('wkRest').value.trim(), purpose: lv('wkPurpose').value.trim() };
  }

  lv('wkOpen').onclick = async () => {
    lv('weekendSheet').hidden = false;
    try { wkSettings = await GW.store.getSettings(); } catch (_) {}
    lv('wkDate').value = WK.nextWeekend();
    if (!lv('wkStart').value) lv('wkStart').value = '10:00';
    if (!lv('wkEnd').value) lv('wkEnd').value = '15:00';
    wkSync(true);
  };
  lv('wkDate').onchange = () => wkSync(false);
  lv('wkStart').onchange = lv('wkEnd').onchange = () => wkSync(true);
  lv('wkRest').oninput = lv('wkPurpose').oninput = () => wkSync(false);
  lv('wkGo').onclick = async () => {
    const v = wkValues();
    const r = WK.check(v, null);
    if (r.error) { lv('wkMsg').textContent = r.error; return; }
    lv('wkGo').disabled = true;
    try {
      // 남겨 둔 값은 새 양식 창의 content script 가 한 번 읽고 지운다 (content.js).
      await chrome.storage.local.set({ pendingWeekend: { ...v, at: Date.now() } });
      await chrome.tabs.create({ url: GW.screens.ORIGIN + '/' + WK.formHash(crypto.randomUUID()) });
      window.close();
    } catch (e) {
      lv('wkMsg').textContent = '실패: ' + (e.message || '');
      lv('wkGo').disabled = false;
    }
  };
  lv('wkClose').onclick = () => { lv('weekendSheet').hidden = true; };
  lv('weekendSheet').onclick = (e) => { if (e.target === lv('weekendSheet')) lv('weekendSheet').hidden = true; };

  $('prevM').onclick = () => { viewMonth = shiftMonth(viewMonth, -1); selectedKey = null; load(); };
  $('nextM').onclick = () => { viewMonth = shiftMonth(viewMonth, 1); selectedKey = null; load(); };
  // 새로고침은 근태 데이터와 버전 확인을 같이 강제한다. TTL 때문에 새 버전이
  // 안 보일 때 사용자가 직접 확인할 수 있는 유일한 통로다.
  $('refresh').onclick = () => { load({ useCache: false }); checkUpdate(true); };

  // 페이지 패널 위치. 고르는 즉시 저장하고, 열려 있는 gw 탭에도 바로 반영된다
  // (content.js 가 storage.onChanged 를 듣는다).
  function paintCorners(corner) {
    for (const b of $('corners').querySelectorAll('button')) {
      b.classList.toggle('on', b.dataset.corner === (corner || 'br'));
    }
  }
  // 패널을 끄면 위치 선택기도 의미가 없다. 같이 흐린다.
  function paintPanelToggle(hidden) {
    $('showPanel').checked = !hidden;
    $('corners').style.opacity = hidden ? '.4' : '';
    $('corners').style.pointerEvents = hidden ? 'none' : '';
  }
  $('showPanel').onchange = async () => {
    const hidden = !$('showPanel').checked;
    paintPanelToggle(hidden);
    await GW.store.setSettings({ panelHidden: hidden });
  };

  $('panelBubble').onchange = async () => {
    await GW.store.setSettings({ panelBubble: $('panelBubble').checked });
  };

  // 모서리를 고르면 드래그로 옮긴 좌표는 버린다 (둘이 싸우지 않게).
  $('corners').onclick = async (ev) => {
    const b = ev.target.closest('[data-corner]');
    if (!b) return;
    paintCorners(b.dataset.corner);
    await GW.store.setSettings({ panelCorner: b.dataset.corner, panelPos: null });
  };

  $('save').onclick = async () => {
    await GW.store.setSettings({
      dailyMinutes: Math.round(Number($('daily').value || 8) * 60),
      minFlexMinutes: Math.round(Number($('minFlex').value || 6) * 60),
      breakMinutes: Math.round(Number($('breakMin').value || 0)),
      holidayAdd: parseDates($('holAdd').value),
      holidayRemove: parseDates($('holRemove').value),
    });
    $('saved').textContent = '저장했습니다';
    setTimeout(() => ($('saved').textContent = ''), 1500);
    render();
  };


  // ── 근무시간 공유 (우리 팀 · 친구) ────────────────────────────────────
  //
  // 두 가지가 한 화면에 탭으로 있다. 서버는 둘을 구분하지 않는다 —
  // 어느 쪽이든 "주소 + 열쇠" 한 쌍일 뿐이다.
  //
  //   우리 팀 : 그룹웨어 부서에서 주소가 나온다. 고를 수 있는 게 없다.
  //   친구    : 무작위 코드에서 주소가 나온다. 코드를 주고받은 사람끼리 모인다.
  //             코드가 60비트 무작위라 부서명과 달리 맞혀 볼 수 없다.
  //
  // 자리(selfId)는 사번에서 만든다 — 기기마다 새로 만들면 확장과 웹앱에서 각각
  // 한 줄씩 생기고 다시 켤 때마다 유령이 쌓인다.
  let tmTab = 'team';
  let teamCfg = null;      // { teamName, myName, on, selfId, writeKey }
  let frCfg = null;        // { rooms: [{ code, label, on }], active, myName, selfId, writeKey }
  let mySelf = null;       // { selfId, writeKey } — 사번에서 만든 내 자리
  let lastPush = { team: 0, friend: 0 };

  const tmMsg = (t, bad) => {
    $('tmMsg').textContent = t || '';
    $('tmMsg').className = 'lvmsg' + (bad ? '' : ' ok');
  };
  const cfgOf = () => (tmTab === 'team' ? teamCfg : frCfg);

  // 방 목록을 고칠 때는 언제 고쳤는지 같이 남긴다 — 기기끼리 맞출 때 기준이 된다.
  // 올리는 건 조용히 한다. 실패해도 이 기기에서는 그대로 쓸 수 있어야 한다.
  async function saveRooms(next) {
    frCfg = await GW.store.setFriends({ ...next, at: Date.now() });
    tmSelf(await tmIdentity(), frCfg)
      .then((self) => GW.team.pushRooms(self, frCfg.rooms || [], frCfg.at))
      .catch(() => {});
    return frCfg;
  }
  // 친구 탭에서 지금 보고 있는 방
  const activeRoom = () =>
    (frCfg && (frCfg.rooms || []).find((r) => r.code === frCfg.active)) || null;
  // 공유 체크박스가 가리키는 대상: 우리 팀은 팀 설정, 친구는 "이 방"
  const shareTarget = () => (tmTab === 'team' ? teamCfg : activeRoom());

  // 부서·사번은 그룹웨어가 알려 준다. 콘텐츠 스크립트가 캐시해 둔 값이다.
  const tmIdentity = () => GW.api.wehagoIdentity().catch(() => null);

  async function tmSelf(id, cfg) {
    if (id && id.compSeq && id.empSeq) {
      if (!mySelf) mySelf = await GW.team.selfFrom(id.compSeq, id.empSeq);
      return mySelf;
    }
    // 사번을 못 읽었을 때만 기기별 값으로 떨어진다.
    if (cfg && cfg.selfId) return cfg;
    return GW.team.newSelf();
  }

  // 현재 탭의 주소. 우리 팀은 부서에서, 친구는 코드에서 나온다.
  async function tmIds() {
    if (tmTab === 'friend') {
      const r = activeRoom();
      return r ? GW.team.room(r.code) : null;
    }
    const id = await tmIdentity();
    if (!id || !id.compSeq || !id.deptSeq) {
      throw new Error('부서 정보를 찾지 못했습니다. gw.goorm.io 탭을 한 번 열었다가 다시 시도해 주세요.');
    }
    return GW.team.derive(id);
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
        const on = ['frchip'];
        if (r.code === frCfg.active) on.push('on');
        if (r.on) on.push('live');
        return `<button type="button" class="${on.join(' ')}" data-code="${esc(r.code)}">`
          + `${esc(r.label || GW.team.pretty(r.code))}</button>`;
      }).join('');
    }
    // 설정이 없으면 켜진 것으로 본다. 꺼 둔 사람은 그대로 꺼진 채다 —
    // 처음부터 꺼져 있으면 켜는 걸 잊은 채로 지낸다(실제로 그랬다).
    // 다만 이름을 못 읽어 못 켠 경우에는 켜진 척하지 않는다.
    const t = shareTarget();
    $('tmOn').checked = t ? !!t.on : !tmNeedsName;
  }

  // 표시 이름. 그룹웨어에서 읽히면 그대로 쓰고, 안 되면 전에 쓰던 값이나 입력칸을 본다.
  function nameFrom(id) {
    return (id && id.name) || (teamCfg && teamCfg.myName) || (frCfg && frCfg.myName)
      || ($('tmName').value || '').trim();
  }

  // 아직 설정이 없으면 켜진 상태로 시작한다. 화면에 체크가 보이는데 실제로는
  // 안 올라가면 안 되므로, 여기서 설정을 만들고 바로 한 번 올린다.
  let tmNeedsName = false;

  // 열릴 때마다 켠다. 끄는 건 그 다음 로드까지만이다 —
  // 꺼 둔 채로 잊는 사람이 많아서, 꺼짐이 쌓이지 않게 한다.
  // (팝업은 열 때마다 새로 뜨므로 "열림" 이 곧 로드다)
  async function tmDefaultOn() {
    const id = await tmIdentity();
    const myName = nameFrom(id);
    // 이름을 못 읽으면 켤 수가 없다. 체크만 켜 두면 올라가는 줄 알게 된다.
    if (!myName) { tmNeedsName = !teamCfg; return; }
    tmNeedsName = false;

    if (!teamCfg || !teamCfg.on || teamCfg.myName !== myName) {
      const base = teamCfg || (id && id.compSeq && id.empSeq ? {} : GW.team.newSelf());
      teamCfg = await GW.store.setTeam({
        ...base, teamName: (teamCfg && teamCfg.teamName) || (id && id.deptName) || '우리 팀',
        myName, on: true,
      });
    }
    // 방도 같이 켠다.
    const rooms = frCfg.rooms || [];
    if (rooms.some((r) => !r.on) || (rooms.length && !frCfg.myName)) {
      frCfg = await GW.store.setFriends({
        ...frCfg, myName: frCfg.myName || myName,
        rooms: rooms.map((r) => (r.on ? r : { ...r, on: true })),
        at: Date.now(),
      });
    }
  }

  async function tmOpenSheet() {
    $('teamSheet').hidden = false;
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
      const merged = await GW.team.syncRooms(await tmSelf(await tmIdentity(), frCfg), frCfg);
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

  async function tmPayload(id) {
    const settings = await GW.store.getSettings();
    const plans = await GW.store.getPlans();
    const now = new Date();
    const s = GW.calc.summarize(
      { rows: state.rows, leaves: state.leaves, plans, holidays: state.holidays },
      settings, T.monthKey(now), now);
    const plan = GW.calc.todayPlan(s, settings, state.live, now);
    return GW.team.summarize(s, plan, {
      name: (cfgOf() || {}).myName, dept: (id && id.deptName) || '',
    });
  }

  // 화면을 새로 그릴 때마다 부른다. 자주 불려도 2분에 한 번만 올린다.
  async function tmPushMaybe(force) {
    const cfg = cfgOf();
    const t = shareTarget();
    if (!cfg || !t || !t.on || !cfg.myName || !state.rows.length) return;
    if (!force && Date.now() - lastPush[tmTab] < 2 * 60 * 1000) return;
    lastPush[tmTab] = Date.now();
    try {
      const ids = await tmIds();
      if (!ids) return;
      const id = await tmIdentity();
      await GW.team.ensure(ids, tmTab === 'team' ? ids.root || cfg.teamName : '친구');
      await GW.team.publish(ids, await tmSelf(id, cfg), await tmPayload(id));
    } catch (_) { /* 공유가 안 돼도 본 기능은 막지 않는다 */ }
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
      const id = await tmIdentity();
      let nm = '친구';
      if (tmTab === 'team') {
        // 묶인 이름(뿌리)을 제목으로 쓴다 — "SRE팀"·"SRE 1파트" 가 한 방이므로
        // 어느 한쪽 이름을 걸면 다른 쪽 사람이 "여긴 내 팀이 아닌데" 로 읽는다.
        nm = ids.root || (id && id.deptName) || (cfg && cfg.teamName) || '우리 팀';
        if (cfg && cfg.teamName !== nm) teamCfg = await GW.store.setTeam({ ...cfg, teamName: nm });
      } else {
        const r = activeRoom();
        nm = r.label || GW.team.pretty(r.code);
      }
      $('tmTitle').textContent = nm;
      $('tmTitle').className = tmTab === 'friend' ? 'frcode' : '';
      await GW.team.ensure(ids, tmTab === 'team' ? nm : '친구');
      const t = shareTarget();
      if (t && t.on && cfg.myName && state.rows.length) {
        lastPush[tmTab] = Date.now();
        await GW.team.publish(ids, await tmSelf(id, cfg), await tmPayload(id));
      }
      tmRenderList((await GW.team.fetchTeam(ids)).members || [], await tmSelf(id, cfg));
    } catch (e) {
      $('tmList').innerHTML = `<div class="dbad">${esc(e.message)}</div>`;
    }
  }

  // "언제 퇴근하냐" 가 핵심이다. 그 값을 오른쪽에 크게 두고 나머지는 작게.
  // 마지막으로 받은 목록. 시계가 흐르는 값은 받은 값이 아니라 지금 시각으로
  // 다시 계산하므로, 새로 받지 않아도 30초마다 다시 그려 준다.
  let tmLast = null;
  let tmTick = null;

  function tmStartTick() {
    clearInterval(tmTick);
    tmTick = setInterval(() => {
      if (!$('teamSheet').hidden && tmLast) tmRenderList(tmLast.members, tmLast.self);
      else { clearInterval(tmTick); tmTick = null; }
    }, 30 * 1000);
  }

  function tmRenderList(members, self) {
    tmLast = { members, self };
    if (!tmTick) tmStartTick();
    // 예전 판본이 기기마다 자리를 새로 만들어서 같은 사람이 여러 줄로 남아 있을 수
    // 있다. 이름이 같으면 가장 최근 것만 남긴다 — 서버가 정리할 때까지의 안전장치.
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
      // 어제 올린 값을 오늘 퇴근 시각처럼 보여주면 안 된다. 날짜가 바뀌었으면 접는다.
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
      // 한 줄에 들어가야 줄마다 높이가 같다. 여기서는 "5:22" 꼴로 짧게 쓴다.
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

  $('tmOpen').onclick = tmOpenSheet;
  $('tmClose').onclick = () => { $('teamSheet').hidden = true; };
  $('teamSheet').onclick = (e) => { if (e.target === $('teamSheet')) $('teamSheet').hidden = true; };

  $('tmTabs').onclick = async (ev) => {
    const b = ev.target.closest('[data-tab]');
    if (!b || b.dataset.tab === tmTab) return;
    tmTab = b.dataset.tab;
    tmMsg('');
    tmPaintTabs();
    await tmRefresh();
  };

  // 공유를 켤 때만 자리를 만든다. 켜지 않으면 아무것도 올라가지 않는다.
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
      // 끄면 올려 둔 값도 지운다. "껐는데 어제 값이 남아 있다" 가 없게.
      try {
        const ids = await tmIds();
        if (ids) await GW.team.withdraw(ids, await tmSelf(await tmIdentity(), cfg));
      } catch (_) {}
      await setOn(false);
      $('tmNameWrap').hidden = true;
      tmMsg('공유를 껐습니다. 올려 둔 내 기록도 지웠습니다.');
      return tmRefresh();
    }
    let id;
    try {
      id = await tmIdentity();
      if (!(await tmIds())) throw new Error('먼저 코드를 만들거나 참여해 주세요.');
    } catch (e) { $('tmOn').checked = false; return tmMsg(e.message, true); }
    // 이름은 그룹웨어 응답 구조가 버전마다 달라 못 읽는 경우가 있다.
    // 그때만 직접 넣게 한다 — 팀도 방도 고를 수는 없다.
    const myName = (id && id.name) || (cfg && cfg.myName)
      || (teamCfg && teamCfg.myName) || (frCfg && frCfg.myName) || ($('tmName').value || '').trim();
    if (!myName) {
      $('tmNameWrap').hidden = false;
      $('tmName').focus();
      $('tmOn').checked = false;
      return tmMsg('표시 이름을 넣고 다시 켜 주세요.', true);
    }
    $('tmNameWrap').hidden = true;
    if (tmTab === 'team') {
      const base = teamCfg || (id && id.compSeq && id.empSeq ? {} : GW.team.newSelf());
      await save({ ...base, teamName: (teamCfg && teamCfg.teamName) || '우리 팀', myName, on: true });
    } else {
      await save({ ...frCfg, myName });
      await setOn(true);
    }
    tmMsg('공유를 켰습니다.');
    await tmPushMaybe(true);
    tmRefresh();
  };

  // ── 친구 방 ──────────────────────────────────────────────────────────
  //
  // 방은 여러 개 만들 수 있다 (점심팟 · 스터디 …). 각 방은 따로 켜고 끈다 —
  // 켜 둔 방마다 내 근무시간이 올라간다. 목록에서 하나를 골라 그 방을 본다.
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
      ...frCfg, myName: frCfg.myName || nameFrom(await tmIdentity()),
      rooms: [...(frCfg.rooms || []), { code, label: '', on: true }], active: code,
    });
    tmPaintTabs();
    tmMsg('방을 만들었습니다. 코드를 복사해 보내세요.');
    await tmRefresh();
  };

  $('frAdd').onclick = () => {
    // 이미 방이 있어도 새로 만들거나 참여할 수 있게 입력칸을 다시 연다.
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
      const data = await GW.team.fetchTeam(await GW.team.room(code));   // 없는 방이면 여기서 걸린다
      await saveRooms({
        ...frCfg, myName: frCfg.myName || nameFrom(await tmIdentity()),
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
    try {
      await GW.team.withdraw(await GW.team.room(r.code), await tmSelf(await tmIdentity(), frCfg));
    } catch (_) {}
    const rooms = (frCfg.rooms || []).filter((x) => x.code !== r.code);
    await saveRooms({ ...frCfg, rooms, active: rooms.length ? rooms[0].code : null });
    tmPaintTabs();
    tmMsg('방에서 나왔습니다. 올려 둔 내 기록도 지웠습니다.');
    await tmRefresh();
  };

  // ── 바뀐 점 ──────────────────────────────────────────────────────────
  //
  // 노트는 확장 안에 담아 둔다(src/notes.json). 저장소에서 받아 오면 그 사이
  // 새 판이 나왔을 때 설치된 것과 다른 노트를 보여 주게 된다.
  //
  // 아래 "바뀐 점" 으로 **언제든** 다시 볼 수 있다. 버전업 뒤 한 번 띄우는 건
  // 거들 뿐이라, 못 보고 지나가도 잃는 게 없다.
  let notesDoc = null;
  async function loadNotes() {
    if (notesDoc) return notesDoc;
    let n;
    try { n = await (await fetch('notes.json', { cache: 'no-store' })).json(); }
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

  // 본 것으로 적는 건 **닫을 때** 다. 띄우자마자 적어 버리면, 버전업 직후
  // 팝업이 gw.goorm.io 세션을 못 잡아 새로고침부터 하게 되는 상황에서
  // 노트를 읽어 보기도 전에 사라진다.
  //
  // 처음 설치한 사람에게는 띄우지 않는다 — 본 적도 없는 "바뀐 점" 은 군더더기다.
  // 그래서 본 기록이 아예 없으면 조용히 적어만 두고 넘어간다.
  async function showNotesOnce() {
    const n = await loadNotes();
    if (!n) return;
    let seen;
    try { seen = (await chrome.storage.local.get('seenNotes')).seenNotes; } catch (_) { return; }
    if (seen === n.version) return;
    if (!seen) {                           // 첫 설치 — 적어만 두고 띄우지 않는다
      try { await chrome.storage.local.set({ seenNotes: n.version }); } catch (_) {}
      return;
    }
    paintNotes(n);
  }
  function closeNotes() {
    $('noteSheet').hidden = true;
    if (notesDoc) chrome.storage.local.set({ seenNotes: notesDoc.version }).catch(() => {});
  }
  $('noteOk').onclick = closeNotes;
  $('noteSheet').onclick = (e) => { if (e.target === $('noteSheet')) closeNotes(); };
  $('noteOpen').onclick = async () => {
    const n = await loadNotes();
    if (n) paintNotes(n);
  };

  // ── 개선 요청 ────────────────────────────────────────────────────────
  //
  // 쓰는 사람이 바로 적어 보낸다. 이름을 같이 보낸다 — 누가 어떤 판에서 겪었는지
  // 알아야 고칠 수 있다. 화면에도 그렇게 적어 둔다.
  $('fbOpen').onclick = async () => {
    $('fbSheet').hidden = false;
    $('fbMsg').textContent = '';
    $('fbText').focus();
  };
  $('fbClose').onclick = () => { $('fbSheet').hidden = true; };
  $('fbSheet').onclick = (e) => { if (e.target === $('fbSheet')) $('fbSheet').hidden = true; };

  $('fbSend').onclick = async () => {
    const text = $('fbText').value.trim();
    if (!text) { $('fbMsg').textContent = '내용을 적어 주세요.'; return; }
    $('fbSend').disabled = true;
    $('fbMsg').textContent = '보내는 중…';
    try {
      const id = await GW.api.wehagoIdentity().catch(() => null);
      await GW.feedback.send(text, {
        name: (id && id.name) || '', dept: (id && id.deptName) || '',
        ver: chrome.runtime.getManifest().version,
      });
      $('fbText').value = '';
      $('fbMsg').textContent = '보냈습니다. 고맙습니다.';
    } catch (e) {
      $('fbMsg').textContent = e.message || '보내지 못했습니다.';
    }
    $('fbSend').disabled = false;
  };

  // 업데이트 안내. VERSION_URL 이 비어 있으면 check() 가 hasUpdate:false 로 돌아온다.
  async function checkUpdate(force) {
    let info;
    try { info = await GW.updater.check(force); } catch (_) { return; }
    if (!info.hasUpdate || await GW.updater.dismissed(info.latest)) return;
    const bar = $('updateBar');
    bar.innerHTML = `새 버전 <b>v${esc(info.latest)}</b> 이 있습니다 `
      + `<a href="${esc(info.url)}" target="_blank" rel="noreferrer">받기</a>`
      + '<button title="닫기">×</button>';
    bar.querySelector('button').onclick = async () => {
      await GW.updater.dismiss(info.latest);
      bar.hidden = true;
    };
    bar.hidden = false;
  }

  load().then(async () => {
    teamCfg = await GW.store.getTeam().catch(() => null);
    tmPushMaybe(true);
  });
  checkUpdate();
  showNotesOnce();
  // 팝업은 열 때마다 새로 조회하므로 자동 재조회는 없다.
  // 다만 열어둔 동안 경과 시간이 낡지 않도록 다시 그리기만 한다 (서버 호출 없음).
  setInterval(render, 30 * 1000);
})();
