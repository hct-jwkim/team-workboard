/**
 * HCT 팀 업무보드 ↔ 노션 "업무 목록 관리하기" 동기화
 *
 * 업무일(월~금, 공휴일 제외) 오전 8시에 한 번 양쪽을 맞춥니다.
 * - 이미 연결된 업무: 제목·마감일·진행 상태·완료일을 맞춤
 *   (지난 동기화 이후 한쪽만 바뀐 칸은 그쪽을 따르고, 양쪽 다 바뀐 칸은 최근에 수정한 쪽을 따름)
 * - 새 업무: 동기화를 켠 뒤에 새로 만든 업무만 반대쪽에 추가
 *   · 노션: 아래 PROJECT_MAP 에 있는 프로젝트 밑의 '할 일' → 업무보드 그 프로젝트에 (담당자: 나)
 *   · 업무보드: 그 프로젝트에서 내가 담당자인 업무 → 노션 그 프로젝트 밑 '할 일'로
 * - 삭제는 반대쪽에 옮기지 않습니다(휴지통 업무와 보관된 노션 페이지는 건너뜀).
 *
 * 설정: Code.gs 와 같은 Apps Script 프로젝트에 이 파일을 추가하고,
 * 시트 메뉴 '업무보드 > 노션 토큰 설정' → '노션 동기화 미리보기' → '노션 동기화 켜기' 순서로 누르세요.
 */

const NOTION_SYNC = {
  dataSourceId: '1d6dad3e-0eee-4607-8dfc-f46bd38fa0d2', // 노션 '업무 목록 관리하기'
  notionVersion: '2025-09-03',
  me: '김정욱', // 업무보드 담당자 이름 (노션은 이 사람의 업무 목록)
  who: '노션 동기화', // 업무보드 기록에 남는 이름
  hour: 8,
  // 업무보드 프로젝트 id → 노션 '프로젝트·업무' 페이지 id
  projectMap: {
    p01: '4177d8905cfd814e9403fd6c9ec361c2', // 밀리미터파 적합성평가 시험시설 유지보수
    p02: '4177d8905cfd814884f8ec7ce545f665', // [ETRI] 위성탑재체 핵심원천기술개발
    p06: '4177d8905cfd81059ffac65c49fa8f78', // 모트렉스 AVN 모니터링 셋업
    p08: '4177d8905cfd81e39467d1cf6ae7e12a', // 2027년 사업계획 작성·보고
    p09: '4177d8905cfd8126a718e38689612537', // [TTA] 양자보안 기반 5G 특화망 R&D 과제검증 시험
  },
  linkSheet: 'notion_sync',
  holidayCalendar: 'ko.south_korea#holiday@group.v.calendar.google.com',
};

const NS_FIELDS = ['title', 'due', 'status', 'doneDate'];
const NS_WAIT_STATES = ['접수', '예정', '확인 필요', '보류'];

// ======================= 순수 로직 (시트·노션 호출 없음) =======================

function nsCompactId(id) { return String(id || '').replace(/^notion-/, '').replace(/-/g, '').toLowerCase(); }
function nsDashedId(id) {
  const c = nsCompactId(id);
  return c.length === 32 ? [c.slice(0, 8), c.slice(8, 12), c.slice(12, 16), c.slice(16, 20), c.slice(20)].join('-') : c;
}

/** ISO 시각이나 날짜를 한국 날짜(YYYY-MM-DD)로 */
function nsKstDate(v) {
  v = String(v || '');
  if (!v) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
  const d = new Date(v);
  if (isNaN(d.getTime())) return '';
  return new Date(d.getTime() + 9 * 3600000).toISOString().slice(0, 10);
}

/** 업무보드 업무 → 비교용 값 */
function nsFromTask(t) {
  const status = t.doneAt ? '완료' : t.replyWaiting ? '회신 대기' : t.startedAt ? '진행 중' : '대기';
  return { title: String(t.title || '').trim(), due: nsKstDate(t.due), status: status, doneDate: t.doneAt ? nsKstDate(t.doneAt) : '' };
}

/** 노션 페이지(간추린 것) → 비교용 값 */
function nsFromPage(p) {
  const s = p.status === '완료' || p.status === '회신 대기' || p.status === '진행 중' ? p.status : '대기';
  return { title: String(p.title || '').trim(), due: nsKstDate(p.due), status: s, doneDate: s === '완료' ? nsKstDate(p.doneDate) : '' };
}

/**
 * 한 칸의 값을 정합니다.
 * base 가 있으면 한쪽만 바뀐 경우 그쪽, 둘 다 바뀌었으면 최근 수정한 쪽.
 * 완료일은 빈 값이 채워진 값을 지우지 않습니다.
 */
function nsMergeField(field, b, n, base, boardNewer) {
  if (b === n) return b;
  if (field === 'doneDate') {
    if (!b) return n;
    if (!n) return b;
  }
  if (base != null) {
    if (b === base) return n;
    if (n === base) return b;
  }
  return boardNewer ? b : n;
}

/**
 * 동기화 계획을 세웁니다.
 * @param board  업무보드 { tasks, projects, members }
 * @param pages  노션 페이지 목록 (nsSimplifyPage 결과)
 * @param links  { taskId: { pageId, snap } }  지난 동기화 기록
 * @param opts   { since, now, today }
 * @return { taskOps:[{id, patch, isNew}], notionOps:[{pageId|null, taskId, props}], links, report:[] }
 */
function nsPlan(board, pages, links, opts) {
  const cfg = opts.cfg || NOTION_SYNC;
  const report = [];
  const taskOps = [];
  const notionOps = [];
  const newLinks = {};
  const pageById = {};
  pages.forEach(function (p) { pageById[p.id] = p; });
  const me = (board.members || []).filter(function (m) { return m.name === cfg.me && !m.deletedAt; })[0];
  const meId = me ? me.id : '';
  const projectOfPage = {};
  Object.keys(cfg.projectMap).forEach(function (pid) { projectOfPage[nsCompactId(cfg.projectMap[pid])] = pid; });

  // 1) 짝 찾기: 기록 → 'notion-' 으로 시작하는 업무 id
  const pairs = [];
  const linkedPages = {};
  const linkedTasks = {};
  (board.tasks || []).forEach(function (t) {
    let pageId = links[t.id] ? nsCompactId(links[t.id].pageId) : '';
    if (!pageId && /^notion-/.test(t.id)) pageId = nsCompactId(t.id);
    if (!pageId) return;
    linkedPages[pageId] = true;
    linkedTasks[t.id] = true;
    pairs.push({ task: t, pageId: pageId, snap: links[t.id] ? links[t.id].snap : null });
  });

  // 2) 연결된 업무 맞추기
  pairs.forEach(function (pr) {
    const t = pr.task;
    const p = pageById[pr.pageId];
    if (t.trashedAt) { if (links[t.id]) newLinks[t.id] = links[t.id]; return; }
    if (!p) { report.push('건너뜀(노션 페이지 없음·보관됨): ' + t.title); if (links[t.id]) newLinks[t.id] = links[t.id]; return; }
    const b = nsFromTask(t);
    const n = nsFromPage(p);
    const bTime = Date.parse(t.updatedAt || t.createdAt || '') || 0;
    const nTime = Date.parse(p.lastEdited || '') || 0;
    const boardNewer = bTime > nTime;
    const merged = {};
    NS_FIELDS.forEach(function (f) { merged[f] = nsMergeField(f, b[f], n[f], pr.snap ? pr.snap[f] : null, boardNewer); });
    if (merged.status !== '완료') merged.doneDate = '';

    const tp = nsTaskPatch(t, b, merged, opts);
    if (tp) { taskOps.push({ id: t.id, patch: tp, isNew: false }); report.push('업무보드 수정: ' + merged.title + ' ' + nsDiffText(b, merged)); }
    const np = nsPageProps(p, n, merged);
    if (np) { notionOps.push({ pageId: p.id, taskId: t.id, props: np }); report.push('노션 수정: ' + merged.title + ' ' + nsDiffText(n, merged)); }
    newLinks[t.id] = { pageId: p.id, snap: merged };
  });

  const since = Date.parse(opts.since || '') || 0;

  // 3) 노션에만 있는 새 할 일 → 업무보드
  if (since) pages.forEach(function (p) {
    if (linkedPages[p.id] || p.level !== '할 일') return;
    const pid = projectOfPage[p.parentId];
    if (!pid) return;
    if ((Date.parse(p.created || '') || 0) < since) return;
    const n = nsFromPage(p);
    if (!n.title) return;
    const id = 'notion-' + nsDashedId(p.id);
    const patch = {
      title: n.title, projectId: pid, assignees: meId ? [meId] : [], due: n.due,
      replyWaiting: n.status === '회신 대기', startedAt: n.status === '진행 중' ? opts.now : '',
      doneAt: n.status === '완료' ? (n.doneDate || opts.today) : '', doneBy: '',
    };
    taskOps.push({ id: id, patch: patch, isNew: true });
    newLinks[id] = { pageId: p.id, snap: n };
    report.push('업무보드 추가: ' + n.title);
  });

  // 4) 업무보드에만 있는 내 새 업무 → 노션
  if (since && meId) (board.tasks || []).forEach(function (t) {
    if (linkedTasks[t.id] || t.trashedAt) return;
    const parentPage = cfg.projectMap[t.projectId];
    if (!parentPage) return;
    if ((t.assignees || []).indexOf(meId) < 0) return;
    if ((Date.parse(t.createdAt || '') || 0) < since) return;
    const b = nsFromTask(t);
    if (!b.title) return;
    const parent = pageById[nsCompactId(parentPage)];
    if (!parent) { report.push('건너뜀(노션 상위 프로젝트 없음): ' + b.title); return; }
    const others = (t.assignees || []).filter(function (a) { return a !== meId; }).map(function (a) {
      const m = (board.members || []).filter(function (x) { return x.id === a; })[0];
      return m ? m.name : '';
    }).filter(String);
    const num = nsNextNumber(pages, parent.number, notionOps);
    const props = nsPageProps(null, null, b);
    props['계층'] = { select: { name: '할 일' } };
    if (parent.area) props['분야'] = { select: { name: parent.area } };
    props['상위 항목'] = { relation: [{ id: nsDashedId(parent.id) }] };
    if (parent.number) { props['번호'] = nsText(num); props['상위 번호'] = nsText(parent.number); }
    props['상위 업무'] = nsText(parent.title);
    if (others.length) props['관계자'] = nsText(others.join(', '));
    notionOps.push({ pageId: null, taskId: t.id, props: props, number: num });
    newLinks[t.id] = { pageId: '', snap: b }; // 페이지를 만든 뒤 pageId 를 채움
    report.push('노션 추가: ' + b.title + (num ? ' (' + num + ')' : ''));
  });

  return { taskOps: taskOps, notionOps: notionOps, links: newLinks, report: report };
}

function nsDiffText(from, to) {
  const parts = [];
  if (from.title !== to.title) parts.push('제목');
  if (from.due !== to.due) parts.push('마감 ' + (from.due || '없음') + '→' + (to.due || '없음'));
  if (from.status !== to.status) parts.push('상태 ' + from.status + '→' + to.status);
  if (from.doneDate !== to.doneDate && to.status === '완료') parts.push('완료일 ' + (to.doneDate || '없음'));
  return parts.length ? '(' + parts.join(', ') + ')' : '';
}

/** 업무보드에 넣을 변경. 바뀐 게 없으면 null */
function nsTaskPatch(t, b, m, opts) {
  const patch = {};
  if (b.title !== m.title) patch.title = m.title;
  if (b.due !== m.due) patch.due = m.due;
  if (b.status !== m.status || (m.status === '완료' && m.doneDate && b.doneDate !== m.doneDate)) {
    if (m.status === '완료') {
      patch.doneAt = m.doneDate || t.doneAt || opts.today;
      patch.replyWaiting = false;
    } else {
      patch.doneAt = ''; patch.doneBy = '';
      patch.replyWaiting = m.status === '회신 대기';
      if (m.status === '진행 중' && !t.startedAt) patch.startedAt = opts.now;
      if (m.status === '대기') patch.startedAt = '';
    }
  }
  return Object.keys(patch).length ? patch : null;
}

/** 노션에 넣을 속성. 바뀐 게 없으면 null (p 가 null 이면 새 페이지용 전체 속성) */
function nsPageProps(p, n, m) {
  const props = {};
  if (!n || n.title !== m.title) props['업무'] = { title: [{ type: 'text', text: { content: m.title } }] };
  if (!n || n.due !== m.due) props['마감일'] = m.due ? { date: { start: m.due } } : { date: null };
  if (!n || n.status !== m.status) {
    let name = m.status;
    if (name === '대기') name = p && NS_WAIT_STATES.indexOf(p.status) >= 0 ? p.status : '예정';
    props['진행 상태'] = { select: { name: name } };
  }
  if (!n || n.doneDate !== m.doneDate || (m.status === '완료' && nsKstDate(p && p.doneDate) !== m.doneDate)) {
    if (m.status === '완료' && m.doneDate) props['완료일'] = { date: { start: m.doneDate } };
    else if (m.status !== '완료' && p && p.doneDate) props['완료일'] = { date: null };
  }
  return Object.keys(props).length ? props : null;
}

function nsText(s) { return { rich_text: s ? [{ type: 'text', text: { content: String(s).slice(0, 1900) } }] : [] }; }

function nsNextNumber(pages, parentNumber, pendingOps) {
  if (!parentNumber) return '';
  let max = 0;
  const pre = parentNumber + '.';
  pages.map(function (p) { return p.number; })
    .concat((pendingOps || []).map(function (o) { return o.number || ''; }))
    .forEach(function (num) {
      if (num && num.indexOf(pre) === 0 && num.slice(pre.length).indexOf('.') < 0) max = Math.max(max, Number(num.slice(pre.length)) || 0);
    });
  return pre + (max + 1);
}

/** 노션 API 페이지 → 필요한 값만 */
function nsSimplifyPage(raw) {
  const pr = raw.properties || {};
  const txt = function (x) { return ((x && (x.title || x.rich_text)) || []).map(function (r) { return r.plain_text || ''; }).join(''); };
  const sel = function (x) { return x && x.select ? x.select.name : ''; };
  const dt = function (x) { return x && x.date ? x.date.start : ''; };
  const rel = (pr['상위 항목'] && pr['상위 항목'].relation) || [];
  return {
    id: nsCompactId(raw.id),
    title: txt(pr['업무']),
    due: dt(pr['마감일']),
    doneDate: dt(pr['완료일']),
    status: sel(pr['진행 상태']),
    level: sel(pr['계층']),
    area: sel(pr['분야']),
    number: txt(pr['번호']),
    parentId: rel.length ? nsCompactId(rel[0].id) : '',
    created: raw.created_time,
    lastEdited: raw.last_edited_time,
  };
}

// ======================= 시트 메뉴 =======================

function nsSetToken() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt('노션 토큰', '노션 통합(Integration)의 내부 통합 시크릿(ntn_ 또는 secret_ 으로 시작)을 붙여넣어 주세요.', ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  const v = res.getResponseText().trim();
  if (!v) return;
  PropertiesService.getScriptProperties().setProperty('NOTION_TOKEN', v);
  try {
    nsFetchPages();
    ui.alert('토큰을 저장했고 노션 업무 목록을 읽었어요.');
  } catch (e) {
    ui.alert('토큰은 저장했지만 노션을 읽지 못했어요. 노션 DB의 ··· > 연결에서 이 통합을 추가했는지 확인해 주세요.\n\n' + e.message);
  }
}

function nsPreview() {
  const r = nsRun(true);
  SpreadsheetApp.getUi().alert('노션 동기화 미리보기 (아직 바꾸지 않음)',
    (r.report.length ? r.report.join('\n') : '바꿀 것이 없어요.') +
    (r.since ? '' : '\n\n※ 동기화를 켜기 전이라 새 업무 추가는 계산하지 않았어요.'),
    SpreadsheetApp.getUi().ButtonSet.OK);
}

function nsSyncNow() {
  const r = nsRun(false);
  SpreadsheetApp.getUi().alert('노션 동기화 완료', r.report.length ? r.report.join('\n') : '바꿀 것이 없었어요.', SpreadsheetApp.getUi().ButtonSet.OK);
}

function nsEnable() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('NOTION_TOKEN')) { SpreadsheetApp.getUi().alert('먼저 노션 토큰을 설정해 주세요.'); return; }
  nsRemoveTriggers();
  ScriptApp.newTrigger('nsDaily').timeBased().everyDays(1).atHour(NOTION_SYNC.hour).nearMinute(0).inTimezone('Asia/Seoul').create();
  if (!props.getProperty('NOTION_SYNC_SINCE')) props.setProperty('NOTION_SYNC_SINCE', new Date().toISOString());
  const r = nsRun(false);
  SpreadsheetApp.getUi().alert('노션 동기화를 켰어요',
    '업무일(월~금, 공휴일 제외) 오전 ' + NOTION_SYNC.hour + '시에 자동으로 맞춥니다. 지금 한 번 맞춘 결과:\n\n' +
    (r.report.length ? r.report.join('\n') : '바꿀 것이 없었어요.'), SpreadsheetApp.getUi().ButtonSet.OK);
}

function nsDisable() {
  nsRemoveTriggers();
  SpreadsheetApp.getUi().alert('자동 동기화를 껐어요. (지난 동기화 기록은 그대로 둡니다)');
}

function nsRemoveTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'nsDaily') ScriptApp.deleteTrigger(t); });
}

/** 시간 트리거가 부르는 함수 */
function nsDaily() {
  const now = new Date();
  const dow = Number(Utilities.formatDate(now, 'Asia/Seoul', 'u')); // 1=월 ... 7=일
  if (dow >= 6) return;
  try {
    const cal = CalendarApp.getCalendarById(NOTION_SYNC.holidayCalendar);
    if (cal && cal.getEventsForDay(now).length) return;
  } catch (e) { /* 공휴일 달력을 못 읽으면 평일 기준으로 진행 */ }
  nsRun(false);
}

// ======================= 실행 =======================

function nsRun(dryRun) {
  const props = PropertiesService.getScriptProperties();
  const since = props.getProperty('NOTION_SYNC_SINCE') || '';
  const nowIso = new Date().toISOString();
  const opts = { since: since, now: nowIso, today: Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd') };
  const pages = nsFetchPages();

  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  let plan;
  try {
    const rev = Number(props.getProperty('REVISION') || '0');
    const board = readBoard(rev);
    const links = nsReadLinks();
    plan = nsPlan(board, pages, links, opts);
    if (dryRun) return { report: plan.report, since: since };

    if (plan.taskOps.length) {
      const logs = [];
      plan.taskOps.forEach(function (op) {
        const msg = applyOp(board, { t: 'task', id: op.id, patch: op.patch }, NOTION_SYNC.who, nowIso);
        if (msg) logs.push([nowIso, NOTION_SYNC.who, 'task', msg]);
      });
      writeBoard(board);
      props.setProperty('REVISION', String(rev + 1));
      writeLog(logs);
    }
  } finally {
    lock.releaseLock();
  }

  plan.notionOps.forEach(function (op) {
    try {
      if (op.pageId) {
        nsNotion('patch', '/v1/pages/' + nsDashedId(op.pageId), { properties: op.props });
      } else {
        const created = nsNotion('post', '/v1/pages', {
          parent: { type: 'data_source_id', data_source_id: NOTION_SYNC.dataSourceId },
          properties: op.props,
        });
        plan.links[op.taskId].pageId = nsCompactId(created.id);
      }
    } catch (e) {
      plan.report.push('노션 반영 실패: ' + op.taskId + ' ' + e.message);
      if (!op.pageId) delete plan.links[op.taskId];
      else plan.links[op.taskId].snap = null; // 다음에 다시 비교
    }
  });
  Object.keys(plan.links).forEach(function (k) { if (!plan.links[k].pageId) delete plan.links[k]; });
  nsWriteLinks(plan.links);
  props.setProperty('NOTION_SYNC_LAST', nowIso + ' · ' + plan.report.length + '건');
  if (plan.report.length) writeLog(plan.report.map(function (r) { return [nowIso, NOTION_SYNC.who, 'notion', r.slice(0, 300)]; }));
  return { report: plan.report, since: since };
}

function nsNotion(method, path, body) {
  const token = PropertiesService.getScriptProperties().getProperty('NOTION_TOKEN');
  if (!token) throw new Error('노션 토큰이 없어요');
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = UrlFetchApp.fetch('https://api.notion.com' + path, {
      method: method,
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + token, 'Notion-Version': NOTION_SYNC.notionVersion },
      payload: body ? JSON.stringify(body) : undefined,
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    if (code === 429 || code >= 500) { Utilities.sleep(1000 * (attempt + 1)); continue; }
    const data = JSON.parse(res.getContentText() || '{}');
    if (code >= 300) throw new Error('노션 ' + code + ': ' + (data.message || ''));
    return data;
  }
  throw new Error('노션 응답 없음(재시도 초과)');
}

function nsFetchPages() {
  const out = [];
  let cursor = null;
  do {
    const body = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    const data = nsNotion('post', '/v1/data_sources/' + NOTION_SYNC.dataSourceId + '/query', body);
    (data.results || []).forEach(function (raw) { if (!raw.archived && !raw.in_trash) out.push(nsSimplifyPage(raw)); });
    cursor = data.has_more ? data.next_cursor : null;
  } while (cursor);
  return out;
}

function nsReadLinks() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(NOTION_SYNC.linkSheet);
  const links = {};
  if (!sh || sh.getLastRow() < 2) return links;
  sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues().forEach(function (r) {
    if (!r[0]) return;
    let snap = null;
    try { snap = r[2] ? JSON.parse(r[2]) : null; } catch (e) { snap = null; }
    links[String(r[0])] = { pageId: String(r[1]), snap: snap };
  });
  return links;
}

function nsWriteLinks(links) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(NOTION_SYNC.linkSheet);
  if (!sh) sh = ss.insertSheet(NOTION_SYNC.linkSheet);
  const rows = [['taskId', 'pageId', 'snapshot']].concat(Object.keys(links).map(function (k) {
    return [k, links[k].pageId, links[k].snap ? JSON.stringify(links[k].snap) : ''];
  }));
  sh.clearContents();
  sh.getRange(1, 1, rows.length, 3).setNumberFormat('@').setValues(rows);
  sh.setFrozenRows(1);
}
