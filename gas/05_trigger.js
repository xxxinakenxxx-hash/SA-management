// 定期実行（5分ごとの時間主導トリガー）。
// 設置する関数は用意するが、工程01では設置しない（本物の依頼文が自動でOpenAIへ送られるのを防ぐため）。
// 設置時期は管理側が決める。設置には script.scriptapp の権限が必要で、設置時に appsscript.json へ追加する。

// トリガーから呼ばれる処理：取込設定シート sa_import_targets で TRUE の営業所ごとに、取込 → 抽出状態が pending の依頼の抽出。
// ・設定に誤り（シートなし・重複・TRUE／FALSE 以外など）があれば、どの営業所も処理せずに失敗で終える（対象を推測しない）。
// ・単発のロック待ちは見送り。営業所ごとに2回連続、または取込後も未取込が残る場合は実行を失敗として知らせる。
// ・それ以外のエラーは従来どおり失敗。ある営業所が失敗しても、残りの営業所は処理する。
// ・結果は営業所別に実行ログへ残す（営業所名・件数・失敗の識別コードだけ。依頼の中身や個人情報は出さない）。
function runScheduledImport() {
  var runStartedAt = Date.now();
  try {
    ensureRequestArchiveColumns_();
    ensureImportTargetsSheet_();
  } catch (e) {
    if (String(e && e.message) !== 'LOCK_TIMEOUT') {
      resetScheduledImportHealthAfterError_('(initialization)', runStartedAt);
      throw e;
    }
    var initHealth = updateScheduledImportHealth_('(initialization)', true, runStartedAt);
    console.log(JSON.stringify({ fn: 'runScheduledImport', deferred: true, stage: 'initialization', health: initHealth }));
    if (initHealth.consecutive >= 2) throw new Error('IMPORT_LOCK_DEFERRED:initialization');
    return { deferred: true, stage: 'initialization' };
  }
  updateScheduledImportHealth_('(initialization)', false, runStartedAt);
  var targets;
  try {
    targets = readImportTargets_();
  } catch (e) {
    console.error(JSON.stringify({ fn: 'runScheduledImport', configError: errorCode_(e), detail: String(e && e.message || '') }));
    throw e;
  }
  var results = [];
  targets.enabled.forEach(function (branch) {
    var r = { branch: branch, ok: true, failedStep: '', errorCode: '', imported: null, extracted: null };
    try {
      r.imported = importSaRequests_(branch, { deferLockTimeout: true, verifyRemaining: true });
      r.health = updateScheduledImportHealth_(branch, r.imported.deferred === true, runStartedAt);
      if (r.imported.deferred) {
        r.deferred = true;
        if (r.health.consecutive >= 2) {
          r.ok = false;
          r.failedStep = 'import';
          r.errorCode = 'IMPORT_LOCK_DEFERRED';
        }
        results.push(r);
        return; // 抽出も次の定期実行へ。別営業所の処理は続ける。
      }
      if (r.imported.remaining > 0 || r.imported.failed > 0 || r.imported.logged === false) {
        r.ok = false;
        r.failedStep = 'import';
        r.errorCode = r.imported.logged === false ? 'IMPORT_LOG_FAILED' : 'IMPORT_REMAINING';
      }
      r.extracted = extractPendingRequests_(10, branch);
    } catch (e) {
      if (!r.imported) resetScheduledImportHealthAfterError_(branch, runStartedAt);
      r.ok = false;
      r.failedStep = r.imported ? 'extract' : 'import';
      r.errorCode = errorCode_(e);
    }
    results.push(r);
  });
  var failed = results.filter(function (r) { return !r.ok; }).map(function (r) { return r.branch; });
  console.log(JSON.stringify({ fn: 'runScheduledImport', targets: targets.enabled, failed: failed, results: results }));
  if (failed.length) throw new Error('IMPORT_BRANCH_FAILED:' + failed.join(','));
  return { targets: targets.enabled, results: results };
}

// 別種のエラーは見送りの連続回数から外す。元の失敗通知を、状態保存エラーで隠さない。
function resetScheduledImportHealthAfterError_(branch, runStartedAt) {
  try {
    updateScheduledImportHealth_(branch, false, runStartedAt);
  } catch (e) {
    console.error(JSON.stringify({ fn: 'runScheduledImport', branch: branch, healthError: errorCode_(e) }));
  }
}

// 取込の業務ロックとは別のドキュメントロックで、短い状態更新だけを直列化する。
// 営業所ごとに保存し、古い実行が遅れて終了しても新しい実行の判定を上書きしない。
// 本文・元ID・個人情報は保存しない。監視自体の保存失敗も通知を抑制しない。
function updateScheduledImportHealth_(branch, deferred, runStartedAt) {
  var lock = LockService.getDocumentLock();
  if (!lock || !lock.tryLock(1000)) throw new Error('IMPORT_HEALTH_LOCK_TIMEOUT');
  try {
    var props = PropertiesService.getScriptProperties();
    var key = 'SA_IMPORT_HEALTH_' + encodeURIComponent(branch);
    var raw = props.getProperty(key);
    var previous = raw ? JSON.parse(raw) : { startedAt: 0, consecutive: 0 };
    if (!Number.isFinite(previous.startedAt) || !Number.isInteger(previous.consecutive) || previous.consecutive < 0) {
      throw new Error('IMPORT_HEALTH_STATE_INVALID');
    }
    if (previous.startedAt >= runStartedAt) return previous;
    var next = { startedAt: runStartedAt, consecutive: deferred ? previous.consecutive + 1 : 0 };
    props.setProperty(key, JSON.stringify(next));
    return next;
  } finally {
    lock.releaseLock();
  }
}

function removeImportTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runScheduledImport') ScriptApp.deleteTrigger(t);
  });
}

function installImportTrigger() {
  removeImportTrigger();
  ScriptApp.newTrigger('runScheduledImport').timeBased().everyMinutes(5).create();
}
