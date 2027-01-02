/**
 * The public list of the limits of Takoserver Cloud, emitted by
 * `scripts/build-site.ts`. It says what a customer can use, what happens at each
 * limit and how that ends. Every number comes from `cloud-limits.ts`.
 */
import { CLOUD_LIMITS } from "./cloud-limits.ts";
import { EDGE_V2_BASELINE_COMPATIBILITY_FLAGS } from "./edge-v2/catalog.ts";
import { WORKER_MODULE_TYPES } from "./edge-v2/ports.ts";
import { preferJapanese, type StaticDocumentOptions, staticDocumentShell } from "./landing.ts";
import type { ProblemCode } from "./problem-pages.ts";

type Locale = "en" | "ja";
type Text = Readonly<Record<Locale, string>>;
/** What it is, the limit, and what happens there. Trusted HTML. */
type Row = Readonly<Record<Locale, readonly [name: string, limit: string, at: string]>>;
type Table = { readonly title?: Text; readonly rows: readonly Row[] };
type Section = {
  readonly id: string;
  readonly title: Text;
  readonly before?: Readonly<Record<Locale, readonly string[]>>;
  readonly tables?: readonly Table[];
  readonly lists?: readonly { readonly title: Text; readonly items: readonly Text[] }[];
  /** What the specification says, and what this service does. */
  readonly pairs?: readonly (readonly [name: Text, here: Text])[];
  readonly after?: Readonly<Record<Locale, readonly string[]>>;
};

const { account, app, request, database, store, queue, background, actor } = CLOUD_LIMITS;

const n = (value: number): string => value.toLocaleString("en-US");
/** A whole number of KiB, MiB or GiB. */
function size(bytes: number): string {
  for (const [unit, name] of [
    [1_024 ** 3, "GiB"],
    [1_024 ** 2, "MiB"],
    [1_024, "KiB"],
  ] as const)
    if (bytes >= unit && bytes % unit === 0) return `${n(bytes / unit)} ${name}`;
  throw new Error(`No whole unit for ${bytes} bytes`);
}
const code = (text: string): string => `<code>${text}</code>`;
/** Links to the page of a refusal. */
const help = (problem: ProblemCode, label: Text = { en: "What to do", ja: "対処方法" }): Text => ({
  en: `<a href="/en/problems/${problem}">${label.en}</a>`,
  ja: `<a href="/ja/problems/${problem}">${label.ja}</a>`,
});
const SUPPORT = '<a href="mailto:support@takos.jp">support@takos.jp</a>';
const FORMS = '<a href="{forms}">';
const days = (seconds: number): number => seconds / 86_400;
const moduleTypes = WORKER_MODULE_TYPES.map(code);
const flags = EDGE_V2_BASELINE_COMPATIBILITY_FLAGS.map(code);

const resourceLimit = help("resource-limit-reached");
const usageLimit = help("billing-limit");
const rateLimit = help("rate-limited");
const unrecorded = help("unproven-run-limit");
const failedSql = help("failed-statement-limit");
const busy = help("storage-busy");
const full = help("storage-capacity-exceeded");
const queueFull = help("queue-backlog-limit");
const actorStopped = help("actor-app-stopped");
const suspended = help("organization-suspended", {
  en: "What to do when your account is stopped",
  ja: "アカウントを停止されたときの対処方法",
});
const newPrices = help("offering-changed", {
  en: "How to change to the new prices",
  ja: "新しい料金に切り替える方法",
});

const sameAsTotal: Text = {
  en: "These count within the total. The same applies at the limit.",
  ja: "合計にも数えます。上限に達したときの扱いは合計と同じです。",
};
const refusedAtOnce: Text = {
  en: "The change is refused at once with status 422. Nothing is changed.",
  ja: "変更はすぐに断られ、ステータス422が返ります。何も変わりません。",
};
const notStored: Text = {
  en: "The call fails and nothing is stored.",
  ja: "その操作は失敗し、何も保存されません。",
};
const sentAgain: Text = {
  en: "The call fails and no message is stored. Send smaller messages, or fewer at once.",
  ja: "送信は失敗し、メッセージは保存されません。小さくするか、数を減らして送ってください。",
};
const consumerSetting: Text = {
  en: "You set it for the receiving app. A value outside the range is refused with status 422.",
  ja: "受け取る側に設定します。範囲の外の値は断られ、ステータス422が返ります。",
};

const SECTIONS: readonly Section[] = [
  {
    id: "account",
    title: { en: "Your account", ja: "アカウント" },
    before: {
      en: [
        "An app is made of resources, such as a Worker (its code or its site), databases and schedules.",
      ],
      ja: [
        "アプリは、Worker(アプリのコードやサイト)、データベース、定期実行などのリソースで構成されています。",
      ],
    },
    tables: [
      {
        rows: [
          {
            en: [
              "All resources",
              n(account.resources),
              `One more is refused. Uninstall an app or delete resources that you no longer need. Waiting does not help. ${resourceLimit.en}`,
            ],
            ja: [
              "リソースの合計",
              `${n(account.resources)}個`,
              `それ以上は作成できません。使わないアプリをアンインストールするか、不要なリソースを削除してください。時間がたっても元には戻りません。${resourceLimit.ja}`,
            ],
          },
          {
            en: ["Workers", n(account.workers), sameAsTotal.en],
            ja: ["Worker", `${n(account.workers)}個`, sameAsTotal.ja],
          },
          {
            en: [
              "Databases, KV stores, buckets and queues together",
              n(account.dataStores),
              sameAsTotal.en,
            ],
            ja: [
              "データベース、KV、バケット、キューを合わせた数",
              `${n(account.dataStores)}個`,
              sameAsTotal.ja,
            ],
          },
          {
            en: ["Schedules", n(account.schedules), sameAsTotal.en],
            ja: ["定期実行", `${n(account.schedules)}個`, sameAsTotal.ja],
          },
          {
            en: [
              "Monthly limit",
              `$${n(account.monthlyUsd.least)} to $${n(account.monthlyUsd.most)}, plus the monthly base fee`,
              `You choose the amount. Work that is running sets some money aside for a short time, mostly up to an hour, and that counts too until the real use is known. When the limit is used up, new paid work stops. Your apps stop, and databases and storage refuse calls. This ends with the next billing period, or when you raise the limit, if the account page offers that. ${usageLimit.en}`,
            ],
            ja: [
              "月間上限",
              `${n(account.monthlyUsd.least)}〜${n(account.monthlyUsd.most)}ドルに、月額の基本料を加えた額`,
              `金額は自分で決めます。動いている処理は、実際の利用額が決まるまで、多くは1時間以内の間、少し多めに予約します。予約した額も上限に数えます。使い切ると新しい有料の処理が止まります。アプリは止まり、データベースや保存先の操作も断られます。次の請求期間になると元に戻ります。アカウントの画面で変更できる場合は、上限を上げても元に戻ります。${usageLimit.ja}`,
            ],
          },
          {
            en: [
              "Usage that is not paid yet",
              `$${n(account.unpaidUsd)}`,
              `Money that running work has set aside counts here too. The same work stops. This can happen when your card is declined or a payment waits for your confirmation. It ends when the payment is complete. ${usageLimit.en}`,
            ],
            ja: [
              "まだ支払われていない利用額",
              `${n(account.unpaidUsd)}ドル`,
              `動いている処理の予約も数えます。月間上限と同じように止まります。カードが断られたときや、支払いが本人の確認を待っているときに起こります。支払いが済むと元に戻ります。${usageLimit.ja}`,
            ],
          },
          {
            en: [
              "Management requests after you sign in",
              `About ${n(account.requests.signIn)} in ${account.requests.windowSeconds} seconds for one sign-in, and ${n(account.requests.address)} for one network address`,
              `These come from tools such as OpenTofu, not from visitors of your apps. More are refused with status 429. Try again after the time in the ${code("Retry-After")} header. ${rateLimit.en}`,
            ],
            ja: [
              "ログイン後の管理用リクエスト",
              `${account.requests.windowSeconds}秒に、1つのログインで約${n(account.requests.signIn)}回、1つのネットワークアドレスで約${n(account.requests.address)}回`,
              `OpenTofuなどのツールが送るリクエストで、アプリへのアクセスは含みません。超えた分は断られ、ステータス429が返ります。${code("Retry-After")}ヘッダーの時間がたってから、もう一度お試しください。${rateLimit.ja}`,
            ],
          },
          {
            en: [
              "Management requests without a sign-in, and the sign-in itself",
              `About ${n(account.requests.withoutSignInPerMinute)} a minute for one network address`,
              "The same. Wait for a minute.",
            ],
            ja: [
              "ログインしていない管理用リクエストと、ログインの操作",
              `1つのネットワークアドレスで1分に約${n(account.requests.withoutSignInPerMinute)}回`,
              "同じように断られます。1分ほど待ってください。",
            ],
          },
          {
            en: [
              "Accounts with no active agreement and no resources",
              `${n(account.free.account)} management requests a day`,
              `Status 429 until 00:00 UTC. All of these accounts together also have ${n(account.free.everyone)} requests a day. After ${n(account.free.general)}, only sign-in, payment, export and deletion work until 00:00 UTC. ${rateLimit.en}`,
            ],
            ja: [
              "有効な契約もリソースもないアカウント",
              `管理用リクエストは1日${n(account.free.account)}回`,
              `00:00 UTCまで、ステータス429が返ります。このようなアカウント全体でも、1日${n(account.free.everyone)}回までです。全体で${n(account.free.general)}回を超えると、00:00 UTCまでは、ログイン、支払い、書き出し、削除だけができます。${rateLimit.ja}`,
            ],
          },
          {
            en: [
              "Runs of your code without a usage record",
              `${n(account.unrecorded.runs)} runs or ${n(account.unrecorded.cpuSeconds)} seconds of CPU time a day`,
              `Sometimes we cannot tell what a run used. Such a run is free, so the number is limited. The code of all your apps stops until 00:00 UTC. One app alone pauses for the rest of the hour after ${n(account.unrecorded.appRuns)} such runs or ${n(account.unrecorded.appCpuSeconds)} seconds. ${unrecorded.en}`,
            ],
            ja: [
              "利用の記録が残らない実行",
              `1日に${n(account.unrecorded.runs)}回、またはCPU時間で${n(account.unrecorded.cpuSeconds)}秒`,
              `実行が何をどれだけ使ったかを確認できないことがあります。その実行は無料になるため、数に上限があります。上限に達すると、すべてのアプリのコードが00:00 UTCまで止まります。1つのアプリだけで1時間に${n(account.unrecorded.appRuns)}回、または${n(account.unrecorded.appCpuSeconds)}秒に達した場合は、そのアプリがその1時間の終わりまで止まります。${unrecorded.ja}`,
            ],
          },
        ],
      },
    ],
    after: {
      en: [
        `When your agreement ends, all of your apps stop. You have at least ${account.exitGraceHours} hours to export or delete your data, or to start a new agreement. <a href="/terms#exit-grace">Terms, section 5</a>`,
        `We can also stop an account, for example because of abuse. <a href="/terms#fair-use">Terms, section 6</a>. ${suspended.en}`,
      ],
      ja: [
        `契約が終わると、すべてのアプリが止まります。その後も少なくとも${account.exitGraceHours}時間は、データの書き出しと削除、新しい契約ができます。<a href="/terms#exit-grace">利用規約の第5条</a>(英語)`,
        `不正な利用などのときは、Takoserverがアカウントを止めることがあります。<a href="/terms#fair-use">利用規約の第6条</a>(英語)。${suspended.ja}`,
      ],
    },
  },
  {
    id: "deploy",
    title: { en: "Installing and updating an app", ja: "アプリのインストールと更新" },
    before: {
      en: [
        "When an install or update fails at one of these limits, the version that was running before keeps running.",
      ],
      ja: [
        "この表の上限でインストールや更新が失敗しても、それまで動いていた版はそのまま動きます。",
      ],
    },
    tables: [
      {
        rows: [
          {
            en: [
              "Code of one app",
              `${size(app.codeBytes)} in up to ${n(app.files)} files`,
              `It fails with ${code("quota_exceeded")}. Make the code smaller, or move pictures and other fixed files to the static files.`,
            ],
            ja: [
              "1つのアプリのコード",
              `合計${size(app.codeBytes)}、${n(app.files)}ファイルまで`,
              `${code("quota_exceeded")}で失敗します。コードを小さくするか、画像などの変わらないファイルを静的ファイルに移してください。`,
            ],
          },
          {
            en: [
              "Static files of one app",
              `${size(app.staticBytes)} in up to ${n(app.files)} files, with up to ${size(app.fileBytes)} for one file`,
              `It fails with ${code("artifact_integrity_failed")}. Put larger files in a bucket.`,
            ],
            ja: [
              "1つのアプリの静的ファイル",
              `合計${size(app.staticBytes)}、${n(app.files)}ファイルまで。1ファイルは${size(app.fileBytes)}まで`,
              `${code("artifact_integrity_failed")}で失敗します。大きなファイルはバケットに置いてください。`,
            ],
          },
          {
            en: [
              "The list of files (manifest)",
              size(app.fileListBytes),
              `It fails with ${code("artifact_integrity_failed")}. Use fewer files or shorter names.`,
            ],
            ja: [
              "ファイルの一覧(マニフェスト)",
              size(app.fileListBytes),
              `${code("artifact_integrity_failed")}で失敗します。ファイルの数を減らすか、名前を短くしてください。`,
            ],
          },
          {
            en: [
              "Kinds of code files",
              [".js", ".mjs", ".wasm", ".json"].map(code).join(" "),
              `Every other file needs a ${code("moduleType")} in the list of files: ${moduleTypes.slice(0, -1).join(", ")} or ${moduleTypes.at(-1)}. Without it the install fails with ${code("invalid_bundle")}. Import a JSON file without ${code('with { type: "json" }')}.`,
            ],
            ja: [
              "コードに含めるファイルの種類",
              [".js", ".mjs", ".wasm", ".json"].map(code).join(" "),
              `そのほかのファイルは、ファイルの一覧で${code("moduleType")}を指定してください。使える値は${moduleTypes.join("、")}です。指定がないと${code("invalid_bundle")}で失敗します。JSONは${code('with { type: "json" }')}を付けずに読み込んでください。`,
            ],
          },
          {
            en: [
              "A name that code files cannot have",
              code("metadata"),
              `The upload uses this name for its own settings, in any letter case. A file ${code("metadata.json")} or ${code("lib/metadata")} is fine. The install fails with ${code("invalid_bundle")}. Rename the file.`,
            ],
            ja: [
              "コードのファイルに使えない名前",
              code("metadata"),
              `大文字と小文字に関係なく、アップロードの設定がこの名前を使います。${code("metadata.json")}や${code("lib/metadata")}は使えます。${code("invalid_bundle")}で失敗するので、ファイルの名前を変えてください。`,
            ],
          },
          {
            en: [
              "The address of your files",
              "Public, HTTPS, without a redirect",
              `We download the files from the address that you give. If it does not answer directly, the install fails with ${code("artifact_fetch_failed")}. Correct the address and install again.`,
            ],
            ja: [
              "ファイルの置き場所",
              "公開されたHTTPSのアドレスで、転送(リダイレクト)をしないもの",
              `指定されたアドレスからファイルを取得します。直接取得できないと${code("artifact_fetch_failed")}で失敗します。アドレスを直してから、もう一度インストールしてください。`,
            ],
          },
          {
            en: [
              "Variables",
              `${n(app.vars)}, with up to ${n(app.varBytes)} bytes each`,
              refusedAtOnce.en,
            ],
            ja: ["変数", `${n(app.vars)}個、1個は${n(app.varBytes)}バイトまで`, refusedAtOnce.ja],
          },
          {
            en: [
              "Secrets",
              `${n(app.secrets)}, with up to ${n(app.secretBytes)} bytes each`,
              refusedAtOnce.en,
            ],
            ja: [
              "シークレット",
              `${n(app.secrets)}個、1個は${n(app.secretBytes)}バイトまで`,
              refusedAtOnce.ja,
            ],
          },
          {
            en: [
              "Variables and secrets together",
              n(app.texts),
              `It fails with ${code("quota_exceeded")}. A secret above ${n(app.textBytes)} bytes counts more than once: once for each started ${n(app.textBytes)} bytes, so at most ${Math.ceil(app.secretBytes / app.textBytes)} times.`,
            ],
            ja: [
              "変数とシークレットの合計",
              `${n(app.texts)}個`,
              `${code("quota_exceeded")}で失敗します。${n(app.textBytes)}バイトを超えるシークレットは、${n(app.textBytes)}バイトごとに1個と数えます。最大で${Math.ceil(app.secretBytes / app.textBytes)}個分です。`,
            ],
          },
          {
            en: [
              "Data stores that one app uses",
              `${n(app.databases)} databases, and ${n(app.stores)} KV stores, buckets and queues together`,
              `It fails with ${code("invalid_bundle")}. Split the app, or keep more than one kind of data in the same store.`,
            ],
            ja: [
              "1つのアプリから使うデータの保存先",
              `データベースは${n(app.databases)}個、KV、バケット、キューは合わせて${n(app.stores)}個`,
              `${code("invalid_bundle")}で失敗します。アプリを分けるか、1つの保存先に何種類かのデータをまとめてください。`,
            ],
          },
          {
            en: [
              `Compatibility flags (${code("compatibilityFlags")})`,
              flags.join(" "),
              `No other flag works. ${refusedAtOnce.en}`,
            ],
            ja: [
              `互換性フラグ(${code("compatibilityFlags")})`,
              flags.join(" "),
              `そのほかのフラグは使えません。${refusedAtOnce.ja}`,
            ],
          },
          {
            en: [
              "Builds and installs that we run for you, for example from Takosumi",
              `${app.buildMinutes} minutes for one run, one run at a time`,
              "A longer run is stopped and fails. Make the build shorter, or build somewhere else and install the result. A second run is refused until the first one has ended.",
            ],
            ja: [
              "Takoserverが代わりに行うビルドとインストール(Takosumiからの実行など)",
              `1回${app.buildMinutes}分、同時に1件`,
              "時間を超えると止まり、失敗になります。ビルドを短くするか、ほかの場所でビルドした結果をインストールしてください。1件目が終わるまで、2件目は断られます。",
            ],
          },
        ],
      },
    ],
  },
  {
    id: "request",
    title: { en: "Requests to your app", ja: "アプリへのリクエスト" },
    before: {
      en: [
        "CPU time is the time in which your code computes. Waiting for a database or another site does not count.",
      ],
      ja: [
        "CPU時間は、コードが計算している時間です。データベースやほかのサイトの返事を待つ時間は含みません。",
      ],
    },
    tables: [
      {
        rows: [
          {
            en: [
              "CPU time of one request",
              `At most ${request.cpuSeconds} seconds`,
              `The request ends with an error and is charged. It can end a little after the limit. You pay for the time that was measured, at most ${request.chargedCpuSeconds} seconds for one run. Your Worker shows its exact limit as ${code("observed.capabilities.cpuLimitMs")}.`,
            ],
            ja: [
              "1回のCPU時間",
              `最大${request.cpuSeconds}秒`,
              `リクエストはエラーで終わり、料金がかかります。上限を少し過ぎてから終わることもあります。料金は測った時間で計算し、1回につき最大${request.chargedCpuSeconds}秒分です。正確な上限は、Workerの${code("observed.capabilities.cpuLimitMs")}で確認できます。`,
            ],
          },
          {
            en: [
              "Calls that one request makes to databases, storage and other sites",
              `At most ${n(request.subrequests)}`,
              `Each further call fails, one to your own data with ${code("too_many_calls")}. Nothing of that call is done, and your code can handle the error. The exact value is ${code("observed.capabilities.subrequestLimit")}.`,
            ],
            ja: [
              "1回のリクエストから行う、データベース、保存先、ほかのサイトへの呼び出し",
              `最大${n(request.subrequests)}回`,
              `それを超えた呼び出しは行われず、失敗します。自分の保存先への呼び出しなら、エラーは${code("too_many_calls")}です。エラーはコードの中で処理できます。正確な値は${code("observed.capabilities.subrequestLimit")}で確認できます。`,
            ],
          },
          {
            en: [
              "Memory",
              `${request.memoryMb} MB for each running copy of your app`,
              "That copy is stopped and a new one starts. Requests that it was answering can fail, and they are charged. Pass large files on in pieces (as a stream) instead of reading them whole.",
            ],
            ja: [
              "メモリ",
              `動いているアプリ1つにつき${request.memoryMb} MB`,
              "そのアプリの実行は止まり、新しく起動し直します。処理中だったリクエストは失敗することがあり、料金がかかります。大きなファイルは全体を読み込まず、少しずつ(ストリームで)渡してください。",
            ],
          },
          {
            en: [
              "Uploads to your app",
              "No limit of our own",
              "A very large upload can be refused with status 413 before it reaches your app. Send large files in several parts.",
            ],
            ja: [
              "アプリへのアップロード",
              "Takoserverとしての上限はありません",
              "とても大きなアップロードは、アプリに届く前にステータス413で断られることがあります。大きなファイルはいくつかに分けて送ってください。",
            ],
          },
          {
            en: [
              "Requests to one app",
              `${n(request.perHour)} an hour`,
              "Visitors get status 503 until the next full hour. Your monthly limit is normally reached first.",
            ],
            ja: [
              "1つのアプリへのリクエスト",
              `1時間に${n(request.perHour)}回`,
              "次の正時まで、アクセスした人にはステータス503が返ります。通常は、先に月間上限に達します。",
            ],
          },
          {
            en: [
              "Free answers of an app that has only static files, such as a missing page",
              `${n(request.freeStaticPerHour)} an hour`,
              "Visitors can get status 503 until the next full hour.",
            ],
            ja: [
              "静的ファイルだけのアプリが返す無料の応答(ページがないときなど)",
              `1時間に${n(request.freeStaticPerHour)}回`,
              "次の正時まで、アクセスした人にステータス503が返ることがあります。",
            ],
          },
          {
            en: [
              "A WebSocket that your Worker holds itself",
              "The CPU time and the calls of one request, for as long as it is open",
              "The connection ends. An Actor can hold connections for longer, because each message gets its own CPU time.",
            ],
            ja: [
              "Workerが自分で持つWebSocketの接続",
              "つながっている間の合計で、1回のリクエストと同じCPU時間と呼び出しの回数",
              "接続が切れます。長くつなぐときはActorで受けてください。メッセージごとにCPU時間を使えます。",
            ],
          },
          {
            en: [
              "Connections and streams during an update of the app",
              "WebSockets of an Actor end at once, and a stream within 35 minutes",
              "Let your app connect again when that happens.",
            ],
            ja: [
              "アプリを更新するときの、接続とストリーム",
              "ActorのWebSocketはその場で、ストリームは35分以内に切れます",
              "切れたらつなぎ直すように、アプリを作ってください。",
            ],
          },
          {
            en: [
              `Headers that start with ${code("x-takoserver-")}`,
              "Reserved",
              "They are removed from requests and answers. Use another name.",
            ],
            ja: [
              `${code("x-takoserver-")}で始まるヘッダー`,
              "使えません",
              "リクエストと応答の両方から取り除かれます。別の名前を使ってください。",
            ],
          },
        ],
      },
    ],
  },
  {
    id: "databases",
    title: { en: "Databases", ja: "データベース" },
    before: {
      en: [
        "A batch is a group of SQL statements that run together or not at all. Except for the size of a result, we check these limits before anything runs, and a refused call is free.",
      ],
      ja: [
        "バッチは、まとめて実行するSQLです。すべて成功するか、何も変わらないかのどちらかになります。結果の大きさを除いて、上限は実行の前に確認します。断られた操作に料金はかかりません。",
      ],
    },
    tables: [
      {
        rows: [
          {
            en: [
              "Size of one database",
              `${database.sizeGb} GB`,
              "Statements that add data fail. Delete data that you no longer need, or use a second database.",
            ],
            ja: [
              "1つのデータベースの大きさ",
              `${database.sizeGb} GB`,
              "データを増やすSQLが失敗します。不要なデータを削除するか、データベースを分けてください。",
            ],
          },
          {
            en: [
              "One batch",
              `${n(database.batchStatements)} statements and ${size(database.batchSqlBytes)} of SQL text`,
              `Refused with ${code("too_many_statements")} or ${code("batch_sql_too_large")}. Use more than one batch.`,
            ],
            ja: [
              "1回のバッチ",
              `SQLは${n(database.batchStatements)}件、文字の合計は${size(database.batchSqlBytes)}`,
              `${code("too_many_statements")}または${code("batch_sql_too_large")}で断られます。バッチを分けてください。`,
            ],
          },
          {
            en: [
              "One statement",
              `${n(database.statementBytes)} bytes and ${n(database.parameters)} parameters`,
              `Refused with ${code("sql_too_large")} or ${code("too_many_parameters")}. Split the statement.`,
            ],
            ja: [
              "1件のSQL",
              `${n(database.statementBytes)}バイト、パラメーターは${n(database.parameters)}個`,
              `${code("sql_too_large")}または${code("too_many_parameters")}で断られます。SQLを分けてください。`,
            ],
          },
          {
            en: [
              "One call, with its parameters",
              size(database.callBytes),
              `Refused with ${code("request_too_large")} or ${code("params_too_large")}. Write in smaller steps, and keep large files in a bucket.`,
            ],
            ja: [
              "1回の操作(パラメーターを含む)",
              size(database.callBytes),
              `${code("request_too_large")}または${code("params_too_large")}で断られます。少しずつ書き込んでください。大きなファイルはバケットに保存してください。`,
            ],
          },
          {
            en: [
              "One result",
              size(database.resultBytes),
              `The call fails with ${code("result_too_large")} and is charged. If it changed data, the change is saved and the error says so. Do not repeat it. Read fewer rows at once.`,
            ],
            ja: [
              "1回の結果",
              size(database.resultBytes),
              `${code("result_too_large")}で失敗し、料金がかかります。データを変更するSQLだった場合、変更は保存されていて、エラーにもそう書かれています。同じ操作をくり返さないでください。一度に読む行を減らしてください。`,
            ],
          },
          {
            en: [
              "Calls to one database at the same time",
              `${n(database.parallel)}, and ${n(database.waiting)} more wait for up to ${database.waitSeconds} seconds`,
              `More are refused with ${code("capacity_unavailable")} and status 429. They did not run. Try again shortly. While an update changes the tables, all calls wait. ${busy.en}`,
            ],
            ja: [
              "1つのデータベースへの同時の操作",
              `${n(database.parallel)}件。さらに${n(database.waiting)}件が最長${database.waitSeconds}秒待ちます`,
              `それを超えると${code("capacity_unavailable")}とステータス429で断られます。実行はされていません。少し待ってからやり直してください。アプリの更新で表の構成を変えている間は、すべての操作が順番を待ちます。${busy.ja}`,
            ],
          },
          {
            en: [
              "Running time of SQL that fails",
              `${n(database.failedSeconds)} seconds a day for one account`,
              `Failed SQL is free, so its time is limited. All databases of the account refuse SQL until 00:00 UTC. ${failedSql.en}`,
            ],
            ja: [
              "失敗したSQLの実行時間",
              `1つのアカウントで1日${n(database.failedSeconds)}秒`,
              `失敗したSQLは無料のため、時間に上限があります。00:00 UTCまで、アカウントのすべてのデータベースがSQLを断ります。${failedSql.ja}`,
            ],
          },
          {
            en: [
              "One file that changes the tables (migration)",
              `${database.migrationMinutes} minutes`,
              `It fails and the file changes nothing. Split the file. The files before it stay applied.`,
            ],
            ja: [
              "表の構成を変えるファイル(マイグレーション)1つ",
              `${database.migrationMinutes}分`,
              "失敗し、そのファイルによる変更は残りません。ファイルを分けてください。それより前に適用したファイルはそのまま残ります。",
            ],
          },
        ],
      },
    ],
    after: {
      en: [
        `Some older databases accept only ${n(database.earlierBatchStatements)} statements and ${size(database.earlierBatchSqlBytes)} of SQL text in one batch. This ends when an app that uses the database is installed or updated again.`,
      ],
      ja: [
        `以前に作成したデータベースには、1回のバッチが${n(database.earlierBatchStatements)}件、${size(database.earlierBatchSqlBytes)}までのものがあります。そのデータベースを使うアプリをもう一度インストールするか更新すると、表のとおりになります。`,
      ],
    },
  },
  {
    id: "storage",
    title: { en: "KV stores and buckets", ja: "KVとバケット" },
    before: {
      en: [
        "A KV store keeps small values under a name, the key. A bucket keeps files, which are called objects.",
      ],
      ja: [
        "KVは、名前(キー)を付けて小さな値を保存する場所です。バケットは、ファイル(オブジェクト)を保存する場所です。",
      ],
    },
    tables: [
      {
        title: { en: "Both", ja: "共通" },
        rows: [
          {
            en: [
              "Space in one KV store or bucket",
              `A fixed size. Ask ${SUPPORT} for the current value.`,
              `Writing fails with ${code("storage_limit_exceeded")}. Reading and deleting still work. Delete what you no longer need, or use a second store. ${full.en}`,
            ],
            ja: [
              "1つのKVまたはバケットの容量",
              `決まった大きさがあります。現在の値は${SUPPORT}へお問い合わせください。`,
              `書き込みが${code("storage_limit_exceeded")}で失敗します。読み取りと削除はできます。不要なものを削除するか、保存先を分けてください。${full.ja}`,
            ],
          },
          {
            en: [
              "Calls to one KV store, bucket or queue at the same time",
              `${n(store.parallel)}, and ${n(store.waiting)} more wait for up to ${store.waitSeconds} seconds`,
              `More are refused with ${code("storage_busy")} and status 429. They did not run. Waiting uploads of one account can hold ${size(store.waitingBytes)} together. After ${store.invalidCalls} invalid calls in ${store.invalidSeconds} seconds, a store runs only ${store.invalidParallel} at once until the ${store.invalidSeconds} seconds end. ${busy.en}`,
            ],
            ja: [
              "1つのKV、バケット、キューへの同時の操作",
              `${n(store.parallel)}件。さらに${n(store.waiting)}件が最長${store.waitSeconds}秒待ちます`,
              `それを超えると${code("storage_busy")}とステータス429で断られます。実行はされていません。順番を待つ書き込みの内容は、1つのアカウントで合計${size(store.waitingBytes)}までです。指定に誤りのある操作が${store.invalidSeconds}秒に${store.invalidCalls}回届くと、その${store.invalidSeconds}秒が終わるまで、同時に処理するのは${store.invalidParallel}件になります。${busy.ja}`,
            ],
          },
          {
            en: [
              "Names in one list",
              n(store.list),
              "The answer contains a mark for the next page. Use it to read on.",
            ],
            ja: [
              "1回の一覧で返る名前",
              `${n(store.list)}件`,
              "応答に含まれる続きの目印(カーソル)を使って、残りを読み込めます。",
            ],
          },
        ],
      },
      {
        title: { en: "KV stores", ja: "KV" },
        rows: [
          {
            en: [
              "One value",
              size(store.kvValueBytes),
              `${notStored.en} Use a bucket for larger values. The price counts each started ${size(store.kvStepBytes)}.`,
            ],
            ja: [
              "1つの値",
              size(store.kvValueBytes),
              `${notStored.ja}大きな値にはバケットを使ってください。料金は${size(store.kvStepBytes)}ごとに数えます。`,
            ],
          },
          {
            en: [
              "Large values of one KV store at the same time",
              `${size(store.kvHeldBytes)} together`,
              "Further calls wait, as in the table above. A value counts until your app has received it, so a slow reader makes others wait. If it stops reading, its value can end early. The read then fails, and your app can repeat it.",
            ],
            ja: [
              "1つのKVで同時に扱える大きな値",
              `合計${size(store.kvHeldBytes)}`,
              "それを超える操作は、上の表と同じように順番を待ちます。アプリが受け取り終わるまでが1件なので、受け取りが遅いとほかの操作も待ちます。受け取りが止まった値は、途中で終わることがあります。その読み取りは失敗するので、やり直してください。",
            ],
          },
          {
            en: [
              "Key, and extra information (metadata)",
              `${n(store.kvKeyBytes)} bytes, and ${n(store.kvMetadataBytes)} bytes`,
              notStored.en,
            ],
            ja: [
              "キーと、付加情報(メタデータ)",
              `キーは${n(store.kvKeyBytes)}バイト、付加情報は${n(store.kvMetadataBytes)}バイト`,
              notStored.ja,
            ],
          },
          {
            en: [
              "Time until a value expires",
              `At least ${store.kvExpirySeconds} seconds`,
              notStored.en,
            ],
            ja: ["値の有効期限", `${store.kvExpirySeconds}秒以上先`, notStored.ja],
          },
          {
            en: [
              "Time until a change is visible",
              "Not fixed",
              "Visitors in other places can see the old value for a short time. Use a database or an Actor when every reader must see the newest value.",
            ],
            ja: [
              "変更が反映されるまでの時間",
              "決まっていません",
              "場所によっては、しばらく古い値が見えることがあります。必ず最新の値を読む必要がある場合は、データベースかActorを使ってください。",
            ],
          },
        ],
      },
      {
        title: { en: "Buckets", ja: "バケット" },
        rows: [
          {
            en: [
              "One object",
              `Tested up to ${size(store.objectTestedBytes)}. At most ${size(store.objectBytes)}.`,
              `${notStored.en} The size must be known when the upload starts. Otherwise the limit is ${size(store.objectUnknownBytes)}, or ${size(store.objectConditionalBytes)} if the upload has a condition.`,
            ],
            ja: [
              "1つのオブジェクト",
              `動作を確認しているのは${size(store.objectTestedBytes)}まで。上限は${size(store.objectBytes)}`,
              `${notStored.ja}書き込みを始めるときに大きさが分かっている必要があります。分からない場合の上限は${size(store.objectUnknownBytes)}で、条件付きの書き込みでは${size(store.objectConditionalBytes)}です。`,
            ],
          },
          {
            en: [
              "Key, and extra information (custom metadata)",
              `${n(store.bucketKeyBytes)} bytes, and ${n(store.bucketMetadataBytes)} bytes`,
              notStored.en,
            ],
            ja: [
              "キーと、付加情報(カスタムメタデータ)",
              `キーは${n(store.bucketKeyBytes)}バイト、付加情報は${n(store.bucketMetadataBytes)}バイト`,
              notStored.ja,
            ],
          },
          {
            en: [
              "Objects deleted in one call",
              n(store.bucketDelete),
              "The call fails and deletes nothing. Use more than one call.",
            ],
            ja: [
              "1回の操作で削除するオブジェクト",
              `${n(store.bucketDelete)}個`,
              "操作は失敗し、何も削除されません。何回かに分けてください。",
            ],
          },
        ],
      },
    ],
  },
  {
    id: "queues",
    title: { en: "Queues", ja: "キュー" },
    before: {
      en: [
        "An app sends messages to a queue, and an app receives them later. A message can arrive more than once, and the order is not fixed.",
      ],
      ja: [
        "キューに送ったメッセージは、あとでアプリが受け取って処理します。同じメッセージが2回以上届くことがあり、届く順番も決まっていません。",
      ],
    },
    tables: [
      {
        rows: [
          {
            en: ["One message", size(queue.messageBytes), sentAgain.en],
            ja: ["1件のメッセージ", size(queue.messageBytes), sentAgain.ja],
          },
          {
            en: [
              "Messages sent together",
              `${n(queue.sendMessages)}, with ${size(queue.sendBytes)} in total`,
              sentAgain.en,
            ],
            ja: [
              "まとめて送るメッセージ",
              `${n(queue.sendMessages)}件、合計${size(queue.sendBytes)}`,
              sentAgain.ja,
            ],
          },
          {
            en: [
              "Messages waiting in one queue",
              `About ${n(queue.waiting)}, or ${queue.waitingGb} GB`,
              `Sending is refused with ${code("queue_backlog_limit_exceeded")} and status 429. It works again when fewer messages wait. ${queueFull.en}`,
            ],
            ja: [
              "1つのキューで待っているメッセージ",
              `約${n(queue.waiting)}件、または${queue.waitingGb} GB`,
              `新しい送信は${code("queue_backlog_limit_exceeded")}とステータス429で断られます。待っているメッセージが減ると、また送れます。${queueFull.ja}`,
            ],
          },
          {
            en: [
              "How long a message waits (retention)",
              `${queue.retentionSeconds.least} seconds to ${days(queue.retentionSeconds.most)} days. Without a setting, ${days(queue.retentionSeconds.usual)} days.`,
              "Then the message is deleted, also while your app is stopped. It cannot be restored, and waiting messages cannot be exported.",
            ],
            ja: [
              "メッセージの保持期間",
              `${queue.retentionSeconds.least}秒〜${days(queue.retentionSeconds.most)}日。設定しない場合は${days(queue.retentionSeconds.usual)}日`,
              "期間を過ぎたメッセージは、アプリが止まっている間でも削除されます。元には戻せません。待っているメッセージは書き出しの対象外です。",
            ],
          },
          {
            en: [
              "Delay before the first delivery, and before another attempt",
              `Up to ${queue.delayHours} hours`,
              "A longer delay is refused.",
            ],
            ja: [
              "最初に届けるまで、または再試行までの待ち時間",
              `最長${queue.delayHours}時間`,
              "それより長い指定は断られます。",
            ],
          },
          {
            en: [
              "Messages delivered together",
              `Up to ${n(queue.batch.most)}. Without a setting, ${queue.batch.usual}.`,
              `${consumerSetting.en} We wait up to ${queue.batchWaitSeconds.most} seconds to fill a group, or ${queue.batchWaitSeconds.usual} without a setting.`,
            ],
            ja: [
              "まとめて届けるメッセージ",
              `最大${n(queue.batch.most)}件。設定しない場合は${queue.batch.usual}件`,
              `${consumerSetting.ja}まとまるまで待つ時間は最長${queue.batchWaitSeconds.most}秒で、設定しない場合は${queue.batchWaitSeconds.usual}秒です。`,
            ],
          },
          {
            en: [
              "New attempts after a failure",
              `Up to ${n(queue.retries.most)}. Without a setting, ${queue.retries.usual}.`,
              "Then the message moves to the queue for failed messages (dead-letter queue), if you set one. Otherwise it is deleted.",
            ],
            ja: [
              "失敗したあとの再試行",
              `最大${n(queue.retries.most)}回。設定しない場合は${queue.retries.usual}回`,
              "すべて失敗したメッセージは、失敗用のキュー(デッドレターキュー)を設定していればそこへ移ります。設定がなければ削除されます。",
            ],
          },
          {
            en: [
              "Receivers of one queue",
              "1",
              "A second one is refused with status 409. One app can receive from several queues.",
            ],
            ja: [
              "1つのキューを受け取る設定",
              "1つ",
              "2つ目は断られ、ステータス409が返ります。1つのアプリが、いくつものキューを受け取ることはできます。",
            ],
          },
          {
            en: [
              "One run that handles messages",
              `${background.runMinutes} minutes, with the same CPU time as a request`,
              "The run is stopped, and its messages are tried again.",
            ],
            ja: [
              "メッセージを処理する1回の実行",
              `${background.runMinutes}分。CPU時間の上限は通常のリクエストと同じ`,
              "実行は止まり、メッセージは再試行されます。",
            ],
          },
        ],
      },
    ],
    after: {
      en: [
        `While your app is stopped, for example at the monthly limit, its messages wait in the queue. An attempt in which your code did not run does not count. Delivery starts again by itself when the app can run. Usually that is within ${queue.lookAgainMinutes} minutes, and after a long stop within ${queue.lookAgainHours} hours.`,
      ],
      ja: [
        `月間上限などでアプリが止まっている間、メッセージはキューで待ちます。コードを実行できなかった分は、試行の回数に数えません。アプリが動けるようになると、自動で配達を再開します。通常は${queue.lookAgainMinutes}分以内、長く止まっていた場合は${queue.lookAgainHours}時間以内です。`,
      ],
    },
  },
  {
    id: "schedules",
    title: { en: "Schedules", ja: "定期実行" },
    tables: [
      {
        rows: [
          {
            en: [
              "How often",
              "At most once a minute, in UTC",
              "A schedule has five fields: minute, hour, day, month and day of the week. Anything else is refused with status 422.",
            ],
            ja: [
              "実行の間隔",
              "1分に1回まで。時刻はUTC",
              "分、時、日、月、曜日の5つの項目で指定します。それ以外の書き方は断られ、ステータス422が返ります。",
            ],
          },
          {
            en: [
              "One run",
              `${background.runMinutes} minutes, with the same CPU time as a request`,
              "The run is stopped. The next one starts at its usual time.",
            ],
            ja: [
              "1回の実行",
              `${background.runMinutes}分。CPU時間の上限は通常のリクエストと同じ`,
              "実行は止まります。次の実行は予定どおりに始まります。",
            ],
          },
          {
            en: [
              "Runs that failed or were missed",
              "Not repeated",
              "A run is missed when your app is stopped at that minute. For work that must not be lost, let the schedule send a message to a queue, or store in a database what is done.",
            ],
            ja: [
              "失敗した実行と、行われなかった実行",
              "やり直しません",
              "予定の時刻にアプリが止まっていると、その回は行われません。必ず行う処理は、キューに送るか、どこまで終わったかをデータベースに記録してください。",
            ],
          },
        ],
      },
    ],
  },
  {
    id: "actors",
    title: { en: "Actors", ja: "Actor" },
    before: {
      en: [
        "An Actor is a small part of an app that keeps its own data. It can also run without a visitor.",
      ],
      ja: [
        "Actorは、自分のデータを持って動く、アプリの小さな部品です。アクセスがなくても動くことがあります。",
      ],
    },
    tables: [
      {
        rows: [
          {
            en: [
              "Use of an app with Actors",
              "What is left of your monthly limit",
              `When the limit no longer covers the use, we stop the whole app, because Actors can run without a visitor. We check every hour and start the app again when the limit covers it. If a larger amount stayed uncovered, it starts only in the next calendar month. ${actorStopped.en}`,
            ],
            ja: [
              "Actorを使うアプリの利用",
              "月間上限の残りの範囲",
              `Actorはアクセスがなくても動くため、上限でまかなえなくなると、アプリ全体を止めます。1時間ごとに確認し、まかなえるようになると再開します。まかなえなかった額が大きい場合は、翌月(UTC)まで再開しません。${actorStopped.ja}`,
            ],
          },
          {
            en: [
              "Kinds of Actors in one app",
              n(app.actorClasses),
              `The install fails with ${code("invalid_bundle")}.`,
            ],
            ja: [
              "1つのアプリのActorの種類",
              `${n(app.actorClasses)}種類`,
              `インストールが${code("invalid_bundle")}で失敗します。`,
            ],
          },
          {
            en: [
              "Adding or removing a kind of Actor in an app that runs",
              "Not possible",
              "The update fails and the app keeps running. Install a second app for a new kind of Actor.",
            ],
            ja: [
              "動いているアプリのActorの種類を増減すること",
              "できません",
              "更新は失敗し、アプリはそのまま動きます。新しい種類のActorには、別のアプリをインストールしてください。",
            ],
          },
          {
            en: [
              "Updating an app with Actors",
              "The app closes for a moment",
              `Visitors get status 503 until the new version answers. Usually this takes seconds, and at most about ${Math.ceil(actor.updateSeconds / 60)} minutes.`,
            ],
            ja: [
              "Actorを使うアプリの更新",
              "アプリが短い間止まります",
              `新しい版が動き始めるまで、アクセスした人にはステータス503が返ります。ふつうは数秒、長くても約${Math.ceil(actor.updateSeconds / 60)}分です。`,
            ],
          },
          {
            en: [
              "Export of the data of one Actor",
              size(actor.exportBytes),
              "The export of a larger Actor fails. Its data stays and your app can still read it. Let your app write such data to a bucket.",
            ],
            ja: [
              "1つのActorのデータの書き出し",
              size(actor.exportBytes),
              "それより大きいActorの書き出しは失敗します。データは残っていて、アプリからは読めます。大きなデータは、アプリからバケットに書き出してください。",
            ],
          },
          {
            en: [
              "Time until a new Actor is in the list for an export",
              "Usually 3 to 7 minutes",
              "Before that, the list does not show the Actor. An export by its ID works at once.",
            ],
            ja: [
              "新しいActorが書き出しの一覧に出るまでの時間",
              "ふつう3〜7分",
              "それまで一覧には出ません。IDを指定すれば、すぐに書き出せます。",
            ],
          },
          {
            en: [
              "Alarms of one Actor",
              "1",
              "A new alarm replaces the earlier one. An alarm that became due while the app was stopped rings when the app runs again.",
            ],
            ja: [
              "1つのActorのアラーム",
              "1つ",
              "新しく設定すると、前のアラームと置き換わります。アプリが止まっている間に時刻を過ぎたアラームは、再開したあとに鳴ります。",
            ],
          },
        ],
      },
    ],
  },
  {
    id: "charges",
    title: { en: "What is charged and what is not", ja: "料金がかかるもの、かからないもの" },
    before: {
      en: [
        `The prices are on your <a href="{account}">account page</a>. The <a href="/terms#billing">terms</a> apply. This is how we count.`,
      ],
      ja: [
        `料金は<a href="{account}">アカウントの画面</a>で確認できます。<a href="/terms#billing">利用規約</a>(英語)が適用されます。ここでは数え方を説明します。`,
      ],
    },
    lists: [
      {
        title: { en: "Charged", ja: "料金がかかるもの" },
        items: [
          {
            en: "Each request to your app, also for a static file, and the CPU time of your code.",
            ja: "アプリへのリクエスト(静的ファイルを含む)と、コードが使ったCPU時間。",
          },
          {
            en: "Runs that your code ends: with an error, or at the limit of CPU time or memory. Also requests that the visitor cancelled.",
            ja: "コードが原因で終わった実行。エラーのほか、CPU時間やメモリの上限に達した場合も含みます。アクセスした人が途中でやめたリクエストも同じです。",
          },
          {
            en: `Queues: each message that you send, for each started ${size(queue.stepBytes)}. Each delivery of a message also counts as one request. This includes new attempts after your code failed.`,
            ja: `キューでは、送ったメッセージを${size(queue.stepBytes)}ごとに数えます。メッセージが届くたびに、1件を1リクエストと数えます。コードが失敗したあとの再試行も含みます。`,
          },
          {
            en: "Schedules: each run counts as one request, also when it fails because of your code.",
            ja: "定期実行は、1回を1リクエストと数えます。コードが原因で失敗した場合も含みます。",
          },
          {
            en: "Databases: the rows that completed SQL reads and writes, with a small minimum for each call. Changes of the tables count too.",
            ja: "データベースでは、完了したSQLが読み書きした行を数えます。1回の操作ごとに小さな最低量があります。表の構成の変更も含みます。",
          },
          {
            en: `KV stores and buckets: each call. A KV value counts once for each started ${size(store.kvStepBytes)}. For a write, the key and the metadata count as part of the value. Listing the keys of a KV store counts as writing.`,
            ja: `KVとバケットでは、操作の回数を数えます。KVの値は${size(store.kvStepBytes)}ごとに1回と数えます。書き込みでは、キーと付加情報の大きさも値に含めます。KVのキーの一覧は、書き込みとして数えます。`,
          },
          {
            en: "Stored data, for as long as it is stored, also while your apps are stopped.",
            ja: "保存しているデータ。アプリが止まっている間も、保存している期間の分がかかります。",
          },
          {
            en: "Actors: requests, CPU time, the time in memory, the rows that they read and write, and their stored data.",
            ja: "Actorでは、リクエスト、CPU時間、メモリ上で動いている時間、読み書きした行、保存しているデータ。",
          },
          {
            en: "Builds that we run for you: each started minute.",
            ja: "Takoserverが代わりに行うビルドは、1分単位(端数は切り上げ)。",
          },
        ],
      },
      {
        title: { en: "Free", ja: "料金がかからないもの" },
        items: [
          {
            en: "Runs that fail because of our service.",
            ja: "Takoserver側の原因で失敗した実行。",
          },
          {
            en: `Runs without a usage record, up to <a href="#account">${n(account.unrecorded.runs)} a day</a>. Then your code stops until 00:00 UTC.`,
            ja: `利用の記録が残らない実行。<a href="#account">1日${n(account.unrecorded.runs)}回</a>に達すると、コードは00:00 UTCまで止まります。`,
          },
          {
            en: `SQL that fails, up to <a href="#databases">${n(database.failedSeconds)} seconds a day</a>.`,
            ja: `失敗したSQL。実行時間は<a href="#databases">1日${n(database.failedSeconds)}秒</a>までです。`,
          },
          {
            en: `The CPU time of a run from a queue or a schedule, when the run succeeds and uses at most ${background.freeCpuMs} ms. For a queue this is ${background.busyFreeCpuMs} ms, if another queue run of your account started less than a second earlier. A run that uses more is charged for all of its CPU time. The run itself still counts as above.`,
            ja: `キューと定期実行のCPU時間のうち、成功し、${background.freeCpuMs}ミリ秒以内で終わった実行の分。キューでは、同じアカウントの直前のキューの実行から1秒たっていない場合、${background.busyFreeCpuMs}ミリ秒以内です。これを超えた実行では、CPU時間の全体に料金がかかります。実行の回数は、上のとおりに数えます。`,
          },
          {
            en: "Calls that we refuse at a limit before they run.",
            ja: "上限のために、実行の前に断った操作。",
          },
          {
            en: "Creating or changing a resource, when it fails.",
            ja: "失敗した、リソースの作成と変更。",
          },
        ],
      },
    ],
    after: {
      en: [
        `If you still have earlier prices, some steps can be smaller. KV values then count for each started ${size(store.kvEarlierStepBytes)}. ${newPrices.en}`,
      ],
      ja: [
        `以前の料金のままの契約では、数える単位が小さいことがあります。KVの値は${size(store.kvEarlierStepBytes)}ごとに数えます。${newPrices.ja}`,
      ],
    },
  },
  {
    id: "differences",
    title: {
      en: "Differences from Edge Forms 2.0.0",
      ja: "Edge Forms 2.0.0との違い",
    },
    before: {
      en: [
        `<a href="https://edge.forms.takoform.com">Takoform Edge Forms 2.0.0</a> is the open specification that Takoserver follows. This is what it allows and Takoserver Cloud does not do, or not yet.`,
      ],
      ja: [
        `<a href="https://edge.forms.takoform.com">Takoform Edge Forms 2.0.0</a>は、Takoserverが従う公開の仕様です。仕様にはあっても、Takoserver Cloudではできないこと、まだできないことをまとめます。`,
      ],
    },
    pairs: [
      [
        { en: "Size of the code", ja: "コードの大きさ" },
        {
          en: `The specification allows ${size(app.staticBytes)}. Here it is ${size(app.codeBytes)}.`,
          ja: `仕様では${size(app.staticBytes)}まで、ここでは${size(app.codeBytes)}までです。`,
        },
      ],
      [
        { en: "Variables and secrets", ja: "変数とシークレット" },
        {
          en: `The specification allows ${n(app.vars)} variables and names no common limit with secrets. Here both share ${n(app.texts)} places, and a long secret takes several.`,
          ja: `仕様では変数だけで${n(app.vars)}個まで使え、シークレットとの合計に決まりはありません。ここでは合わせて${n(app.texts)}個で、長いシークレットは何個分かに数えます。`,
        },
      ],
      [
        { en: "Data stores of one app", ja: "1つのアプリの保存先" },
        {
          en: `The specification sets no number. Here it is ${n(app.databases)} databases, and ${n(app.stores)} KV stores, buckets and queues together. Each can have only one name in an app.`,
          ja: `仕様に数の決まりはありません。ここではデータベースは${n(app.databases)}個、KV、バケット、キューは合わせて${n(app.stores)}個です。同じ保存先に、1つのアプリの中で2つの名前は付けられません。`,
        },
      ],
      [
        {
          en: "Custom domains, and containers",
          ja: "独自ドメインとコンテナ",
        },
        {
          en: `Not offered yet. ${FORMS}The kinds of resources that you can create now</a>`,
          ja: `まだ提供していません。${FORMS}現在作成できるリソースの種類</a>`,
        },
      ],
      [
        { en: "Actors of an app that runs", ja: "動いているアプリのActor" },
        {
          en: "The specification lets an update add or remove kinds of Actors. Here the update fails.",
          ja: "仕様では、更新のときにActorの種類を増減できます。ここでは更新が失敗します。",
        },
      ],
      [
        { en: "Export of an Actor", ja: "Actorの書き出し" },
        {
          en: `The specification sets no limit. Here it is ${size(actor.exportBytes)} for one Actor.`,
          ja: `仕様に上限はありません。ここでは1つのActorにつき${size(actor.exportBytes)}までです。`,
        },
      ],
      [
        { en: "List of stored Actors", ja: "保存しているActorの一覧" },
        {
          en: "The specification asks for every Actor with stored data. Here a new Actor is in the list only after some minutes.",
          ja: "仕様は、データを保存しているActorをすべて返すことを求めています。ここでは、新しいActorが一覧に出るまで数分かかります。",
        },
      ],
      [
        { en: "SQL in one batch", ja: "1回のバッチのSQL" },
        {
          en: `The specification asks for 100 statements of up to ${n(database.statementBytes)} bytes. Here more statements fit, but their text together is at most ${size(database.batchSqlBytes)}.`,
          ja: `仕様は、1件${n(database.statementBytes)}バイトまでのSQLを100件受け付けることを求めています。ここでは件数は多く送れますが、文字の合計は${size(database.batchSqlBytes)}までです。`,
        },
      ],
      [
        {
          en: "Optional parts that we do not offer",
          ja: "仕様で任意とされ、提供していないもの",
        },
        {
          en: `Compatibility flags other than <a href="#deploy">the four in the list</a>. Databases: ${code("withSession()")}, ${code("dump()")} and migrations outside a transaction (${code("transactional: false")}). KV: reading several keys at once, and a guarantee that every reader sees the newest value. ${code("cacheTtl")} has no effect. Buckets: uploads in several parts (multipart) and signed links.`,
          ja: `<a href="#deploy">表の4つ</a>以外の互換性フラグ。データベースの${code("withSession()")}、${code("dump()")}、トランザクションの外で行うマイグレーション(${code("transactional: false")})。KVでは、複数のキーをまとめて読むことと、必ず最新の値が読める保証。${code("cacheTtl")}を指定しても効果はありません。バケットでは、分割アップロード(マルチパート)と署名付きのリンク。`,
        },
      ],
    ],
  },
];

const TEXT = {
  en: {
    title: "Limits of Takoserver Cloud",
    lede: "How much you can use, what happens when you reach a limit, and when it works again.",
    about: "Before you read",
    notes: [
      "These limits apply to Takoserver Cloud, the service that we run. On a server of your own, its operator sets the limits.",
      "Reaching a limit deletes nothing that you stored. Only messages in a queue still expire.",
      "When an app is stopped, visitors get an error, usually status 503.",
      "Some limits start again at 00:00 UTC. That is 09:00 in Japan.",
      "1 KiB is 1,024 bytes, 1 MiB is 1,024 KiB and 1 GiB is 1,024 MiB. MB and GB count in thousands.",
      `Text such as ${code("quota_exceeded")} is the code that your app or your installing tool shows.`,
    ],
    contents: "Contents",
    what: "What",
    limit: "Limit",
    at: "What happens there",
    other: "日本語",
  },
  ja: {
    title: "Takoserver Cloudの上限",
    lede: "使える量と、上限に達したときに起きること、元に戻る時期をまとめています。",
    about: "はじめに",
    notes: [
      "この上限は、私たちが運用するTakoserver Cloudのものです。自分で運用するサーバーの上限は、その運用者が決めます。",
      "上限に達しても、保存したデータは削除されません。ただし、キューのメッセージは期限が来ると消えます。",
      "アプリが止まっている間、アクセスした人にはエラー(多くはステータス503)が返ります。",
      "1日単位の上限は00:00 UTC、日本時間の午前9時に数え直します。",
      "1 KiBは1,024バイト、1 MiBは1,024 KiB、1 GiBは1,024 MiBです。MBとGBは1,000を単位に数えます。",
      `${code("quota_exceeded")}のような表記は、アプリやインストールに使うツールに表示されるコードです。`,
    ],
    contents: "目次",
    what: "項目",
    limit: "上限",
    at: "上限に達すると",
    other: "English",
  },
} as const;

/** Rows become blocks on a phone, so a table is never wider than the screen. */
const STYLE = `<style>
.limits { margin-top: 16px; }
.limits thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.limits th[scope="row"] { padding: 12px 12px 4px; font: 550 14px/1.6 var(--sans); }
.limits th, .limits td { overflow-wrap: anywhere; }
.limits .limit { padding: 8px 12px 0; border-bottom: 0; color: var(--ink-1); font-weight: 550; }
.doc-section h3 { margin-top: 28px; font-size: 17px; }
.doc-section a { overflow-wrap: anywhere; }
.limits a[href*="/problems/"] { white-space: nowrap; }
.contents { columns: 2; column-gap: 32px; }
.doc-section .contents li { margin: 0 0 6px; break-inside: avoid; }
@media (min-width: 640px) {
  .limits { table-layout: fixed; }
  .limits thead { position: static; width: auto; height: auto; overflow: visible; clip-path: none; }
  .limits th[scope="col"] { font: 550 13px/1.6 var(--sans); color: var(--ink-3); background: none; }
  .limits th:first-child { width: 21%; }
  .limits th:nth-child(2) { width: 21%; }
  .limits th[scope="row"] { padding: 10px 14px; }
  .limits .limit { padding: 10px 14px; border-bottom: 1px solid var(--line-1); }
}
@media (max-width: 480px) { .contents { columns: 1; } }
</style>`;

/** `/limits` follows the language of the browser. `/en` and `/ja` do not. */
export function limitsHtml(
  locale: Locale,
  options: StaticDocumentOptions & { readonly followBrowser?: boolean } = {},
): string {
  const text = TEXT[locale];
  const other = locale === "ja" ? "en" : "ja";
  const addresses = {
    "{account}": `${options.accountOrigin ?? "https://account.takoserver.com"}/account`,
    "{forms}": `${options.apiOrigin ?? "https://api.takoserver.com"}/takoform/v1/forms`,
  };
  const paragraphs = (lines: readonly string[] = []) =>
    lines.map((line) => `<p>${line}</p>`).join("\n");
  const list = (items: readonly string[], name = "") =>
    `<ul${name && ` class="${name}"`}>\n${items.map((item) => `<li>${item}</li>`).join("\n")}\n</ul>`;
  const heading = (title: Text | undefined) => (title ? `<h3>${title[locale]}</h3>\n` : "");
  const table = ({ title, rows }: Table) => `${heading(title)}<table class="spec-table limits">
<thead><tr><th scope="col">${text.what}</th><th scope="col">${text.limit}</th><th scope="col">${text.at}</th></tr></thead>
<tbody>
${rows
  .map((row) => row[locale])
  .map(
    ([name, limit, at]) =>
      `<tr><th scope="row">${name}</th><td class="limit">${limit}</td><td>${at}</td></tr>`,
  )
  .join("\n")}
</tbody>
</table>`;
  const pairs = (rows: NonNullable<Section["pairs"]>) => `<table class="spec-table limits">
<tbody>
${rows.map(([name, here]) => `<tr><th scope="row">${name[locale]}</th><td>${here[locale]}</td></tr>`).join("\n")}
</tbody>
</table>`;
  const section = (item: Section) => `
<section class="doc-section" id="${item.id}">
<h2>${item.title[locale]}</h2>
${[
  paragraphs(item.before?.[locale]),
  ...(item.tables ?? []).map(table),
  ...(item.lists ?? []).map(
    (part) => heading(part.title) + list(part.items.map((entry) => entry[locale])),
  ),
  item.pairs ? pairs(item.pairs) : "",
  paragraphs(item.after?.[locale]),
]
  .filter(Boolean)
  .join("\n")}
</section>`;
  const body = `
<section class="doc-section" id="about">
<h2>${text.about}</h2>
${list(text.notes)}
<nav aria-label="${text.contents}">
<h3>${text.contents}</h3>
${list(
  SECTIONS.map(({ id, title }) => `<a href="#${id}">${title[locale]}</a>`),
  "contents",
)}
</nav>
<p class="more"><a href="/${other}/limits" hreflang="${other}" lang="${other}">${text.other}</a></p>
</section>
${SECTIONS.map(section).join("\n")}`;
  return staticDocumentShell({
    locale,
    title: `${text.title} | Takoserver`,
    description: text.lede,
    canonicalPath: `/${locale}/limits`,
    heading: text.title,
    lede: text.lede,
    head: `${options.followBrowser ? preferJapanese("/ja/limits") : ""}${STYLE}`,
    body: Object.entries(addresses).reduce((html, [name, url]) => html.replaceAll(name, url), body),
    options,
  });
}
