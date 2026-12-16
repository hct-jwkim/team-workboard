/**
 * HCT 팀 업무보드 - 구글 시트 저장소 (Apps Script 웹 앱)
 *
 * 이 스크립트는 업무보드 데이터를 이 스프레드시트에 저장합니다.
 * - tasks / projects / members 탭: 데이터
 * - log 탭: 누가 언제 무엇을 바꿨는지 기록
 * 팀 비밀번호(TEAM_KEY)를 아는 사람만 읽고 고칠 수 있습니다.
 *
 * 설치: 스프레드시트 > 확장 프로그램 > Apps Script 에 이 파일 내용을 붙여넣고 저장한 뒤,
 * 시트 메뉴 '업무보드 > 팀 비밀번호 설정' 으로 비밀번호를 정하고 웹 앱으로 배포하세요.
 */

const SCHEMA = {
  tasks: ['id', 'title', 'projectId', 'assignees', 'start', 'due', 'replyWaiting', 'replyCheckOn',
    'startedAt', 'doneAt', 'doneBy', 'trashedAt', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy'],
  projects: ['id', 'name', 'leadId', 'order', 'doneAt', 'deletedAt', 'createdAt', 'updatedAt'],
  members: ['id', 'name', 'order', 'deletedAt', 'createdAt', 'updatedAt'],
};
const BOOL_FIELDS = { replyWaiting: true };
const LIST_FIELDS = { assignees: true };
const NUM_FIELDS = { order: true };
const LOG_SHEET = 'log';
const MAX_LOG_ROWS = 5000;

// ---------- 시트 메뉴 ----------
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('업무보드')
    .addItem('팀 비밀번호 설정', 'setTeamKey')
    .addItem('시트 준비(탭·머리글 만들기)', 'setupSheets')
    .addSeparator()
    .addItem('노션 토큰 설정', 'nsSetToken')
    .addItem('노션 동기화 미리보기', 'nsPreview')
    .addItem('노션 동기화 켜기 (업무일 오전 8시)', 'nsEnable')
    .addItem('노션 지금 동기화', 'nsSyncNow')
    .addItem('노션 동기화 끄기', 'nsDisable')
    .addToUi();
}

function setTeamKey() {
  const ui = SpreadsheetApp.getUi();
  const res = ui.prompt('팀 비밀번호',
    '업무보드에 처음 들어갈 때 입력할 비밀번호를 정해 주세요. (8자 이상 권장)',
    ui.ButtonSet.OK_CANCEL);
  if (res.getSelectedButton() !== ui.Button.OK) return;
  const v = res.getResponseText().trim();
  if (v.length < 6) { ui.alert('6자 이상으로 정해 주세요.'); return; }
  PropertiesService.getScriptProperties().setProperty('TEAM_KEY', v);
  setupSheets();
  ui.alert('비밀번호를 저장했어요. 팀원에게는 메신저 등으로 따로 알려 주세요.');
}

function setupSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SCHEMA).forEach(function (name) {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    sh.getRange(1, 1, sh.getMaxRows(), SCHEMA[name].length).setNumberFormat('@');
    sh.getRange(1, 1, 1, SCHEMA[name].length).setValues([SCHEMA[name]]).setFontWeight('bold');
    sh.setFrozenRows(1);
  });
  let log = ss.getSheetByName(LOG_SHEET);
  if (!log) log = ss.insertSheet(LOG_SHEET);
  if (log.getLastRow() === 0) {
    log.getRange(1, 1, 1, 4).setValues([['time', 'who', 'type', 'detail']]).setFontWeight('bold');
    log.setFrozenRows(1);
  }
}

// ---------- 웹 앱 ----------
function doGet() {
  // 상태 확인용. 데이터는 돌려주지 않습니다.
  return json({ ok: true, service: 'hct-workboard' });
}

function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return json({ ok: false, error: 'bad_request' }); }
  const props = PropertiesService.getScriptProperties();
  const teamKey = props.getProperty('TEAM_KEY');
  if (!teamKey) return json({ ok: false, error: 'no_key' });
  if (String(req.key || '') !== teamKey) {
    Utilities.sleep(800); // 비밀번호 대입을 느리게
    return json({ ok: false, error: 'unauthorized' });
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(25000);
  } catch (err) {
    return json({ ok: false, error: 'busy' });
  }
  try {
    const rev = Number(props.getProperty('REVISION') || '0');
    if (req.action === 'board') {
      if (req.since != null && Number(req.since) === rev) return json({ ok: true, unchanged: true, revision: rev });
      return json({ ok: true, board: readBoard(rev) });
    }
    if (req.action === 'apply') {
      const ops = Array.isArray(req.ops) ? req.ops : [];
      if (ops.length > 2000) return json({ ok: false, error: 'too_many_ops' });
      const board = readBoard(rev);
      const who = String(req.who || '').slice(0, 40);
      const now = new Date().toISOString();
      const logs = [];
      ops.forEach(function (op) {
        const msg = applyOp(board, op, who, now);
        if (msg) logs.push([now, who, String(op.t || ''), msg]);
      });
      if (ops.length) {
        writeBoard(board);
        board.revision = rev + 1;
        props.setProperty('REVISION', String(board.revision));
        writeLog(logs);
      }
      return json({ ok: true, board: board });
    }
    return json({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return json({ ok: false, error: 'server_error', detail: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- 읽기 / 쓰기 ----------
function readBoard(rev) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const out = { revision: rev };
  Object.keys(SCHEMA).forEach(function (name) {
    const sh = ss.getSheetByName(name);
    out[name] = [];
    if (!sh || sh.getLastRow() < 2) return;
    const values = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
    const head = values[0].map(String);
    for (let r = 1; r < values.length; r++) {
      const row = values[r];
      const obj = {};
      let empty = true;
      head.forEach(function (h, i) {
        if (!h) return;
        let v = row[i];
        if (v instanceof Date) v = Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd');
        v = v == null ? '' : String(v);
        if (v !== '') empty = false;
        obj[h] = v;
      });
      if (empty || !obj.id) continue;
      out[name].push(fromRow(obj));
    }
  });
  return out;
}

function fromRow(obj) {
  const o = {};
  Object.keys(obj).forEach(function (k) {
    const v = obj[k];
    if (BOOL_FIELDS[k]) o[k] = v === 'TRUE' || v === 'true' || v === '1';
    else if (LIST_FIELDS[k]) o[k] = v ? v.split(',').map(function (s) { return s.trim(); }).filter(String) : [];
    else if (NUM_FIELDS[k]) o[k] = v === '' ? 0 : Number(v);
    else o[k] = v.charAt(0) === "'" && v.charAt(1) === '=' ? v.slice(1) : v;
  });
  return o;
}

function toCell(k, v) {
  if (BOOL_FIELDS[k]) return v ? 'TRUE' : '';
  if (LIST_FIELDS[k]) return (Array.isArray(v) ? v : []).join(',');
  if (v == null) return '';
  v = String(v);
  // '=' 로 시작하는 글이 수식으로 바뀌지 않도록 글자로 저장
  return v.charAt(0) === '=' ? "'" + v : v;
}

function writeBoard(board) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SCHEMA).forEach(function (name) {
    const cols = SCHEMA[name];
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    const rows = [cols].concat((board[name] || []).map(function (item) {
      return cols.map(function (c) { return toCell(c, item[c]); });
    }));
    const needRows = Math.max(rows.length, 2);
    if (sh.getMaxRows() < needRows) sh.insertRowsAfter(sh.getMaxRows(), needRows - sh.getMaxRows());
    if (sh.getMaxColumns() < cols.length) sh.insertColumnsAfter(sh.getMaxColumns(), cols.length - sh.getMaxColumns());
    sh.getRange(1, 1, sh.getMaxRows(), cols.length).setNumberFormat('@');
    sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).clearContent();
    sh.getRange(1, 1, rows.length, cols.length).setValues(rows);
  });
}

function writeLog(logs) {
  if (!logs.length) return;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(LOG_SHEET);
  if (!sh) { sh = ss.insertSheet(LOG_SHEET); sh.appendRow(['time', 'who', 'type', 'detail']); }
  sh.getRange(sh.getLastRow() + 1, 1, logs.length, 4).setValues(logs);
  const extra = sh.getLastRow() - 1 - MAX_LOG_ROWS;
  if (extra > 0) sh.deleteRows(2, extra);
}

// ---------- 변경 적용 (app.js 의 applyOp 와 같은 규칙) ----------
function clean(patch, cols) {
  const out = {};
  Object.keys(patch || {}).forEach(function (k) {
    if (cols.indexOf(k) < 0 || k === 'id') return;
    let v = patch[k];
    if (BOOL_FIELDS[k]) v = !!v;
    else if (LIST_FIELDS[k]) v = (Array.isArray(v) ? v : []).map(String).slice(0, 30);
    else if (NUM_FIELDS[k]) v = Number(v) || 0;
    else v = v == null ? '' : String(v).slice(0, 500);
    out[k] = v;
  });
  return out;
}

function upsert(list, id, patch, cols, who, now, withCreator) {
  let item = null;
  for (let i = 0; i < list.length; i++) if (list[i].id === id) { item = list[i]; break; }
  const isNew = !item;
  if (isNew) {
    item = { id: id };
    cols.forEach(function (c) { if (c !== 'id') item[c] = BOOL_FIELDS[c] ? false : LIST_FIELDS[c] ? [] : NUM_FIELDS[c] ? 0 : ''; });
    item.createdAt = now;
    if (withCreator) item.createdBy = who;
    list.push(item);
  }
  Object.assign(item, clean(patch, cols));
  item.updatedAt = now;
  if (withCreator) item.updatedBy = who;
  return { item: item, isNew: isNew };
}

function applyOp(board, op, who, now) {
  if (!op || typeof op !== 'object') return '';
  const id = String(op.id || '').slice(0, 80);
  if (!id) return '';
  if (op.t === 'task') {
    const r = upsert(board.tasks, id, op.patch, SCHEMA.tasks, who, now, true);
    return (r.isNew ? '추가: ' : '변경: ') + r.item.title + ' ' + JSON.stringify(op.patch).slice(0, 200);
  }
  if (op.t === 'taskPurge') {
    const before = board.tasks.length;
    board.tasks = board.tasks.filter(function (t) { return t.id !== id; });
    return before !== board.tasks.length ? '영구 삭제: ' + id : '';
  }
  if (op.t === 'project') {
    const r = upsert(board.projects, id, op.patch, SCHEMA.projects, who, now, false);
    return (r.isNew ? '프로젝트 추가: ' : '프로젝트 변경: ') + r.item.name;
  }
  if (op.t === 'projectPurge') {
    const p = board.projects.filter(function (x) { return x.id === id; })[0];
    board.projects = board.projects.filter(function (x) { return x.id !== id; });
    const before = board.tasks.length;
    board.tasks = board.tasks.filter(function (t) { return t.projectId !== id; });
    return p ? '프로젝트 영구 삭제: ' + p.name + ' (업무 ' + (before - board.tasks.length) + '건)' : '';
  }
  if (op.t === 'member') {
    const r = upsert(board.members, id, op.patch, SCHEMA.members, who, now, false);
    return (r.isNew ? '담당자 추가: ' : '담당자 변경: ') + r.item.name;
  }
  if (op.t === 'memberPurge') {
    board.members = board.members.filter(function (x) { return x.id !== id; });
    board.tasks.forEach(function (t) { t.assignees = (t.assignees || []).filter(function (a) { return a !== id; }); });
    return '담당자 영구 삭제: ' + id;
  }
  return '';
}
