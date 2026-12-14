/* HCT 팀 업무보드 - 구글 시트(Apps Script)에 저장하고 여러 기기에서 함께 보는 업무 관리 화면 */
(function () {
  'use strict';

  // ---------------- 기본 설정 ----------------
  const LS = {
    api: 'hctwb-api', key: 'hctwb-key', me: 'hctwb-me', local: 'hctwb-local-board',
    queue: 'hctwb-queue', cache: 'hctwb-cache', tab: 'hctwb-tab'
  };
  const cfg = window.WORKBOARD_CONFIG || {};
  const POLL_MS = 20000;
  const TZ = 'Asia/Seoul';
  const DOW = ['일', '월', '화', '수', '목', '금', '토'];

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const nowIso = () => new Date().toISOString();

  // ---------------- 날짜 (한국 시간) ----------------
  const kstFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  function kstDate(d) { return kstFmt.format(d || new Date()); }
  function today() { return kstDate(new Date()); }
  function toUTC(s) { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); }
  function fromUTC(ms) { const d = new Date(ms); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'); }
  function addDays(s, n) { return fromUTC(toUTC(s) + n * 86400000); }
  function dow(s) { return new Date(toUTC(s)).getUTCDay(); }
  function weekStart(s) { const w = dow(s); return addDays(s, w === 0 ? -6 : 1 - w); }
  function md(s) { if (!s) return ''; const [, m, d] = s.split('-'); return Number(m) + '/' + Number(d); }
  function mdw(s) { return md(s) + '(' + DOW[dow(s)] + ')'; }
  function isDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(toUTC(s)); }
  function parseDateInput(v) {
    v = String(v || '').trim();
    if (!v) return '';
    let m = v.match(/^(\d{4})[.\-/ ]?(\d{1,2})[.\-/ ]?(\d{1,2})\.?$/);
    if (!m) {
      m = v.match(/^(\d{1,2})[.\-/](\d{1,2})$/);
      if (m) m = [null, today().slice(0, 4), m[1], m[2]];
    }
    if (!m) return null;
    const s = m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0');
    if (!isDate(s)) return null;
    const back = fromUTC(toUTC(s));
    return back === s ? s : null;
  }
  function doneDate(t) { if (!t.doneAt) return ''; return t.doneAt.length === 10 ? t.doneAt : kstDate(new Date(t.doneAt)); }

  // ---------------- 상태 ----------------
  let board = { members: [], projects: [], tasks: [], revision: 0 };
  let queue = loadJSON(LS.queue, []);
  const ui = {
    tab: localStorage.getItem(LS.tab) || 'mine',
    me: localStorage.getItem(LS.me) || '',
    myWeek: weekStart(today()),
    teamMode: 'person', fProject: '', fAssignee: '', search: '', includeDone: false, showTrash: false,
    checkScope: 'team', checkBucket: 'now',
    calMonth: today().slice(0, 7), calProject: '', calAssignee: '', calDay: '',
    histPeriod: 'all', histMonth: today().slice(0, 7), histWeek: weekStart(today()), histSort: 'recent', histSearch: '',
    weeklyStart: weekStart(today()),
    doneProjSort: 'recent', doneProjSearch: ''
  };
  let sending = false, pollTimer = null, lastError = '';

  function loadJSON(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (e) { return d; } }
  function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 저장 공간 부족 */ } }
  function apiUrl() { return (localStorage.getItem(LS.api) || cfg.apiUrl || '').trim(); }
  function teamKey() { return localStorage.getItem(LS.key) || ''; }
  function isLocal() { return !apiUrl(); }

  // ---------------- 데이터 조회 ----------------
  const memberById = id => board.members.find(m => m.id === id);
  const projectById = id => board.projects.find(p => p.id === id);
  const activeMembers = () => board.members.filter(m => !m.deletedAt).sort((a, b) => (a.order || 0) - (b.order || 0) || a.name.localeCompare(b.name, 'ko'));
  const activeProjects = () => board.projects.filter(p => !p.deletedAt && !p.doneAt).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  const liveProjects = () => board.projects.filter(p => !p.deletedAt).sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  function memberName(id) { const m = memberById(id); return m ? m.name + (m.deletedAt ? ' (삭제됨)' : '') : '알 수 없음'; }
  function projectName(id) { if (!id) return ''; const p = projectById(id); return p ? p.name + (p.deletedAt ? ' (삭제됨)' : p.doneAt ? ' (완료)' : '') : ''; }
  function meName() { const m = memberById(ui.me); return m ? m.name : ''; }
  function assigneeNames(t) { return (t.assignees || []).length ? t.assignees.map(memberName).join(', ') : '미배정'; }
  // 휴지통이 아니고, 프로젝트가 삭제되지 않은 업무
  function visible(t) { if (t.trashedAt) return false; const p = t.projectId && projectById(t.projectId); return !(p && p.deletedAt); }
  const openTasks = () => board.tasks.filter(t => visible(t) && !t.doneAt);
  const doneTasks = () => board.tasks.filter(t => visible(t) && t.doneAt);
  const mine = t => !!ui.me && (t.assignees || []).includes(ui.me);

  function dueState(t) {
    if (t.doneAt) return 'done';
    if (!t.due) return 'nodue';
    const td = today();
    if (t.due < td) return 'late';
    if (t.due === td) return 'today';
    return 'plan';
  }

  // ---------------- 변경 적용 (서버와 같은 규칙) ----------------
  const TASK_FIELDS = ['title', 'projectId', 'assignees', 'start', 'due', 'replyWaiting', 'replyCheckOn', 'startedAt', 'doneAt', 'doneBy', 'trashedAt', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy'];
  const PROJ_FIELDS = ['name', 'leadId', 'order', 'doneAt', 'deletedAt', 'createdAt', 'updatedAt'];
  const MEM_FIELDS = ['name', 'order', 'deletedAt', 'createdAt', 'updatedAt'];
  function blank(fields) { const o = {}; fields.forEach(f => { o[f] = f === 'assignees' ? [] : f === 'replyWaiting' ? false : f === 'order' ? 0 : ''; }); return o; }
  function upsertLocal(list, id, patch, fields, extra) {
    let it = list.find(x => x.id === id);
    if (!it) { it = Object.assign({ id }, blank(fields), { createdAt: nowIso() }, extra || {}); list.push(it); }
    Object.keys(patch).forEach(k => { if (fields.includes(k)) it[k] = patch[k]; });
    it.updatedAt = nowIso();
    return it;
  }
  function applyOp(b, op) {
    if (op.t === 'task') upsertLocal(b.tasks, op.id, op.patch, TASK_FIELDS, { createdBy: meName() }).updatedBy = meName();
    else if (op.t === 'taskPurge') b.tasks = b.tasks.filter(t => t.id !== op.id);
    else if (op.t === 'project') upsertLocal(b.projects, op.id, op.patch, PROJ_FIELDS);
    else if (op.t === 'projectPurge') { b.projects = b.projects.filter(p => p.id !== op.id); b.tasks = b.tasks.filter(t => t.projectId !== op.id); }
    else if (op.t === 'member') upsertLocal(b.members, op.id, op.patch, MEM_FIELDS);
    else if (op.t === 'memberPurge') { b.members = b.members.filter(m => m.id !== op.id); b.tasks.forEach(t => { t.assignees = (t.assignees || []).filter(a => a !== op.id); }); }
  }
  function commit(ops, msg) {
    ops = Array.isArray(ops) ? ops : [ops];
    ops.forEach(op => applyOp(board, op));
    if (isLocal()) { saveJSON(LS.local, board); }
    else { queue = queue.concat(ops); saveJSON(LS.queue, queue); saveJSON(LS.cache, board); flush(); }
    render();
    if (msg) notice(msg);
  }
  const taskOp = (id, patch) => ({ t: 'task', id, patch });

  // ---------------- 서버 통신 ----------------
  async function call(body) {
    const res = await fetch(apiUrl(), {
      method: 'POST', redirect: 'follow',
      body: JSON.stringify(Object.assign({ key: teamKey(), who: meName() }, body))
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data.ok) { const e = new Error(data.error || 'error'); e.code = data.error; throw e; }
    return data;
  }
  function setSync(state, text) { const el = $('#sync'); el.className = 'sync ' + state; $('#syncText').textContent = text; }
  function errText(e) {
    if (e.code === 'unauthorized') return '팀 비밀번호가 맞지 않아요. ⚙ 버튼에서 다시 입력해 주세요.';
    if (e.code === 'no_key') return '시트에 팀 비밀번호가 아직 없어요. 시트 메뉴 업무보드 > 팀 비밀번호 설정을 먼저 해 주세요.';
    if (e.code === 'busy') return '다른 사람이 저장 중이에요. 잠시 뒤 다시 저장할게요.';
    return '저장소에 연결하지 못했어요. 잠시 뒤 다시 시도할게요. (' + (e.message || e) + ')';
  }
  function adopt(serverBoard) {
    const b = normalize(serverBoard);
    queue.forEach(op => applyOp(b, op)); // 아직 못 보낸 변경은 다시 얹기
    board = b;
    saveJSON(LS.cache, board);
  }
  async function pull(force) {
    if (isLocal()) { setSync('local', '이 기기에만 저장'); return; }
    if (!teamKey()) { lastError = '팀 비밀번호를 입력해 주세요.'; setSync('err', '비밀번호 필요'); openConnect(true); return; }
    if (sending) return;
    try {
      setSync('busy', '불러오는 중…');
      const data = await call({ action: 'board', since: force ? null : board.revision });
      if (!data.unchanged) { adopt(data.board); render(); }
      lastError = '';
      setSync('ok', '공동 저장소 연결됨');
      if (force) notice('최신 내용으로 새로고침했어요.');
      if (queue.length) flush();
    } catch (e) {
      lastError = errText(e);
      setSync('err', '연결 안 됨');
      notice(lastError, true);
      if (e.code === 'unauthorized') openConnect(true);
    }
  }
  let retryMs = 3000;
  async function flush() {
    if (isLocal() || sending || !queue.length) return;
    sending = true;
    const batch = queue.slice(0, 300);
    setSync('busy', '저장 중…');
    try {
      const data = await call({ action: 'apply', ops: batch });
      queue = queue.slice(batch.length);
      saveJSON(LS.queue, queue);
      adopt(data.board);
      retryMs = 3000;
      setSync('ok', '저장됨');
      render();
    } catch (e) {
      lastError = errText(e);
      setSync('err', '저장 대기 ' + queue.length + '건');
      notice(lastError, true);
      if (e.code === 'unauthorized') { sending = false; openConnect(true); return; }
      setTimeout(() => { sending = false; flush(); }, retryMs);
      retryMs = Math.min(retryMs * 2, 60000);
      return;
    }
    sending = false;
    if (queue.length) flush();
  }
  function normalize(b) {
    b = b || {};
    return {
      revision: Number(b.revision || 0),
      members: (b.members || []).map(m => Object.assign(blank(MEM_FIELDS), m)),
      projects: (b.projects || []).map(p => Object.assign(blank(PROJ_FIELDS), p)),
      tasks: (b.tasks || []).map(t => Object.assign(blank(TASK_FIELDS), t, { assignees: Array.isArray(t.assignees) ? t.assignees : [], replyWaiting: !!t.replyWaiting }))
    };
  }
  function startPolling() {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (document.visibilityState === 'visible' && !queue.length) pull(false); }, POLL_MS);
  }

  // ---------------- 알림 ----------------
  let noticeTimer;
  function notice(text, isErr) {
    const el = $('#notice');
    el.textContent = text || '';
    el.className = 'notice' + (isErr ? ' err' : '');
    clearTimeout(noticeTimer);
    if (!isErr) noticeTimer = setTimeout(() => { el.textContent = ''; }, 5000);
  }
  let toastTimer;
  function toast(text, undoLabel, undo) {
    const el = $('#toast');
    el.innerHTML = '<span>' + esc(text) + '</span>' + (undo ? '<button type="button">' + esc(undoLabel) + '</button>' : '');
    el.hidden = false;
    if (undo) el.querySelector('button').onclick = () => { el.hidden = true; undo(); };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 6000);
  }

  // ---------------- 공통 동작 ----------------
  function completeTask(id) {
    const t = board.tasks.find(x => x.id === id); if (!t) return;
    const prev = { doneAt: t.doneAt, doneBy: t.doneBy, replyWaiting: t.replyWaiting };
    commit(taskOp(id, { doneAt: nowIso(), doneBy: meName(), replyWaiting: false }));
    toast('"' + t.title + '" 완료했어요.', '되돌리기', () => commit(taskOp(id, prev), '완료를 취소했어요.'));
  }
  function uncompleteTask(id) { commit(taskOp(id, { doneAt: '', doneBy: '' }), '완료를 취소했어요.'); }
  function trashTask(id) {
    const t = board.tasks.find(x => x.id === id); if (!t) return;
    commit(taskOp(id, { trashedAt: nowIso() }));
    toast('휴지통으로 옮겼어요.', '되돌리기', () => commit(taskOp(id, { trashedAt: '' }), '업무를 복원했어요.'));
  }

  // ---------------- 카드 ----------------
  function dueChip(t) {
    if (t.doneAt) return '<span class="chip green">완료 ' + esc(doneDate(t)) + '</span>';
    const s = dueState(t);
    if (s === 'nodue') return '<span class="chip">마감 미정</span>';
    const cls = s === 'late' ? 'red' : s === 'today' ? 'amber' : 'blue';
    return '<span class="chip ' + cls + '">' + (s === 'late' ? '지남 ' : s === 'today' ? '오늘 ' : '마감 ') + esc(t.due) + '</span>';
  }
  function replyChip(t) {
    if (!t.replyWaiting || t.doneAt) return '';
    const td = today();
    let cls = 'amber', txt = '회신 대기';
    if (t.replyCheckOn) { txt += ' · 재확인 ' + md(t.replyCheckOn); if (t.replyCheckOn <= td) cls = 'red'; }
    return '<span class="chip ' + cls + '">' + esc(txt) + '</span>';
  }
  function card(t, opt) {
    opt = opt || {};
    const pn = projectName(t.projectId);
    const acts = [];
    if (t.trashedAt) {
      acts.push(btn('restore', t.id, '복원'), btn('purgeTask', t.id, '완전 삭제', 'danger'));
    } else if (t.doneAt) {
      acts.push(btn('edit', t.id, '수정'), btn('editDone', t.id, '완료일 수정'), btn('undone', t.id, '완료 취소'));
    } else {
      if (opt.reply !== false) acts.push(btn('reply', t.id, t.replyWaiting ? '회신 대기 수정' : '회신 대기'));
      if (opt.owners) acts.push(btn('owners', t.id, '담당자 변경'));
      acts.push(btn('edit', t.id, '수정'));
      acts.push(btn('done', t.id, '완료', 'primary'));
      if (opt.trash) acts.push('<button class="icon-btn" data-act="trash" data-id="' + esc(t.id) + '" title="휴지통으로 이동" aria-label="' + esc(t.title) + ' 휴지통으로 이동">🗑</button>');
    }
    const hint = opt.hint ? '<div class="hint">' + esc(opt.hint) + '</div>' : '';
    const drag = opt.drag ? ' draggable="true" data-drag="' + esc(t.id) + '" data-from="' + esc(opt.from || '') + '"' : '';
    return '<div class="card' + (t.doneAt ? ' done' : '') + '"' + drag + '>' +
      '<div class="body">' +
      (pn ? '<div class="proj">' + esc(pn) + '</div>' : '') +
      '<div class="title link" data-act="edit" data-id="' + esc(t.id) + '">' + esc(t.title) + '</div>' +
      '<div class="chips">' + dueChip(t) + replyChip(t) +
      (opt.showOwners !== false ? '<span class="chip">' + esc(assigneeNames(t)) + '</span>' : '') +
      (t.start ? '<span class="chip">시작 ' + esc(md(t.start)) + '</span>' : '') + '</div>' + hint +
      '</div><div class="acts">' + acts.join('') + '</div></div>';
  }
  function btn(act, id, label, cls) { return '<button class="btn sm ' + (cls || '') + '" data-act="' + act + '" data-id="' + esc(id) + '">' + esc(label) + '</button>'; }
  function options(list, sel, first) {
    return (first ? '<option value="">' + esc(first) + '</option>' : '') +
      list.map(x => '<option value="' + esc(x.id) + '"' + (x.id === sel ? ' selected' : '') + '>' + esc(x.name) + '</option>').join('');
  }

  // ---------------- 화면 ----------------
  function render() {
    renderMe();
    renderStats();
    $$('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === ui.tab));
    const v = $('#view');
    const fn = { mine: viewMine, team: viewTeam, check: viewCheck, calendar: viewCalendar, history: viewHistory, weekly: viewWeekly }[ui.tab] || viewMine;
    // 입력 중인 칸은 다시 그리지 않도록 지켜 두기
    const active = document.activeElement;
    const keep = active && v.contains(active) && active.dataset && active.dataset.keep ? { k: active.dataset.keep, val: active.value, s: active.selectionStart } : null;
    v.innerHTML = fn();
    if (keep) { const el = v.querySelector('[data-keep="' + keep.k + '"]'); if (el) { el.value = keep.val; el.focus(); try { el.setSelectionRange(keep.s, keep.s); } catch (e) { /* */ } } }
  }
  function renderMe() {
    const sel = $('#meSelect');
    const html = options(activeMembers(), ui.me, '선택 안 함');
    if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
    sel.value = memberById(ui.me) ? ui.me : '';
  }
  function renderStats() {
    const td = today(), ws = weekStart(td), we = addDays(ws, 6);
    const base = ui.me ? t => mine(t) : () => true;
    const open = openTasks().filter(base);
    const late = open.filter(t => t.due && t.due < td).length;
    const doneWeek = doneTasks().filter(base).filter(t => { const d = doneDate(t); return d >= ws && d <= we; }).length;
    $('#stats').innerHTML =
      '<div class="stats-cap">집계 기준: ' + esc(ui.me ? meName() : '팀 전체') + '</div>' +
      '<div class="stat"><div class="k">진행 중인 업무</div><div class="v">' + open.length + '</div></div>' +
      '<div class="stat"><div class="k">마감 지남</div><div class="v' + (late ? ' red' : '') + '">' + late + '</div></div>' +
      '<div class="stat"><div class="k">이번 주 완료</div><div class="v">' + doneWeek + '</div></div>';
  }

  // ----- 내 업무 -----
  function viewMine() {
    if (!ui.me) return '<div class="panel"><h2>이번 주 내 업무</h2><p class="empty">상단에서 내 이름을 먼저 선택하세요. 이름이 없으면 팀 업무 탭 아래 담당자 관리에서 추가할 수 있어요.</p></div>';
    const td = today(), ws = ui.myWeek, we = addDays(ws, 6), isThis = ws === weekStart(td);
    const open = openTasks().filter(mine);
    const used = new Set();
    const pick = fn => { const r = open.filter(t => !used.has(t.id) && fn(t)); r.forEach(t => used.add(t.id)); return r.sort((a, b) => (a.due || '9').localeCompare(b.due || '9')); };
    const groups = [];
    if (isThis) {
      groups.push(['기한 지남', 'red', pick(t => t.due && t.due < td), '진행 상황을 확인하세요']);
      groups.push(['회신 재확인', 'amber', pick(t => t.replyWaiting && (!t.replyCheckOn || t.replyCheckOn <= we)), '회신을 다시 확인하세요']);
      groups.push(['이번 주 마감', '', pick(t => t.due && t.due >= td && t.due <= we), '']);
    } else {
      groups.push(['회신 재확인', 'amber', pick(t => t.replyWaiting && t.replyCheckOn && t.replyCheckOn >= ws && t.replyCheckOn <= we), '회신을 다시 확인하세요']);
      groups.push(['선택한 주 마감', '', pick(t => t.due && t.due >= ws && t.due <= we), '']);
    }
    const nodue = open.filter(t => !t.due).length;
    let html = '<div class="panel"><div class="panel-head"><div><h2>' + (isThis ? '이번 주 내 업무' : '주간 내 업무') + '</h2><div class="muted small">' + esc(meName()) + ' 담당 · 마감일 기준</div></div>' +
      '<div class="row"><button class="btn sm" data-act="myWeek" data-d="-7">‹</button><b>' + mdw(ws) + ' ~ ' + mdw(we) + '</b><button class="btn sm" data-act="myWeek" data-d="7">›</button>' +
      '<button class="btn sm" data-act="myWeek" data-d="0"' + (isThis ? ' disabled' : '') + '>이번 주</button></div></div></div>';
    let any = false;
    groups.forEach(([title, cls, list, hint]) => {
      if (!list.length) return;
      any = true;
      html += '<div class="group-title ' + cls + '">' + esc(title) + ' · ' + list.length + '</div>';
      html += list.map(t => card(t, { hint: hint || (t.due === td ? '오늘 마감이에요' : ''), showOwners: (t.assignees || []).length > 1 })).join('');
    });
    if (!any) html += '<p class="empty">이 주에 표시할 미완료 업무가 없어요.</p>';
    if (nodue) html += '<p class="small"><button class="btn sm ghost" data-act="goCheckNodue">마감 미정 업무 ' + nodue + '건은 마감 점검에서 보기</button></p>';

    const myProjects = activeProjects().filter(p => p.leadId === ui.me);
    html += '<div class="panel" style="margin-top:14px"><h2>내가 맡은 프로젝트</h2>';
    if (!myProjects.length) html += '<p class="empty">메인 담당자로 지정된 프로젝트가 없어요. 팀 업무 탭 아래 프로젝트 관리에서 지정할 수 있어요.</p>';
    html += myProjects.map(p => {
      const n = openTasks().filter(t => t.projectId === p.id).length;
      return '<div class="list-row"><span class="name">' + esc(p.name) + '</span><span class="muted small">미완료 ' + n + '건</span><button class="btn sm" data-act="openProject" data-id="' + esc(p.id) + '">업무 관리</button></div>';
    }).join('');
    return html + '</div>';
  }

  // ----- 팀 업무 -----
  function teamFilter(t) {
    if (ui.fProject === '__none') { if (t.projectId) return false; }
    else if (ui.fProject && t.projectId !== ui.fProject) return false;
    if (ui.fAssignee === '__none') { if ((t.assignees || []).length) return false; }
    else if (ui.fAssignee && !(t.assignees || []).includes(ui.fAssignee)) return false;
    if (ui.search) {
      const q = ui.search.toLowerCase();
      if (!(t.title + ' ' + projectName(t.projectId) + ' ' + assigneeNames(t)).toLowerCase().includes(q)) return false;
    }
    return true;
  }
  function sortTasks(list) { return list.sort((a, b) => (!!a.doneAt - !!b.doneAt) || (a.due || '9999').localeCompare(b.due || '9999') || a.title.localeCompare(b.title, 'ko')); }
  function viewTeam() {
    const trashCount = board.tasks.filter(t => t.trashedAt).length;
    let html = '<div class="toolbar">' +
      '<select data-ui="teamMode"><option value="person"' + (ui.teamMode === 'person' ? ' selected' : '') + '>담당자별로 보기</option><option value="project"' + (ui.teamMode === 'project' ? ' selected' : '') + '>프로젝트별로 보기</option></select>' +
      '<select data-ui="fProject"><option value="">모든 프로젝트</option><option value="__none"' + (ui.fProject === '__none' ? ' selected' : '') + '>프로젝트 없음</option>' + liveProjects().map(p => '<option value="' + esc(p.id) + '"' + (p.id === ui.fProject ? ' selected' : '') + '>' + esc(p.name + (p.doneAt ? ' (완료)' : '')) + '</option>').join('') + '</select>' +
      '<select data-ui="fAssignee"><option value="">모든 담당자</option><option value="__none"' + (ui.fAssignee === '__none' ? ' selected' : '') + '>미배정</option>' + options(activeMembers(), ui.fAssignee) + '</select>' +
      '<input type="search" data-ui="search" data-keep="search" placeholder="업무 · 프로젝트 검색" value="' + esc(ui.search) + '">' +
      '<label class="inline"><input type="checkbox" data-ui="includeDone"' + (ui.includeDone ? ' checked' : '') + '> 완료 포함</label>' +
      '</div>';
    html += '<div class="panel-head"><div><h2>' + (ui.showTrash ? '휴지통' : ui.teamMode === 'person' ? '담당자별 업무' : '프로젝트별 업무') + '</h2>' +
      '<div class="muted small">' + (ui.showTrash ? '휴지통에서 복원하면 원래 업무 목록으로 돌아갑니다.' : ui.teamMode === 'person' ? '카드에서 담당자를 여러 명 고르거나, 카드를 끌어서 다른 담당자로 옮길 수 있어요.' : '프로젝트마다 업무를 모아 봅니다.') + '</div></div>' +
      '<div class="row"><button class="btn primary" data-act="bulkAdd">업무 추가</button>' +
      '<button class="btn" data-act="toggleTrash">' + (ui.showTrash ? '업무 목록으로 돌아가기' : '휴지통 (' + trashCount + ')') + '</button></div></div>';

    if (ui.showTrash) {
      const list = board.tasks.filter(t => t.trashedAt && teamFilter(t)).sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
      html += list.length ? list.map(t => card(t)).join('') : '<p class="empty">휴지통이 비어 있어요.</p>';
    } else {
      const list = board.tasks.filter(t => visible(t) && (ui.includeDone || !t.doneAt) && teamFilter(t));
      html += ui.teamMode === 'person' ? personLanes(list) : projectLanes(list);
    }
    html += manageSections();
    return html;
  }
  function quickAdd(lane, projectId) {
    const k = 'q-' + lane;
    return '<div class="quick" data-quick="' + esc(lane) + '">' +
      '<input data-keep="' + esc(k) + '" data-quick-title placeholder="업무를 바로 입력하세요" enterkeyhint="done">' +
      '<div class="two"><select data-quick-project>' + (projectId != null ? options(activeProjects(), projectId, '프로젝트 없음') : options(activeProjects(), '', '프로젝트 없음')) + '</select>' +
      '<input data-quick-due placeholder="마감 YYYYMMDD" inputmode="numeric">' +
      '<button class="btn sm primary" data-act="quickAdd">등록</button></div></div>';
  }
  function personLanes(list) {
    const members = activeMembers();
    const unassigned = sortTasks(list.filter(t => !(t.assignees || []).length));
    let html = '<div class="unassigned-box" data-lane="" data-drop="1"><div class="lane-head"><span>미배정 업무</span><span class="count">' + unassigned.length + '</span></div>' +
      (unassigned.length ? '<div class="cards">' + unassigned.map(t => card(t, { owners: true, trash: true, reply: false, drag: true, from: '' })).join('') + '</div>' : '<div class="empty">미배정 업무가 없어요.</div>') + '</div>';
    if (!members.length) return html + '<p class="empty">하단의 담당자 관리에서 담당자를 먼저 추가하세요.</p>';
    const ordered = ui.me && memberById(ui.me) && !memberById(ui.me).deletedAt ? [memberById(ui.me)].concat(members.filter(m => m.id !== ui.me)) : members;
    const shown = ui.fAssignee && ui.fAssignee !== '__none' ? ordered.filter(m => m.id === ui.fAssignee) : ui.fAssignee === '__none' ? [] : ordered;
    html += '<div class="lanes">' + shown.map(m => {
      const own = sortTasks(list.filter(t => (t.assignees || []).includes(m.id)));
      return '<div class="lane" data-lane="' + esc(m.id) + '" data-drop="1"><div class="lane-head"><span>' + esc(m.name) + (m.id === ui.me ? ' (내 업무)' : '') + '</span><span class="count">' + own.length + '</span></div>' +
        quickAdd(m.id, ui.fProject && ui.fProject !== '__none' ? ui.fProject : '') +
        (own.length ? own.map(t => card(t, { owners: true, trash: true, reply: false, drag: true, from: m.id })).join('') : '<div class="empty">표시할 업무가 없어요.</div>') + '</div>';
    }).join('') + '</div>';
    return html;
  }
  function projectLanes(list) {
    const groups = [{ id: '', name: '프로젝트 없음' }].concat(liveProjects());
    const shown = ui.fProject === '__none' ? groups.slice(0, 1) : ui.fProject ? groups.filter(g => g.id === ui.fProject) : groups;
    return '<div class="lanes">' + shown.map(p => {
      const own = sortTasks(list.filter(t => (t.projectId || '') === p.id));
      if (!own.length && p.id && p.doneAt) return '';
      const lead = p.leadId ? '<div class="muted small">메인: ' + esc(memberName(p.leadId)) + '</div>' : '';
      return '<div class="lane"><div class="lane-head"><span>' + esc(p.name + (p.doneAt ? ' (완료)' : '')) + '</span><span class="count">' + own.length + '</span></div>' + lead +
        (p.doneAt ? '' : quickAdd('p-' + (p.id || 'none'), p.id)) +
        (own.length ? own.map(t => card(t, { owners: true, trash: true, reply: false })).join('') : '<div class="empty">표시할 업무가 없어요.</div>') + '</div>';
    }).join('') + '</div>';
  }
  function manageSections() {
    const projects = activeProjects();
    const done = board.projects.filter(p => !p.deletedAt && p.doneAt);
    const deletedP = board.projects.filter(p => p.deletedAt);
    const deletedM = board.members.filter(m => m.deletedAt);
    let doneList = done.filter(p => !ui.doneProjSearch || p.name.toLowerCase().includes(ui.doneProjSearch.toLowerCase()));
    doneList.sort((a, b) => ui.doneProjSort === 'name' ? a.name.localeCompare(b.name, 'ko') : ui.doneProjSort === 'old' ? doneDateP(a).localeCompare(doneDateP(b)) : doneDateP(b).localeCompare(doneDateP(a)));
    let html = '';
    html += '<details class="box" data-keepopen="bulk"' + openAttr('bulk') + '><summary>대량 관리 · 엑셀 / CSV</summary><div class="inner">' +
      '<p class="muted small">엑셀 파일로 내보내거나, 내보낸 파일을 고쳐 다시 올릴 수 있어요. ID가 같은 업무는 고친 내용으로 바뀌고, ID가 없는 줄은 새 업무로 추가됩니다.</p>' +
      '<div class="row"><button class="btn" data-act="exportXlsx">엑셀 내보내기</button><button class="btn" data-act="exportCsv">전체 데이터 CSV 내보내기</button></div>' +
      '<div class="row" style="margin-top:10px"><label class="inline">가져오기 방식 <select id="importMode"><option value="merge">파일에 있는 항목만 추가·변경 (기본)</option><option value="replace">파일에 없는 업무는 영구 삭제</option></select></label>' +
      '<input type="file" id="importFile" accept=".csv,.xlsx,.xls,text/csv"></div><div id="importPreview"></div></div></details>';

    html += '<details class="box" data-keepopen="projects"' + openAttr('projects') + '><summary>프로젝트 관리 (' + projects.length + ')</summary><div class="inner">' +
      '<div class="row" style="margin-bottom:6px"><button class="btn primary sm" data-act="addProject">+ 프로젝트 추가</button></div>' +
      (projects.length ? projects.map(p => {
        const n = openTasks().filter(t => t.projectId === p.id).length;
        return '<div class="list-row"><span class="name">' + esc(p.name) + '</span><span class="muted small">미완료 ' + n + '건</span>' +
          '<label class="inline">메인 담당자 <select data-act-change="projectLead" data-id="' + esc(p.id) + '">' + options(activeMembers(), p.leadId, '미지정') + '</select></label>' +
          btn('openProject', p.id, '업무 보기') + btn('renameProject', p.id, '이름 수정') + btn('closeProject', p.id, '프로젝트 완료') + btn('deleteProject', p.id, '삭제', 'danger') + '</div>';
      }).join('') : '<p class="empty">등록된 프로젝트가 없어요.</p>') + '</div></details>';

    html += '<details class="box" data-keepopen="doneProjects"' + openAttr('doneProjects') + '><summary>완료된 프로젝트 (' + done.length + ')</summary><div class="inner">' +
      '<div class="row" style="margin-bottom:6px"><select data-ui="doneProjSort"><option value="recent"' + (ui.doneProjSort === 'recent' ? ' selected' : '') + '>최근 완료일순</option><option value="old"' + (ui.doneProjSort === 'old' ? ' selected' : '') + '>오래된 완료일순</option><option value="name"' + (ui.doneProjSort === 'name' ? ' selected' : '') + '>이름순</option></select>' +
      '<input type="search" data-ui="doneProjSearch" data-keep="doneProjSearch" placeholder="프로젝트 이름 검색" value="' + esc(ui.doneProjSearch) + '"></div>' +
      (doneList.length ? doneList.map(p => '<div class="list-row"><span class="name">' + esc(p.name) + '</span><span class="muted small">완료일 ' + esc(doneDateP(p)) + '</span>' +
        btn('projectDoneDate', p.id, '완료일 수정') + btn('renameProject', p.id, '이름 수정') + btn('reopenProject', p.id, '다시 열기') + btn('deleteProject', p.id, '삭제', 'danger') + '</div>').join('') : '<p class="empty">완료된 프로젝트가 없어요.</p>') + '</div></details>';

    html += '<details class="box" data-keepopen="members"' + openAttr('members') + '><summary>담당자 관리 (' + activeMembers().length + ')</summary><div class="inner">' +
      '<p class="muted small">이름만 등록하면 바로 배정할 수 있어요. 내 이름을 선택하면 담당자별 화면에서 내 칸이 맨 앞에 표시됩니다.</p>' +
      '<div class="row" style="margin-bottom:6px"><input data-keep="newMember" id="newMember" placeholder="담당자 이름"><button class="btn primary sm" data-act="addMember">+ 담당자 추가</button></div>' +
      activeMembers().map((m, i, arr) => '<div class="list-row"><input value="' + esc(m.name) + '" data-member-name="' + esc(m.id) + '" data-keep="mn-' + esc(m.id) + '">' +
        btn('saveMember', m.id, '이름 저장') +
        (i > 0 ? btn('memberUp', m.id, '▲') : '') + (i < arr.length - 1 ? btn('memberDown', m.id, '▼') : '') +
        btn('deleteMember', m.id, '삭제', 'danger') + '</div>').join('') + '</div></details>';

    html += '<details class="box" data-keepopen="deleted"' + openAttr('deleted') + '><summary>삭제된 항목 (' + (deletedP.length + deletedM.length) + ')</summary><div class="inner">' +
      ((deletedP.length + deletedM.length) ? deletedP.map(p => {
        const n = board.tasks.filter(t => t.projectId === p.id).length;
        return '<div class="list-row"><span class="name">프로젝트 · ' + esc(p.name) + '</span><span class="muted small">' + (n ? '연결된 업무 ' + n + '건' : '연결된 업무 없음') + '</span>' + btn('restoreProject', p.id, '복원') + btn('purgeProject', p.id, '완전 삭제', 'danger') + '</div>';
      }).join('') + deletedM.map(m => '<div class="list-row"><span class="name">담당자 · ' + esc(m.name) + '</span>' + btn('restoreMember', m.id, '복원') + btn('purgeMember', m.id, '완전 삭제', 'danger') + '</div>').join('')
        : '<p class="empty">삭제된 항목이 없어요.</p>') + '</div></details>';
    return html;
  }
  const openBoxes = new Set();
  function openAttr(k) { return openBoxes.has(k) ? ' open' : ''; }
  function doneDateP(p) { return p.doneAt ? (p.doneAt.length === 10 ? p.doneAt : kstDate(new Date(p.doneAt))) : ''; }

  // ----- 마감 점검 -----
  function checkBuckets(list) {
    const td = today(), in7 = addDays(td, 7);
    return {
      now: list.filter(t => (t.due && t.due <= in7) || (t.replyWaiting && t.replyCheckOn && t.replyCheckOn <= td)),
      reply: list.filter(t => t.replyWaiting),
      late: list.filter(t => t.due && t.due < td),
      today: list.filter(t => t.due === td),
      week: list.filter(t => t.due && t.due > td && t.due <= in7),
      later: list.filter(t => t.due && t.due > in7),
      nodue: list.filter(t => !t.due)
    };
  }
  function viewCheck() {
    const base = openTasks().filter(t => ui.checkScope === 'me' ? mine(t) : true);
    const b = checkBuckets(base);
    const labels = [['now', '지금 확인'], ['reply', '회신 대기'], ['late', '마감 지남'], ['today', '오늘'], ['week', '앞으로 7일'], ['later', '그 이후'], ['nodue', '마감 미정']];
    const list = (b[ui.checkBucket] || []).slice().sort((x, y) => (x.due || '9999').localeCompare(y.due || '9999'));
    const td = today();
    let html = '<div class="panel"><div class="panel-head"><div><h2>마감 점검</h2><div class="muted small">완료되지 않은 업무를 한국 날짜 기준으로 봅니다. 함께 맡은 업무도 한 번만 표시돼요.</div></div>' +
      '<div class="seg"><button data-act="checkScope" data-v="team" class="' + (ui.checkScope === 'team' ? 'on' : '') + '">팀 전체</button><button data-act="checkScope" data-v="me" class="' + (ui.checkScope === 'me' ? 'on' : '') + '">내 업무</button></div></div>';
    if (ui.checkScope === 'me' && !ui.me) html += '<p class="empty">상단에서 내 이름을 먼저 선택하세요.</p>';
    html += '<div class="buckets">' + labels.map(([k, l]) => '<button class="bucket' + (ui.checkBucket === k ? ' on' : '') + '" data-act="checkBucket" data-v="' + k + '">' + l + ' ' + b[k].length + '</button>').join('') + '</div>';
    html += list.length ? list.map(t => {
      const s = dueState(t);
      const when = !t.due ? '<span class="chip">미정</span>' : '<span class="chip ' + (s === 'late' ? 'red' : s === 'today' ? 'amber' : 'blue') + '">' + (s === 'late' ? '지남 ' : s === 'today' ? '오늘 ' : '예정 ') + esc(t.due) + '</span>';
      return '<div class="check-row"><div class="when">' + when + '</div><div class="grow"><b>' + esc(t.title) + '</b><div class="muted small">' + esc([projectName(t.projectId), assigneeNames(t)].filter(Boolean).join(' · ')) + '</div></div>' +
        replyChip(t) + btn('edit', t.id, '열기') + '</div>';
    }).join('') : '<p class="empty">해당하는 업무가 없어요.</p>';
    void td;
    return html + '</div>';
  }

  // ----- 일정표 -----
  function viewCalendar() {
    const [y, m] = ui.calMonth.split('-').map(Number);
    const first = ui.calMonth + '-01';
    const start = weekStart(first);
    const nextMonth = m === 12 ? (y + 1) + '-01' : y + '-' + String(m + 1).padStart(2, '0');
    const last = addDays(nextMonth + '-01', -1);
    const end = addDays(weekStart(last), 6);
    const td = today();
    const filt = t => (!ui.calProject || (ui.calProject === '__none' ? !t.projectId : t.projectId === ui.calProject)) &&
      (!ui.calAssignee || (ui.calAssignee === '__none' ? !(t.assignees || []).length : (t.assignees || []).includes(ui.calAssignee)));
    const byDay = {};
    board.tasks.filter(t => visible(t) && filt(t)).forEach(t => {
      const d = t.doneAt ? doneDate(t) : t.due;
      if (!d) return;
      (byDay[d] = byDay[d] || []).push(t);
    });
    const evCls = t => t.doneAt ? 'done' : t.due < td ? 'late' : t.due === td ? 'today' : 'plan';
    const evLbl = t => t.doneAt ? '완료' : t.due < td ? '지남' : t.due === td ? '오늘' : '예정';
    let html = '<div class="panel"><div class="toolbar">' +
      '<select data-ui="calProject"><option value="">모든 프로젝트</option><option value="__none"' + (ui.calProject === '__none' ? ' selected' : '') + '>프로젝트 없음</option>' + liveProjects().map(p => '<option value="' + esc(p.id) + '"' + (p.id === ui.calProject ? ' selected' : '') + '>' + esc(p.name + (p.doneAt ? ' (완료)' : '')) + '</option>').join('') + '</select>' +
      '<select data-ui="calAssignee"><option value="">모든 담당자</option><option value="__none"' + (ui.calAssignee === '__none' ? ' selected' : '') + '>미배정</option>' + options(activeMembers(), ui.calAssignee) + '</select></div>' +
      '<div class="panel-head"><div><h2>업무 일정표</h2><div class="muted small">미완료 업무는 마감일에, 완료 업무는 실제 완료일에 표시합니다.</div></div>' +
      '<div class="row"><button class="btn sm" data-act="calMove" data-d="-1">이전 달</button><input type="month" data-ui="calMonth" value="' + esc(ui.calMonth) + '"><button class="btn sm" data-act="calMove" data-d="1">다음 달</button><button class="btn sm" data-act="calMove" data-d="0">오늘</button></div></div>' +
      '<div class="legend"><span class="chip blue">예정</span><span class="chip amber">오늘 마감</span><span class="chip green">완료</span><span class="chip red">마감 지남</span></div><div class="cal" style="margin-top:8px">' +
      ['월', '화', '수', '목', '금', '토', '일'].map(d => '<div class="dow">' + d + '</div>').join('');
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const items = (byDay[d] || []).sort((a, b) => !!a.doneAt - !!b.doneAt);
      const cls = ['day', d.slice(0, 7) !== ui.calMonth ? 'out' : '', d === td ? 'today' : '', d === ui.calDay ? 'sel' : ''].join(' ');
      html += '<button class="' + cls + '" data-act="calDay" data-v="' + d + '"><span class="num">' + Number(d.slice(8)) + (d === td ? ' · 오늘' : '') + '</span>' +
        items.slice(0, 3).map(t => '<span class="ev ' + evCls(t) + '">' + evLbl(t) + ' ' + esc(t.title) + '</span>').join('') +
        (items.length > 3 ? '<span class="ev">+' + (items.length - 3) + '개</span>' : '') + '</button>';
    }
    html += '</div>';
    const sel = ui.calDay || td;
    const dayItems = byDay[sel] || [];
    html += '<h3 style="margin-top:14px">' + esc(sel) + ' 일정 ' + dayItems.length + '건</h3>' +
      (dayItems.length ? dayItems.map(t => card(t, { owners: true })).join('') : '<p class="empty">등록된 일정이 없어요.</p>');
    return html + '</div>';
  }

  // ----- 완료 내역 -----
  function viewHistory() {
    let range = null, label = '전체 기간 · 완료일 미기록 포함';
    if (ui.histPeriod === 'month') { const s = ui.histMonth + '-01'; const [y, m] = ui.histMonth.split('-').map(Number); const e = addDays((m === 12 ? (y + 1) + '-01' : y + '-' + String(m + 1).padStart(2, '0')) + '-01', -1); range = [s, e]; label = ui.histMonth.replace('-', '년 ') + '월 · 실제 완료일 기준 · 한국 시간'; }
    if (ui.histPeriod === 'week') { range = [ui.histWeek, addDays(ui.histWeek, 6)]; label = range[0] + ' ~ ' + range[1] + ' · 실제 완료일 기준 · 한국 시간'; }
    const q = ui.histSearch.toLowerCase();
    let list = doneTasks().filter(t => {
      const d = doneDate(t);
      if (range && (!d || d < range[0] || d > range[1])) return false;
      if (q && !(t.title + ' ' + projectName(t.projectId) + ' ' + assigneeNames(t)).toLowerCase().includes(q)) return false;
      return true;
    });
    const cmp = ui.histSort === 'name' ? (a, b) => a.title.localeCompare(b.title, 'ko') : ui.histSort === 'old' ? (a, b) => doneDate(a).localeCompare(doneDate(b)) : (a, b) => doneDate(b).localeCompare(doneDate(a));
    list.sort(cmp);
    const doneProjects = board.projects.filter(p => !p.deletedAt && p.doneAt);
    const inDoneProj = new Set(doneProjects.map(p => p.id));
    let html = '<div class="panel"><div class="panel-head"><div><h2>완료 내역</h2><div class="muted small">완료된 프로젝트와 업무를 볼 수 있어요. 휴지통과는 별개입니다.</div></div></div>' +
      '<div class="toolbar"><label class="inline">기간 <select data-ui="histPeriod"><option value="all"' + (ui.histPeriod === 'all' ? ' selected' : '') + '>전체</option><option value="month"' + (ui.histPeriod === 'month' ? ' selected' : '') + '>월별</option><option value="week"' + (ui.histPeriod === 'week' ? ' selected' : '') + '>주별</option></select></label>' +
      (ui.histPeriod === 'month' ? '<input type="month" data-ui="histMonth" value="' + esc(ui.histMonth) + '">' : '') +
      (ui.histPeriod === 'week' ? '<button class="btn sm" data-act="histWeek" data-d="-7">‹</button><b>' + mdw(ui.histWeek) + ' ~ ' + mdw(addDays(ui.histWeek, 6)) + '</b><button class="btn sm" data-act="histWeek" data-d="7">›</button>' : '') +
      '<label class="inline">정렬 <select data-ui="histSort"><option value="recent"' + (ui.histSort === 'recent' ? ' selected' : '') + '>최근 완료순</option><option value="old"' + (ui.histSort === 'old' ? ' selected' : '') + '>오래된 완료순</option><option value="name"' + (ui.histSort === 'name' ? ' selected' : '') + '>이름순</option></select></label>' +
      '<input type="search" data-ui="histSearch" data-keep="histSearch" placeholder="업무명·프로젝트·담당자 검색" value="' + esc(ui.histSearch) + '"></div>' +
      '<p class="muted small">' + esc(label) + '</p>';
    doneProjects.forEach(p => {
      const items = list.filter(t => t.projectId === p.id);
      if (!items.length && (q || range)) return;
      html += '<details class="box"><summary>' + esc(p.name) + ' · ' + items.length + '건 <span class="muted small">(프로젝트 완료 ' + esc(doneDateP(p)) + ')</span></summary><div class="inner">' +
        (items.length ? items.map(t => card(t)).join('') : '<p class="empty">완료된 업무가 없어요.</p>') + '</div></details>';
    });
    const rest = list.filter(t => !inDoneProj.has(t.projectId));
    html += '<div class="group-title">완료 업무 · ' + rest.length + '건</div>' + (rest.length ? rest.map(t => card(t)).join('') : '<p class="empty">표시할 완료 내역이 없어요.</p>');
    return html + '</div>';
  }

  // ----- 주간 완료 -----
  function viewWeekly() {
    const ws = ui.weeklyStart, we = addDays(ws, 6);
    const list = doneTasks().filter(t => { const d = doneDate(t); return d >= ws && d <= we; });
    let html = '<div class="panel"><div class="panel-head"><div><h2>주간 완료 내역</h2><div class="muted small">마감일이 아니라 기록된 실제 완료일 기준으로 집계합니다.</div></div>' +
      '<div class="row"><button class="btn sm" data-act="weeklyMove" data-d="-7">이전 주</button><input type="date" data-ui="weeklyDate" value="' + esc(ws) + '"><button class="btn sm" data-act="weeklyMove" data-d="7">다음 주</button><button class="btn sm" data-act="weeklyMove" data-d="0">이번 주</button></div></div>' +
      '<p class="muted small">' + ws + ' ~ ' + we + ' · 한국 시간 · 전체 ' + list.length + '건</p>';
    const members = activeMembers();
    if (!members.length) return html + '<p class="empty">담당자를 등록하면 주간 완료 내역을 볼 수 있어요.</p></div>';
    members.forEach(m => {
      const own = list.filter(t => (t.assignees || []).includes(m.id)).sort((a, b) => doneDate(a).localeCompare(doneDate(b)));
      html += '<div class="group-title">' + esc(m.name) + ' · ' + own.length + '건</div>' +
        (own.length ? own.map(t => '<div class="check-row"><div class="when"><span class="chip green">' + esc(mdw(doneDate(t))) + '</span></div><div class="grow"><b>' + esc(t.title) + '</b><div class="muted small">' + esc([projectName(t.projectId), t.due ? '마감 ' + t.due : ''].filter(Boolean).join(' · ')) + '</div></div>' + btn('edit', t.id, '열기') + '</div>').join('') : '<p class="empty">완료 기록 없음</p>');
    });
    const none = list.filter(t => !(t.assignees || []).length);
    if (none.length) html += '<div class="group-title">미배정 · ' + none.length + '건</div>' + none.map(t => card(t)).join('');
    return html + '</div>';
  }

  // ---------------- 대화상자 ----------------
  function modal(html, wide) {
    const root = $('#modalRoot');
    root.innerHTML = '<div class="modal-back"><div class="modal' + (wide ? ' wide' : '') + '" role="dialog" aria-modal="true">' + html + '</div></div>';
    const back = root.firstChild;
    back.addEventListener('mousedown', e => { if (e.target === back) closeModal(); });
    const f = back.querySelector('input:not([type=checkbox]),select,textarea');
    if (f) setTimeout(() => f.focus(), 30);
    return back;
  }
  function closeModal() { $('#modalRoot').innerHTML = ''; }
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('#modalRoot').innerHTML) closeModal(); });

  function openEdit(id) {
    const t = board.tasks.find(x => x.id === id); if (!t) return;
    const m = modal('<h2>업무 수정</h2><p class="desc">업무 정보를 바꿔도 완료 상태와 실제 완료일은 유지돼요.</p>' +
      '<label class="field"><span>업무명</span><input id="eTitle" value="' + esc(t.title) + '"></label>' +
      '<label class="field"><span>프로젝트 (선택)</span><select id="eProject">' + options(liveProjects().filter(p => !p.doneAt || p.id === t.projectId), t.projectId, '프로젝트 없음') + '</select></label>' +
      '<div class="row"><label class="field grow"><span>계획 시작일</span><input id="eStart" placeholder="YYYYMMDD" value="' + esc(t.start) + '"></label>' +
      '<label class="field grow"><span>마감일</span><input id="eDue" placeholder="YYYYMMDD" value="' + esc(t.due) + '"></label></div>' +
      '<div class="field"><span>담당자</span><div class="muted small">' + esc(assigneeNames(t)) + ' <button class="btn sm" data-m="owners">담당자 변경</button></div></div>' +
      '<div class="field"><span>회신 관리</span><label class="inline" style="color:inherit"><input type="checkbox" id="eReply"' + (t.replyWaiting ? ' checked' : '') + '> 회신 대기</label></div>' +
      '<label class="field"><span>다시 확인할 날짜 (선택)</span><input id="eCheck" placeholder="YYYYMMDD" value="' + esc(t.replyCheckOn) + '"></label>' +
      '<p class="muted small">업무 마감일과 별도로 기록합니다.' + (t.createdBy ? ' 등록: ' + esc(t.createdBy) : '') + (t.updatedBy ? ' · 최근 수정: ' + esc(t.updatedBy) + ' ' + esc(kstDate(new Date(t.updatedAt))) : '') + '</p>' +
      '<div class="err-text" id="eErr"></div>' +
      '<div class="modal-foot">' + (t.trashedAt ? '' : '<button class="btn danger" data-m="trash">휴지통으로 이동</button>') + '<span class="grow"></span><button class="btn" data-m="close">닫기</button><button class="btn primary" data-m="save">저장</button></div>');
    m.addEventListener('click', e => {
      const a = e.target.dataset.m; if (!a) return;
      if (a === 'close') closeModal();
      if (a === 'owners') { closeModal(); openOwners(id); }
      if (a === 'trash') { closeModal(); trashTask(id); }
      if (a === 'save') {
        const title = $('#eTitle', m).value.trim();
        const start = parseDateInput($('#eStart', m).value), due = parseDateInput($('#eDue', m).value), chk = parseDateInput($('#eCheck', m).value);
        if (!title) return ($('#eErr', m).textContent = '업무명을 입력하세요.');
        if (start === null || due === null || chk === null) return ($('#eErr', m).textContent = '날짜를 확인하세요. 예: 20261201 또는 2026-12-01');
        const reply = $('#eReply', m).checked;
        closeModal();
        commit(taskOp(id, { title, projectId: $('#eProject', m).value, start, due, replyWaiting: reply, replyCheckOn: reply ? chk : '' }), '업무를 저장했어요.');
      }
    });
    m.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') m.querySelector('[data-m=save]').click(); });
  }
  function openOwners(id) {
    const t = board.tasks.find(x => x.id === id); if (!t) return;
    const ms = activeMembers();
    if (!ms.length) return notice('하단의 담당자 관리에서 담당자를 먼저 추가하세요.', true);
    const m = modal('<h2>담당자 배정</h2><p class="desc">' + esc(t.title) + '<br>여러 명을 선택해도 업무는 한 건입니다. 누구든 수정하면 모두에게 반영돼요.</p>' +
      '<div class="checklist">' + ms.map(x => '<label><input type="checkbox" value="' + esc(x.id) + '"' + ((t.assignees || []).includes(x.id) ? ' checked' : '') + '> ' + esc(x.name) + '</label>').join('') + '</div>' +
      '<div class="modal-foot"><button class="btn" data-m="close">닫기</button><button class="btn primary" data-m="save">저장</button></div>');
    m.addEventListener('click', e => {
      const a = e.target.dataset.m; if (!a) return;
      if (a === 'close') closeModal();
      if (a === 'save') {
        const keepGone = (t.assignees || []).filter(x => !memberById(x) || memberById(x).deletedAt);
        const sel = $$('input:checked', m).map(i => i.value);
        closeModal();
        commit(taskOp(id, { assignees: keepGone.concat(sel) }), '담당자를 변경했어요.');
      }
    });
  }
  function openReply(id) {
    const t = board.tasks.find(x => x.id === id); if (!t) return;
    const m = modal('<h2>회신 대기</h2><p class="desc">' + esc(t.title) + '</p><label class="field"><span>다시 확인할 날짜 (선택)</span><input id="rDate" placeholder="YYYYMMDD" value="' + esc(t.replyCheckOn) + '"></label>' +
      '<p class="muted small">업무 마감일은 그대로 유지돼요.</p><div class="err-text" id="rErr"></div>' +
      '<div class="modal-foot"><button class="btn" data-m="close">닫기</button>' + (t.replyWaiting ? '<button class="btn" data-m="clear">대기 해제</button>' : '') + '<button class="btn primary" data-m="save">저장</button></div>');
    m.addEventListener('click', e => {
      const a = e.target.dataset.m; if (!a) return;
      if (a === 'close') closeModal();
      if (a === 'clear') { closeModal(); commit(taskOp(id, { replyWaiting: false, replyCheckOn: '' }), '회신 대기를 해제했어요.'); }
      if (a === 'save') {
        const d = parseDateInput($('#rDate', m).value);
        if (d === null) return ($('#rErr', m).textContent = '날짜를 확인하세요. 예: 20261201');
        closeModal(); commit(taskOp(id, { replyWaiting: true, replyCheckOn: d }), '회신 대기로 표시했어요.');
      }
    });
    m.addEventListener('keydown', e => { if (e.key === 'Enter') m.querySelector('[data-m=save]').click(); });
  }
  function openDateDialog(title, desc, label, value, onSave) {
    const m = modal('<h2>' + esc(title) + '</h2><p class="desc">' + esc(desc) + '</p><label class="field"><span>' + esc(label) + '</span><input id="dDate" placeholder="YYYYMMDD" value="' + esc(value) + '"></label>' +
      '<div class="err-text" id="dErr"></div><div class="modal-foot"><button class="btn" data-m="close">닫기</button><button class="btn primary" data-m="save">저장</button></div>');
    m.addEventListener('click', e => {
      const a = e.target.dataset.m; if (!a) return;
      if (a === 'close') closeModal();
      if (a === 'save') {
        const d = parseDateInput($('#dDate', m).value);
        if (!d) return ($('#dErr', m).textContent = '날짜를 입력하세요. 예: 20261201');
        closeModal(); onSave(d);
      }
    });
    m.addEventListener('keydown', e => { if (e.key === 'Enter') m.querySelector('[data-m=save]').click(); });
  }
  function openText(title, desc, label, value, onSave, extraBtn) {
    const m = modal('<h2>' + esc(title) + '</h2>' + (desc ? '<p class="desc">' + esc(desc) + '</p>' : '') + '<label class="field"><span>' + esc(label) + '</span><input id="tVal" value="' + esc(value) + '"></label>' +
      '<div class="err-text" id="tErr"></div><div class="modal-foot"><button class="btn" data-m="close">닫기</button><button class="btn' + (extraBtn ? '' : ' primary') + '" data-m="save">저장</button>' + (extraBtn ? '<button class="btn primary" data-m="extra">' + esc(extraBtn) + '</button>' : '') + '</div>');
    const go = extra => {
      const v = $('#tVal', m).value.trim();
      if (!v) return ($('#tErr', m).textContent = label + '을(를) 입력하세요.');
      const err = onSave(v, extra);
      if (err) $('#tErr', m).textContent = err; else closeModal();
    };
    m.addEventListener('click', e => { const a = e.target.dataset.m; if (a === 'close') closeModal(); if (a === 'save') go(false); if (a === 'extra') go(true); });
    m.addEventListener('keydown', e => { if (e.key === 'Enter') go(false); });
  }
  function confirmBox(title, html, okLabel, onOk, needCheck) {
    const m = modal('<h2>' + esc(title) + '</h2><div class="desc">' + html + '</div>' +
      (needCheck ? '<label class="inline" style="color:inherit;margin:8px 0"><input type="checkbox" id="cChk"> ' + esc(needCheck) + '</label>' : '') +
      '<div class="modal-foot"><button class="btn" data-m="close">취소</button><button class="btn ' + (needCheck ? 'danger solid' : 'primary') + '" data-m="ok"' + (needCheck ? ' disabled' : '') + '>' + esc(okLabel) + '</button></div>');
    if (needCheck) $('#cChk', m).addEventListener('change', e => { m.querySelector('[data-m=ok]').disabled = !e.target.checked; });
    m.addEventListener('click', e => { const a = e.target.dataset.m; if (a === 'close') closeModal(); if (a === 'ok') { closeModal(); onOk(); } });
  }

  // ----- 업무 여러 건 추가 (엑셀 붙여넣기) -----
  function openBulk(presetProject) {
    const rowsHtml = n => Array.from({ length: n }, () => bulkRow({ project: presetProject ? projectById(presetProject).name : '' })).join('');
    const m = modal('<div class="panel-head"><h2>업무 추가</h2><button class="btn sm" data-m="close">닫기</button></div>' +
      '<p class="desc">한 줄만 입력하면 한 건이 등록됩니다. 엑셀에서 <b>프로젝트 / 액션 아이템 / 담당자 / 마감일</b> 순서로 복사해 표의 아무 칸에 붙여넣을 수 있어요. 담당자가 여러 명이면 쉼표로 나눠 적으세요. 저장은 등록 버튼으로만 합니다.</p>' +
      '<div class="row" style="margin-bottom:8px"><label class="inline">공통 프로젝트 <select id="bCommon">' + options(activeProjects(), presetProject || '', '프로젝트 없음') + '</select></label><button class="btn sm" data-m="fill">빈 프로젝트 채우기</button></div>' +
      '<div style="overflow-x:auto"><table class="grid"><thead><tr><th style="width:24%">프로젝트</th><th>액션 아이템</th><th style="width:18%">담당자</th><th style="width:14%">마감일</th><th style="width:44px"></th></tr></thead><tbody id="bBody">' + rowsHtml(5) + '</tbody></table></div>' +
      '<datalist id="bProjects">' + activeProjects().map(p => '<option value="' + esc(p.name) + '">').join('') + '</datalist>' +
      '<datalist id="bMembers">' + activeMembers().map(x => '<option value="' + esc(x.name) + '">').join('') + '</datalist>' +
      '<div class="err-text" id="bErr"></div><div class="modal-foot"><button class="btn" data-m="addRow">+ 행 추가</button><span class="grow"></span><button class="btn primary" data-m="save">등록</button></div>', true);
    const body = $('#bBody', m);
    m.addEventListener('click', e => {
      const a = e.target.dataset.m; if (!a) return;
      if (a === 'close') closeModal();
      if (a === 'addRow') { if (body.rows.length >= 100) return ($('#bErr', m).textContent = '최대 100행까지 입력할 수 있어요.'); body.insertAdjacentHTML('beforeend', bulkRow({})); }
      if (a === 'delRow') { e.target.closest('tr').remove(); if (!body.rows.length) body.insertAdjacentHTML('beforeend', bulkRow({})); }
      if (a === 'fill') { const p = projectById($('#bCommon', m).value); $$('input[data-c=project]', body).forEach(i => { if (!i.value.trim() && p) i.value = p.name; }); }
      if (a === 'save') saveBulk(m, body);
    });
    body.addEventListener('paste', e => {
      const text = (e.clipboardData || window.clipboardData).getData('text');
      if (!text || (!text.includes('\t') && !text.includes('\n'))) return;
      e.preventDefault();
      const rows = parseDelimited(text, '\t').filter(r => r.some(c => c.trim()));
      const cell = e.target.closest('td');
      const tr = e.target.closest('tr');
      const startCol = cell ? Array.from(tr.children).indexOf(cell) : 0;
      let rowEl = tr;
      const cols = ['project', 'title', 'owners', 'due'];
      rows.slice(0, 100).forEach(r => {
        if (!rowEl) { if (body.rows.length >= 100) return; body.insertAdjacentHTML('beforeend', bulkRow({})); rowEl = body.lastElementChild; }
        r.forEach((v, i) => { const c = cols[startCol + i]; if (c) { const inp = rowEl.querySelector('[data-c=' + c + ']'); if (inp) inp.value = v.trim(); } });
        rowEl = rowEl.nextElementSibling;
      });
    });
    body.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.target.dataset.c) {
        e.preventDefault();
        const tr = e.target.closest('tr');
        let next = tr.nextElementSibling;
        if (!next) { body.insertAdjacentHTML('beforeend', bulkRow({})); next = body.lastElementChild; }
        next.querySelector('[data-c=' + e.target.dataset.c + ']').focus();
      }
    });
  }
  function bulkRow(v) {
    return '<tr><td><input data-c="project" list="bProjects" value="' + esc(v.project || '') + '"></td><td><input data-c="title" value="' + esc(v.title || '') + '"></td>' +
      '<td><input data-c="owners" list="bMembers" value="' + esc(v.owners || '') + '"></td><td><input data-c="due" placeholder="YYYYMMDD" value="' + esc(v.due || '') + '"></td>' +
      '<td><button class="btn sm" data-m="delRow" title="행 빼기">−</button></td></tr>';
  }
  function memberIdsFromText(s, bad) {
    const names = String(s || '').split(/[,/;·、\n]+/).map(x => x.trim()).filter(Boolean);
    const ids = [];
    names.forEach(n => {
      const m = board.members.find(x => !x.deletedAt && x.name === n);
      if (m) { if (!ids.includes(m.id)) ids.push(m.id); } else bad.push(n);
    });
    return ids;
  }
  function saveBulk(m, body) {
    const errBox = $('#bErr', m);
    const ops = [], newProjects = {};
    let errors = [];
    $$('td', body).forEach(td => td.classList.remove('bad'));
    $$('tr', body).forEach((tr, i) => {
      const get = c => tr.querySelector('[data-c=' + c + ']').value.trim();
      const title = get('title');
      if (!title) { if (get('project') || get('owners') || get('due')) { errors.push((i + 1) + '행: 액션 아이템이 비어 있어요'); tr.children[1].classList.add('bad'); } return; }
      const due = parseDateInput(get('due'));
      if (due === null) { errors.push((i + 1) + '행: 마감일 형식'); tr.children[3].classList.add('bad'); return; }
      const bad = [];
      const owners = memberIdsFromText(get('owners'), bad);
      if (bad.length) { errors.push((i + 1) + '행: 미등록 담당자 ' + bad.join(', ')); tr.children[2].classList.add('bad'); return; }
      let pid = '';
      const pname = get('project');
      if (pname && pname !== '프로젝트 없음') {
        const p = board.projects.find(x => !x.deletedAt && x.name === pname);
        if (p) pid = p.id; else { pid = newProjects[pname] || (newProjects[pname] = uid()); }
      }
      ops.push(taskOp(uid(), { title, projectId: pid, assignees: owners, due }));
    });
    if (errors.length) { errBox.textContent = '확인 필요: ' + errors.slice(0, 5).join(' / ') + (errors.length > 5 ? ' 외 ' + (errors.length - 5) + '건' : ''); return; }
    if (!ops.length) { errBox.textContent = '등록할 업무를 입력하세요.'; return; }
    const pops = Object.keys(newProjects).map(n => ({ t: 'project', id: newProjects[n], patch: { name: n } }));
    closeModal();
    commit(pops.concat(ops), ops.length + '건을 등록했어요.' + (pops.length ? ' 새 프로젝트 ' + pops.length + '개도 만들었어요.' : ''));
  }

  // ----- CSV / 엑셀 -----
  function parseDelimited(text, delim) {
    const rows = []; let row = [], cell = '', q = false;
    text = text.replace(/^﻿/, '');
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if (c === '"' && cell === '') q = true;
      else if (c === delim) { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }
  const csvCell = v => { v = v == null ? '' : String(v); if (/^[=+\-@]/.test(v)) v = "'" + v; return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const HEAD = ['ID', '업무명', '프로젝트', '담당자', '계획 시작', '마감', '회신 대기', '재확인', '완료일', '완료자', '상태'];
  function taskRows() {
    return board.tasks.filter(t => { const p = t.projectId && projectById(t.projectId); return !(p && p.deletedAt); })
      .sort((a, b) => (projectName(a.projectId) || '힣').localeCompare(projectName(b.projectId) || '힣', 'ko') || (a.due || '9').localeCompare(b.due || '9'))
      .map(t => [t.id, t.title, t.projectId ? (projectById(t.projectId) || {}).name || '' : '', (t.assignees || []).map(id => (memberById(id) || {}).name || '').filter(Boolean).join(', '),
        t.start, t.due, t.replyWaiting ? 'Y' : '', t.replyCheckOn, doneDate(t), t.doneBy, t.trashedAt ? '휴지통' : t.doneAt ? '완료' : '진행 중']);
  }
  function download(name, blob) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function exportCsv() {
    const lines = [HEAD].concat(taskRows()).map(r => r.map(csvCell).join(','));
    download('팀업무보드-' + today() + '.csv', new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }));
    notice('CSV 파일을 내려받았어요.');
  }
  function loadXlsxLib() {
    if (window.XLSX) return Promise.resolve(window.XLSX);
    return new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
      s.onload = () => ok(window.XLSX); s.onerror = () => fail(new Error('엑셀 도구를 불러오지 못했어요. 인터넷 연결을 확인하세요.'));
      document.head.appendChild(s);
    });
  }
  async function exportXlsx() {
    try {
      const X = await loadXlsxLib();
      const wb = X.utils.book_new();
      const ws = X.utils.aoa_to_sheet([HEAD].concat(taskRows()));
      ws['!cols'] = [{ wch: 10 }, { wch: 40 }, { wch: 28 }, { wch: 16 }, { wch: 11 }, { wch: 11 }, { wch: 8 }, { wch: 11 }, { wch: 11 }, { wch: 8 }, { wch: 8 }];
      X.utils.book_append_sheet(wb, ws, '현황판');
      const pr = liveProjects().map(p => [p.name, p.leadId ? memberName(p.leadId) : '', p.doneAt ? '완료' : '진행 중', doneDateP(p)]);
      X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([['프로젝트', '메인 담당자', '상태', '완료일']].concat(pr)), '프로젝트');
      X.writeFile(wb, '팀업무보드-' + today() + '.xlsx');
      notice('엑셀 파일을 내려받았어요.');
    } catch (e) { notice(e.message, true); }
  }
  let pendingImport = null;
  async function previewImport(file) {
    const box = $('#importPreview');
    pendingImport = null;
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { box.innerHTML = '<p class="err-text">파일 크기는 8MB까지 지원해요.</p>'; return; }
    box.innerHTML = '<p class="muted small">파일 검토 중…</p>';
    let rows;
    try {
      if (/\.xlsx?$/i.test(file.name)) {
        const X = await loadXlsxLib();
        const wb = X.read(await file.arrayBuffer(), { type: 'array' });
        const sh = wb.Sheets['현황판'] || wb.Sheets[wb.SheetNames[0]];
        rows = X.utils.sheet_to_json(sh, { header: 1, raw: false, defval: '' }).map(r => r.map(String));
      } else {
        const text = await file.text();
        rows = parseDelimited(text, text.split('\n')[0].includes('\t') ? '\t' : ',');
      }
    } catch (e) { box.innerHTML = '<p class="err-text">파일을 읽지 못했어요: ' + esc(e.message) + '</p>'; return; }
    const head = (rows.shift() || []).map(h => h.trim());
    const col = n => head.indexOf(n);
    if (col('업무명') < 0) { box.innerHTML = '<p class="err-text">첫 줄에 업무명 열이 필요해요. 엑셀 내보내기로 받은 파일 형식을 써 주세요.</p>'; return; }
    const mode = $('#importMode').value;
    const ops = [], newProjects = {}, warn = [], seen = new Set();
    let add = 0, change = 0;
    rows.forEach((r, i) => {
      const g = n => (col(n) >= 0 ? String(r[col(n)] || '').trim() : null);
      const title = g('업무명');
      if (!title) return;
      const id = g('ID') || '';
      const cur = id && board.tasks.find(t => t.id === id);
      const patch = { title };
      const pname = g('프로젝트');
      if (pname !== null) {
        if (!pname) patch.projectId = '';
        else { const p = board.projects.find(x => !x.deletedAt && x.name === pname); patch.projectId = p ? p.id : (newProjects[pname] || (newProjects[pname] = uid())); }
      }
      const owners = g('담당자');
      if (owners !== null) { const bad = []; patch.assignees = memberIdsFromText(owners, bad); if (bad.length) warn.push((i + 2) + '행 미등록 담당자: ' + bad.join(', ')); }
      for (const [n, k] of [['계획 시작', 'start'], ['마감', 'due'], ['재확인', 'replyCheckOn']]) {
        const v = g(n); if (v === null) continue;
        const d = parseDateInput(v);
        if (d === null) { warn.push((i + 2) + '행 ' + n + ' 날짜 형식: ' + v); continue; }
        patch[k] = d;
      }
      const rw = g('회신 대기'); if (rw !== null) patch.replyWaiting = /^(y|yes|o|true|1|대기)$/i.test(rw);
      const st = g('상태'); const dd = g('완료일');
      if (st !== null || dd !== null) {
        const isDone = (st && st.includes('완료')) || (!!dd && (!st || st.includes('완료')));
        const d = dd ? parseDateInput(dd) : '';
        if (isDone) { if (!cur || !cur.doneAt || (d && doneDate(cur) !== d)) { patch.doneAt = d || today(); patch.doneBy = g('완료자') || meName(); } }
        else if (cur && cur.doneAt) { patch.doneAt = ''; patch.doneBy = ''; }
        if (st && st.includes('휴지통')) { if (!cur || !cur.trashedAt) patch.trashedAt = nowIso(); } else if (cur && cur.trashedAt && st) patch.trashedAt = '';
      }
      if (cur) {
        const changed = Object.keys(patch).some(k => JSON.stringify(cur[k]) !== JSON.stringify(patch[k]));
        seen.add(cur.id);
        if (changed) { change++; ops.push(taskOp(cur.id, patch)); }
      } else { add++; ops.push(taskOp(id || uid(), patch)); }
    });
    let purge = [];
    if (mode === 'replace') purge = board.tasks.filter(t => !seen.has(t.id) && !ops.some(o => o.id === t.id));
    const pops = Object.keys(newProjects).map(n => ({ t: 'project', id: newProjects[n], patch: { name: n } }));
    pendingImport = { ops: pops.concat(ops, purge.map(t => ({ t: 'taskPurge', id: t.id }))), purge: purge.length };
    box.innerHTML = '<div class="preview"><b>추가 ' + add + '건 · 변경 ' + change + '건' + (mode === 'replace' ? ' · 영구 삭제 ' + purge.length + '건' : '') + (pops.length ? ' · 새 프로젝트 ' + pops.length + '개' : '') + '</b>' +
      (mode === 'replace' ? '<p class="muted small">파일에 없는 업무는 휴지통에 남지 않고 지워져요.</p>' + purge.slice(0, 30).map(t => '<div>삭제: ' + esc(t.title) + '</div>').join('') : '<p class="muted small">파일에 없는 기록은 그대로 유지됩니다.</p>') +
      (warn.length ? '<p class="err-text">' + warn.slice(0, 8).map(esc).join('<br>') + (warn.length > 8 ? '<br>외 ' + (warn.length - 8) + '건' : '') + '</p>' : '') +
      '<div class="row" style="margin-top:8px">' + (mode === 'replace' && purge.length ? '<label class="inline" style="color:inherit"><input type="checkbox" id="importAgree"> 삭제 목록을 확인했고 영구 삭제에 동의합니다</label>' : '') +
      '<button class="btn primary sm" data-act="applyImport"' + (!pendingImport.ops.length ? ' disabled' : '') + '>미리보기 내용 적용</button></div></div>';
  }
  function applyImport() {
    if (!pendingImport) return notice('적용 전에 파일을 다시 선택해 검토하세요.', true);
    if (pendingImport.purge && !($('#importAgree') || {}).checked) return notice('영구 삭제에 동의해야 적용할 수 있어요.', true);
    const ops = pendingImport.ops; pendingImport = null;
    commit(ops, '가져오기를 적용했어요.');
    const f = $('#importFile'); if (f) f.value = '';
  }

  // ----- 연결 설정 -----
  function openConnect(required) {
    if ($('#modalRoot').innerHTML) return;
    const m = modal('<h2>공동 저장소 연결</h2><p class="desc">구글 시트에 저장해서 팀원 누구나 PC·휴대폰에서 같은 내용을 보고 고칠 수 있어요. 팀 비밀번호는 이 기기에만 저장됩니다.</p>' +
      '<label class="field"><span>저장소 주소 (Apps Script 웹 앱 URL)</span><input id="cUrl" placeholder="https://script.google.com/macros/s/.../exec" value="' + esc(apiUrl()) + '"></label>' +
      '<label class="field"><span>팀 비밀번호</span><input id="cKey" type="password" autocomplete="current-password" value="' + esc(teamKey()) + '"></label>' +
      '<div class="err-text" id="cErr">' + esc(required && lastError ? lastError : '') + '</div>' +
      '<p class="muted small">주소를 비워 두면 이 기기에만 저장하는 연습 모드로 동작해요.</p>' +
      '<div class="modal-foot"><button class="btn" data-m="close">닫기</button><button class="btn primary" data-m="save">연결</button></div>');
    m.addEventListener('click', async e => {
      const a = e.target.dataset.m; if (!a) return;
      if (a === 'close') closeModal();
      if (a === 'save') {
        const url = $('#cUrl', m).value.trim(), key = $('#cKey', m).value;
        if (url && !/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) return ($('#cErr', m).textContent = 'Apps Script 웹 앱 주소(https://script.google.com/...)를 넣어 주세요.');
        if (url === (cfg.apiUrl || '').trim()) localStorage.removeItem(LS.api); else localStorage.setItem(LS.api, url);
        if (url && !cfg.apiUrl && !url) localStorage.removeItem(LS.api);
        localStorage.setItem(LS.key, key);
        if (!url) { localStorage.removeItem(LS.api); closeModal(); board = normalize(loadJSON(LS.local, null) || {}); setSync('local', '이 기기에만 저장'); render(); return; }
        $('#cErr', m).textContent = '연결 확인 중…';
        try {
          const data = await call({ action: 'board' });
          board = normalize(data.board); queue.forEach(op => applyOp(board, op)); saveJSON(LS.cache, board);
          closeModal(); setSync('ok', '공동 저장소 연결됨'); notice('공동 저장소에 연결했어요.'); render(); flush();
        } catch (err) { $('#cErr', m).textContent = errText(err); }
      }
    });
  }

  // ---------------- 이벤트 ----------------
  document.addEventListener('click', e => {
    const tabBtn = e.target.closest('#tabs button');
    if (tabBtn) { ui.tab = tabBtn.dataset.tab; localStorage.setItem(LS.tab, ui.tab); render(); window.scrollTo(0, 0); return; }
    const el = e.target.closest('[data-act]');
    if (!el || el.closest('.modal')) return;
    const act = el.dataset.act, id = el.dataset.id;
    const t = id && board.tasks.find(x => x.id === id);
    switch (act) {
      case 'refresh': pull(true); break;
      case 'openConnect': openConnect(false); break;
      case 'edit': openEdit(id); break;
      case 'done': completeTask(id); break;
      case 'undone': uncompleteTask(id); break;
      case 'reply': openReply(id); break;
      case 'owners': openOwners(id); break;
      case 'trash': trashTask(id); break;
      case 'restore': commit(taskOp(id, { trashedAt: '' }), '업무를 복원했어요.'); break;
      case 'purgeTask': if (t) confirmBox('완전 삭제', '"' + esc(t.title) + '"을(를) 영구적으로 삭제합니다. 복원할 수 없어요.', '완전 삭제', () => commit({ t: 'taskPurge', id }, '영구 삭제했어요.'), '복원할 수 없음을 확인했어요.'); break;
      case 'editDone': if (t) openDateDialog('완료일 수정', '완료일을 바꾸면 날짜만 저장돼요.', '실제 완료일', doneDate(t), d => commit(taskOp(id, { doneAt: d }), '완료일을 저장했어요.')); break;
      case 'myWeek': { const d = Number(el.dataset.d); ui.myWeek = d === 0 ? weekStart(today()) : addDays(ui.myWeek, d); render(); break; }
      case 'goCheckNodue': ui.tab = 'check'; ui.checkScope = 'me'; ui.checkBucket = 'nodue'; render(); break;
      case 'openProject': ui.tab = 'team'; ui.teamMode = 'project'; ui.fProject = id; ui.fAssignee = ''; ui.showTrash = false; render(); window.scrollTo(0, 0); break;
      case 'bulkAdd': openBulk(ui.fProject && ui.fProject !== '__none' ? ui.fProject : ''); break;
      case 'toggleTrash': ui.showTrash = !ui.showTrash; render(); break;
      case 'quickAdd': quickAddSubmit(el.closest('[data-quick]')); break;
      case 'checkScope': ui.checkScope = el.dataset.v; render(); break;
      case 'checkBucket': ui.checkBucket = el.dataset.v; render(); break;
      case 'calMove': { const d = Number(el.dataset.d); if (d === 0) { ui.calMonth = today().slice(0, 7); ui.calDay = today(); } else { let [y, m] = ui.calMonth.split('-').map(Number); m += d; if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; } ui.calMonth = y + '-' + String(m).padStart(2, '0'); } render(); break; }
      case 'calDay': ui.calDay = el.dataset.v; render(); break;
      case 'histWeek': ui.histWeek = addDays(ui.histWeek, Number(el.dataset.d)); render(); break;
      case 'weeklyMove': { const d = Number(el.dataset.d); ui.weeklyStart = d === 0 ? weekStart(today()) : addDays(ui.weeklyStart, d); render(); break; }
      case 'exportXlsx': exportXlsx(); break;
      case 'exportCsv': exportCsv(); break;
      case 'applyImport': applyImport(); break;
      case 'addProject': openText('프로젝트 추가', '', '프로젝트 이름', '', (name, andTask) => {
        if (board.projects.some(p => !p.deletedAt && p.name === name)) return '같은 이름의 프로젝트가 있어요.';
        const pid = uid(); commit({ t: 'project', id: pid, patch: { name } }, '프로젝트를 등록했어요.');
        if (andTask) setTimeout(() => openBulk(pid), 50);
      }, '저장하고 업무 추가'); break;
      case 'renameProject': { const p = projectById(id); if (p) openText('프로젝트 이름 수정', '', '프로젝트 이름', p.name, name => { if (board.projects.some(x => x.id !== id && !x.deletedAt && x.name === name)) return '같은 이름의 프로젝트가 있어요.'; commit({ t: 'project', id, patch: { name } }, '프로젝트 이름을 바꿨어요.'); }); break; }
      case 'closeProject': {
        const p = projectById(id); if (!p) break;
        const rest = openTasks().filter(x => x.projectId === id);
        confirmBox('프로젝트 완료', rest.length ? '"' + esc(p.name) + '"의 미완료 업무 ' + rest.length + '건도 함께 완료할까요?<br>' + rest.slice(0, 10).map(x => '· ' + esc(x.title)).join('<br>') + '<br><br>기존 완료일과 휴지통의 업무는 그대로 유지됩니다.' : '미완료 업무가 없어요. 프로젝트를 완료할까요?',
          '프로젝트 및 업무 완료', () => commit([{ t: 'project', id, patch: { doneAt: nowIso() } }].concat(rest.map(x => taskOp(x.id, { doneAt: nowIso(), doneBy: meName(), replyWaiting: false }))), '프로젝트와 남은 업무를 완료했어요.'));
        break;
      }
      case 'reopenProject': confirmBox('프로젝트 다시 열기', '프로젝트를 다시 열까요? 개별 업무의 완료 상태는 유지됩니다.', '다시 열기', () => commit({ t: 'project', id, patch: { doneAt: '' } }, '프로젝트를 다시 열었어요.')); break;
      case 'projectDoneDate': { const p = projectById(id); if (p) openDateDialog('프로젝트 완료일 수정', '프로젝트의 완료일만 바뀌며, 개별 업무의 완료일은 그대로 유지돼요.', '프로젝트 완료일', doneDateP(p), d => commit({ t: 'project', id, patch: { doneAt: d } }, '프로젝트 완료일을 수정했어요.')); break; }
      case 'deleteProject': { const p = projectById(id); if (p) confirmBox('프로젝트 삭제', '"' + esc(p.name) + '"을(를) 삭제할까요? 연결된 업무는 목록에서 숨겨지고, 삭제된 항목에서 복원할 수 있어요.', '삭제', () => commit({ t: 'project', id, patch: { deletedAt: nowIso() } }, '프로젝트를 삭제했어요. 삭제된 항목에서 복원할 수 있어요.')); break; }
      case 'restoreProject': commit({ t: 'project', id, patch: { deletedAt: '' } }, '프로젝트를 복원했어요.'); break;
      case 'purgeProject': { const p = projectById(id); if (!p) break; const linked = board.tasks.filter(x => x.projectId === id); confirmBox('완전 삭제', '"' + esc(p.name) + '"' + (linked.length ? '과(와) 아래 연결 업무 ' + linked.length + '건이 함께 삭제됩니다.<br>' + linked.slice(0, 10).map(x => '· ' + esc(x.title)).join('<br>') : '을(를) 영구적으로 삭제합니다. 연결된 업무는 없어요.'), '완전 삭제', () => commit({ t: 'projectPurge', id }, '완전히 삭제했어요.'), '연결된 업무까지 모두 삭제되며 복원할 수 없음을 확인했어요.'); break; }
      case 'addMember': { const inp = $('#newMember'); const name = (inp.value || '').trim(); if (!name) return notice('담당자 이름을 입력하세요.', true); if (board.members.some(m => !m.deletedAt && m.name === name)) return notice('같은 이름의 담당자가 있어요.', true); inp.value = ''; commit({ t: 'member', id: uid(), patch: { name, order: activeMembers().length } }, '담당자를 추가했어요.'); break; }
      case 'saveMember': { const inp = $$('[data-member-name]').find(i => i.dataset.memberName === id); const name = (inp && inp.value || '').trim(); if (!name) return notice('담당자 이름을 입력하세요.', true); commit({ t: 'member', id, patch: { name } }, '담당자 이름을 저장했어요.'); break; }
      case 'memberUp': case 'memberDown': {
        const arr = activeMembers(); const i = arr.findIndex(m => m.id === id); const j = act === 'memberUp' ? i - 1 : i + 1;
        if (i < 0 || j < 0 || j >= arr.length) break;
        [arr[i], arr[j]] = [arr[j], arr[i]];
        commit(arr.map((m, k) => ({ t: 'member', id: m.id, patch: { order: k } })).filter((op, k) => (memberById(op.id).order || 0) !== k));
        break;
      }
      case 'deleteMember': { const mm = memberById(id); if (mm) confirmBox('담당자 삭제', '"' + esc(mm.name) + '"을(를) 담당자 목록에서 뺄까요? 이미 배정된 업무에는 이름이 (삭제됨)으로 남고, 삭제된 항목에서 복원할 수 있어요.', '삭제', () => { commit({ t: 'member', id, patch: { deletedAt: nowIso() } }, '담당자를 삭제했어요.'); if (ui.me === id) setMe(''); }); break; }
      case 'restoreMember': commit({ t: 'member', id, patch: { deletedAt: '' } }, '담당자를 복원했어요.'); break;
      case 'purgeMember': { const mm = memberById(id); if (mm) confirmBox('완전 삭제', '"' + esc(mm.name) + '"을(를) 영구 삭제하고 모든 업무의 담당자에서도 뺍니다.', '완전 삭제', () => commit({ t: 'memberPurge', id }, '완전히 삭제했어요.'), '복원할 수 없음을 확인했어요.'); break; }
    }
  });
  document.addEventListener('toggle', e => {
    const d = e.target; if (!(d instanceof HTMLDetailsElement) || !d.dataset.keepopen) return;
    if (d.open) openBoxes.add(d.dataset.keepopen); else openBoxes.delete(d.dataset.keepopen);
  }, true);
  document.addEventListener('change', e => {
    const el = e.target;
    if (el.id === 'meSelect') { setMe(el.value); return; }
    if (el.id === 'importFile') { previewImport(el.files[0]); return; }
    if (el.id === 'importMode') { const f = $('#importFile'); if (f && f.files[0]) previewImport(f.files[0]); return; }
    if (el.dataset.actChange === 'projectLead') { commit({ t: 'project', id: el.dataset.id, patch: { leadId: el.value } }, '메인 담당자를 저장했어요.'); return; }
    const k = el.dataset.ui; if (!k || el.closest('.modal')) return;
    if (el.type === 'checkbox') ui[k] = el.checked;
    else if (k === 'weeklyDate') { if (isDate(el.value)) ui.weeklyStart = weekStart(el.value); }
    else if (k === 'calMonth' || k === 'histMonth') { if (/^\d{4}-\d{2}$/.test(el.value)) ui[k] = el.value; }
    else if (k !== 'search' && k !== 'histSearch' && k !== 'doneProjSearch') ui[k] = el.value;
    render();
  });
  document.addEventListener('input', e => {
    const k = e.target.dataset.ui;
    if (k === 'search' || k === 'histSearch' || k === 'doneProjSearch') { ui[k] = e.target.value; render(); }
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing && e.target.closest && e.target.closest('[data-quick]') && e.target.tagName === 'INPUT') {
      e.preventDefault(); quickAddSubmit(e.target.closest('[data-quick]'));
    }
    if (e.key === 'Enter' && !e.isComposing && e.target.id === 'newMember') { e.preventDefault(); document.querySelector('[data-act=addMember]').click(); }
  });
  function quickAddSubmit(box) {
    const title = $('[data-quick-title]', box).value.trim();
    if (!title) return notice('업무 이름을 입력하세요.', true);
    const due = parseDateInput($('[data-quick-due]', box).value);
    if (due === null) return notice('날짜를 확인하세요. 예: 20261201 또는 2026-12-01', true);
    const lane = box.dataset.quick;
    const assignees = memberById(lane) ? [lane] : [];
    const projectId = $('[data-quick-project]', box).value;
    $('[data-quick-title]', box).value = ''; $('[data-quick-due]', box).value = '';
    commit(taskOp(uid(), { title, projectId, assignees, due }), '업무를 등록했어요.');
  }
  function setMe(id) { ui.me = id; if (id) localStorage.setItem(LS.me, id); else localStorage.removeItem(LS.me); render(); }

  // 카드 끌어서 담당자 바꾸기
  let dragInfo = null;
  document.addEventListener('dragstart', e => {
    const c = e.target.closest && e.target.closest('[data-drag]'); if (!c) return;
    dragInfo = { id: c.dataset.drag, from: c.dataset.from };
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData('text/plain', c.dataset.drag); } catch (err) { /* */ }
  });
  document.addEventListener('dragover', e => {
    if (!dragInfo) return; const lane = e.target.closest('[data-drop]'); if (!lane) return;
    e.preventDefault(); $$('[data-drop].drop').forEach(x => x !== lane && x.classList.remove('drop')); lane.classList.add('drop');
  });
  document.addEventListener('dragend', () => { dragInfo = null; $$('[data-drop].drop').forEach(x => x.classList.remove('drop')); });
  document.addEventListener('drop', e => {
    if (!dragInfo) return; const lane = e.target.closest('[data-drop]'); if (!lane) return;
    e.preventDefault();
    const to = lane.dataset.lane, { id, from } = dragInfo; dragInfo = null;
    $$('[data-drop].drop').forEach(x => x.classList.remove('drop'));
    if (to === from) return;
    const t = board.tasks.find(x => x.id === id); if (!t) return;
    let a = (t.assignees || []).filter(x => x !== from);
    if (to && !a.includes(to)) a.push(to);
    if (!to) a = (t.assignees || []).filter(x => x !== from);
    commit(taskOp(id, { assignees: a }), to ? memberName(to) + '에게 옮겼어요.' : '담당자에서 뺐어요.');
  });

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { if (queue.length) flush(); else pull(false); } });
  window.addEventListener('online', () => flush());
  setInterval(() => { // 자정이 지나면 날짜 기준 다시 계산
    const td = today(); if (td !== render.lastDay) { render.lastDay = td; render(); }
  }, 60000);

  // ---------------- 시작 ----------------
  render.lastDay = today();
  if (isLocal()) {
    board = normalize(loadJSON(LS.local, null) || {});
    render();
    setSync('local', '이 기기에만 저장');
    notice('공동 저장소가 아직 연결되지 않아 이 기기에만 저장돼요. ⚙ 버튼에서 연결할 수 있어요.', true);
  } else {
    board = normalize(loadJSON(LS.cache, null) || {});
    queue.forEach(op => applyOp(board, op));
    render();
    pull(true).then(() => { if (!lastError) notice('공동 저장소에 연결했어요.'); });
    startPolling();
  }
})();
