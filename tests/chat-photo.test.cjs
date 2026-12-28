const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const root = path.join(__dirname, '../gas');
const requestId = 'SR-20261228-00000001';
const sa = { ok: true, role: 'sa', branch: 'A', userId: 'sa@example.test' };
const owner = { ok: true, role: 'sales', branch: 'A', userId: 'owner@example.test' };
const colleague = { ...owner, userId: 'colleague@example.test' };
const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
function fixture() {
  let seq = 0, flushes = 0;
  const tables = {}, files = new Map(), state = { failWrite: '', failFlushAfterWrite: false, creates: 0, race: null };
  const c = vm.createContext({
    Utilities: {
      getUuid: () => (++seq).toString(16).padStart(8, '0') + '-0000-0000-0000-000000000000',
      formatDate: (_, tz, fmt) => fmt === 'yyyyMMdd' ? '20261228' : fmt === 'yyyy-MM-dd' ? '2026-12-28' : '2026-12-28T09:00:00+09:00',
      base64Decode: s => Array.from(Buffer.from(s, 'base64')), base64Encode: b => Buffer.from(b).toString('base64'),
      computeDigest: (_, s) => Array.from(crypto.createHash('sha256').update(s).digest()),
      DigestAlgorithm: { SHA_256: '' }, Charset: { UTF_8: '' }, sleep() {}
    },
    LockService: { getScriptLock: () => ({ tryLock: () => { if (state.race) { const fn = state.race; state.race = null; fn(); } return true; }, releaseLock() {} }) },
    SpreadsheetApp: { flush() { flushes++; if (state.failFlushAfterWrite && tables.sa_messages.length > 1) throw Error('flush'); } }
  });
  for (const file of ['00_config.js', '01_schema.js', '03_import.js', '10_auth.js', '11_validate.js', '12_requests.js', '13_activity.js', '14_messages.js', '16_attachments.js', '17_complete.js', '20_api.js'])
    vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), c, { filename: file });
  for (const name of Object.keys(c.SA_SCHEMA_)) tables[name] = [Array.from(c.saHeader_(name))];
  function sheet(name) {
    const rows = tables[name];
    return {
      getLastRow: () => rows.length,
      deleteRow: r => rows.splice(r - 1, 1),
      getRange(r, col, nr = 1, nc = 1) {
        return {
          getValues: () => Array.from({ length: nr }, (_, i) => Array.from({ length: nc }, (_, j) => rows[r - 1 + i]?.[col - 1 + j] ?? '')),
          setValues(values) {
            if (state.failWrite === name) throw Error('write');
            values.forEach((row, i) => row.forEach((v, j) => { rows[r - 1 + i] ||= []; rows[r - 1 + i][col - 1 + j] = v; }));
          },
          setValue(v) { this.setValues([[v]]); }
        };
      }
    };
  }
  Object.assign(c, {
    getTable_: sheet,
    readUserMasterRows_: () => [sa, owner, colleague].map(u => ({ userKey: u.userId, name: u.userId })),
    resolveRequestFolder_: (branch, req) => { assert.equal(branch, 'A'); assert.equal(req, requestId); return 'request-folder'; },
    driveCreateFile_: (folder, name, mime, bytes) => { assert.equal(folder, 'request-folder'); const id = 'file-' + ++state.creates; files.set(id, bytes); return { id, size: bytes.length }; },
    drivePermissionTypes_: () => ['user'], driveReadBytes_: id => { assert.ok(files.has(id)); return files.get(id); }, driveDelete_: id => files.delete(id),
    findNotification_: () => null, enqueueCompletionNotification_: () => null,
    toListItem_: obj => ({ requestId: obj.request_id, status: obj.status, rowVersion: obj.row_version }),
    readCursorsFor_: () => ({}), readLastReadMapFor_: () => ({}), allowedStatusTargets_: () => []
  });
  const req = Object.fromEntries(Array.from(c.saHeader_('sa_requests'), k => [k, '']));
  Object.assign(req, { request_id: requestId, branch_id: 'A', sales_user_id: owner.userId, assigned_sa_user_id: sa.userId, status: 'in_progress', row_version: 1 });
  tables.sa_requests.push(Array.from(c.rowFromObject_('sa_requests', req)));
  const payload = (extra = {}) => ({ requestId, clientOperationId: 'operation_123', attachmentKind: 'chat_photo', fileName: 'photo.jpg', mimeType: 'image/jpeg', contentBase64: jpeg.toString('base64'), ...extra });
  const upload = (extra, ctx = sa) => c.handleRegisterAttachment_(ctx, payload(extra));
  const detail = ctx => c.handleGetRequestDetail_(ctx, { requestId });
  const access = (ctx, attachmentId) => c.handleGetAttachmentAccess_(ctx, { requestId, attachmentId });
  return { c, tables, files, state, upload, detail, access, payload, flushes: () => flushes };
}
function code(expected) { return e => e.saCode === expected; }

test('SA写真は保存直後に営業本人へ見え、成果物・完了返却の対象に入らない', () => {
  const f = fixture(), a = f.upload().attachment;
  const d = f.detail(owner);
  assert.equal(d.messages[0].messageType, 'chat_photo');
  assert.equal(d.messages[0].attachmentId, a.attachmentId);
  assert.equal(d.messages[0].unread, true);
  assert.equal(d.attachments.length, 0);
  assert.equal(f.detail(sa).attachments.length, 0);
  assert.equal(f.access(owner, a.attachmentId).contentBase64, jpeg.toString('base64'));
  assert.equal(a.isReturnedToSales, false);
  assert.equal(f.c.findRequestById_(requestId).obj.status, 'in_progress');
  assert.equal(f.c.findRequestById_(requestId).obj.row_version, 1);
  assert.throws(() => f.c.handleCompleteRequest_(sa, { requestId, completionComment: '完了', expectedRowVersion: 1, returnAttachmentIds: [a.attachmentId], clientOperationId: 'complete_123' }), code('VALIDATION_ERROR'));
});

test('同じ拠点の別営業へ写真の名前・ID・中身・未読を漏らさず、他拠点も拒否する', () => {
  const f = fixture(), a = f.upload().attachment, d = f.detail(colleague);
  assert.equal(d.messages.length, 0); assert.equal(d.attachments.length, 0);
  assert.equal(f.c.buildThreadIndex_('sales', colleague.userId)[requestId], undefined);
  assert.throws(() => f.access(colleague, a.attachmentId), code('NOT_FOUND'));
  assert.throws(() => f.detail({ ...sa, branch: 'B' }), code('NOT_FOUND'));
  assert.throws(() => f.upload({}, { ...sa, branch: 'B' }), code('NOT_FOUND'));
  assert.throws(() => f.upload({}, colleague), code('FORBIDDEN'));
  assert.throws(() => f.upload({}, { ok: false }), code('AUTH_REQUIRED'));
});

test('既存SA成果物の画像は返却まで非公開、通常の完了返却は写真と別に動く', () => {
  const f = fixture();
  const photo = f.upload().attachment;
  const deliverable = f.upload({ attachmentKind: undefined, clientOperationId: 'deliverable_123' }).attachment;
  assert.equal(f.detail(sa).attachments.length, 1);
  assert.equal(f.detail(owner).messages.length, 1); assert.equal(f.detail(owner).attachments.length, 0);
  assert.throws(() => f.access(owner, deliverable.attachmentId), code('NOT_FOUND'));
  const result = f.c.handleCompleteRequest_(sa, { requestId, completionComment: '完了', expectedRowVersion: 1, returnAttachmentIds: [deliverable.attachmentId], clientOperationId: 'complete_123' });
  assert.equal(result.returnedCount, 1); assert.equal(result.request.status, 'completed');
  assert.equal(f.detail(owner).attachments[0].attachmentId, deliverable.attachmentId);
  assert.equal(f.access(owner, photo.attachmentId).contentBase64, jpeg.toString('base64'));
  assert.equal(f.c.findAttachmentById_(photo.attachmentId).obj.is_returned_to_sales, false);
  assert.equal(f.access(owner, deliverable.attachmentId).contentBase64, jpeg.toString('base64'));
});

test('既存の営業写真も本人の会話で見え、成果物に混ざらない', () => {
  const f = fixture(), a = f.upload({ attachmentKind: undefined }, owner).attachment;
  assert.equal(f.detail(owner).messages[0].senderRole, 'sales');
  assert.equal(f.detail(sa).attachments.length, 0);
  assert.equal(f.access(owner, a.attachmentId).attachmentId, a.attachmentId);
});

test('同じ操作の再送はファイル・投稿・添付を増やさない', () => {
  const f = fixture(), first = f.upload(), second = f.upload();
  assert.equal(second.duplicate, true); assert.equal(first.attachment.attachmentId, second.attachment.attachmentId);
  assert.equal(f.files.size, 1); assert.equal(f.state.creates, 1);
  assert.equal(f.tables.sa_messages.length, 2); assert.equal(f.tables.sa_attachments.length, 2);
  assert.throws(() => f.upload({ attachmentKind: 'deliverable' }), code('CONFLICT'));
});

test('保存競合で先行送信が確定していても、後発のDriveファイルを残さない', () => {
  const f = fixture();
  f.state.race = () => f.upload();
  const r = f.upload();
  assert.equal(r.duplicate, true); assert.equal(f.state.creates, 2); assert.equal(f.files.size, 1);
  assert.equal(f.tables.sa_messages.length, 2); assert.equal(f.tables.sa_attachments.length, 2);
});

test('不正な種類・形式・サイズはファイル保存前に拒否する', () => {
  const f = fixture();
  for (const extra of [{ attachmentKind: 'unknown' }, { mimeType: 'application/pdf' }, { contentBase64: Buffer.from('not jpeg').toString('base64') }, { contentBase64: '!!!!' }, { contentBase64: '' }, { contentBase64: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64') }])
    assert.throws(() => f.upload(extra), code('VALIDATION_ERROR'));
  assert.equal(f.state.creates, 0);
  assert.throws(() => f.c.parseInput_('postMessage', { requestId, messageType: 'chat_photo', body: '偽装', clientOperationId: 'fake_photo_123' }), code('VALIDATION_ERROR'));
});

test('PNG写真も保存できる', () => {
  const f = fixture();
  assert.equal(f.upload({ mimeType: 'image/png', contentBase64: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64') }).duplicate, false);
});

for (const table of ['sa_attachments', 'sa_messages', 'sa_activity_log']) test(table + 'の保存失敗は、ファイルと途中の添付・投稿を残さない', () => {
  const f = fixture(); f.state.failWrite = table;
  assert.throws(() => f.upload());
  assert.equal(f.files.size, 0); assert.equal(f.tables.sa_attachments.length, 1); assert.equal(f.tables.sa_messages.length, 1);
});

test('確定応答だけ失敗しても保存済みの写真を消さず、再送で回収できる', () => {
  const f = fixture(); f.state.failFlushAfterWrite = true;
  assert.throws(() => f.upload(), code('STORAGE_ERROR'));
  assert.equal(f.files.size, 1);
  f.state.failFlushAfterWrite = false;
  assert.equal(f.upload().duplicate, true); assert.equal(f.state.creates, 1);
});

// HTMLの実際の入力処理を、Googleへの接続なしで実行する最小DOM。
function uiFixture(file = 'sa.html') {
  const nodes = new Map();
  class Element {
    constructor(tag) { this.tagName = tag; this.children = []; this.events = {}; this.attrs = {}; this.value = ''; this.classList = { add() {}, remove() {}, toggle() {} }; }
    setAttribute(k, v) { this.attrs[k] = v; if (k === 'id') nodes.set(v, this); if (k === 'disabled') this.disabled = true; }
    addEventListener(k, fn) { this.events[k] = fn; }
    appendChild(n) { this.children.push(n); return n; }
    removeChild(n) { this.children.splice(this.children.indexOf(n), 1); }
    get firstChild() { return this.children[0]; }
    click() { if (!this.disabled) this.events.click?.(); }
    focus() { document.activeElement = this; }
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
    getContext() { return { drawImage() {} }; }
    toDataURL() { return 'data:image/jpeg;base64,' + jpeg.toString('base64'); }
  }
  nodes.set('compose', new Element('div'));
  nodes.set('detailView', new Element('div'));
  const document = { createElement: t => new Element(t), createTextNode: text => ({ textContent: text }), getElementById: id => nodes.get(id), addEventListener() {} };
  const c = vm.createContext({ document, window: { crypto: crypto.webcrypto }, Promise, setTimeout: () => 1, clearTimeout() {}, URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    Image: class { constructor() { this.naturalWidth = 2400; this.naturalHeight = 1800; } set src(v) { this.onload(); } } });
  let src = fs.readFileSync(path.join(root, file), 'utf8').match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
  src = src.replace(/  init\(\);\s*\}\)\(\);/, `  window.test = { S: S, thumbnail: chatPhotoThumbnail${file === 'sa.html' ? ', renderCompose: renderCompose, draftFor: draftFor, prepare: prepareChatPhoto, send: sendChatPhoto' : ', renderDetail: renderDetail, poll: pollDetail, mockRender: function(fn) { renderDetail = fn; markRead = function() {}; }'}, mock: function(fn) { api = fn; ${file === 'sa.html' ? 'toast = quietRefresh = pollNow = function() {};' : ''} } };\n})();`);
  vm.runInContext(src, c, { filename: file });
  return { ...c.window.test, nodes };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('📷 写真ボタンから選択・プレビューし、送信後は写真だけ消して本文を保つ', async () => {
  const u = uiFixture(), calls = [];
  Object.assign(u.S, { selectedId: requestId, detail: { request: { requestId }, messages: [], allowedActions: { postTypes: ['question', 'normal'], canSendPhoto: true } } });
  u.mock((name, p) => { calls.push({ name, p }); return Promise.resolve({ success: true, data: {} }); });
  u.renderCompose(); assert.equal(u.nodes.get('chatPhotoBtn').textContent, '📷 写真');
  u.draftFor(requestId).text = '本文は残す';
  const pin = u.nodes.get('chatPhotoInput'); pin.files = [{ type: 'image/png', size: 100 }]; pin.events.change();
  assert.ok(u.nodes.get('chatPhotoPreview')); assert.equal(calls.length, 0);
  assert.equal(u.nodes.get('sendBtn').disabled, true);
  u.nodes.get('sendChatPhotoBtn').click(); await settle();
  assert.equal(calls[0].name, 'registerAttachment'); assert.equal(calls[0].p.attachmentKind, 'chat_photo');
  assert.equal(u.draftFor(requestId).photo, undefined); assert.equal(u.draftFor(requestId).text, '本文は残す');
});

test('写真送信の通信失敗後は同じ操作IDで再送し、送信中の連打を防ぐ', async () => {
  const u = uiFixture(), ids = [];
  Object.assign(u.S, { selectedId: requestId, detail: { request: { requestId }, messages: [], allowedActions: { postTypes: ['question'], canSendPhoto: true } } });
  let resolve;
  u.mock((_, p) => { ids.push(p.clientOperationId); return new Promise(r => resolve = r); });
  u.prepare(requestId, { type: 'image/jpeg', size: 100 });
  u.send(requestId); u.send(requestId); assert.equal(ids.length, 1);
  resolve({ success: false, error: { code: 'NETWORK' } }); await settle();
  assert.ok(u.draftFor(requestId).photo);
  u.send(requestId); assert.equal(ids[0], ids[1]);
  resolve({ success: true, data: { duplicate: true } }); await settle();
  assert.equal(u.draftFor(requestId).photo, undefined);
});

for (const file of ['sa.html', 'sl.html']) test(file + 'は認可済みの写真を縮小表示する', async () => {
  const u = uiFixture(file), calls = [];
  u.mock((name, p) => { calls.push({ name, p }); return Promise.resolve({ success: true, data: { mimeType: 'image/jpeg', contentBase64: jpeg.toString('base64') } }); });
  const button = u.thumbnail(requestId, 'AT-20261228-00000001', '写真'); await settle();
  assert.equal(calls[0].name, 'getAttachmentAccess'); assert.equal(button.children[0].tagName, 'img');
  assert.match(button.children[0].attrs.src, /^data:image\/jpeg;base64,/);
});

test('営業の依頼画面は受信した写真を自動反映し、通信を重ねず、別依頼の応答を混ぜない', async () => {
  const u = uiFixture('sl.html'); let resolve, calls = 0, rendered = 0;
  const before = { request: { requestId }, messages: [] };
  Object.assign(u.S, { profile: owner, selectedId: requestId, detail: before });
  u.mock(() => { calls++; return new Promise(r => resolve = r); }); u.mockRender(() => rendered++);
  const first = u.poll(); u.poll(); assert.equal(calls, 1);
  resolve({ success: true, data: { request: { requestId }, messages: [{ messageType: 'chat_photo' }] } }); await first;
  assert.equal(u.S.detail.messages[0].messageType, 'chat_photo'); assert.equal(rendered, 1);
  const next = u.poll(); u.S.selectedId = 'other-request';
  resolve({ success: true, data: before }); await next;
  assert.equal(rendered, 1); assert.equal(u.S.detail.messages.length, 1);
});

test('営業が返信・写真を送信中は受信で入力欄を作り直さない', async () => {
  const u = uiFixture('sl.html'); let calls = 0;
  Object.assign(u.S, { profile: owner, selectedId: requestId, detail: { messages: [] } });
  u.mock(() => { calls++; return Promise.resolve({ success: false }); });
  u.S.posting = true; await u.poll(); u.S.posting = false;
  u.S.photoBusy = requestId; await u.poll(); assert.equal(calls, 0);
  u.S.photoBusy = ''; await u.poll(); assert.equal(calls, 1);
});

test('写真選択後に訂正入力へ移っても、写真の取り消しを操作できる', () => {
  const u = uiFixture();
  Object.assign(u.S, { detail: { request: { requestId }, messages: [], allowedActions: { postTypes: ['question'], canSendPhoto: true } } });
  u.prepare(requestId, { type: 'image/jpeg', size: 100 }); u.draftFor(requestId).type = 'correction'; u.renderCompose();
  assert.ok(u.nodes.get('chatPhotoPreview')); assert.equal(u.nodes.get('chatPhotoBtn').disabled, true);
  const buttons = u.nodes.get('chatPhotoPreview').children[1].children;
  buttons.find(b => b.textContent === '取り消す').click();
  assert.equal(u.draftFor(requestId).photo, undefined);
});

test('営業側で写真を自動受信しても、入力中の返信とカーソル位置を保持する', async () => {
  const u = uiFixture('sl.html');
  const d = { request: { requestId, status: 'in_progress' }, extraction: {}, due: {}, messages: [], attachments: [], allowedActions: { postTypes: ['sales_reply'], canSendPhoto: true } };
  Object.assign(u.S, { profile: owner, selectedId: requestId, detail: d });
  u.renderDetail();
  const ta = u.nodes.get('composeText'); ta.value = '入力中の返信'; ta.events.input(); ta.focus(); ta.setSelectionRange(2, 4);
  const received = { ...d, messages: [{ messageType: 'chat_photo', body: 'photo.jpg', attachmentId: 'AT-20261228-00000001' }] };
  u.mock(name => Promise.resolve({ success: true, data: name === 'getRequestDetail' ? received : { mimeType: 'image/jpeg', contentBase64: jpeg.toString('base64') } }));
  await u.poll();
  assert.equal(u.nodes.get('composeText').value, '入力中の返信');
  assert.equal(u.nodes.get('composeText').selectionStart, 2); assert.equal(u.nodes.get('composeText').selectionEnd, 4);
  assert.equal(u.S.detail.messages[0].messageType, 'chat_photo');
});
