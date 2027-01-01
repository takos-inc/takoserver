/**
 * The public page behind each `https://takoserver.com/problems/<code>` address,
 * emitted by `scripts/build-site.ts`. A client shows the address of a refusal,
 * so the page must answer on its own: what happened, what to do, and whether
 * data is kept.
 */
import { type StaticDocumentOptions, staticDocumentShell } from "./landing.ts";

type Locale = "en" | "ja";
type Copy = {
  readonly title: string;
  readonly lede: string;
  readonly happened: readonly string[];
  readonly action: readonly string[];
  readonly data: readonly string[];
};
type Page = Readonly<Record<Locale, Copy>>;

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
      "Apps that need paid work can answer with an error until the limit allows it again.",
    ],
    action: [
      `Open your ${ACCOUNT} and check this month's usage, the limit and any open payment.`,
      "Complete an open payment, or raise the monthly limit if the account page offers it.",
      "Otherwise wait for the next billing period. The monthly limit starts again then.",
    ],
    data: [GRACE],
  },
  ja: {
    title: "利用上限に達しました",
    lede: "アカウントで利用できる上限に達しています。",
    happened: [
      "アカウントの月間上限に達するか、まだ支払われていない利用額が許容額に達すると、Takoserverは新しい有料の処理を止めます。",
      "上限に余裕ができるまで、有料の処理が必要なアプリはエラーを返すことがあります。",
    ],
    action: [
      `${ACCOUNT_JA}で、今月の利用額、上限、未完了の支払いを確認してください。`,
      "未完了の支払いがあれば済ませてください。アカウントの画面で変更できる場合は、月間上限を上げられます。",
      "変更しない場合は、次の請求期間までお待ちください。月間上限は請求期間ごとに数え直します。",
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
        "On Takoserver Cloud, one account can hold 192 resources in total. Within that, it can hold 32 Workers, 80 data stores (databases, KV namespaces, buckets and queues) and 16 schedules. The operator of a self-hosted server sets its own limits.",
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
        "Takoserver Cloudでは、1つのアカウントで合計192個まで作成できます。このうちWorkerは32個、データの保存先(データベース、KV、バケット、キュー)は80個、定期実行は16個までです。自分で運用するサーバーの上限は、運用者が決めます。",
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
  "offering-changed": {
    en: {
      title: "Prices or terms have changed",
      lede: "The version you agreed to is no longer open to new resources.",
      happened: [
        "Takoserver has published a newer version of its prices. It never moves you to a new version without your agreement, so it refuses to create new resources under the old one.",
        "Resources you already have keep the prices you agreed to.",
      ],
      action: [
        "If you only reviewed a change before the new version was published, review it again.",
        `To add apps under the new version, open your ${ACCOUNT} and check the current prices. An active agreement is not changed in place: you end it and make a new one.`,
        "Ending the agreement stops your apps. Export important data first, and resume your apps promptly under the new agreement. If you do not need new apps now, you can keep the agreement you have.",
      ],
      data: [GRACE],
    },
    ja: {
      title: "料金または条件が変わりました",
      lede: "同意済みの版では、新しいリソースを作成できなくなりました。",
      happened: [
        "Takoserverが新しい版の料金を公開しました。同意なしに新しい版へ移すことはないため、以前の版での新規作成を断っています。",
        "すでにあるリソースには、同意済みの料金が引き続き適用されます。",
      ],
      action: [
        "新しい版が公開される前に確認した変更を適用した場合は、変更内容をもう一度確認してください。",
        `新しい版でアプリを追加するには、${ACCOUNT_JA}で現在の料金を確認してください。有効な契約の内容は途中で変えられないため、いまの契約を終えてから新しく契約します。`,
        "契約を終えるとアプリは止まります。先に大切なデータを書き出し、新しい契約のあとで早めにアプリを再開してください。いま新しいアプリが必要なければ、契約はそのままで構いません。",
      ],
      data: [GRACE_JA],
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
  "queue-backlog-limit": {
    en: {
      title: "A queue is full",
      lede: "Too many messages are waiting in one queue, so new messages are refused.",
      happened: [
        "One queue on Takoserver Cloud can hold about 250,000 waiting messages or 2 GB. Your app receives the code <code>queue_backlog_limit_exceeded</code> with status 429 when it sends to a full queue.",
        "This usually means that the consumer of the queue fails, or is slower than the sender.",
      ],
      action: [
        "Check the errors of the consumer and fix it, or let your app send fewer messages.",
        "Sending works again after the number of waiting messages has gone down. Takoserver checks a full queue about every two minutes while your app sends.",
      ],
      data: [
        "Waiting messages are not deleted by this limit. They still expire after the retention period set for the queue. A refused message was not stored, so your app has to send it again.",
      ],
    },
    ja: {
      title: "キューがいっぱいです",
      lede: "1つのキューで待っているメッセージが多すぎるため、新しいメッセージを断っています。",
      happened: [
        "Takoserver Cloudでは、1つのキューにおよそ25万件または2GBまでのメッセージを待たせられます。いっぱいのキューに送ると、アプリにはコード<code>queue_backlog_limit_exceeded</code>とステータス429が返ります。",
        "多くの場合、キューを受け取る側の処理が失敗しているか、送る側より遅いことが原因です。",
      ],
      action: [
        "受け取る側のエラーを確認して直すか、アプリが送る数を減らしてください。",
        "待っているメッセージが減ると、また送れるようになります。いっぱいのキューは、アプリが送信している間、約2分ごとに確認します。",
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

const HEADINGS = {
  en: { happened: "What happened", action: "What to do", data: "Your data", other: "日本語" },
  ja: {
    happened: "何が起きたか",
    action: "対処方法",
    data: "データについて",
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
  const account = `${options.accountOrigin ?? "https://account.takoserver.com"}/account`;
  const fill = (html: string) => html.replaceAll("{account}", account);
  const paragraphs = (lines: readonly string[]) =>
    lines.map((line) => `<p>${fill(line)}</p>`).join("\n");
  return staticDocumentShell({
    locale,
    title: `${copy.title} | Takoserver`,
    description: copy.lede,
    canonicalPath: `/${locale}/problems/${code}`,
    heading: copy.title,
    lede: copy.lede,
    head: options.typeUrl
      ? `<script>if((navigator.languages??[navigator.language]).map(l=>String(l).toLowerCase().split("-")[0]).find(l=>l==="ja"||l==="en")==="ja")location.replace("/ja/problems/${code}")</script>`
      : "",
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
<p class="more"><a href="/${other}/problems/${code}" hreflang="${other}" lang="${other}">${text.other}</a></p>
</section>`,
    options,
  });
}
