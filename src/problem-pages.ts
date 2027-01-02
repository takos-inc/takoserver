/**
 * The public page behind each `https://takoserver.com/problems/<code>` address,
 * emitted by `scripts/build-site.ts`. A client shows the address of a refusal,
 * so the page must answer on its own: what happened, what to do, and whether
 * data is kept.
 */
import { CLOUD_LIMITS } from "./cloud-limits.ts";
import { preferJapanese, type StaticDocumentOptions, staticDocumentShell } from "./landing.ts";

type Locale = "en" | "ja";
type Copy = {
  readonly title: string;
  readonly lede: string;
  readonly happened: readonly string[];
  readonly action: readonly string[];
  readonly data: readonly string[];
};
type Page = Readonly<Record<Locale, Copy>>;

const { account, database, queue, store } = CLOUD_LIMITS;
const n = (value: number): string => value.toLocaleString("en-US");
const mib = (bytes: number): string => `${n(bytes / 1_024 ** 2)} MiB`;

// Trusted HTML. `{account}` is the account page.
const ACCOUNT = '<a href="{account}">Takoserver account</a>';
const ACCOUNT_JA = '<a href="{account}">Takoserverのアカウント</a>';
const GRACE =
  'This refusal deletes nothing. If your agreement ends, your apps stop and the <a href="/terms#exit-grace">Exit Grace Period</a> in the terms applies. You can export or delete your data during that time.';
const GRACE_JA =
  'この制限によってデータが削除されることはありません。契約が終わった場合はアプリが止まり、<a href="/terms#exit-grace">利用規約の猶予期間</a>(英語)が適用されます。その間はデータの書き出しと削除ができます。';

const usageLimit: Page = {
  en: {
    title: "Usage limit reached",
    lede: "Your account has reached the amount it may use.",
    happened: [
      "Takoserver stops new paid work when the monthly limit of your account is reached, or when usage that is not yet paid reaches the amount allowed for it.",
      "Money that running work has set aside counts too, until its real use is known. That takes up to about an hour for most work.",
      "Apps that need paid work can answer with an error until the limit allows it again. If one large database call went far past the limit, all your databases can wait until 0:00 UTC.",
    ],
    action: [
      `Open your ${ACCOUNT} and check this month's usage, the limit and any open payment.`,
      "Complete an open payment, or raise the monthly limit if the account page offers it.",
      "Otherwise wait until running work frees the money it holds, or for the next billing period. The monthly limit starts again then.",
    ],
    data: [GRACE],
  },
  ja: {
    title: "利用上限に達しました",
    lede: "アカウントで利用できる上限に達しています。",
    happened: [
      "アカウントの月間上限に達するか、まだ支払われていない利用額が許容額に達すると、Takoserverは新しい有料の処理を止めます。",
      "動いている処理が予約している額も、実際の利用額が決まるまで数えます。多くの処理では、1時間ほどで決まります。",
      "上限に余裕ができるまで、有料の処理が必要なアプリはエラーを返すことがあります。データベースの大きな操作1回で上限を大きく超えた場合は、すべてのデータベースが翌日の0時(UTC)まで止まることがあります。",
    ],
    action: [
      `${ACCOUNT_JA}で、今月の利用額、上限、未完了の支払いを確認してください。`,
      "未完了の支払いがあれば済ませてください。アカウントの画面で変更できる場合は、月間上限を上げられます。",
      "変更しない場合は、動いている処理の予約が戻るか、次の請求期間になるまでお待ちください。月間上限は請求期間ごとに数え直します。",
    ],
    data: [GRACE_JA],
  },
};

const PAGES = {
  "resource-limit-reached": {
    en: {
      title: "Resource limit reached",
      lede: "Your account already has as many resources as it can hold.",
      happened: [
        "An app is made of resources, such as Workers, databases and schedules. Takoserver refused to create one more.",
        `On Takoserver Cloud, one account can hold ${account.resources} resources in total. Within that, it can hold ${account.workers} Workers, ${account.dataStores} data stores (databases, KV namespaces, buckets and queues) and ${account.schedules} schedules. The operator of a self-hosted server sets its own limits.`,
        "Resources that failed or were not finished count until they are deleted.",
      ],
      action: [
        "Uninstall apps you no longer use, or delete resources you no longer need. Then apply your change again.",
        "Waiting does not help. This limit does not reset with time.",
      ],
      data: [
        "The refused resource was not created. Your existing apps and data are not changed by this limit.",
        "If the change had several parts, parts created before the refusal remain.",
      ],
    },
    ja: {
      title: "リソース数の上限に達しました",
      lede: "アカウントで作成できるリソースの数が上限に達しています。",
      happened: [
        "アプリは、Worker、データベース、定期実行などのリソースで構成されています。Takoserverは、これ以上の作成を断りました。",
        `Takoserver Cloudでは、1つのアカウントで合計${account.resources}個まで作成できます。このうちWorkerは${account.workers}個、データの保存先(データベース、KV、バケット、キュー)は${account.dataStores}個、定期実行は${account.schedules}個までです。自分で運用するサーバーの上限は、運用者が決めます。`,
        "作成に失敗したものや途中のものも、削除するまで数に含まれます。",
      ],
      action: [
        "使わなくなったアプリをアンインストールするか、不要なリソースを削除してから、もう一度変更を適用してください。",
        "時間がたっても、この上限は元に戻りません。",
      ],
      data: [
        "断られたリソースは作成されていません。既存のアプリとデータは、この上限では変わりません。",
        "複数のリソースを作る変更では、断られる前に作成されたものが残ります。",
      ],
    },
  },
  "billing-limit": usageLimit,
  "allowance-exhausted": usageLimit,
  "payment-required": {
    en: {
      title: "Agreement or payment method required",
      lede: "Your account has no active agreement or payment method for this work.",
      happened: [
        "Takoserver refused the request because your account has no payment method, its agreement is not active, or the payment for the current period is not complete.",
      ],
      action: [
        `Open your ${ACCOUNT}. Register a payment method, activate the agreement or complete the payment, as shown there.`,
        "Then apply your change again.",
      ],
      data: [GRACE],
    },
    ja: {
      title: "契約または支払い方法が必要です",
      lede: "この処理に必要な契約または支払い方法が、アカウントにありません。",
      happened: [
        "支払い方法が登録されていない、契約が有効でない、または今期の支払いが完了していないため、Takoserverは処理を断りました。",
      ],
      action: [
        `${ACCOUNT_JA}を開き、画面の案内に沿って、支払い方法の登録、契約の開始、または支払いを済ませてください。`,
        "そのあと、もう一度変更を適用してください。",
      ],
      data: [GRACE_JA],
    },
  },
  "payment-failed": {
    en: {
      title: "The payment did not go through",
      lede: "We could not collect or confirm a payment of your account.",
      happened: [
        "Your bank or card company did not approve the payment. This also happens when it wants you to confirm a payment yourself, because Takoserver collects payments while you are away.",
        `A new agreement does not start until the payment is complete. Apps that already run go on for now. They stop when unpaid usage reaches $${account.unpaidUsd}, or when the billing period ends and the payment is still open.`,
      ],
      action: [
        `Open your ${ACCOUNT}. The part <span lang="ja">「お支払い」</span> (payment) shows the open payment and its amount.`,
        'Press <span lang="ja">「もう一度支払う」</span> (pay again) to use the same card. Or open <span lang="ja">「別のカードを登録する」</span> (register another card), return to your account and pay with the new card there. Your card company can tell you why it declined a card.',
        "Then apply your change again.",
      ],
      data: [GRACE],
    },
    ja: {
      title: "支払いができませんでした",
      lede: "アカウントの支払いを受け取れなかったか、確認できませんでした。",
      happened: [
        "カード会社が支払いを承認しませんでした。支払いに本人の確認を求められた場合も、Takoserverは利用者のいない時に自動で支払いを受け取るため、承認されません。",
        `支払いが済むまで、新しい契約は始まりません。すでに動いているアプリは、しばらくそのまま動きます。まだ支払われていない利用額が${account.unpaidUsd}ドルに達するか、支払いが済まないまま請求期間が終わると止まります。`,
      ],
      action: [
        `${ACCOUNT_JA}を開くと、「お支払い」の欄に、終わっていない支払いと金額が表示されます。`,
        "同じカードで支払う場合は「もう一度支払う」を押してください。別のカードを使う場合は「別のカードを登録する」を開いて登録し、アカウントの画面に戻って新しいカードで支払ってください。カードが断られた理由は、カード会社に問い合わせると分かります。",
        "そのあと、もう一度変更を適用してください。",
      ],
      data: [GRACE_JA],
    },
  },
  "offering-changed": {
    en: {
      title: "Prices or terms have changed",
      lede: "The prices you agreed to are no longer open to new resources.",
      happened: [
        "Takoserver has published newer prices. Your prices never change without your agreement, so it refuses to create new resources under the earlier ones.",
        "Your apps keep running at the prices you agreed to.",
      ],
      action: [
        `To create new resources, open your ${ACCOUNT}. The part <span lang="ja">「新しい料金」</span> (new prices) lists the old and the new prices. Read them and press <span lang="ja">「新しい料金を受け入れる」</span> (accept the new prices).`,
        "You do not have to end your agreement. Your apps, the monthly base fee and the monthly limit stay as they are, and nothing stops. Then apply your change again.",
        "From that moment, all resources of the agreement have the new prices. Usage that is being measured at that moment, at most one hour, is still charged at the earlier prices.",
        "If you do not need new resources now, you do not have to do anything. If you only reviewed a change before the new prices were published, review it again.",
      ],
      data: [
        "Your apps and data are not changed by this refusal, and not by accepting new prices.",
      ],
    },
    ja: {
      title: "料金または条件が変わりました",
      lede: "同意済みの料金では、新しいリソースを作成できなくなりました。",
      happened: [
        "Takoserverが新しい料金を公開しました。同意なしに料金を変えることはないため、以前の料金での新規作成を断っています。",
        "いまのアプリは、同意済みの料金でそのまま動きます。",
      ],
      action: [
        `新しいリソースを作成するには、${ACCOUNT_JA}を開いてください。「新しい料金」の欄に、いまの料金と新しい料金が並んでいます。内容を確認し、「新しい料金を受け入れる」を押してください。`,
        "契約を終える必要はありません。アプリ、月額の基本料、月間上限は変わらず、アプリも止まりません。そのあと、もう一度変更を適用してください。",
        "受け入れた時から、その契約のすべてのリソースが新しい料金になります。その時に計測中だった利用(最長1時間)は、以前の料金で計算します。",
        "いま新しいリソースが必要なければ、何もしなくて構いません。新しい料金が公開される前に変更を確認していた場合は、その変更をもう一度確認してください。",
      ],
      data: [
        "断られたことや、新しい料金を受け入れることで、アプリやデータが変わることはありません。",
      ],
    },
  },
  "organization-suspended": {
    en: {
      title: "Your account is stopped",
      lede: "We have stopped this account. Its apps do not run, and changes are refused.",
      happened: [
        "We stop an account because of phishing, malware, abuse of other services, a legal order or a security problem, or while we restore data. The refusal and your account page name the reason and the time.",
        "Visitors of your apps get an error. Schedules, queues, Actors and builds do not start. Work that had already started can end normally.",
        "This is separate from payment. A payment does not end it.",
      ],
      action: [
        `Open your ${ACCOUNT} and read the reason.`,
        'Write to <a href="mailto:support@takos.jp">support@takos.jp</a>. Say what you found and what you have changed.',
        "When we end the stop, your apps start again by themselves. You do not need to install or update anything.",
        "Until then you can still sign in, read and export your data, delete resources and end your agreement.",
      ],
      data: [
        'This stop deletes nothing. Messages in a queue still expire after their retention period. In rare cases the law requires something else, as section 6 of the <a href="/terms#fair-use">terms</a> says.',
        "The monthly base fee and the price of your stored data continue until you end the agreement.",
      ],
    },
    ja: {
      title: "アカウントを停止しています",
      lede: "Takoserverがこのアカウントを停止しました。アプリは動かず、変更も断られます。",
      happened: [
        "フィッシング、マルウェア、ほかのサービスへの迷惑行為、法的な命令、セキュリティ上の問題があるときや、データの復旧作業をするときに、アカウントを停止します。理由と停止した時刻は、断られたときの応答と、アカウントの画面に表示されます。",
        "アプリにアクセスした人には、エラーが返ります。定期実行、キュー、Actor、ビルドも始まりません。すでに始まっていた処理は、最後まで動くことがあります。",
        "支払いとは別の停止です。支払いをしても解除されません。",
      ],
      action: [
        `${ACCOUNT_JA}を開き、理由を確認してください。`,
        '<a href="mailto:support@takos.jp">support@takos.jp</a>へ、確認したことと直したことをご連絡ください。',
        "停止が解除されると、アプリは自動で再開します。インストールや更新をやり直す必要はありません。",
        "停止中も、ログイン、データの閲覧と書き出し、リソースの削除、契約の終了はできます。",
      ],
      data: [
        'この停止でデータは削除されません。ただし、キューのメッセージは保持期間が過ぎると消えます。法令により別の対応が必要な場合は、<a href="/terms#fair-use">利用規約の第6条</a>(英語)に従います。',
        "契約を終えるまで、月額の基本料と、保存しているデータの料金は引き続きかかります。",
      ],
    },
  },
  "resource-busy": {
    en: {
      title: "An earlier change is still running",
      lede: "Takoserver is still working on the same resource.",
      happened: [
        "Each resource takes one change at a time. An earlier install, update or deletion of this resource has not ended yet.",
        "New prices can be refused in the same way while another change of your agreement is being completed.",
      ],
      action: [
        "Wait until the earlier change has ended. Then apply your change again.",
        "The refusal can contain an <code>operationId</code>. It names the change that is still running.",
        'If it has not ended after an hour, write to <a href="mailto:support@takos.jp">support@takos.jp</a> and include the <code>operationId</code>.',
      ],
      data: ["The refused change did nothing. The earlier change goes on, and your data is kept."],
    },
    ja: {
      title: "前の変更を処理しています",
      lede: "同じリソースへの処理が、まだ終わっていません。",
      happened: [
        "1つのリソースに同時に行える変更は1つです。このリソースへの前のインストール、更新、または削除が、まだ終わっていません。",
        "契約への別の変更を処理している間は、新しい料金の受け入れも同じように断られることがあります。",
      ],
      action: [
        "前の変更が終わるのを待ってから、もう一度変更を適用してください。",
        "応答に<code>operationId</code>があれば、それが処理中の変更の番号です。",
        '1時間たっても終わらない場合は、<code>operationId</code>を添えて<a href="mailto:support@takos.jp">support@takos.jp</a>へご連絡ください。',
      ],
      data: ["断られた変更は何も行っていません。前の変更はそのまま続き、データは保持されます。"],
    },
  },
  "temporarily-unavailable": {
    en: {
      title: "Takoserver cannot do this right now",
      lede: "The cause is our service, not your app or your account.",
      happened: [
        "A part of the service did not answer in time, so Takoserver could not complete the request.",
      ],
      action: [
        "Try again after a minute. Tools such as OpenTofu first check what is already there, so you can repeat the same command.",
        'If it happens for more than an hour, write to <a href="mailto:support@takos.jp">support@takos.jp</a>.',
      ],
      data: ["Your data is kept. A failed change of a resource costs nothing."],
    },
    ja: {
      title: "いまは処理できません",
      lede: "原因はTakoserver側にあります。アプリやアカウントの問題ではありません。",
      happened: ["サービスの一部が時間内に応答しなかったため、リクエストを完了できませんでした。"],
      action: [
        "1分ほど待って、もう一度お試しください。OpenTofuなどのツールは、はじめに現在の状態を確認するため、同じコマンドをそのまま実行できます。",
        '1時間以上続く場合は、<a href="mailto:support@takos.jp">support@takos.jp</a>へご連絡ください。',
      ],
      data: ["データは保持されます。失敗したリソースの変更に料金はかかりません。"],
    },
  },
  "rate-limited": {
    en: {
      title: "Too many requests",
      lede: "Takoserver received more requests than it accepts for now.",
      happened: [
        "Too many management requests arrived in a short time, or an account without an active agreement or any resources used its free requests for the day.",
      ],
      action: [
        "Wait a while, then try again.",
        "The daily count of free requests starts again at 00:00 UTC (09:00 in Japan). Accounts with an active agreement are not affected by it.",
      ],
      data: ["Your data is kept."],
    },
    ja: {
      title: "リクエストが多すぎます",
      lede: "受け付けられる数を超えるリクエストが届きました。",
      happened: [
        "短い時間に管理用のリクエストが集中したか、有効な契約もリソースもないアカウントが、1日に無料で使えるリクエスト数を使い切りました。",
      ],
      action: [
        "時間をおいてから、もう一度お試しください。",
        "1日の無料分は、日本時間の午前9時(00:00 UTC)に数え直します。有効な契約があるアカウントには影響しません。",
      ],
      data: ["データは保持されます。"],
    },
  },
  "storage-busy": {
    en: {
      title: "Too many calls at the same time",
      lede: "One database, KV store, bucket or queue got more calls than it can run at once.",
      happened: [
        `A KV store, a bucket or a queue runs ${n(store.parallel)} calls at the same time. ${n(store.waiting)} more can wait for up to ${store.waitSeconds} seconds. A call that gets no place is refused. Your app receives the code <code>storage_busy</code> with status 429.`,
        `A database runs ${n(database.parallel)} calls at the same time, and ${n(database.waiting)} more can wait for up to ${database.waitSeconds} seconds. While an update of your app changes the tables, all calls wait. The code is <code>capacity_unavailable</code>.`,
        "Each store is counted alone. Apps of other customers do not count.",
      ],
      action: [
        "Let your app try again after a short time, and wait a little longer after each refusal.",
        "If it happens often, make fewer calls at once. Read several rows with one SQL statement, or write several changes in one batch.",
        "Look for slow calls, such as SQL that reads many rows, or very large files. They hold a place until they end.",
        "If you get this answer when you delete a KV store or a bucket, its last writes are still ending. Wait a minute and delete it again.",
      ],
      data: [
        "Nothing is deleted. A refused call did not run and is free, so your app can repeat it safely.",
      ],
    },
    ja: {
      title: "同時の操作が多すぎます",
      lede: "1つのデータベース、KV、バケット、またはキューに、同時に処理できる数を超える操作が届きました。",
      happened: [
        `1つのKV、バケット、キューが同時に処理できる操作は${n(store.parallel)}件です。さらに${n(store.waiting)}件が、最長${store.waitSeconds}秒まで順番を待ちます。順番が来なかった操作は断られ、アプリにはコード<code>storage_busy</code>とステータス429が返ります。`,
        `1つのデータベースでは、同時に${n(database.parallel)}件を処理し、さらに${n(database.waiting)}件が最長${database.waitSeconds}秒待ちます。アプリの更新で表の構成を変えている間は、すべての操作が順番を待ちます。コードは<code>capacity_unavailable</code>です。`,
        "数は保存先ごとに別々に数えます。ほかのお客様のアプリは関係しません。",
      ],
      action: [
        "アプリで、少し待ってからやり直してください。断られるたびに、待つ時間を少しずつ長くします。",
        "何度も起きる場合は、同時に行う操作を減らしてください。1件のSQLで何行かまとめて読む、いくつかの変更を1回のバッチで書く、といった方法があります。",
        "時間のかかる操作も確認してください。多くの行を読むSQLやとても大きなファイルは、終わるまで順番を空けません。",
        "KVやバケットを削除するときにこの応答が返った場合は、最後の書き込みがまだ終わっていません。1分ほど待って、もう一度削除してください。",
      ],
      data: [
        "データは削除されません。断られた操作は実行されておらず、料金もかかりません。アプリからそのままやり直せます。",
      ],
    },
  },
  "storage-capacity-exceeded": {
    en: {
      title: "A KV store or bucket is full",
      lede: "There is no room for the new data.",
      happened: [
        "Each KV store and each bucket has a fixed size. A write that does not fit is refused. Your app receives the code <code>storage_limit_exceeded</code> with status 413.",
        `An upload without a known size needs room for ${mib(store.objectUnknownBytes)} until it ends, or for ${mib(store.objectConditionalBytes)} if it has a condition.`,
      ],
      action: [
        "Delete values or files that you no longer need. Reading and deleting still work. Then write again.",
        "Or create a second KV store or bucket and keep new data there.",
        'If you need more room in one store, write to <a href="mailto:support@takos.jp">support@takos.jp</a>.',
      ],
      data: [
        "Nothing is deleted. The refused data was not stored, so your app has to write it again.",
      ],
    },
    ja: {
      title: "KVまたはバケットがいっぱいです",
      lede: "新しいデータを保存する空きがありません。",
      happened: [
        "KVとバケットには、それぞれ決まった容量があります。入りきらない書き込みは断られ、アプリにはコード<code>storage_limit_exceeded</code>とステータス413が返ります。",
        `大きさを指定しない書き込みには、終わるまで${mib(store.objectUnknownBytes)}の空きが必要です。条件付きの書き込みでは${mib(store.objectConditionalBytes)}です。`,
      ],
      action: [
        "不要な値やファイルを削除してから、もう一度書き込んでください。読み取りと削除は、いっぱいのときもできます。",
        "KVやバケットをもう1つ作成し、新しいデータをそちらに保存する方法もあります。",
        '1つの保存先でもっと容量が必要な場合は、<a href="mailto:support@takos.jp">support@takos.jp</a>へご連絡ください。',
      ],
      data: [
        "データは削除されません。断られたデータは保存されていないため、アプリから書き直す必要があります。",
      ],
    },
  },
  "queue-backlog-limit": {
    en: {
      title: "A queue is full",
      lede: "Too many messages are waiting in one queue, so new messages are refused.",
      happened: [
        `One queue on Takoserver Cloud can hold about ${n(queue.waiting)} waiting messages or ${queue.waitingGb} GB. Your app receives the code <code>queue_backlog_limit_exceeded</code> with status 429 when it sends to a full queue.`,
        "This usually means that the consumer of the queue fails, or is slower than the sender.",
      ],
      action: [
        "Check the errors of the consumer and fix it, or let your app send fewer messages.",
        `Sending works again after the number of waiting messages has gone down. Takoserver checks a full queue about every ${queue.checkMinutes} minutes while your app sends.`,
      ],
      data: [
        "Waiting messages are not deleted by this limit. They still expire after the retention period set for the queue. A refused message was not stored, so your app has to send it again.",
      ],
    },
    ja: {
      title: "キューがいっぱいです",
      lede: "1つのキューで待っているメッセージが多すぎるため、新しいメッセージを断っています。",
      happened: [
        `Takoserver Cloudでは、1つのキューにおよそ${n(queue.waiting)}件または${queue.waitingGb}GBまでのメッセージを待たせられます。いっぱいのキューに送ると、アプリにはコード<code>queue_backlog_limit_exceeded</code>とステータス429が返ります。`,
        "多くの場合、キューを受け取る側の処理が失敗しているか、送る側より遅いことが原因です。",
      ],
      action: [
        "受け取る側のエラーを確認して直すか、アプリが送る数を減らしてください。",
        `待っているメッセージが減ると、また送れるようになります。いっぱいのキューは、アプリが送信している間、約${queue.checkMinutes}分ごとに確認します。`,
      ],
      data: [
        "この上限によって、待っているメッセージが削除されることはありません。ただし、キューに設定した保持期間が過ぎると期限切れになります。断られたメッセージは保存されていないため、アプリから送り直す必要があります。",
      ],
    },
  },
  "failed-statement-limit": {
    en: {
      title: "Too much time spent on failed SQL",
      lede: "Your databases refuse statements until 00:00 UTC.",
      happened: [
        "SQL statements that fail are free, so the time they may run is limited for each account and day. Your account reached that limit.",
        "All databases of the account refuse statements for the rest of the day. Your app receives the code <code>failed_statement_limit</code> with status 429. Updates that change a database can fail too.",
      ],
      action: [
        "Find the statements that fail or time out in your app and fix them.",
        "Databases accept statements again at 00:00 UTC (09:00 in Japan).",
      ],
      data: ["Nothing is deleted. You can still export your databases."],
    },
    ja: {
      title: "失敗したSQLの実行時間が上限に達しました",
      lede: "00:00 UTCまで、データベースはSQLを受け付けません。",
      happened: [
        "失敗したSQLは無料のため、実行できる時間にアカウントごとの1日の上限があります。この上限に達しました。",
        "その日の残りの間、アカウントのすべてのデータベースがSQLを断ります。アプリにはコード<code>failed_statement_limit</code>とステータス429が返ります。データベースを変更するアプリの更新も、失敗することがあります。",
      ],
      action: [
        "アプリの中で、失敗したり時間切れになったりしているSQLを探して直してください。",
        "日本時間の午前9時(00:00 UTC)に、また受け付けるようになります。",
      ],
      data: ["データは削除されません。データベースの書き出しもできます。"],
    },
  },
  "unproven-run-limit": {
    en: {
      title: "App code is paused until 00:00 UTC",
      lede: "Too many runs of your apps ended without a usage record.",
      happened: [
        "When Takoserver cannot tell how a run ended or what it used, it does not charge for it. The number of such runs is limited for each account and day, and your account reached that limit.",
        "The code of your sites, queues, schedules and Actors stops for the rest of the day. Visitors can see status 503.",
      ],
      action: [
        "Your apps start again after 00:00 UTC (09:00 in Japan). Apps with Actors can take up to an hour longer. You do not need to install or update anything.",
        'If this happens again, write to <a href="mailto:support@takos.jp">support@takos.jp</a>.',
      ],
      data: ["Nothing is deleted. Static files, storage and export keep working."],
    },
    ja: {
      title: "アプリのコードを00:00 UTCまで止めています",
      lede: "利用の記録が残らない実行が多すぎました。",
      happened: [
        "実行の終わり方や使用量を確認できない場合、Takoserverはその実行に課金しません。このような実行の数にはアカウントごとの1日の上限があり、この上限に達しました。",
        "その日の残りの間、サイト、キュー、定期実行、Actorのコードは止まります。サイトを開くと、ステータス503が返ることがあります。",
      ],
      action: [
        "日本時間の午前9時(00:00 UTC)を過ぎると、また動きます。Actorを使うアプリは、さらに1時間ほどかかることがあります。インストールや更新をやり直す必要はありません。",
        '繰り返し起きる場合は、<a href="mailto:support@takos.jp">support@takos.jp</a>へご連絡ください。',
      ],
      data: ["データは削除されません。静的ファイル、保存したデータ、書き出しは引き続き使えます。"],
    },
  },
  "actor-app-stopped": {
    en: {
      title: "An app with Actors was stopped",
      lede: "The Actors of an app used more than your limit could cover.",
      happened: [
        "Actors can keep running without a visitor, so Takoserver stops the whole app when your account cannot cover their use. Requests, queues, schedules and alarms of that app stop.",
        "Updates of the app are refused while its use cannot be covered.",
      ],
      action: [
        `Open your ${ACCOUNT}. Check the usage and the monthly limit, and complete any open payment.`,
        "Takoserver checks every hour and starts the app again when the limit covers it. Updating the app checks at once.",
        "If a larger amount stayed uncovered, the app can start again only in the next calendar month (UTC).",
      ],
      data: [
        "The app and the data of its Actors are kept. An alarm that became due is postponed until the app runs again.",
      ],
    },
    ja: {
      title: "Actorを使うアプリを止めました",
      lede: "Actorの利用が、上限でまかなえる量を超えました。",
      happened: [
        "Actorはアクセスがなくても動き続けることがあるため、利用分を上限内でまかなえなくなると、Takoserverはアプリ全体を止めます。そのアプリへのリクエスト、キュー、定期実行、アラームも止まります。",
        "利用分をまかなえない間は、アプリの更新も断られます。",
      ],
      action: [
        `${ACCOUNT_JA}で利用額と月間上限を確認し、未完了の支払いがあれば済ませてください。`,
        "Takoserverは1時間ごとに確認し、上限でまかなえるようになるとアプリを再開します。アプリを更新すると、すぐに確認します。",
        "まかなえなかった額が大きい場合は、翌月(UTC)になるまで再開できません。",
      ],
      data: [
        "アプリとActorのデータは保持されます。時刻を過ぎたアラームは、アプリが再開するまで延期されます。",
      ],
    },
  },
} as const satisfies Readonly<Record<string, Page>>;

export type ProblemCode = keyof typeof PAGES;
export const PROBLEM_CODES = Object.keys(PAGES) as ProblemCode[];

/** The part of `/limits` that lists the limit behind a refusal. */
export const LIMIT_SECTIONS: Partial<Readonly<Record<ProblemCode, string>>> = {
  "resource-limit-reached": "account",
  "billing-limit": "account",
  "allowance-exhausted": "account",
  "payment-failed": "account",
  "offering-changed": "charges",
  "rate-limited": "account",
  "storage-busy": "storage",
  "storage-capacity-exceeded": "storage",
  "queue-backlog-limit": "queues",
  "failed-statement-limit": "databases",
  "unproven-run-limit": "account",
  "actor-app-stopped": "actors",
};

const HEADINGS = {
  en: {
    happened: "What happened",
    action: "What to do",
    data: "Your data",
    limits: "All limits",
    other: "日本語",
  },
  ja: {
    happened: "何が起きたか",
    action: "対処方法",
    data: "データについて",
    limits: "上限の一覧",
    other: "English",
  },
} as const;

/** `typeUrl` renders the address without a language, which follows the browser. */
export function problemHtml(
  code: ProblemCode,
  locale: Locale,
  options: StaticDocumentOptions & { readonly typeUrl?: boolean } = {},
): string {
  const copy: Copy = PAGES[code][locale];
  const text = HEADINGS[locale];
  const other = locale === "ja" ? "en" : "ja";
  const accountPage = `${options.accountOrigin ?? "https://account.takoserver.com"}/account`;
  const fill = (html: string) => html.replaceAll("{account}", accountPage);
  const limits = LIMIT_SECTIONS[code];
  const paragraphs = (lines: readonly string[]) =>
    lines.map((line) => `<p>${fill(line)}</p>`).join("\n");
  return staticDocumentShell({
    locale,
    title: `${copy.title} | Takoserver`,
    description: copy.lede,
    canonicalPath: `/${locale}/problems/${code}`,
    heading: copy.title,
    lede: copy.lede,
    head: options.typeUrl ? preferJapanese(`/ja/problems/${code}`) : "",
    body: `
<section class="doc-section" id="happened">
<h2>${text.happened}</h2>
${paragraphs(copy.happened)}
</section>
<section class="doc-section" id="action">
<h2>${text.action}</h2>
<ul>
${copy.action.map((line) => `<li>${fill(line)}</li>`).join("\n")}
</ul>
</section>
<section class="doc-section" id="data">
<h2>${text.data}</h2>
${paragraphs(copy.data)}
<p><code>${code}</code></p>
<p class="more">${limits ? `<a href="/${locale}/limits#${limits}">${text.limits}</a>` : ""}<a href="/${other}/problems/${code}" hreflang="${other}" lang="${other}">${text.other}</a></p>
</section>`,
    options,
  });
}
