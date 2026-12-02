# 【AIメモSA管理】API・内部関数設計書

作成日：2026-10-20  
文書状態：業務方針確定・技術検証済み（工程00、2026-10-28）  
初期導入：鹿児島営業所、将来の複数営業所利用を想定

## 1. 目的・参照関係

要件定義書FR-01〜25、NFR-01〜12、技術設計書、**同一ブランチの「【AIメモSA管理】DB設計書.md」**を基に、SA依頼の取込・表示・担当・会話・成果物・通知処理のAPI境界と内部関数候補を整理する。業務要件の確定済み事項は本文に採用した。新SA管理は実装済みで、鹿児島で本番運用中（2026-11-24時点の本番は@79）。工程05で架空依頼による本番の通し試験に合格した（結果は `docs/記録/【AIメモSA管理】工程05_受入結果・運用引継ぎ記録.md`）。関数名・アクション名は、新SA管理のGAS（リポジトリの `gas/`）にある名前である。営業AIメモ側のGASに存在することを意味しない。

呼び出し形態は、GAS内の画面からの`google.script.run`とする。別オリジンからの通信（`doPost`等）は行わない。本人判定は営業AIと同じ方式（`Session.getActiveUser().getEmail()`と`user_master.user_key`の照合）で、公開は「実行＝デプロイ者、アクセス＝組織内」とする。

## 2. 共通処理契約

- 全ての要求でサーバー側が利用者を認証し、所属・役割・対象依頼への権限を検査する。クライアント指定の`user_id`や`branch_id`を本人認証の根拠にしない。
- `sysadmin`（システム管理者）は、SA・営業のどちらの役割でも使える。画面が各APIに指定する`actAs`（`sa`／`sales`。省略時は`sa`）で、そのAPIでの役割が決まる。`actAs`は`sysadmin`の本人にだけ有効で、他の役割では無視する。所属営業所の範囲は変わらない。`user_master`は書き換えない。
- 読取は所属営業所の営業または許可SAに認め、営業の投稿は本人依頼のみ。添付取得は依頼閲覧と別認可。未認可の場合は対象の存在や顧客情報を漏らさない。
- 登録・変更処理は入力値を検証し、失敗時に「成功」と返さない。二重投稿防止の`client_operation_id`（二重送信防止）と`row_version`（変更競合防止）を必須の更新契約とする。
- `request_id`は本システム内の不変ID、`source_record_id`は既存AIメモ元データのID。混同しない。
- 通知は業務更新の結果を起点に生成し、業務更新と配送成功を同一結果とみなさない。
- 日時・タイムゾーン、ページング、例外コード、入力長の制限は後続で確定する。

### 2.1 共通レスポンス案（未確定）

```json
{
  "success": true,
  "data": {},
  "error": null,
  "requestId": "operation-correlation-id"
}
```

失敗時は`success:false`、`error.code`と利用者向けメッセージを返す。個人情報、内部スタック、秘密情報を外部レスポンスに出さない。

### 2.2 エラー種別案

| コード案 | 意味 | 対応 |
| --- | --- | --- |
| `AUTH_REQUIRED` | 本人確認不可 | 再認証導線、対象情報を返さない |
| `FORBIDDEN` | 操作権限なし | 対象データを返さない |
| `NOT_FOUND` | 依頼・添付なし | 経緯を漏らさず通知 |
| `VALIDATION_ERROR` | 入力不正 | 項目別に表示 |
| `CONFLICT` | 他者が状態等を変更 | 再取得して確認 |
| `DUPLICATE` | 元IDや投稿が登録済み | 冪等な同結果を返すか仕様確定 |
| `STORAGE_ERROR` | Sheets/Drive処理失敗 | 成功扱いせず記録 |
| `NOTIFICATION_ERROR` | 通知配送失敗 | 配信再試行対象として記録 |

エラーコード文字列も暫定案。

## 3. 画面からのAPI機能一覧（論理API）

| API ID | 名称案 | 呼び出し元 | 入力の要点 | 出力・副作用 | 要件 |
| --- | --- | --- | --- | --- | --- |
| API-01 | `getMyProfile` | 両画面 | 認証コンテキスト、`actAs`（`sysadmin`のみ） | 利用者・役割・許可所属、機密項目は除外。権限がなければ、失敗の理由と役割名を返す（画面がCM-01を出す） | FR-19 |
| API-02 | `listRequests` | SA/営業 | 状態・担当・期限絞込・本人依頼絞込・`archivedOnly`（SAのみ。アーカイブ分だけを返す）・ページング | 所属営業所の認可済み依頼一覧。SA本人の並び順と未読も返す | FR-03/04/18 |
| API-03 | `getRequestDetail` | SA/営業 | request_id | 依頼、期限原文・解釈日・至急区分、SA備考（SAのみ）、閲覧可能なメッセージ・添付メタ情報、状態、row_version | FR-05/18 |
| API-04 | `claimRequest` | SA | request_id、更新前提条件候補 | 未担当→担当確定、履歴追加 | FR-06/08/14 |
| API-05 | `reassignRequest` | SA | request_id、変更先SA ID、理由候補 | 担当変更、履歴追加 | FR-07/14 |
| API-06 | `changeRequestStatus` | SA | request_id、次状態（未担当／対応中／営業回答待ち）、前提条件 | カードの明示操作による進捗更新・履歴追加。完了登録はAPI-11のみ | FR-08/14 |
| API-07 | `postMessage` | SA/営業 | request_id、body、message_type、client_operation_id、corrects_message_id（任意）、attachment_id（任意） | 追加メッセージのmessage_id。SAの質問・回答は、その営業の1対1チャットへの通知として登録する（FN-11）。カード状態は変更しない | FR-09/10/11/15/16 |
| API-08 | `markThreadRead` | SA/営業 | request_id、既読位置 | 当該本人の既読情報更新 | FR-11 |
| API-09 | `registerAttachment` | SA／営業（本人の依頼に写真だけ） | request_id、GAS内画面から`google.script.run`で送り、`drive.file`で保存 | Drive保存（営業所の保存先の配下に作る依頼別フォルダ。無ければ自動作成）・添付参照と履歴 | FR-12/14/25 |
| API-10 | `getAttachmentAccess` | SA/営業 | attachment_id、request_id | 認可済みファイルの安全な参照導線 | FR-12/18/19 |
| API-11 | `completeRequest` | SA | request_id、完了コメント、返却添付ID群（0件可）、更新前提条件 | 唯一の完了登録経路。完了状態・履歴を保存しGoogle Chat通知を別キュー管理 | FR-13/14/16 |
| API-12 | `getActivityHistory` | SA（営業は公開対象のみ） | request_id、ページング | 認可範囲の操作履歴 | FR-14 |
| API-13 | `updateSaNote` | SA | request_id、sa_note、expected_row_version、client_operation_id | sa_requests.sa_note更新、row_versionと監査履歴 | SA備考 |
| API-14 | `saveMyRequestOrder` | SA | ordered_request_ids、expected_sort_versions、client_operation_id | 本人のsa_read_cursors.sort_orderだけを更新。別SAの並び順・カード状態を変更しない | SA本人別並び順 |
| API-15 | `correctRequestDueDate` | SA | request_id、sa_due_date_text、sa_due_date、sa_due_urgent、expected_row_version、client_operation_id | 元原文を保持したまま訂正値・訂正者・日時・監査履歴を記録 | 相対期限訂正 |
| API-16 | `getBranchStorageSetting` | SA | なし（営業所は本人の所属から決める） | 本人の所属営業所の保存先設定（設定の有無・フォルダURL・設定者・設定日時・設定の版）。他営業所の設定は返さない | FR-25 |
| API-17 | `saveBranchStorageSetting` | SA | folder_url、expected_setting_version、client_operation_id | 本人の所属営業所の保存先を登録・変更し、設定履歴を追記 | FR-25 |
| API-18 | `getChangeLog` | SA | なし | 「更新履歴」シートの行（日付・内容）を新しい順に最大20件。シートが無いときだけ見出しと初期行を作る（FN-21） | FR-28 |
| API-19 | `archiveRequest` | SA | request_id、archive（true／false）、expected_row_version、client_operation_id | archived_at・archived_by を設定または空にし、row_versionと操作履歴（archived／unarchived）を記録。同じ状態への操作は`CONFLICT` | FR-29 |
| API-20 | `getMonthlySummary` | SA | month（yyyy-MM。省略時は今月） | 月の合計・SA別・営業別の件数と、各数に入る依頼ID・依頼の一覧項目・選べる月を返す。アーカイブ分を含む | FR-31 |

取込処理・通知配送は公開画面から自由実行できるAPIにせず、認可された内部処理として扱う。添付アップロードの実体通信方式はGASのサイズ・認証・ホスティングの技術検証が必要。

### 3.1 画面更新契約と認可

- **API-13：備考保存**。SA本人を既存マスターから識別し、依頼が同じ営業所の管理対象であることを確認。`sa_note`は完了コメントと独立し、空文字でクリア可。応答は更新後の値・`row_version`。競合時は`CONFLICT`、二重送信は同一結果。
- **API-14：本人別並び順**。`ordered_request_ids`は認可済みの同一営業所の依頼IDだけを許可。サーバーが本人IDを解決し`sa_read_cursors`の`user_id × request_id`行をロック下で更新。重複ID・他営業所IDは拒否。未指定の新規依頼は末尾、未設定なら受付日時＋ID順。本人以外の並び順に触れない。応答は本人の並び順・更新版。
- **API-15：期限訂正**。SAのみ。元の`source_original_text`は変更せず、解釈日が必要な場合は`yyyy-MM-dd`で受け取り、急ぎ表現なら日付なしも許可。`sa_due_date_text`、`sa_due_date`、`sa_due_urgent`を整合検証し履歴に残す。応答に訂正後の値・`row_version`を返す。
- **API-06とAPI-11**：通常のカード状態変更はAPI-06、**完了への変更はAPI-11のみ**。API-06の`completed`指定は拒否。営業回答待ちからも完了操作を許可。完了後の明示的な再開はAPI-06で`in_progress`へ変更可能。メッセージ投稿でカード状態を変更しない。
- **API-09/10**：添付は`request_id`とリンク投稿`message_id`を対応付け、`attachment_id`の同一依頼一致を確認。一般公開Driveリンクは返さず、取得者ごとに権限を再確認する。API-09はFN-19で依頼別フォルダを確定してから保存する。API-10は、保存先設定が変わった後でも、添付のDriveファイルIDで取得する。
- **SA向け画面通知**：起動中のみ新着・未読をAPI-02/03/08で差分更新。営業へは質問・回答・完了の保存成功を起点に、その営業の1対1チャットへの通知（FN-11）を登録し、配送結果を本体保存と分離する。

- **API-02とアーカイブ**：アーカイブした依頼は件数（counts）と通常の一覧から外し、counts.archived にSAだけ件数を返す。営業にはアーカイブ分を返さない。
- **API-09の営業の写真**：営業は本人の依頼にだけ、MIMEが `image/jpeg`・`image/png` のものだけ登録できる（それ以外は`VALIDATION_ERROR`、他人の依頼は`FORBIDDEN`）。スレッドの投稿は sender_role `sales`・message_type `attachment_link`、操作履歴は `sales_photo`。営業には自分が送った写真の投稿だけを見せ、API-10で自分が送った写真を取得できる。
- **API-20の数え方**：受付＝受付日時（source_recorded_at、無ければcreated_at）がその月。完了＝状態が完了でcompleted_atがその月。SA別は今の担当者、営業別は依頼した営業。平均日数は完了分の受付から完了までの日数の平均（小数1桁）。

### 3.2 営業所別Drive保存先設定（API-16/17）

新しい設定画面やSA管理者ロールは作らない。SA-01内の保存先設定ダイアログ（SA-05）から使う。Script Propertiesは使わない。

- 対象営業所は、サーバーが認証済みの本人の所属から決める。入力に営業所IDが含まれていても使わず、本人の所属と異なる場合は`FORBIDDEN`。営業は`FORBIDDEN`。
- **API-16**：本人の所属営業所の現在の設定を返す（未設定なら未設定）。応答は、設定の有無・フォルダURL・設定者の表示名・設定日時・設定の版。
- **API-17**：folder_url（Driveのフォルダ共有URL。`https://drive.google.com/drive/folders/<ID>`、`https://drive.google.com/drive/u/<番号>/folders/<ID>`、`https://drive.google.com/open?id=<ID>`の形）を受け取り、FN-16でフォルダIDを取り出す（形式不正は`VALIDATION_ERROR`）。FN-18で書込可否を確認し、確認できなければ`STORAGE_ERROR`として保存しない。ロック下で`expected_setting_version`を現在の設定の版と照合し（不一致は`CONFLICT`）、他営業所が設定済みのフォルダ・依頼別フォルダとして使われているフォルダは`VALIDATION_ERROR`で拒否し、`sa_branch_settings`へ追記する。現在の設定と同じフォルダの再送は、追記せず同じ結果を返す。応答は設定後の設定内容。
- 設定・変更の操作者・日時・営業所は`sa_branch_settings`に残る。Driveの共有設定は変更しない。ファイル登録時の保存先の解決と依頼別フォルダの作成はFN-19が行い、未設定・到達不能・権限不足は`STORAGE_ERROR`として保存しない。

## 4. バッチ・内部関数一覧（候補）

| FN ID | 関数名案 | 責務 | 読書対象 |
| --- | --- | --- | --- |
| FN-01 | `resolveAuthenticatedUser_` | `Session.getActiveUser().getEmail()`を`user_master.user_key`と照合し、本人・役割（SA＝`sales_support`、営業＝`sales`。`sysadmin`は両方で、APIごとの`actAs`に従う）・所属（`master_branch_name`）を取得。`active_flag`が「有効」の利用者だけを許可 | 営業AIの`user_master`（Sheets API読み取り専用） |
| FN-02 | `authorizeRequestAccess_` | 依頼者・SA・所属に基づく閲覧・更新権限 | 利用者マスター、`sa_requests` |
| FN-03 | `validateRequestInput_` | 入力値・ID・許可遷移・本文等の検証 | 要件と状態規則 |
| FN-04 | `readSourceSaRecords_` | 対象営業所と`deal_theme`が「SA依頼｜」で始まる`record_id`を識別し必要な原文を権限付きで参照（専用`sa_case`列は使用しない）。`record_id` を鍵に5分ごとの定期取込（工程00で確認済み） | 既存営業AIメモDB（読取専用） |
| FN-05 | `importSaRequests_` | 一意キーでSA依頼を冪等取込 | 元レコード、`sa_requests`、履歴 |
| FN-06 | `findRequestById_` | 依頼行の正確な取得 | `sa_requests` |
| FN-07 | `updateRequestWithVersion_` | 競合回避・指定列更新 | `sa_requests` |
| FN-08 | `appendMessage_` | 発言保存、二重送信防止候補 | `sa_messages` |
| FN-09 | `appendActivityEvent_` | 操作の監査履歴追加 | `sa_activity_log` |
| FN-10 | `storeAttachmentInDrive_` | 営業所の保存先配下の依頼別フォルダ（FN-19）へ安全に保存・メタデータ照合。共有範囲が広すぎる場合は保存しない | Drive、`sa_attachments` |
| FN-11 | `enqueueNotification_` | 送信対象イベント登録（営業1人ずつの1対1チャットのWebhook通知。文面は送るたびに、依頼名・得意先名・SA名・質問や回答の要旨・SL-02を開くリンクを入れる） | `sa_notifications` |
| FN-12 | `deliverPendingNotifications_` | 営業1人ずつの1対1チャットに置いたGoogle Chat Webhook（表示名「SA依頼」）へ、その営業にだけ送信し、再試行・状態記録を行う。送り先はスクリプトプロパティ SA_CHAT_WEBHOOK_<営業のuser_key>。未設定の営業への通知は `failed` として記録し、投稿は保存する。全員向けの部屋への通知は行わない。配送結果で依頼状態を変えない | `sa_notifications` |
| FN-13 | `readThreadCursor_` | 未読位置の参照・更新 | `sa_read_cursors`候補 |
| FN-14 | `recordImportOutcome_` | 取込結果・失敗・再試行経過 | `sa_import_log`候補 |
| FN-15 | `extractSaRequestFields_` | OpenAI APIで5項目を抽出してsa_requestsの正式列へ保存。抽出不可はnull、状態pending/complete/needs_review/failed。確定（工程00）：営業AIと同じ gpt-4o-mini、キーはスクリプトプロパティ AI_API_KEY、UrlFetchApp で呼ぶ。5項目はJSONスキーマで受け取り、返りの文字列「null」は取込時に null へ正規化する。4xx は再試行せず、429・5xx のみ待ち時間を倍にして最大3回再試行する。自動取込の設置（2026-11-12）以降は、取り込んだ依頼を自動でAIに送る。 | sa_requests抽出5列・原文・状態 |
| FN-16 | `parseDriveFolderUrl_` | 入力されたURLからDriveフォルダIDを取り出し、形式を検査する（フォルダ以外のURL・不正な文字は拒否） | なし（入力検証） |
| FN-17 | `readBranchStorageSetting_` | 営業所の現在の保存先設定（最新の版）を取得する | `sa_branch_settings` |
| FN-18 | `verifyDriveFolderWritable_` | 保存先の中に確認用の一時フォルダを作って削除し、フォルダの存在と書込可否を確認する。共有設定は変更しない | Drive |
| FN-19 | `resolveRequestFolder_` | 依頼の依頼別フォルダを返す。無ければロック下で、保存先配下の同名フォルダの有無を検索し、なければ作成して`sa_request_folders`へ登録する（重複作成の防止） | `sa_branch_settings`、`sa_request_folders`、Drive |
| FN-20 | `ensureRequestArchiveColumns_` | sa_requests の末尾にアーカイブ用の2列が無ければ足す（見出しが想定外なら止める）。API・定期取込の入口で呼ぶ | `sa_requests` |
| FN-21 | `ensureChangeLogSheet_` | 「更新履歴」シートが無ければ、ロック下で見出しと初期行を作る | 「更新履歴」シート |
| FN-22 | `readImportTargets_` | 取込設定シート `sa_import_targets` を読み、TRUE の営業所の一覧を返す。設定に誤りがあれば設定エラー（対象を推測しない）。書き込まない | `sa_import_targets` |
| FN-23 | `ensureImportTargetsSheet_` | 取込設定シートが無いときだけ、`user_master` の所属名で作り、切替前の取込対象だけを TRUE にする。作成後はスクリプトプロパティに印を付けて以後は何もしない | `sa_import_targets`、営業AIの`user_master`（読み取り専用） |

上記は論理責務を整理する仮の関数名。取込は5分ごとの時間主導トリガーで起動する。GASの`doGet`の`view`による具体的振り分け、関数ファイル分割、公開操作許可リストは実装時に確定。内部関数はクライアントに直接公開しない。

## 5. 主要処理フロー

### 5.1 元依頼の取込（FR-01/02）

1. 5分ごとの時間主導トリガー（設計側の初期値）で起動した内部処理が、営業AIの`deal_records`をSheets API読み取り専用（`spreadsheets.readonly`）で読み、`deal_theme`が「SA依頼｜」で始まる対象営業所のレコードを抽出する。対象営業所は取込設定シートで TRUE の営業所（FN-22）で、営業所ごとに取込とAI抽出（1営業所1回最大10件）を順に行う。定期取込のロックを30秒以内に取得できない場合、単発は見送りとして実行ログに残し、GASの失敗通知は出さず次回へ持ち越す。同じ営業所で2回連続の見送り、または取込後の元ID再照合で未取込が残る場合は失敗通知の対象とする。サーバーエラー・設定エラー・取込ログ保存の失敗など、ロック見送り以外のエラーは通知を維持する。ある営業所が失敗しても残りの営業所は処理し、通知対象の失敗があれば全営業所の処理後にこの実行を失敗として終える。営業所別の結果を実行ログに残す（営業所名・件数・失敗の識別コードのみ）。`sa_case`専用列は参照しない。
2. 元IDと営業所・依頼者を検証。認可・所属情報が不足した元データを勝手に補完しない。
3. 同じ`source_system × source_record_id`の既存登録をロック下で調べ、重複の場合は新規レコードと新規通知を作成しない。
4. 新規のみ`sa_requests`へ「未担当」として登録、取込・操作ログを記録する。SAには画面を開いている間、3秒ごとに`google.script.run`で問い合わせて新着を表示し、閉画面向け配送キューを作らない。
5. 途中失敗時は失敗位置と再試行可否を記録。連続見送りの状態は営業所ごとのスクリプトプロパティ `SA_IMPORT_HEALTH_<営業所名のURLエンコード>` に開始時刻と回数だけを保存し、正常取込または別種のエラーで0に戻す。初期化のロック待ちは `(initialization)` として別に数える。状態更新だけは業務用スクリプトロックとは別のドキュメントロックで直列化し、古い実行の結果が新しい結果を上書きしない。業務データ・本文・元IDはこの状態に保存せず、既存のプロパティは変更しない。元AIメモのデータを変更しない。

### 5.1補足 現行GAS・DBに対応した新SA管理側の取込（2026-10-20改訂）

1. 権限確認済みの新システム内部処理が、既存`deal_records`をSheets API読み取り専用（`spreadsheets.readonly`）で読み取る（`SpreadsheetApp.openById`は編集権限を要求するため使わない）。現行GASにSA依頼専用取得APIはない。
2. `branch_name`の営業所名の文字列で鹿児島を対象に限定し（利用者は`user_master.master_branch_name`、依頼は`deal_records.branch_name`。`branch_id`は営業所名）、`deal_theme`の「SA依頼｜」で選別する。`sa_case`は現行GASの一時分類でありDB上の独立列ではない。
3. `record_id`だけを取込識別キーとし、必要な`user_key`・`branch_name`・`deal_theme`・`original_text`を元レコードIDにより権限付きで取得して取込時のスナップショットとして保存する。`deal_content`は必要時のみ保持。非SA商談は複製しない。元データを変更しない。
4. 新内部関数候補`extractSaRequestFields_`（FN-15案）が、`deal_theme`と`original_text`を主入力に「誰に／何を／依頼の種類／決まっていること／いつまで」を構造化し、`sa_requests`の対応列へ保存する。曖昧・不明項目を創作せず抽出状態に記録し、元文章を消さない。「依頼の種類」は依頼文にその言葉が書かれている場合だけ採用し（空白・全角半角の違いを除いて原文に含まれなければ null）、内容から種類名を推測して作らない。「決まっていること」が「〜の」で終わる言葉の断片（例：「試験用の」）だけの場合は条件として使わず null とする。確定（工程00）：営業AIと同じ gpt-4o-mini、キーはスクリプトプロパティ AI_API_KEY、UrlFetchApp で呼ぶ。5項目はJSONスキーマで受け取り、返りの文字列「null」は取込時に null へ正規化する。4xx は再試行せず、429・5xx のみ待ち時間を倍にして最大3回再試行する。自動取込の設置（2026-11-12）以降は、取り込んだ依頼を自動でAIに送る。
5. 取込成功後の担当・状態・スレッド・添付・履歴・通知は新SA管理側が制御する。失敗時に元ID・元文章を維持し再試行可能とする。旧「SA案件」の他拠点過去データは対象外。

これらは**新SA管理側のGAS（`gas/`）に実装した関数**であり、営業AIメモ側のGASに存在するとは扱わない。既存GASのSA依頼受付・追加質問・保存処理は変更しない。鹿児島の所属判定、取得権限、通信・認証は工程00で確認済み。AI構造化は工程05の本番通し試験で保存値を確認し、抽出の決まり（V6）の再試験に合格した。実際の依頼での精度は運用中に確認する。

### 5.2 SA引受・引継ぎ（FR-06/07）

1. 呼出SAの所属と権限を検査。
2. 依頼の最新状態と担当、更新前提条件を確認。
3. 競合なく引受または担当変更を行い、履歴追記。
4. 競合した場合は`CONFLICT`を返し、他人の変更を上書きしない。SA同士の担当変更に管理者承認は不要。

### 5.3 SA質問・営業回答（FR-09/10）

1. 依頼と投稿者のアクセス権を検査。
2. 投稿本文を検証、二重送信を防止。
3. メッセージを保存・履歴を記録。営業宛の1対1チャット通知はSAの質問・回答の保存時に生成し（送り先が未設定なら送信失敗として記録し、投稿は保存する）、営業の返信は起動中SA画面の未読・新着として扱う。
4. 質問投稿を保存してもカード進捗は自動変更しない。
5. 必要な受信者へ通知キューを作成。
6. 営業返信時は起動中のSA画面へ未読・新着表示し、カード状態は変更しない。
7. 通知配送失敗を投稿失敗と混同しない。

### 5.4 成果物・完了（FR-12/13）

1. SA本人と依頼の更新権限を検査。
2. ファイルの検証を行い、依頼別フォルダ（FN-19。無ければ自動作成）へDrive保存し、成功したファイル参照だけを`sa_attachments`へ記録。
3. 完了時、完了コメントを確認。添付0件でも完了可能とし、添付がある場合だけ返却対象添付の存在と権限を確認。
4. 依頼を「完了」へ更新して履歴追記、営業宛通知キュー登録。
5. 添付保存／依頼更新／通知に不整合が生じた場合は誤って完了扱いしないよう、復旧手段を定義する。

### 5.5 質問投稿と通常投稿の区別

`postMessage`では、SAによる質問と通常投稿を種別で区別する。`message_type`は`question/sales_reply/normal/correction/attachment_link`の列挙のみ許可。営業からの`sales_reply`と本人依頼への投稿以外の権限外入力を拒否し、訂正先・添付IDは同じ依頼に属することを検証する。質問・通常投稿・訂正はいずれもカード進捗を自動変更しない。クライアントが任意指定した種別を検証せず信用しない。

## 6. 設計上の権限マトリクス案

| 操作 | 営業（本人依頼） | SA（許可所属） | 他営業・他所属 |
| --- | --- | --- | --- |
| 依頼一覧・詳細 | 導入営業所の全依頼閲覧、本人依頼で絞込可能 | 担当外を含め所属内対象 | 別営業所・未認証は不可 |
| 担当引受・変更 | 不可 | 可（運用詳細未定） | 不可 |
| 状態変更・完了 | 不可 | 可（許可遷移のみ） | 不可 |
| メッセージ投稿 | 自分の依頼に回答・投稿 | 所属内の依頼へ投稿 | 不可 |
| 添付登録 | 本人依頼に写真（JPEG・PNG）だけ | 可 | 不可 |
| 添付参照 | 自分が送った写真と、自分の依頼に返却された成果物（本人識別・権限再確認） | 同一所属内で許可された成果物 | 他人の返却資料・他営業所は不可 |
| 保存先設定の参照・変更 | 不可 | 可（所属営業所の設定のみ） | 他営業所の設定は参照・変更とも不可 |
| アーカイブ・戻す | 不可 | 可（所属営業所の依頼） | 不可 |
| 月間集計 | 不可 | 可（所属営業所の依頼） | 不可 |
| 操作履歴 | 開示範囲未確定 | 許可された依頼の必要項目 | 不可 |
| 通知キュー直接操作 | 不可 | 不可（内部処理） | 不可 |

本人・SAを識別できない場合、一覧・詳細・添付・更新は拒否する。SA専用管理者ロールは新設しない。既存の営業AIメモと同じ管理基準に従い、認可を行う。

## 7. DB対応と更新規則

- `sa_requests`：API-02〜07/11/13/15、FN-02/05〜07。担当・進捗は最新行の更新前提条件を検査。
- `sa_messages`：API-03/07、FN-08。原則追加、既存発言を削除・差替えしない。
- `sa_attachments`：API-09/10/11、FN-10。DriveファイルIDは公開無認証URLではない。
- `sa_branch_settings`：API-16/17、FN-17/19。追記型で、営業所ごとに最新の版が現在の設定。
- `sa_request_folders`：API-09、FN-19。1依頼1行。
- 「更新履歴」シート：API-18、FN-21。表示用で業務データではない。
- `sa_activity_log`：API-12、FN-09。監査ログの追記が必要。
- `sa_notifications`：FN-11/12。送信状態は依頼状態と別管理。
- `sa_read_cursors`：API-08/14、FN-13。本人別の既読と表示順を管理し、他者設定と分離。
- `sa_import_log`：FN-14（候補）。
- `sa_import_targets`：FN-22、FN-23。取込対象の営業所と有効・無効。

DB側の状態コード候補：`unassigned`→`in_progress`→`waiting_sales`→`in_progress`→`completed`。回答投稿でカード進捗は自動変更せず、完了後もカード操作により再開できる。公開画面で勝手な状態コードを受け付けない。

## 8. 非機能・安全設計

- **認証**：営業AIと同じ本人判定（`Session.getActiveUser().getEmail()`と`user_master.user_key`の照合）で確定。公開は実行＝デプロイ者、アクセス＝組織内。画面から渡すメール文字列だけで本人確定しない。
- **通信**：画面はGAS内に置き、`google.script.run`で呼び出す。別オリジンからの通信は行わない。
- **CSRF等**：公開方式に応じ、セッション不正利用・不正操作・再送対策を設計。
- **排他**：Sheetsに対する同時引受・投稿・状態更新の競合を防ぐ。ロック方式と順序を検証。
- **添付**：形式・容量、Drive共有、ダウンロード導線は承認・実機確認が必要。
- **通知**：営業への質問・回答・完了通知は、営業1人ずつの1対1チャットに置いたGoogle Chat Webhook（表示名「SA依頼」。その営業にだけ送り、全員向けの部屋への通知は行わない。送り先はスクリプトプロパティ SA_CHAT_WEBHOOK_<営業のuser_key>）、SAへの新着は画面を開いている間の3秒ごとの問い合わせ。送信結果は`sa_notifications`に記録する。実送信は工程03で確認する。閉アプリPushは初期対象外。
- **監査**：過度な個人情報・トークン・エラースタックの外部露出禁止。
- **運用**：開発・検証・本番を分離。元AIメモへの書込、既存設定・認証情報の閲覧、デプロイは別途承認が必要。

## 9. 受入・技術試験の設計観点

| ID | 試験対象 | 期待結果 |
| --- | --- | --- |
| AT-01 | 元依頼の取込再実行 | 重複せず、既存内容・履歴を消さない |
| AT-02 | 同時担当引受 | 一方のみ確定し、もう一方は競合として扱う |
| AT-03 | 未認証・他営業所からの一覧・詳細 | 情報を返さず拒否 |
| AT-04 | SA質問と営業返信 | 保存され、履歴・必要な通知対象ができる |
| AT-05 | 質問保存失敗 | 投稿保存失敗を通知し、カード進捗は変更しない |
| AT-06 | 完了と添付返却 | 所属営業所の営業は依頼と完了内容を閲覧可能。成果物は別途認可し無権限の取得を拒否 |
| AT-07 | 通知配送失敗 | 本体業務記録は保ち、通知だけ再試行対象 |
| AT-08 | GAS内画面での本人判定と拒否 | 実際の端末・ブラウザで正常系・拒否系を確認 |
| AT-09 | SA画面内新着 | 画面起動中の新規依頼と営業返信の新着表示を確認 |

試験は工程02〜05で実施した。結果は `tasks/TASK_CURRENT.md` と `docs/記録/【AIメモSA管理】工程05_受入結果・運用引継ぎ記録.md` に記録している。スマホ実機での一部の表示確認など、記録に「未確認」とある項目は、運用中に確認する（2026-11-12 利用者決定）。

## 10. 未確定事項

1. 確定済み（工程00）：元DBの「SA依頼｜」と`record_id`の列を確認し、読取はSheets API読み取り専用。取込は`record_id`を鍵に5分ごとの時間主導トリガー。
2. 確定済み：画面はGAS内（`google.script.run`）。公開は「実行＝デプロイ者、アクセス＝組織内」。本人確認は営業AIと同じ`user_master`照合。
3. API-01〜20の論理入出力は本文で定義済み。通信は `google.script.run`、ファイル分割は `gas/` の番号付きファイルで実装済み。
4. 排他・ロック・冪等キーと複数Sheet更新時の復旧方式。
5. 既読と本人別順序はsa_read_cursorsに保存。既投稿は上書き・削除せず同一スレッドに訂正追記する。
6. Driveアップロード・ダウンロードの方式、形式・容量・アクセス権。
7. 確定済み：営業への通知は、営業1人ずつの1対1チャットに置いたWebhook（表示名「SA依頼」）で、その営業にだけ送る（2026-10-30決定。送り先はスクリプトプロパティ SA_CHAT_WEBHOOK_<営業のuser_key>。全員向けの部屋への通知は行わない）。SA画面内新着は3秒ごとの問い合わせ。通知失敗・再送の実運用は工程03で確認する。
8. カードの明示操作と完了後再開は確定済み。実装する排他・認証・運用は既存営業AIメモと整合させる。

## 11. 変更管理

本書はGitHubの同一パスで本文を改訂する正本である。削除して再作成・別名へ差し替え・履歴破棄は禁止。同じファイルへの編集差分をコミットし、判断・変更理由を`tasks/CHAT_CURRENT.md`へ記録する。実装・公開・認証利用の承認は本書作成に含まない。
