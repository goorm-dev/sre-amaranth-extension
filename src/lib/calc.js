// 월 단위 근무시간 집계.
//
// 소정근로시간(selfCommuteStandardWorkTm)은 서버가 날짜별로 내려준다 — 공휴일·연차
// 처리가 모두 반영된 값이라 평일을 직접 셀 필요가 없다. 연차·반차 인정분도 서버가
// 이미 인정근무(appworkTm)에 반영해 준다.
//
// 다만 서버 값은 **다음날 새벽 배치**로 채워지므로 오늘·미래 날짜는 0으로 온다.
// 그래서 마감된 날은 서버 값, 아직 안 온 날은 공휴일 표로 추정하는 하이브리드다.
// 추정이 틀려도 달이 진행되면서 서버 값으로 교정된다.
(function (root) {
  const GW = (root.GW = root.GW || {});

  // 신청 구간에서 실제 휴가 인정 시간을 뽑는다.
  //
  //   오전반차 09:00~14:00 → 300분   (점심 휴게 1시간이 구간에 포함돼 있다)
  //   오후반차 14:00~18:00 → 240분   (휴게 없음)
  //
  // 둘 다 실제로는 4시간이다. 그래서 구간이 4시간을 넘으면 휴게 1시간을 뺀다.
  // 종일연차 09:00~18:00(540분)도 같은 규칙으로 480분이 된다.
  // 반환: { min, breakUsed } — breakUsed 는 이 구간이 이미 흡수한 휴게시간.
  // 휴게는 하루에 한 번만 적용되므로, 휴가가 먼저 써버렸으면 남은 근무에는 더하지 않는다.
  function creditFromSpan(spanMin, breakMin) {
    if (spanMin == null) return null;
    if (spanMin <= 240) return { min: spanMin, breakUsed: 0 };
    const brk = breakMin || 60;
    return { min: Math.max(0, spanMin - brk), breakUsed: brk };
  }

  // 근태신청을 날짜별 인정 시간(분)으로 펼친다.
  // 하루에 오전반차 + 오후반차처럼 여러 건이 겹치면 합산하되 소정근로를 넘지 않게 한다.
  // 무급 휴무·무급휴가. 서버가 인정근무에 넣지 않는 휴가다 (summarize 참고).
  // 신청을 캡처해 확인한 값: 무급휴가 atCd 1303 · linkAtCd 1031, 연차 차감 0,
  // 제목 "…무급휴가신청서" (2026-11-16). 이름이 바뀌어도 잡히게 코드로도 본다.
  // 병가(업무외)·휴직도 같은 부류로 본다 — 승인 뒤 서버가 인정근무를 넣는지 확인하지 못했다.
  // 그래서 채우되 서버가 넣은 만큼은 빼고 채운다 (두 번 세지 않는다).
  const UNPAID = /무급|병가|휴직/;
  const UNPAID_AT = new Set(['1303', '1502']);

  function leaveCreditsByDate(leaves, dailyMin, breakMin) {
    const out = {};
    for (const lv of leaves || []) {
      if ((lv.kind || 'leave') !== 'leave') continue;   // 휴게는 방향이 반대라 여기서 제외
      const from = GW.time.fromKey(lv.startKey);
      const to = GW.time.fromKey(lv.endKey);
      // 여러 날에 걸친 휴가는 매일 하루치로 본다.
      const multi = lv.startKey !== lv.endKey;
      for (const d of GW.time.eachDay(from, to)) {
        const key = GW.time.toKey(d);
        // 여러 날짜짜리는 하루치, 하루짜리는 신청 구간에서 뽑는다.
        // 구간이 없으면 이름으로 (반차 = 절반) 추정한다.
        const fromSpan = multi ? null : creditFromSpan(lv.spanMin, breakMin);
        const min = multi
          ? dailyMin
          : Math.min(fromSpan == null ? Math.round(dailyMin * lv.portion) : fromSpan.min, dailyMin);
        const cur = out[key] || { min: 0, breakUsed: 0, names: [] };
        cur.min += min;
        cur.breakUsed = Math.min((breakMin || 60), cur.breakUsed + (fromSpan ? fromSpan.breakUsed : 0));
        cur.names.push(lv.name);
        out[key] = cur;
      }
    }
    return out;
  }


  function hhmmToMin(t) {
    const [h, m] = String(t).split(':').map(Number);
    return h * 60 + m;
  }

  // 휴가가 있는 날의 하루 근무 = 휴가 인정 + 실제 근무.
  //
  // 서버(아마란스) 값은 그대로 믿을 수 없다. 반차가 결재되면 첫 시작~마지막 끝에서 점심만
  // 빼고 통째로 인정근무에 넣어서, 반차 끝~출근 같은 빈 시간이 붙거나(예: 642분, 실제 502분)
  // 점심을 엉뚱하게 빼서 모자라게 나온다. 인사팀이 월말·익월 초에 일괄로 고친다.
  // 그래서 휴가가 있는 날은 서버 값을 따라가지 않고 직접 센다 — 고쳐진 뒤의 값과 같아진다.
  //
  //   실제 근무 = 출근~퇴근 중 휴가 구간 밖의 시간 − 휴게 신청 − 점심
  //   점심은 근무가 4시간을 넘을 때만, 넘은 만큼(최대 휴게 시간)까지 12~13시와 겹치는 만큼 뺀다.
  //     오후반차 14~18 · 09:00~13:00 근무 → 4시간 (점심은 13~14시 빈 시간에)
  //     오후반차 14~18 · 10:00~14:00 근무 → 4시간
  //     오후반차 13~17 · 08:00~13:00 근무 → 5시간 − 점심 1시간 = 4시간
  //   그래서 근무 4시간 + 반차 4시간은 언제나 8시간이다.
  // 휴가 구간이 없으면(조회 실패·구간 없는 신청) null — 서버 값을 쓴다.
  const LUNCH_ST = 12 * 60, LUNCH_ED = 13 * 60;
  const DAY_START = 7 * 60 + 30;   // 근무 인정 시작 07:30
  const overlap = (a, b, c, d) => Math.max(0, Math.min(b, d) - Math.max(a, c));
  const HALF_DAY = 240;

  // [from, to] 에서 spans 를 빼고 남은 조각들.
  function minus(from, to, spans) {
    let parts = [[from, to]];
    for (const [s, e] of spans) {
      parts = parts.flatMap(([a, b]) => (e <= a || s >= b ? [[a, b]]
        : [[a, Math.min(b, s)], [Math.max(a, e), b]].filter(([x, y]) => y > x)));
    }
    return parts;
  }

  // 근무 조각들에서 실제 근무 분을 센다. brkRem = 휴가가 흡수하지 않고 남은 휴게.
  function workOf(parts, brkRem, breaks) {
    const wall = parts.reduce((t, [a, b]) => t + (b - a), 0);
    const lunchOv = parts.reduce((t, [a, b]) => t + overlap(a, b, LUNCH_ST, LUNCH_ED), 0);
    const brkReq = parts.reduce((t, [a, b]) => t + breaks.reduce((u, [s, e]) => u + overlap(a, b, s, e), 0), 0);
    const lunch = Math.min(brkRem, lunchOv, Math.max(0, wall - brkReq - HALF_DAY));
    return Math.max(0, wall - brkReq - lunch);
  }

  function leaveDay(r, leaves, breakMin, dailyMin) {
    const sameDay = (lv) => lv.startKey === r.key && lv.endKey === r.key && lv.startMin != null && lv.endMin != null;
    const day = (leaves || []).filter((lv) => (lv.kind || 'leave') === 'leave' && sameDay(lv));
    if (!day.length) return null;
    let credit = 0, absorbed = 0;
    for (const lv of day) {
      const c = creditFromSpan(lv.spanMin, breakMin);
      credit += c ? c.min : 0;
      absorbed += c ? c.breakUsed : 0;
    }
    credit = Math.min(credit, dailyMin);
    let work = 0;
    if (r.punchIn && r.punchOut) {
      const inM = Math.max(hhmmToMin(r.punchIn), DAY_START), outM = hhmmToMin(r.punchOut);
      if (outM > inM) {
        const spans = day.map((lv) => [lv.startMin, lv.endMin]);
        const breaks = (leaves || []).filter((b) => b.kind === 'break' && sameDay(b)).map((b) => [b.startMin, b.endMin]);
        work = workOf(minus(inM, outM, spans), Math.max(0, (breakMin || 0) - absorbed), breaks);
      }
    }
    return { credit, work };
  }

  function summarize({ rows, leaves, plans, holidays }, settings, monthKey, now) {
    const T = GW.time;
    const base = now || new Date();
    const today = new Date(base.getFullYear(), base.getMonth(), base.getDate());
    const todayKey = T.toKey(today);

    const raw = (rows || []).filter((r) => r.key.startsWith(monthKey));

    // 하루 기준은 설정값(8시간) 고정이다.
    // 서버의 selfCommuteStandardWorkTm 은 법정근로시간이라 8시간보다 짧게 잡히는 날이 있는데,
    // 그걸 기준으로 평균을 내면 실제로 채워야 하는 시간과 어긋난다.
    // 서버 값은 "그날이 근무일인가"를 판별하는 데만 쓴다.
    const dailyMin = settings.dailyMinutes || 480;

    // 휴가 크레딧을 언제 더할지가 관건이다.
    //
    // 서버는 결재가 **완료된** 휴가만 배치에 반영한다 (그 날 행의 leaveNm 에 "오전반차" 등이 찍힌다).
    // 결재진행 중이면 마감된 날이어도 반차가 빠진 순수 타각 시간만 들어온다.
    //   예) 9/1 오전반차(결재진행) → appworkTm 388분(14:39~21:07). 반차 4시간이 통째로 누락.
    //
    // 그래서 "마감 여부"가 아니라 "서버가 그 휴가를 반영했는지"로 판단한다.
    const credits = leaveCreditsByDate(leaves, dailyMin, settings.breakMinutes);

    // 아직 배치가 안 돈 날은 추정치를 채운다.
    const month = raw.map((r) => {
      const settled = r.standardMin > 0 || r.key < todayKey;
      const isWorkday = settled ? r.standardMin > 0 : GW.holidays.isWorkday(r.key, settings, holidays);
      const standardMin = isWorkday ? dailyMin : 0;   // 근무일이면 무조건 8시간
      // 서버 행에 휴가명이 찍혀 있으면 이미 인정근무에 반영된 것이므로 더하지 않는다.
      //
      // 무급 휴무는 예외다. 서버가 휴가명은 찍지만 인정근무에 8시간을 넣지 않는다 —
      // 그대로 두면 배치가 돈 다음 날부터 그날이 8시간 부족으로 잡힌다. 유급처럼 우리가 채운다.
      // 신청 목록에서 못 찾았으면(조회 실패 등) 하루치로 본다.
      const unpaid = UNPAID.test(r.leaveNm || '') || UNPAID_AT.has(r.atCd);
      const serverApplied = !!r.leaveNm && !unpaid;
      const c = (!serverApplied && (credits[r.key]
        || (unpaid ? { min: dailyMin, breakUsed: settings.breakMinutes || 0, names: [r.leaveNm] } : null))) || null;
      // 무급류는 서버가 일부라도 넣었을 수 있다 — 그날 소정에서 남은 만큼만 채운다.
      const room = unpaid ? Math.max(0, standardMin - (r.workedMin || 0)) : standardMin;
      const creditMin = c ? Math.min(c.min, room) : 0;
      // 사용자가 "이 날은 N시간만 하겠다"고 정해둔 날. 마감 전이고 근무일일 때만 의미가 있다.
      const planned = (plans || {})[r.key];
      const planMin = (!settled && isWorkday && planned != null) ? planned : null;
      // 지나간 휴가 날은 서버 값 대신 "휴가 인정 + 실제 근무" 로 센다 (leaveDay 참고).
      // 회사가 얹어 주는 시간(appworkTotalTm − appworkTm, 스마트데이 등)은 그대로 더한다.
      // 서버가 반차를 반영한 날은 인정근무에 휴가까지 들어 있으므로 우리도 합쳐서 넣고,
      // 아직 반영 전이면 근무만 넣는다 (휴가는 creditMin 으로 따로 더한다).
      let workedMin = r.workedMin || 0;
      const ld = settled && r.key < todayKey && !unpaid
        ? leaveDay(r, leaves, settings.breakMinutes, dailyMin) : null;
      if (ld) {
        const bonus = r.baseMin != null ? Math.max(0, (r.workedMin || 0) - r.baseMin) : 0;
        workedMin = (serverApplied ? ld.credit : 0) + ld.work + bonus;
      }
      const adjMin = workedMin - (r.workedMin || 0);
      // 휴게·외출 신청은 건드리지 않는다. 결재가 끝나면 서버가 인정근무에 반영한다.
      return {
        ...r,
        workedMin,
        rawWorkedMin: r.workedMin,
        adjMin,                                   // 서버 값과의 차이 (인사팀이 고치면 0)
        // 그날 휴가 구간 [시작, 끝] (분). 오늘 계획에서 쓴다.
        leaveSpans: (leaves || []).filter((lv) => (lv.kind || 'leave') === 'leave'
          && lv.startKey === r.key && lv.endKey === r.key && lv.startMin != null && lv.endMin != null)
          .map((lv) => [lv.startMin, lv.endMin]),
        standardMin,
        estimated: !settled && standardMin > 0,
        creditMin,
        planMin,
        leaveBreakMin: c ? c.breakUsed : 0,   // 휴가 구간이 이미 흡수한 휴게시간
        leaveNames: c ? c.names : null,
        holidayNm: standardMin ? null : GW.holidays.holidayName(r.key, settings, holidays),
      };
    });
    const estimatedCount = month.filter((r) => r.estimated).length;

    const requiredMin = month.reduce((a, r) => a + r.standardMin, 0);
    // 인정근무는 **근무일만** 센다.
    //
    // 주말·공휴일에 일한 시간은 소정근로를 대체하지 않는다 — 보상휴가로 나간다.
    // 그걸 더하면 월 소정을 이미 채운 것처럼 보여서 남은 시간이 그만큼 적게 찍힌다.
    // (한글날 348분 + 토요일 408분을 일한 달에 남은 시간이 12시간 36분 모자라게
    //  나왔다. 그 시간은 나중에 보상휴가로 받는 것이지 이번 달 소정이 아니다)
    const workedMin = month.reduce((a, r) => a + (r.standardMin > 0 ? r.workedMin : 0), 0);
    // 쉬는 날에 일한 시간. 소정에는 안 들어가지만 보이기는 해야 한다.
    const offDayWorkMin = month.reduce((a, r) => a + (r.standardMin > 0 ? 0 : r.workedMin), 0);
    const creditMin = month.reduce((a, r) => a + r.creditMin, 0);
    // 휴가 날 보정 합계. 서버가 빈 시간을 넣었으면 −, 모자라게 줬으면 +.
    const adjMin = month.reduce((a, r) => a + (r.standardMin > 0 ? r.adjMin : 0), 0);
    const fulfilledMin = workedMin + creditMin;
    const remainingMin = requiredMin - fulfilledMin;

    const workdays = month.filter((r) => r.standardMin > 0);
    const closed = workdays.filter((r) => r.key < todayKey);
    // 휴가로 하루가 통째로 채워지는 날은 "출근해야 하는 날"에서 뺀다.
    const remaining = workdays.filter((r) => r.key >= todayKey && r.creditMin < r.standardMin);

    // 누적도 근무일 기준이다. 인정근무와 같은 범위를 세야 한다 —
    // 쉬는 날 근무는 양쪽 모두에서 빠진다.
    //
    // 1.8.8 에서 이걸 "지나간 모든 날" 로 바꿨다가 되돌렸다. 두 숫자가 어긋나
    // 보인 원인은 누적이 아니라 인정근무가 쉬는 날을 더하고 있던 것이었다.
    const paceMin = closed.reduce((a, r) => a + (r.workedMin + r.creditMin - r.standardMin), 0);
    const leaveDays = month.filter((r) => r.creditMin > 0);

    // 근태 이상: 타각은 남아 있는데 인정근무가 0인 날.
    // 출근 타각이 빠지면 아마란스가 "이상근태"로 분류하고 appworkTm 을 0으로 준다.
    // 그대로 두면 그날 8시간이 통째로 부족분으로 빨려 들어가므로 눈에 띄게 알린다.
    // (근태조정을 신청해야 채워진다 — 확장이 계산으로 메울 수 있는 값이 아니다)
    const anomalies = closed
      .filter((r) => r.workedMin === 0 && r.creditMin === 0 && (r.inAt || r.outAt))
      .map((r) => ({
        key: r.key,
        inAt: r.inAt,
        outAt: r.outAt,
        resultNm: r.resultNm,
        // 타각이 둘 다 있으면 못 받은 시간을 어림한다.
        lostMin: r.inAt && r.outAt
          ? Math.max(0, hhmmToMin(r.outAt) - hhmmToMin(r.inAt) - (settings.breakMinutes || 0))
          : null,
      }));

    const remainingWorkdays = remaining.length;

    // 하루 필요 = 남은 시간을 남은 근무일로 나눈 평균.
    //
    // 단, 필요 시간이 이미 정해진 날은 분자·분모에서 빼고 **나머지 날**로만 평균을 낸다.
    //   · 반차가 걸린 날 → 8시간 − 반차
    //   · 사용자가 계획을 넣은 날 → 그 값
    // 이걸 섞으면 반차 날의 4시간이 평균을 끌어내려서, 평범한 날 몇 시간 해야 하는지
    // 알 수 없게 된다.
    const fixedDays = remaining.filter((r) => r.planMin != null || r.creditMin > 0);
    const openDays = remaining.filter((r) => r.planMin == null && r.creditMin === 0);
    const fixedNeedMin = fixedDays.reduce(
      (a, r) => a + (r.planMin != null ? r.planMin : r.standardMin - r.creditMin), 0);

    const avgNeededMin = openDays.length
      ? (remainingMin - fixedNeedMin) / openDays.length
      : null;
    // 남은 날이 전부 정해져 있으면, 그 계획대로 했을 때의 과부족.
    const planBalanceMin = openDays.length ? null : fixedNeedMin - remainingMin;

    const floorCapacity = remainingWorkdays * settings.minFlexMinutes;
    const parCapacity = remainingWorkdays * dailyMin;
    let feasibility;
    if (remainingMin <= 0) feasibility = 'done';
    else if (remainingMin > parCapacity) feasibility = 'impossible';  // 매일 8시간을 채워도 부족
    else if (remainingMin > floorCapacity) feasibility = 'tight';     // 매일 6시간으로는 부족
    else feasibility = 'ok';                                          // 6시간씩만 해도 충족

    const todayRow = month.find((r) => r.key === todayKey) || null;

    return {
      monthKey, today, todayKey, rows: month,
      requiredMin, workedMin, creditMin, fulfilledMin, remainingMin,
      leaveDays,
      workdayCount: workdays.length,
      closedCount: closed.length,
      remainingWorkdays,
      isTodayWorkday: !!(todayRow && todayRow.standardMin > 0),
      todayRow,
      paceMin, avgNeededMin, dailyMin, estimatedCount, offDayWorkMin, adjMin,
      holidaySource: holidays && holidays.complete ? 'server' : 'table',
      anomalies,
      openWorkdays: openDays.length,
      plannedDays: remaining.filter((r) => r.planMin != null).length,
      fixedNeedMin, planBalanceMin,
      floorCapacity, parCapacity, feasibility,
      hasData: month.length > 0,
      settings,
    };
  }

  // 출근 시각 기준으로 "언제 퇴근하면 되는지".
  // live = getComeLeave() 의 실시간 타각. 근태 배치 전이라 서버 집계에 없는 오늘도 잡힌다.
  function todayPlan(s, settings, live, now) {
    const row = s.todayRow;
    const inAt = (live && live.inAt) || (row && row.inAt);
    const outAt = (live && live.outAt) || (row && row.outAt);
    if (!inAt) return null;

    const hm = (t) => {
      const [h, m] = t.split(':').map(Number);
      return h * 60 + m;
    };
    // 근무 인정은 07:30 부터다. 그 전에 찍어도 07:30 출근으로 센다
    // (07:22 출근 → 최소 퇴근 16:22 가 아니라 16:30). 화면의 출근 시각은 실제 타각 그대로 둔다.
    const inMin = Math.max(hm(inAt), DAY_START);
    // 휴게는 하루 한 번. 휴가 구간(예: 오전반차 09:00~14:00)이 이미 썼으면 또 빼지 않는다.
    const brk = Math.max(0, (settings.breakMinutes || 0) - ((row && row.leaveBreakMin) || 0));
    // 점심 휴게는 12:00~13:00 고정이다. 실제로 빠지는 건 근무 구간이 그 시간과 겹치는 만큼뿐이다.
    //
    // 서버도 그렇게 센다 — 오전반차 날 14:39~21:07 을 일하면 인정근무가 388분이다
    // (6시간 28분 그대로, 휴게를 빼지 않았다). 예전에는 출근 시각과 상관없이 퇴근 목표에
    // 휴게 1시간을 늘 더해서, 반차 뒤 오후에 출근하면 "휴게 포함 5시간" 이 찍혔다.
    // 13시 이후에 출근하는 날(반차·지각 모두)은 이제 휴게 없이 센다.
    const lunchIn = (from, to) => (brk <= 0 ? 0
      : Math.min(brk, Math.max(0, Math.min(to, LUNCH_ED) - Math.max(from, LUNCH_ST))));

    // 휴가가 있는 날은 지난 날과 같은 규칙으로 센다 (leaveDay 참고):
    // 휴가 구간 밖의 근무만 세고, 점심은 근무가 4시간을 넘을 때만 넘은 만큼 뺀다.
    // 그래서 근무 4시간 + 반차 4시간이 언제나 8시간이다.
    //   09:00 출근 · 오후반차 14~18 → 13:00 퇴근     10:00 출근 → 14:00 퇴근
    //   오전반차 08~12 · 12:00 출근 → 16:00 퇴근     오전반차 08~13 · 12:39 출근 → 13:00 부터 센다
    const spans = (row && row.leaveSpans) || [];
    const onLeave = spans.length > 0;
    let start = inMin;
    for (let moved = true; moved;) {   // 반차 중에 출근했으면 반차가 끝난 때부터 센다
      moved = false;
      for (const [st, ed] of spans) if (start >= st && start < ed) { start = ed; moved = true; }
    }
    const workTo = (t) => (t <= start ? 0 : workOf(minus(start, t, spans), brk, []));

    // 반차를 썼으면 그만큼 오늘 채워야 할 시간이 줄어든다.
    const creditMin = (row && row.creditMin) || 0;
    const standardMin = (row && row.standardMin) || s.dailyMin;
    const needMin = Math.max(0, standardMin - creditMin);
    // 반차를 쓴 날은 유연근무 하한(6시간)이 적용되지 않는다.
    // 그날 남은 소정근로가 곧 최소 근무시간이다 (오전반차 → 4시간).
    const minNeedMin = creditMin > 0 ? needMin : Math.min(settings.minFlexMinutes, needMin);

    if (outAt) {
      // 집계된 인정근무가 있으면 그 값을, 없으면 타각 기준으로 환산한다.
      const workedMin = row && row.workedMin > 0
        ? row.workedMin
        : onLeave ? workTo(hm(outAt))
          : Math.max(0, hm(outAt) - inMin - lunchIn(inMin, hm(outAt)));
      return { done: true, inAt, outAt, workedMin };
    }

    // workMin 만큼 일하고 나가는 시각. 그 사이에 점심이 끼면 겹치는 만큼 밀린다.
    // 점심은 최대 brk 분이라, 그만큼 늘려 잡은 구간과의 겹침이 곧 밀리는 양이다
    // (11:30 출근 · 4시간 → 12~13시를 쉬고 16:30. 12:20 출근 → 40분만 쉬고 17:00).
    const outOf = (workMin) => {
      if (!onLeave) return inMin + workMin + lunchIn(inMin, inMin + workMin + brk);
      let t = start + workMin;                 // 휴가 날: 실제 근무가 workMin 이 되는 첫 시각
      while (workTo(t) < workMin && t < start + 24 * 60) t++;
      return t;
    };
    const at = (workMin) => {
      // 반올림을 먼저 한다 — 시·분으로 나눈 뒤 분만 반올림하면 17:60 이 된다.
      const t = Math.round(outOf(workMin));
      return `${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
    };

    const clock = now || new Date();
    const nowMin = clock.getHours() * 60 + clock.getMinutes();
    // 경과도 남은 시간도 벽시계가 아니라 "실제 일하는 시간" 으로 센다.
    // 점심 휴게는 12:00~13:00 고정이므로 그 구간과 겹치는 만큼을 양쪽에서 뺀다.
    // 그래야 경과 + 남은 = 오늘 필요 시간이 맞는다.
    // 뺄 수 있는 건 실제로 쓰는 휴게뿐이다 — 오전반차처럼 휴가 구간이 휴게를 이미
    // 흡수한 날은 brk 가 0 이라 쭉 일하므로 뺄 게 없다.

    // 이미 쓴 점심을 뺀 실근무 시간.
    const elapsedMin = onLeave ? workTo(nowMin) : Math.max(0, nowMin - inMin - lunchIn(inMin, nowMin));
    // 각 퇴근 시각까지 더 일해야 하는 시간. 아직 안 쓴 점심을 뺀다.
    const leftTo = (workMin) => {
      if (onLeave) return workMin - elapsedMin;
      const out = outOf(workMin);
      return out - nowMin - lunchIn(nowMin, out);
    };

    return {
      done: false,
      inAt,
      // 남이 내 경과·남은 시간을 직접 계산하려면 이 값이 있어야 한다 (lib/team.js 의 live).
      // 휴가 날은 반나절 근무에 점심을 안 빼니 0 을 보낸다.
      brk: onLeave ? 0 : brk,
      elapsedMin,
      creditMin,
      leaveNames: (row && row.leaveNames) || null,
      minNeedMin,
      needMin,
      singleTarget: minNeedMin === needMin,   // 반차 날은 최소=정량이라 한 줄로 보여준다
      minOut: at(minNeedMin),
      parOut: at(needMin),
      minLeftMin: leftTo(minNeedMin),
      parLeftMin: leftTo(needMin),
    };
  }

  // 지금까지 일한 시간 (이번 달, 근무일만 — 인정근무와 같은 범위).
  // 인정근무는 다음날 새벽 배치라 오늘 몫이 비어 있다. 그 자리를 오늘 타각으로 메운다 —
  // 퇴근 전이면 경과, 퇴근했으면 그날 근무. 서버가 이미 오늘을 집계했으면 큰 쪽을 쓴다.
  // 휴가 인정은 넣지 않는다. 일한 시간만 센다.
  function accrued(s, plan) {
    const row = s.todayRow;
    const counted = row && row.standardMin > 0 ? (row.workedMin || 0) : 0;   // s.workedMin 에 이미 든 오늘 몫
    const live = !plan || !s.isTodayWorkday ? 0 : plan.done ? plan.workedMin : plan.elapsedMin;
    const todayMin = Math.max(counted, live);
    const beforeMin = s.workedMin - counted;
    return { totalMin: beforeMin + todayMin, beforeMin, todayMin };
  }

  // "어제까지 누적" 의 실시간판. 오늘 일한 만큼(+휴가 인정)을 더하고 오늘 소정을 뺀다 —
  // 곧 "지금 퇴근하면" 남는 과부족이다. 그래서 출근 전에는 오늘 소정만큼 내려가 있다가
  // 일할수록 올라가고, 정량을 채우는 순간 어제까지 누적과 같아진다.
  function paceNow(s, plan) {
    if (!s.isTodayWorkday) return s.paceMin;
    const row = s.todayRow;
    return s.paceMin + accrued(s, plan).todayMin + row.creditMin - row.standardMin;
  }

  GW.calc = { summarize, todayPlan, accrued, paceNow };
})(typeof window !== 'undefined' ? window : globalThis);
