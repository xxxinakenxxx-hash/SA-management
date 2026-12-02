const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fixture() {
  let tick = 1000;
  const props = new Map();
  const records = { A: [{ record_id: 'a1' }], B: [{ record_id: 'b1' }] };
  const saved = new Set();
  const outcomes = [];
  const logs = [];
  const extracted = [];
  const state = { targets: ['A'], busy: false, sourceError: null, writeError: false, silentWrite: false, initError: null, docBusy: false, logError: false };
  const context = vm.createContext({
    console: { log: s => logs.push(JSON.parse(s)), error: s => logs.push(JSON.parse(s)) },
    Date: { now: () => ++tick },
    LockService: {
      getScriptLock: () => ({ tryLock: ms => { assert.equal(ms, 30000); return !state.busy; }, releaseLock() {} }),
      getDocumentLock: () => ({ tryLock: () => !state.docBusy, releaseLock() {} })
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => props.get(k) ?? null, setProperty: (k, v) => props.set(k, v) }) },
    SpreadsheetApp: { flush() {} }
  });
  for (const file of ['00_config.js', '03_import.js', '05_trigger.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../gas', file), 'utf8'), context, { filename: file });
  }
  Object.assign(context, {
    ensureRequestArchiveColumns_: () => { if (state.initError) throw new Error(state.initError); },
    ensureImportTargetsSheet_: () => {},
    readImportTargets_: () => ({ enabled: state.targets }),
    readSourceSaRecords_: branch => { if (state.sourceError) throw new Error(state.sourceError); return records[branch]; },
    readIdSet_: () => Object.fromEntries([...saved].map(id => [id, true])),
    readLoggedDuplicateIds_: () => ({}),
    buildRequestObject_: rec => rec,
    appendRequestRow_: rec => { if (state.writeError) throw new Error('SERVER_ERROR'); if (!state.silentWrite) saved.add(rec.record_id); },
    recordImportOutcome_: rows => { if (state.logError) throw new Error('SERVER_ERROR'); outcomes.push(...rows); },
    extractPendingRequests_: (limit, branch) => { assert.equal(limit, 10); extracted.push(branch); return { processed: 0 }; }
  });
  return { context, state, props, saved, outcomes, logs, extracted, run: () => context.runScheduledImport() };
}

test('単発ロック待ちは見送り、業務表には書かず、抽出も行わない', () => {
  const f = fixture(); f.state.busy = true;
  const r = f.run();
  assert.equal(r.results[0].deferred, true);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.results[0].health.consecutive, 1);
  assert.equal(f.outcomes.length, 0);
  assert.equal(f.extracted.length, 0);
  assert.equal(f.logs.at(-1).results[0].deferred, true);
});

test('同じ営業所の2回連続見送りと3回目は通知対象', () => {
  const f = fixture(); f.state.busy = true;
  f.run();
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
  assert.equal(f.logs.at(-1).results[0].errorCode, 'IMPORT_LOCK_DEFERRED');
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
});

test('次回で未取込を回収し、見送り回数をリセットする', () => {
  const f = fixture(); f.state.busy = true; f.run();
  f.state.busy = false;
  const r = f.run();
  assert.equal(r.results[0].imported.imported, 1);
  assert.equal(r.results[0].imported.remaining, 0);
  assert.equal(r.results[0].health.consecutive, 0);
  f.state.busy = true;
  assert.doesNotThrow(f.run);
  assert.equal(f.logs.at(-1).results[0].health.consecutive, 1);
});

test('正常な再実行で同じ依頼を二重登録しない', () => {
  const f = fixture(); f.run(); const r = f.run();
  assert.equal(f.saved.size, 1);
  assert.equal(r.results[0].imported.imported, 0);
  assert.equal(r.results[0].imported.duplicates, 1);
});

test('営業所ごとの連続見送りを別々に数える', () => {
  const f = fixture(); f.state.busy = true; f.run();
  f.state.targets = ['B']; assert.doesNotThrow(f.run);
  f.state.targets = ['A', 'B']; assert.throws(f.run, /IMPORT_BRANCH_FAILED:A,B/);
});

test('1営業所が連続見送りでも他営業所の取込を続ける', () => {
  const f = fixture(); f.state.busy = true; f.run();
  f.state.targets = ['A', 'B'];
  const original = f.context.importSaRequests_;
  f.context.importSaRequests_ = (branch, options) => {
    f.state.busy = branch === 'A';
    return original(branch, options);
  };
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A$/);
  assert.ok(f.saved.has('b1'));
  assert.deepEqual(f.extracted, ['B']);
});

test('書込失敗による未取込は単発でも通知対象', () => {
  const f = fixture(); f.state.writeError = true;
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
  const r = f.logs.at(-1).results[0];
  assert.equal(r.imported.remaining, 1);
  assert.equal(r.errorCode, 'IMPORT_REMAINING');
});

test('書込APIが成功しても元IDが保存されていなければ通知対象', () => {
  const f = fixture(); f.state.silentWrite = true;
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
  assert.equal(f.logs.at(-1).results[0].imported.remaining, 1);
});

test('取込ログ保存の失敗を正常扱いしない', () => {
  const f = fixture(); f.state.logError = true;
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
  assert.equal(f.logs.at(-1).results[0].errorCode, 'IMPORT_LOG_FAILED');
});

test('元データ取得のサーバーエラー通知を残す', () => {
  const f = fixture(); f.state.sourceError = "We're sorry, a server error occurred.";
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
  assert.equal(f.logs.at(-1).results[0].deferred, undefined);
  assert.equal(f.outcomes[0].result, 'failed');
});

test('抽出中の例外も通知し、見送りにしない', () => {
  const f = fixture(); f.context.extractPendingRequests_ = () => { throw new Error('SERVER_ERROR'); };
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
  assert.equal(f.logs.at(-1).results[0].failedStep, 'extract');
});

test('設定エラーは従来どおり例外となる', () => {
  const f = fixture(); f.context.readImportTargets_ = () => { throw new Error('IMPORT_TARGETS_EMPTY'); };
  assert.throws(f.run, /IMPORT_TARGETS_EMPTY/);
});

test('初期化の単発ロック待ちは見送り、2回連続は通知する', () => {
  const f = fixture(); f.state.initError = 'LOCK_TIMEOUT';
  assert.equal(f.run().deferred, true);
  assert.throws(f.run, /IMPORT_LOCK_DEFERRED:initialization/);
  f.state.initError = null; f.run();
  f.state.initError = 'LOCK_TIMEOUT'; assert.doesNotThrow(f.run);
});

test('初期化中のサーバーエラーを見送りにしない', () => {
  const f = fixture(); f.state.initError = 'SERVER_ERROR';
  assert.throws(f.run, /SERVER_ERROR/);
});

test('定期実行以外の従来呼出しはロック待ち例外を維持', () => {
  const f = fixture(); f.state.busy = true;
  assert.throws(() => f.context.importSaRequests_('A'), /LOCK_TIMEOUT/);
});

test('遅れて終了した古い実行が新しい正常結果を上書きしない', () => {
  const f = fixture();
  f.context.updateScheduledImportHealth_('A', true, 100);
  f.context.updateScheduledImportHealth_('A', false, 300);
  const r = f.context.updateScheduledImportHealth_('A', true, 200);
  assert.equal(r.consecutive, 0);
  assert.equal(r.startedAt, 300);
});

test('状態保存用ロックの失敗は通知を抑制しない', () => {
  const f = fixture(); f.state.docBusy = true;
  assert.throws(f.run, /IMPORT_HEALTH_LOCK_TIMEOUT/);
});

test('見送りの間に別種の失敗があれば連続見送りには数えない', () => {
  const f = fixture(); f.state.busy = true; f.run();
  f.state.sourceError = 'SERVER_ERROR';
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
  f.state.sourceError = null;
  assert.doesNotThrow(f.run);
  assert.equal(f.logs.at(-1).results[0].health.consecutive, 1);
});

test('状態データが壊れている場合も通知を抑制しない', () => {
  const f = fixture(); f.props.set('SA_IMPORT_HEALTH_A', '{broken');
  assert.throws(f.run, /IMPORT_BRANCH_FAILED:A/);
});

test('初期化の別種の失敗も連続見送りをリセットする', () => {
  const f = fixture(); f.state.initError = 'LOCK_TIMEOUT'; f.run();
  f.state.initError = 'SERVER_ERROR'; assert.throws(f.run, /SERVER_ERROR/);
  f.state.initError = 'LOCK_TIMEOUT'; assert.doesNotThrow(f.run);
});
