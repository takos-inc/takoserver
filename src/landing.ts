/**
 * The page Takoserver shows a person who arrives without an application.
 *
 * One page, rendered in two places: the Host answers it at its own root (`/`),
 * and the apex (`takoserver.com`) serves it as static files. Writing it twice
 * would produce two descriptions of one product, and they would drift.
 *
 * Takoserver implements Takoform v1 (`takoform.com/v1`) and the Edge Forms 1.0.0
 * catalog with an active Settlement Profile. The separate Console SPA is
 * retired: account sign-in, organizations, USD wallet funding, API keys, and
 * CLI Direct Login sessions live on the same-origin zero-JS SSR surface at
 * `/account/signin` and `/account`.
 */

export interface LandingOptions {
  /**
   * Retained for backward compatibility with legacy callers. The separate
   * Console SPA is retired; account and billing live at `/account` and
   * `/account/signin`.
   */
  readonly consoleOrigin?: string | null;
  /** Prefix for API and account links. Null when the page is served by the Host directly. */
  readonly apiOrigin: string | null;
  /** Static locale for the page body; the Host root defaults to English. */
  readonly locale?: "en" | "ja";
  /**
   * The Host's public origin, when a Host serves the page directly at `/`.
   * Takoform v1 answers there, so the page names it rather than `location.origin`.
   */
  readonly hostOrigin?: string;
  /** Optional Takoform v1 base path on this Host (defaults to `/takoform/v1`). */
  readonly v1BasePath?: string;
  /**
   * Active Form URLs (or `"Kind Version"` labels) enabled on this Host, when
   * rendered by a live Host. When provided, only those active Forms are shown
   * as live on the Host root.
   */
  readonly supportedForms?: readonly string[];
  /**
   * Optional active Form count when a Host caller passes a count without the
   * full Form list. Ignored when `supportedForms` is supplied.
   */
  readonly activeFormCount?: number;
  /**
   * Whether to emit public-site static assets (canonical URL, hreflang, webfont).
   * Defaults to `options.apiOrigin !== null`.
   */
  readonly siteAssets?: boolean;
}

export interface StaticDocumentOptions {
  /** Prefix for API and account links. Null when served by the Host directly. */
  readonly apiOrigin?: string | null;
  /** The Host's public origin when served directly by a Host. */
  readonly hostOrigin?: string;
  /** Optional Takoform v1 base path on this Host (defaults to `/takoform/v1`). */
  readonly v1BasePath?: string;
  /**
   * Whether to emit public-site static assets (canonical URL, webfont).
   * Defaults to `options.apiOrigin !== null && options.hostOrigin === undefined`.
   */
  readonly siteAssets?: boolean;
}

const REPOSITORY = "https://github.com/tako0614/takoserver";
const README_EN = `${REPOSITORY}/blob/main/README.md`;
const README_JA = `${REPOSITORY}/blob/main/README.ja.md`;
const LICENSE_URL = `${REPOSITORY}/blob/main/LICENSE`;
const SECURITY_POLICY = `${REPOSITORY}/blob/main/SECURITY.md`;
const GUIDE = `${REPOSITORY}/blob/main/docs/self-host-operations.md`;
const INSTALL_GUIDE = `${GUIDE}#first-install-and-first-use`;
const DOCKER_GUIDE = `${REPOSITORY}/blob/main/docs/self-host-docker.md`;
const MONITORING = `${GUIDE}#monitoring`;
const BACKUP = `${GUIDE}#cold-snapshot`;
const UPDATE = `${GUIDE}#update-and-code-rollback`;
const SECURITY_GUIDE = `${REPOSITORY}/blob/main/docs/self-host-security.md`;
const PREREQUISITES = `${GUIDE}#1-prerequisites`;
/** The release that attaches the pinned workerd for self-hosted Linux machines. */
const WORKERD_RELEASE = `${REPOSITORY}/releases/tag/v2.0.0-rc.1`;
const TAKOFORM = "https://takoform.com";
const EDGE_FORMS = "https://edge.forms.takoform.com";
const PROVIDER_REGISTRY = "https://registry.terraform.io/providers/tako0614/takoform";
const TAKOSUMI = "https://takosumi.com";

const landingMessages = {
  en: {
    description:
      "Takoserver is an open-source edge cloud implementing Takoform v1 (takoform.com/v1) and Edge Forms 1.0.0. Cloudflare Hosted runs the 17 serverless Edge Forms live at /takoform/v1/forms; Container runs on self-hosted Docker or Container-enabled Hosts.",
    skip: "Skip to content",
    navPrimary: "Primary",
    navFooter: "Resources and links",
    navForms: "Forms",
    navQuickstart: "Quickstart",
    navAccount: "Account",
    navPolicy: "Pricing & Policy",
    navSelfHost: "Self-host",
    navSignIn: "Sign in",
    lead: "Deploy Takoform v1.\nEdge cloud without lock-in.",
    lede: "Takoserver implements the Takoform v1 protocol (takoform.com/v1) and Edge Forms 1.0.0 — Workers, SQLite, KV, object storage, queues, actors, and workflows on Cloudflare Hosted, plus OCI containers on self-hosted Docker or Container-enabled Hosts. Deploy with OpenTofu or Terraform, CLI Direct Login, or plain HTTP/JSON, and manage your account and USD wallet at /account.",
    heroSignIn: "Sign in / Account",
    heroQuickstart: "Quickstart",
    source: "Source code",
    stripProtocolLabel: "Protocol",
    stripDiscoveryLabel: "Discovery",
    stripFormsLabel: "Edge Forms 1.0.0",
    stripOfferingsLabel: "Offerings & Pricing",
    stripAccountLabel: "Account SSR (Zero-JS)",
    hereTitle: "This is a Takoserver Host",
    hereBody:
      "This Host speaks Takoform v1 (takoform.com/v1). Sign in at /account/signin to create an organization, fund your USD wallet, manage API keys, and approve CLI Direct Login sessions — or point OpenTofu, Terraform, or curl at this Host:",
    hereSignIn: "Sign in (/account/signin)",
    hereAccount: "Open account (/account)",
    formsTitle: "Edge Forms 1.0.0",
    formsBody:
      "Takoform v1 (takoform.com/v1) defines each resource kind as an immutable Form published at an exact versioned URL under edge.forms.takoform.com. Every conforming Host runs the same contract, so your infrastructure definitions stay portable.",
    formsLaunchNote:
      "Cloudflare Hosted runs the 17 serverless Edge Forms 1.0.0 live; Container 1.0.0 runs on self-hosted Docker or Container-enabled Hosts. Inspect live capabilities and schemas at GET /.well-known/takoform and GET /takoform/v1/forms.",
    takoform: "Takoform v1 specification",
    edgeFormsLink: "Edge Forms 1.0.0 catalog",
    discoveryLink: "Host discovery (/.well-known/takoform)",
    formsCatalogLink: "Live Forms (/takoform/v1/forms)",
    artifactsTitle: "Artifacts (3)",
    artifactsBody:
      "Worker code bundles, static asset bundles, and SQLite migration sets, pinned by HTTPS URL and SHA-256.",
    workersTitle: "Workers and HTTPS (6)",
    workersBody:
      "Module Workers, immutable versions, weighted deployments, managed HTTPS endpoints, custom domains, and UTC cron triggers.",
    dataTitle: "Data (4)",
    dataBody:
      "SQLite databases with applied migration sets, Edge KV namespaces, and object buckets bound into your Workers.",
    asyncTitle: "Queues, actors, workflows and containers (5)",
    asyncBody:
      "At-least-once queues and consumers, stateful actors, durable workflows, plus OCI containers on self-hosted Docker or Container-enabled Hosts.",
    extraFormsTitle: "Additional Forms",
    extraFormsBody: "Additional Forms advertised by this Host at GET /takoform/v1/forms.",
    quickstartTitle: "Quickstart",
    quickstartBody:
      "Start with the OpenTofu / Terraform provider registry.terraform.io/tako0614/takoform, authenticate any terminal via Takoform v1 Direct Login, or send standard HTTP/JSON requests directly to /takoform/v1.",
    tofuTitle: "OpenTofu / Terraform (Primary client)",
    tofuBody:
      "Pin registry.terraform.io/tako0614/takoform and point it at your Host origin. Takoform v1 uses Principal as the single tenant boundary (no Space parameter required), and maps Edge Forms 1.0.0 to typed HCL resources.",
    tofuStep1:
      "Sign in at /account/signin, create an organization, and fund your shared USD organization wallet at /account (or use free/included offerings where available).",
    tofuStep2:
      "Obtain a bearer token via CLI Direct Login (POST /takoform/v1/login) or an organization API key, and export it as TAKOFORM_TOKEN.",
    tofuStep3:
      "Run tofu init and tofu apply (or terraform init and terraform apply) to plan, reconcile, and manage state cleanly.",
    tofuCmdLabel: "Initialize and apply:",
    providerLink: "OpenTofu / Terraform Registry",
    cliHttpTitle: "CLI Direct Login & raw HTTP/JSON",
    cliLoginLabel:
      "Start a terminal login without OAuth client registration via POST /takoform/v1/login, approve the code in your browser at /takoform/v1/login/approve, then poll for the bearer token:",
    httpCreateLabel:
      "Create any Edge Form 1.0.0 resource with standard JSON and a plain ASCII Idempotency-Key header:",
    httpUpdateLabel:
      "Update mutable resources safely with Expected-Generation (unchanged specs return 204 No Content with zero charge):",
    accountTitle: "Account, wallet and billing",
    accountIntro:
      "Takoserver retires the separate Console SPA. All human account, organization, wallet funding, and session approvals run on a same-origin, zero-JavaScript server-rendered surface at /account/signin and /account.",
    accountSurfaceTitle: "Same-origin SSR account (/account)",
    accountSurfaceBody:
      "Sign in at /account/signin with Takos ID, Google, or an operator assertion under strict Content-Security-Policy and zero client-side JavaScript. From /account you can create or switch organizations, revoke legacy organization API keys, and inspect or revoke active Takoform v1 CLI Direct Login sessions (including one-click revoke-all).",
    accountSignInAction: "Sign in at /account/signin",
    accountOpenAction: "Manage account at /account",
    billingSurfaceTitle: "USD organization wallet & Stripe settlement",
    billingSurfaceBody:
      "Takoserver runs the active Takoform v1 Settlement Profile. Fund your organization's shared USD wallet via Stripe Checkout directly from /account, and manage payment methods, billing details, and invoices in Stripe Billing Portal. Standing allowances meter usage in exact decimals (DecimalAmount) with fail-closed $0 hold release on failed operations.",
    offeringsAction: "Live Offerings (/takoform/v1/offerings)",
    policyTitle: "Pricing, terms and transparency",
    policyIntro:
      "Commercial terms, live unit prices, tax handling, refund rules, and exit protections are published openly and exposed machine-readably through Takoform v1 Discovery and Offerings.",
    pricingTitle: "Pricing & Offerings",
    pricingBody:
      "Live prices, billingPrecision, free/included tiers, and accepted payment methods — Organization Wallet (https://takoserver.com/payment-methods/org-wallet/1.0.0), topped up with Stripe Checkout at /account — are published as immutable Offering revisions at GET /takoform/v1/offerings and GET /takoform/v1/offerings/{id}/revisions/{revision}.",
    pricingLink: "Inspect GET /takoform/v1/offerings",
    paymentMethodLink: "Organization Wallet spec (/payment-methods/org-wallet/1.0.0)",
    billingPolicyTitle: "Billing, Tax & Refund Policy",
    billingPolicyBody:
      "Every Offering declares its taxMode (exclusive or inclusive) and every payment rail discloses its refundPolicy (full, minus_rail_fee, credit_only, or none) before you commit funds. Inspect current charges and receipts via GET /takoform/v1/billing/summary and /account. Exit protection: resources bound to a closed or exhausted allowance receive a visible exitDeadline grace window so you can switch billing, export data, or DELETE for free.",
    billingPolicyLink: "Manage wallet & Stripe Portal (/account)",
    termsTitle: "Terms of Service",
    termsBody:
      "Service terms are published at /terms and advertised as termsUrl in GET /.well-known/takoform alongside settlement limits and the 24-hour (86400s) exit grace window. Takoserver's Host software is open source under AGPL-3.0-or-later.",
    termsPageLink: "Read Terms of Service (/terms)",
    termsDiscoveryLink: "Read termsUrl in /.well-known/takoform",
    licenseLink: "AGPL-3.0-or-later License",
    privacyTitle: "Privacy & Credential Boundaries",
    privacyBody:
      "Takoserver stores only minimal account identity metadata (provider subject, email, display name, organization ownership). The /account and /account/signin pages ship zero third-party scripts or trackers. Takoserver is Host-owned supply, never BYOC — it never asks for your cloud-account credentials, and ephemeral privateInputs are sealed at rest.",
    securityPolicyLink: "Security policy",
    selfHostTitle: "Self-host on your own Linux machine",
    selfHostIntro:
      "Prefer to operate your own capacity? Run the same open-source Takoserver Host on Linux x86-64 (Ubuntu 24.04 / glibc 2.38+ with Bun, pinned workerd, and Go) or evaluate locally with Docker.",
    selfHostStep1:
      "Clone the repository, check out a reviewed commit of main, and install locked dependencies with Bun.",
    selfHostStep2:
      "Configure TAKOSERVER_PUBLIC_ORIGIN, TAKOSERVER_TAKOFORM_V1_CONFIG, and TAKOSERVER_TAKOFORM_V1_CURSOR_KEY, then start src/entry-bun.ts (add pinned workerd from the v2.0.0-rc.1 release and the Go workflow guard for full Worker execution).",
    selfHostStep3:
      "Monitor readiness via GET /_takoserver/health/ready, back up with cold snapshots, and roll forward or back by switching checkouts.",
    selfHostNote:
      "Self-hosted operators own their hardware, domains, and identity configuration. No hosted account or external control plane is required.",
    install: "Self-host install guide",
    overview: "Overview (README)",
    prerequisites: "Prerequisites",
    docker: "Try it in Docker",
    security: "Self-host security",
    releases: "Pinned workerd (v2.0.0-rc.1)",
    monitoring: "Monitoring",
    backup: "Cold snapshot",
    update: "Update & rollback",
    ecosystemTitle: "How it fits with Takoform and Takosumi",
    ecosystemIntro:
      "Takoserver runs on capacity the Host operator owns and works independently without other products.",
    ecoTakoformTitle: "Takoform v1 & Edge Forms 1.0.0",
    ecoTakoformBody:
      "Defines the portable Takoform v1 Core, Direct Login, Settlement Profile, and Edge Forms 1.0.0. Takoserver implements these frozen contracts so workloads remain portable across Hosts.",
    ecoHostTitle: "Host-owned supply, not BYOC",
    ecoHostBody:
      "The Host operator provides compute, storage, and runtime capacity. Organizations manage resources via OpenTofu/Terraform or /takoform/v1 and billing at /account — Takoserver never takes tenant cloud-account credentials.",
    ecoTakosumiTitle: "Takosumi (optional, separate)",
    ecoTakosumiBody:
      "A separate OpenTofu control plane for installing apps and managing your own cloud accounts (BYOC). You do not need Takosumi to run or use Takoserver.",
    takosumi: "About Takosumi",
    openapi: "OpenAPI description",
    discovery: "Takoform v1 discovery",
    formsLink: "Forms catalog",
    offeringsLink: "Offerings",
    accountLink: "Account",
    signInLink: "Sign in",
    policyLink: "Pricing & Policy",
    termsFooterLink: "Terms",
    paymentMethodFooterLink: "Payment method",
    product: "Product discovery",
  },
  ja: {
    description:
      "Takoserverは、Takoform v1（takoform.com/v1）とEdge Forms 1.0.0を実装するオープンソースのエッジクラウドです。Cloudflare Hostedでは17種のサーバーレスEdge Formsが /takoform/v1/forms で稼働し、ContainerはセルフホストDockerまたはContainer対応Hostで動作します。",
    skip: "本文へ移動",
    navPrimary: "セクション移動",
    navFooter: "関連リンク",
    navForms: "対応Form",
    navQuickstart: "クイックスタート",
    navAccount: "アカウント",
    navPolicy: "料金・ポリシー",
    navSelfHost: "セルフホスト",
    navSignIn: "サインイン",
    lead: "Takoform v1で動かす、\nロックインのないエッジクラウド。",
    lede: "TakoserverはTakoform v1プロトコル（takoform.com/v1）とEdge Forms 1.0.0を実装するクラウドHostです。Cloudflare HostedではWorker・SQLite・KV・オブジェクトストレージ・キュー・Actor・Workflowを実行し、セルフホストDockerやContainer対応HostではOCIコンテナも実行できます。OpenTofu・Terraform、CLI Direct Login、または標準のHTTP/JSONからデプロイでき、アカウントとUSDウォレットは同一オリジンの /account で管理できます。",
    heroSignIn: "サインイン / アカウント",
    heroQuickstart: "クイックスタート",
    source: "ソースコード",
    stripProtocolLabel: "プロトコル",
    stripDiscoveryLabel: "ディスカバリー",
    stripFormsLabel: "Edge Forms 1.0.0",
    stripOfferingsLabel: "料金・Offering",
    stripAccountLabel: "アカウント SSR（ゼロJS）",
    hereTitle: "ここはTakoserverのHostです",
    hereBody:
      "このHostはTakoform v1（takoform.com/v1）に対応しています。/account/signin からサインインして組織作成・USDウォレット入金・APIキー管理・CLI Direct Login承認を行うか、OpenTofu・Terraform・curlを次のアドレスへ向けてください。",
    hereSignIn: "サインイン（/account/signin）",
    hereAccount: "アカウント管理（/account）",
    formsTitle: "対応するEdge Forms 1.0.0",
    formsBody:
      "Takoform v1（takoform.com/v1）では、各リソース種別を edge.forms.takoform.com 上の不変なバージョン付きURL（Form）として定義します。仕様準拠のHostなら同じ定義がそのまま動くため、特定の事業者に縛られません。",
    formsLaunchNote:
      "Cloudflare Hostedでは17種のサーバーレスEdge Forms 1.0.0が稼働中で、Container 1.0.0はセルフホストDockerまたはContainer対応Hostで動作します。稼働中Hostの正確な対応状況とスキーマは GET /.well-known/takoform と GET /takoform/v1/forms から確認できます。",
    takoform: "Takoform v1 仕様",
    edgeFormsLink: "Edge Forms 1.0.0 カタログ",
    discoveryLink: "Hostディスカバリー（/.well-known/takoform）",
    formsCatalogLink: "稼働中のForm一覧（/takoform/v1/forms）",
    artifactsTitle: "成果物（3種）",
    artifactsBody:
      "Workerコード・静的ファイル・SQLiteマイグレーションを、HTTPS URLとSHA-256で固定して保持します。",
    workersTitle: "WorkerとHTTPS公開（6種）",
    workersBody:
      "ModuleWorker、不変な版管理、重み付きデプロイ、HTTPSエンドポイント、独自ドメイン、UTC定期実行に対応します。",
    dataTitle: "データ（4種）",
    dataBody:
      "マイグレーション適用付きのSQLiteデータベース、Edge KV、オブジェクトストレージをWorkerのBindingとして接続します。",
    asyncTitle: "キュー・Actor・Workflow・Container（5種）",
    asyncBody:
      "少なくとも一度届くキューとそのコンシューマー、状態を持つActor、永続するWorkflowに加え、セルフホストDockerまたはContainer対応HostでOCIコンテナを実行します。",
    extraFormsTitle: "その他のForm",
    extraFormsBody: "このHostが GET /takoform/v1/forms で公開している追加Formです。",
    quickstartTitle: "クイックスタート",
    quickstartBody:
      "標準クライアントのOpenTofu / Terraformプロバイダー（registry.terraform.io/tako0614/takoform）、端末向けCLI Direct Login、または /takoform/v1 への標準HTTP/JSONリクエストからすぐに利用できます。",
    tofuTitle: "OpenTofu / Terraform（推奨クライアント）",
    tofuBody:
      "registry.terraform.io/tako0614/takoform を指定し、Hostオリジンを設定します。Takoform v1はPrincipalを単一のテナント境界とするためSpace指定は不要で、Edge Forms 1.0.0を型付きHCLリソースとして扱えます。",
    tofuStep1:
      "/account/signin でサインインして組織を作成し、/account から共有USD組織ウォレットへ入金します（無料・付属のOfferingがある場合はそのまま利用できます）。",
    tofuStep2:
      "CLI Direct Login（POST /takoform/v1/login）または組織APIキーでBearerトークンを取得し、環境変数 TAKOFORM_TOKEN に設定します。",
    tofuStep3:
      "tofu init と tofu apply（または terraform init / terraform apply）を実行して計画・適用・状態管理を行います。",
    tofuCmdLabel: "初期化と適用：",
    providerLink: "OpenTofu / Terraform レジストリ",
    cliHttpTitle: "CLI Direct Login と HTTP/JSON 直接呼び出し",
    cliLoginLabel:
      "OAuthクライアント登録なしで POST /takoform/v1/login から端末ログインを開始し、ブラウザーで /takoform/v1/login/approve を承認したあとポーリングしてトークンを取得します。",
    httpCreateLabel:
      "標準JSONとプレーンASCIIの Idempotency-Key ヘッダーだけで、Edge Forms 1.0.0 のリソースを作成できます。",
    httpUpdateLabel:
      "変更可能なリソースの更新には Expected-Generation を指定します（実質変更がない場合は 204 No Content を返し課金しません）。",
    accountTitle: "アカウント・ウォレット・課金",
    accountIntro:
      "Takoserverは別オリジンのConsole SPAを廃止しました。サインイン・組織管理・USDウォレット入金・CLIセッション承認はすべて、同一オリジンのゼロJavaScript SSR画面（/account/signin・/account）で完結します。",
    accountSurfaceTitle: "同一オリジン SSR アカウント（/account）",
    accountSurfaceBody:
      "/account/signin は厳格なCSPとゼロJavaScriptで動作し、Takos ID・Google・運営者アサーションでサインインできます。/account では組織の作成と切替、既存組織APIキーの失効、稼働中のTakoform v1 CLI Direct Loginセッションの確認・個別失効・一括失効を行えます。",
    accountSignInAction: "/account/signin でサインイン",
    accountOpenAction: "/account を開く",
    billingSurfaceTitle: "USD組織ウォレットとStripe決済",
    billingSurfaceBody:
      "TakoserverはTakoform v1 Settlement Profileを有効化しています。/account からStripe Checkoutで組織の共有USDウォレットへ入金し、Stripe Billing Portalで支払い方法や請求情報を管理できます。Standing Allowanceは厳密な10進金額（DecimalAmount）で計量し、操作失敗時のホールドは0ドルで自動解放されます。",
    offeringsAction: "公開Offering一覧（/takoform/v1/offerings）",
    policyTitle: "料金・規約・透明性",
    policyIntro:
      "単価・税区分・返金方針・終了時のデータ保護などすべての商用条件を事前公開し、Takoform v1のDiscoveryおよびOfferingsから機械可読に検証できます。",
    pricingTitle: "料金とOfferings",
    pricingBody:
      "最新の単価、billingPrecision、無料・付属枠、利用可能な決済手段（/account のStripe Checkoutから入金する組織ウォレット https://takoserver.com/payment-methods/org-wallet/1.0.0）は、GET /takoform/v1/offerings および不変リビジョン GET /takoform/v1/offerings/{id}/revisions/{revision} で公開されます。",
    pricingLink: "GET /takoform/v1/offerings を確認",
    paymentMethodLink: "組織ウォレット仕様（/payment-methods/org-wallet/1.0.0）",
    billingPolicyTitle: "課金・税区分・返金ポリシー",
    billingPolicyBody:
      "各Offeringは入金前に taxMode（exclusive または inclusive）を明示し、各決済手段は refundPolicy（full / minus_rail_fee / credit_only / none）を事前開示します。当月の利用額と領収書は GET /takoform/v1/billing/summary と /account で確認できます。終了保護（Exit protection）：Allowanceが終了または残高不足になっても即削除せず、可視な exitDeadline 猶予期間中に課金切替・データエクスポート・無料DELETEを行えます。",
    billingPolicyLink: "ウォレット・Stripe Portal管理（/account）",
    termsTitle: "利用規約",
    termsBody:
      "利用規約は /terms で公開されており、決済制限や24時間（86400秒）の終了猶予期間とともに GET /.well-known/takoform の termsUrl として通知されます。TakoserverのHostソフトウェア本体はAGPL-3.0-or-laterのオープンソースです。",
    termsPageLink: "利用規約を読む（/terms）",
    termsDiscoveryLink: "/.well-known/takoform で termsUrl を確認",
    licenseLink: "AGPL-3.0-or-later ライセンス",
    privacyTitle: "プライバシーと資格情報の境界",
    privacyBody:
      "アカウント管理に保持するのは最小限の本人属性（プロバイダーsubject・メール・表示名・組織所有関係）のみです。/account および /account/signin にサードパーティの計測スクリプトは一切ありません。Takoserverは運用者が環境を所有するモデル（非BYOC）であり、利用者のクラウド資格情報を受け取らず、一時的な privateInputs は保存時に暗号化封緘されます。",
    securityPolicyLink: "セキュリティポリシー（英語）",
    selfHostTitle: "自分のLinuxマシンでセルフホスト",
    selfHostIntro:
      "自前のサーバーで動かしたい場合も、同じオープンソースのTakoserver HostをLinux x86-64（Ubuntu 24.04などglibc 2.38以降・Bun・固定版workerd・Go）で構築でき、Dockerでのローカル試用にも対応します。",
    selfHostStep1:
      "リポジトリをクローンし、レビュー済みのmainコミットをチェックアウトしてBunでロック済み依存関係をインストールします。",
    selfHostStep2:
      "TAKOSERVER_PUBLIC_ORIGIN・TAKOSERVER_TAKOFORM_V1_CONFIG・TAKOSERVER_TAKOFORM_V1_CURSOR_KEY を設定して src/entry-bun.ts を起動します（完全なWorker実行には v2.0.0-rc.1 の固定版workerdとGo製Workflowガードを追加します）。",
    selfHostStep3:
      "準備状態は GET /_takoserver/health/ready で監視し、コールドスナップショットでバックアップ、別チェックアウトへの切替で更新・ロールバックできます。",
    selfHostNote:
      "セルフホスト運用者は自身のマシン・ドメイン・ID設定を完全に所有でき、外部の管理基盤やホスティングアカウントは不要です。",
    install: "セルフホスト導入手順（英語）",
    overview: "日本語ガイド（README.ja.md）",
    prerequisites: "前提条件（英語）",
    docker: "Dockerで試す（英語）",
    security: "セルフホストのセキュリティ（英語）",
    releases: "固定版 workerd（v2.0.0-rc.1）",
    monitoring: "監視（英語）",
    backup: "コールドスナップショット（英語）",
    update: "更新とロールバック（英語）",
    ecosystemTitle: "Takoform・Takosumiとの関係",
    ecosystemIntro:
      "Takoserverはホスト運用者が所有する環境で動き、他製品なしでも単独で利用できます。",
    ecoTakoformTitle: "Takoform v1 と Edge Forms 1.0.0",
    ecoTakoformBody:
      "ポータブルなTakoform v1 Core・Direct Login・Settlement ProfileとEdge Forms 1.0.0を定義します。Takoserverはこの仕様を実装しており、定義を特定の事業者に縛りません。",
    ecoHostTitle: "運用者が所有する環境（BYOCではありません）",
    ecoHostBody:
      "計算資源と実行環境を用意するのはホスト運用者です。組織はOpenTofu・Terraformや /takoform/v1 でリソースを管理し /account で課金を管理するため、利用者のクラウドアカウント資格情報は受け取りません。",
    ecoTakosumiTitle: "Takosumi（別の任意製品）",
    ecoTakosumiBody:
      "アプリ導入や自身のクラウドアカウント連携（BYOC）を扱う別のOpenTofu管理基盤です。Takoserverの構築・利用にTakosumiは不要です。",
    takosumi: "Takosumiについて",
    openapi: "OpenAPI仕様",
    discovery: "Takoform v1 ディスカバリー",
    formsLink: "Form一覧",
    offeringsLink: "料金・Offerings",
    accountLink: "アカウント",
    signInLink: "サインイン",
    policyLink: "料金・ポリシー",
    termsFooterLink: "利用規約",
    paymentMethodFooterLink: "決済手段仕様",
    product: "製品ディスカバリー",
  },
} as const;

/** All 18 Edge Forms 1.0.0 supported at launch, grouped by capability. */
const FORM_GROUPS = [
  {
    title: "artifactsTitle",
    body: "artifactsBody",
    forms: ["WorkerBundle 1.0.0", "StaticAssetBundle 1.0.0", "SQLiteMigrationSet 1.0.0"],
  },
  {
    title: "workersTitle",
    body: "workersBody",
    forms: [
      "ModuleWorker 1.0.0",
      "WorkerVersion 1.0.0",
      "WorkerDeployment 1.0.0",
      "WorkerEndpoint 1.0.0",
      "WorkerCustomDomain 1.0.0",
      "WorkerCronTrigger 1.0.0",
    ],
  },
  {
    title: "dataTitle",
    body: "dataBody",
    forms: [
      "SQLiteDatabase 1.0.0",
      "SQLiteMigrationApplication 1.0.0",
      "EdgeKVNamespace 1.0.0",
      "ObjectBucket 1.0.0",
    ],
  },
  {
    title: "asyncTitle",
    body: "asyncBody",
    forms: [
      "AtLeastOnceQueue 1.0.0",
      "QueueConsumer 1.0.0",
      "ActorNamespace 1.0.0",
      "DurableWorkflow 1.0.0",
      "Container 1.0.0",
    ],
  },
] as const;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function normalizeV1BasePath(value: string | undefined): string {
  if (!value || value === "/") return "/takoform/v1";
  const trimmed = value.endsWith("/") ? value.slice(0, -1) : value;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/** The product mark — the pixel tako, drawn once so the page can place it
 *  at any scale without duplicating 46 rects. */
const TAKO_RECTS =
  '<rect x="9" y="0" width="17" height="8" fill="var(--accent)"/><rect x="8" y="1" width="1" height="30" fill="var(--accent)"/><rect x="26" y="1" width="1" height="33" fill="var(--accent)"/><rect x="7" y="2" width="1" height="30" fill="var(--accent)"/><rect x="27" y="2" width="1" height="30" fill="var(--accent)"/><rect x="6" y="3" width="1" height="31" fill="var(--accent)"/><rect x="28" y="3" width="1" height="22" fill="var(--accent)"/><rect x="29" y="4" width="1" height="20" fill="var(--accent)"/><rect x="5" y="5" width="1" height="29" fill="var(--accent)"/><rect x="4" y="6" width="1" height="15" fill="var(--accent)"/><rect x="30" y="6" width="1" height="17" fill="var(--accent)"/><rect x="3" y="7" width="1" height="13" fill="var(--accent)"/><rect x="31" y="7" width="1" height="15" fill="var(--accent)"/><rect x="2" y="8" width="1" height="9" fill="var(--accent)"/><rect x="9" y="8" width="4" height="23" fill="var(--accent)"/><rect x="15" y="8" width="5" height="3" fill="var(--accent)"/><rect x="22" y="8" width="4" height="23" fill="var(--accent)"/><rect x="32" y="8" width="1" height="13" fill="var(--accent)"/><rect x="1" y="10" width="1" height="4" fill="var(--accent)"/><rect x="13" y="10" width="2" height="21" fill="var(--accent)"/><rect x="20" y="10" width="2" height="24" fill="var(--accent)"/><rect x="33" y="10" width="1" height="10" fill="var(--accent)"/><rect x="17" y="11" width="3" height="20" fill="var(--accent)"/><rect x="16" y="12" width="1" height="1" fill="var(--accent)"/><rect x="15" y="14" width="1" height="20" fill="var(--accent)"/><rect x="16" y="16" width="1" height="18" fill="var(--accent)"/><rect x="0" y="20" width="3" height="2" fill="var(--accent)"/><rect x="1" y="22" width="2" height="2" fill="var(--accent)"/><rect x="3" y="23" width="2" height="8" fill="var(--accent)"/><rect x="2" y="24" width="1" height="2" fill="var(--accent)"/><rect x="28" y="27" width="1" height="4" fill="var(--accent)"/><rect x="29" y="28" width="1" height="3" fill="var(--accent)"/><rect x="2" y="29" width="1" height="2" fill="var(--accent)"/><rect x="30" y="29" width="1" height="2" fill="var(--accent)"/><rect x="1" y="30" width="1" height="1" fill="var(--accent)"/><rect x="31" y="30" width="1" height="1" fill="var(--accent)"/><rect x="10" y="31" width="3" height="1" fill="var(--accent)"/><rect x="17" y="31" width="1" height="1" fill="var(--accent)"/><rect x="22" y="31" width="1" height="1" fill="var(--accent)"/><rect x="25" y="31" width="1" height="3" fill="var(--accent)"/><rect x="10" y="32" width="2" height="2" fill="var(--accent)"/><rect x="13" y="8" width="2" height="2" fill="var(--mark-face)"/><rect x="20" y="8" width="2" height="2" fill="var(--mark-face)"/><rect x="15" y="11" width="2" height="1" fill="var(--mark-face)"/><rect x="15" y="12" width="1" height="2" fill="var(--mark-face)"/><rect x="16" y="13" width="1" height="3" fill="var(--mark-face)"/>';
const takoMark = (size: number, cls = "") =>
  `<svg viewBox="0 0 34 34" width="${size}" height="${size}" shape-rendering="crispEdges" class="${cls}" aria-hidden="true">${TAKO_RECTS}</svg>`;
const FAVICON_HREF = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 34 34" shape-rendering="crispEdges">${TAKO_RECTS.replaceAll("var(--accent)", "#b0301f").replaceAll("var(--mark-face)", "#17100f")}</svg>`,
)}`;

/*
 * Neutral light/dark surfaces with Takoserver's restrained red as the sole
 * accent. Content sits in a 1160px column with zero external scripts or
 * third-party assets.
 */
const pageStyles = `
:root {
  color-scheme: light dark;
  --ink-1: #18181b; --ink-2: #56565d; --ink-3: #6b6b73;
  --surface-0: #ffffff; --surface-2: #f5f5f6; --surface-3: #ececee;
  --line-1: #e7e7ea; --line-2: #d6d6da;
  --accent: #b0301f; --mark-face: #ffffff; --shadow: #00000014;
  --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", "Helvetica Neue", "Hiragino Sans", "Noto Sans JP", sans-serif;
  --display: "Bricolage Grotesque", var(--sans);
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --ink-1: #f3f3f4; --ink-2: #b2b2ba; --ink-3: #929299;
    --surface-0: #0a0a0b; --surface-2: #161618; --surface-3: #1f1f22;
    --line-1: #2a2a2e; --line-2: #3a3a40;
    --accent: #e45c46; --mark-face: #161618; --shadow: #00000066;
  }
}
* { box-sizing: border-box; }
html, body { overflow-x: clip; }
body { margin: 0; background: var(--surface-0); color: var(--ink-1); font: 400 16px/1.8 var(--sans); -webkit-font-smoothing: antialiased; letter-spacing: -0.01em; }
a { color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
.shell { width: min(1160px, calc(100% - 80px)); margin: 0 auto; }
.skip { position: absolute; top: -100px; left: 16px; padding: 8px 12px; background: var(--surface-0); z-index: 2; }
.skip:focus { top: 12px; }
.top { min-height: 88px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 24px; padding: 12px 0; }
.brand { display: inline-flex; align-items: center; gap: 10px; min-height: 44px; font-size: 17px; font-weight: 550; letter-spacing: -0.035em; text-decoration: none; }
.brand svg { flex: none; }
.top-nav { display: flex; align-items: center; flex-wrap: wrap; gap: 0 20px; }
.top-link { display: inline-flex; align-items: center; min-height: 44px; font-size: 13px; color: var(--ink-2); text-decoration: none; white-space: nowrap; }
.top-link:hover { color: var(--ink-1); }

.hero { padding: 72px 0 40px; text-align: center; }
.hero-title { display: flex; align-items: center; justify-content: center; gap: 20px; }
.hero-title svg { width: 56px; height: 56px; }
h1 { margin: 0; font-family: var(--display); font-size: clamp(42px, 5.5vw, 68px); font-weight: 500; line-height: 1.15; letter-spacing: -0.055em; overflow-wrap: anywhere; min-width: 0; }
.lead { margin: 24px auto 0; font-size: clamp(20px, 2.2vw, 26px); font-weight: 500; line-height: 1.55; color: var(--ink-1); white-space: pre-line; text-wrap: balance; word-break: auto-phrase; }
.lede { margin: 18px auto 0; max-width: 44em; color: var(--ink-2); font-size: 15px; line-height: 1.9; }
.actions { display: flex; justify-content: center; align-items: center; gap: 12px; margin-top: 32px; flex-wrap: wrap; }
.pill { display: inline-flex; align-items: center; justify-content: center; gap: 12px; min-height: 48px; padding: 12px 24px; border-radius: 999px; font-size: 14px; font-weight: 500; text-decoration: none; white-space: nowrap; transition: opacity 120ms ease-out, border-color 120ms ease-out; }
.pill.external::after { content: "\\2197"; }
.pill.primary { background: var(--ink-1); color: var(--surface-0); border: 1px solid var(--ink-1); }
.pill.secondary { background: var(--surface-2); border: 1px solid var(--line-1); }
.pill:active { opacity: 0.72; }
@media (hover: hover) { .pill.primary:hover { opacity: 0.86; } .pill.secondary:hover { border-color: var(--ink-3); } }

.here { margin: 40px auto 0; max-width: 780px; padding: 28px 32px; text-align: left; background: var(--surface-2); border: 1px solid var(--line-1); border-radius: 18px; }
.here h2 { font-size: clamp(22px, 2.4vw, 28px); }
.here p { margin: 12px 0 0; color: var(--ink-2); font-size: 15px; }
.here .address { overflow-wrap: break-word; color: var(--ink-1); }
.here .actions { margin-top: 20px; }

.protocol-strip { margin: 48px auto 0; display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px; text-align: left; }
.protocol-card { padding: 16px 18px; background: var(--surface-2); border: 1px solid var(--line-1); border-radius: 14px; min-width: 0; }
.protocol-card span { display: block; font-size: 12px; color: var(--ink-3); }
.protocol-card code, .protocol-card a { display: inline-block; margin-top: 6px; font: 500 13px/1.5 var(--mono); overflow-wrap: anywhere; text-decoration: none; }
.protocol-card a:hover { text-decoration: underline; text-underline-offset: 4px; }

section.block { padding: 88px 0 0; scroll-margin-top: 24px; }
h2 { margin: 0; font-family: var(--display); font-size: clamp(28px, 3.2vw, 40px); font-weight: 500; line-height: 1.3; letter-spacing: -0.045em; text-wrap: balance; word-break: auto-phrase; }
.intro { margin: 16px 0 0; max-width: 46em; color: var(--ink-2); font-size: 15px; }
h3 { margin: 0; font-size: 17px; font-weight: 600; letter-spacing: -0.02em; }

.forms { margin: 40px 0 0; padding: 0; border-top: 1px solid var(--line-1); }
.forms > div { display: grid; grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.6fr); gap: 16px 48px; padding: 28px 0; border-bottom: 1px solid var(--line-1); }
.forms dt { margin: 0; }
.forms dt p { margin: 8px 0 0; color: var(--ink-2); font-size: 14px; max-width: 28em; }
.forms dd { margin: 0; display: flex; flex-wrap: wrap; gap: 8px; align-content: start; }
.forms code { max-width: 100%; padding: 4px 10px; border: 1px solid var(--line-1); border-radius: 999px; background: var(--surface-2); font: 13px/1.6 var(--mono); white-space: nowrap; overflow-wrap: anywhere; }

.deploy { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 48px; margin-top: 40px; align-items: start; }
.deploy > div { min-width: 0; padding-top: 24px; border-top: 1px solid var(--line-1); }
.deploy p { margin: 12px 0 0; color: var(--ink-2); font-size: 14px; }
.chain { margin: 16px 0 0; padding: 0; list-style: none; counter-reset: step; }
.chain li { counter-increment: step; display: grid; grid-template-columns: 32px minmax(0, 1fr); gap: 0 12px; padding: 14px 0; border-top: 1px solid var(--line-1); }
.chain li:last-child { border-bottom: 1px solid var(--line-1); }
.chain li::before { content: counter(step); grid-row: 1 / span 2; width: 28px; height: 28px; display: grid; place-items: center; border-radius: 999px; background: var(--surface-3); color: var(--ink-2); font: 500 13px/1 var(--mono); }
.chain p { margin: 0; color: var(--ink-2); font-size: 14px; }
.code { display: grid; gap: 16px; min-width: 0; margin-top: 16px; }
.code p { margin: 0; color: var(--ink-2); font-size: 14px; }
pre { margin: 0; padding: 16px 20px; border: 1px solid var(--line-1); border-radius: 14px; background: var(--surface-2); color: var(--ink-1); font: 13px/1.7 var(--mono); letter-spacing: 0; overflow-x: auto; }
pre .file { display: block; margin-bottom: 8px; color: var(--ink-3); }
.more { display: flex; flex-wrap: wrap; gap: 8px 24px; margin: 24px 0 0; }
.more a { display: inline-flex; align-items: center; min-height: 36px; font-size: 14px; font-weight: 500; line-height: 1.5; text-decoration: underline; text-decoration-color: var(--line-2); text-underline-offset: 4px; white-space: normal; }
.more a:hover { text-decoration-color: var(--ink-1); }

.host { display: grid; grid-template-columns: minmax(0, 1.6fr) minmax(0, 1fr); gap: 48px; margin-top: 40px; align-items: start; }
.host aside { min-width: 0; padding-top: 16px; }
.host aside .note { margin-top: 0; }
.steps { margin: 0; padding: 0; list-style: none; counter-reset: host; }
.steps > li { counter-increment: host; display: grid; grid-template-columns: 32px minmax(0, 1fr); gap: 0 12px; padding: 16px 0; border-top: 1px solid var(--line-1); }
.steps > li::before { content: counter(host); grid-row: 1 / span 3; width: 28px; height: 28px; display: grid; place-items: center; border-radius: 999px; background: var(--surface-3); color: var(--ink-2); font: 500 13px/1 var(--mono); }
.steps > li > * { grid-column: 2; min-width: 0; }
.steps p { margin: 0; color: var(--ink-1); font-size: 15px; }
.steps pre { margin-top: 12px; }
.steps .more { margin-top: 8px; }
.chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
.chips code { padding: 4px 10px; border: 1px solid var(--line-1); border-radius: 999px; background: var(--surface-2); font: 12.5px/1.6 var(--mono); overflow-wrap: anywhere; }
.note { margin: 24px 0 0; max-width: 44em; color: var(--ink-2); font-size: 14px; }

.after { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 48px; margin-top: 40px; }
.after > div { min-width: 0; padding-top: 24px; border-top: 1px solid var(--line-1); }
.after p { margin: 12px 0 0; color: var(--ink-2); font-size: 15px; }
.actions.start { justify-content: flex-start; }
.after .actions { margin-top: 20px; }

.policy { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 32px 48px; margin-top: 40px; }
.policy > article { min-width: 0; padding-top: 24px; border-top: 1px solid var(--line-1); scroll-margin-top: 24px; }
.policy p { margin: 10px 0 0; color: var(--ink-2); font-size: 14px; }
.policy .more { margin-top: 14px; }

.fit { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 32px; margin-top: 32px; }
.fit > div { min-width: 0; padding-top: 20px; border-top: 1px solid var(--line-1); }
.fit p { margin: 10px 0 0; color: var(--ink-2); font-size: 14px; }
.fit .more { margin-top: 14px; }

footer { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 16px; margin-top: 112px; padding: 24px 0 32px; border-top: 1px solid var(--line-1); color: var(--ink-3); font-size: 13px; }
.footer-brand { color: var(--ink-1); font-weight: 550; }
.footer-links { display: flex; flex-wrap: wrap; gap: 4px 20px; }
.footer-links a { display: inline-flex; align-items: center; min-height: 44px; text-decoration: none; white-space: nowrap; }
.footer-links a:hover { color: var(--ink-1); }

.error { min-height: 100svh; display: grid; place-items: center; padding: 24px; }
.error main { max-width: 28rem; }
.error .code-label { margin: 24px 0 8px; color: var(--ink-3); font: 13px var(--mono); }
.error h1 { font-size: 32px; }
.error p { margin: 12px 0 0; color: var(--ink-2); }
.error .pill { margin-top: 28px; }

.doc-head { padding: 56px 0 32px; border-bottom: 1px solid var(--line-1); }
.doc-kicker { margin: 0 0 12px; color: var(--ink-3); font: 500 13px/1.4 var(--mono); overflow-wrap: anywhere; }
.doc-head h1 { font-size: clamp(32px, 4.2vw, 48px); }
.doc-lede { margin: 16px 0 0; max-width: 48em; color: var(--ink-2); font-size: 15px; line-height: 1.85; }
.doc-body { max-width: 52rem; }
.doc-section { padding: 36px 0 0; }
.doc-section h2 { font-size: clamp(20px, 2.4vw, 26px); letter-spacing: -0.03em; }
.doc-section p, .doc-section li { color: var(--ink-2); font-size: 15px; line-height: 1.85; }
.doc-section p { margin: 12px 0 0; }
.doc-section ul { margin: 12px 0 0; padding-left: 20px; }
.doc-section li { margin: 6px 0; }
.doc-section code, .spec-table code { padding: 2px 6px; border: 1px solid var(--line-1); border-radius: 6px; background: var(--surface-2); color: var(--ink-1); font: 13px/1.5 var(--mono); overflow-wrap: anywhere; }
.spec-table { width: 100%; border-collapse: collapse; margin: 20px 0 0; font-size: 14px; }
.spec-table th, .spec-table td { padding: 12px 16px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--line-1); }
.spec-table th { width: 34%; color: var(--ink-1); font: 500 13px/1.6 var(--mono); background: var(--surface-2); }
.spec-table td { color: var(--ink-2); }

@media (max-width: 1216px) { .deploy, .host, .after { grid-template-columns: minmax(0, 1fr); gap: 24px; } }
@media (max-width: 960px) { .protocol-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } .fit, .policy { grid-template-columns: minmax(0, 1fr); gap: 24px; } }
@media (max-width: 760px) {
  .shell { width: calc(100% - 32px); }
  .top { min-height: 72px; gap: 4px 16px; }
  .top-nav { gap: 0 14px; }
  .top-link { min-width: 44px; justify-content: center; }
  .hero { padding: 48px 0 32px; }
  .hero-title { gap: 12px; }
  .here { margin-top: 28px; padding: 22px 20px; }
  .hero-title svg { width: 36px; height: 36px; }
  h1 { font-size: clamp(34px, 8.7vw, 56px); }
  .lead { font-size: 19px; margin-top: 20px; }
  .actions { margin-top: 28px; gap: 8px; }
  .pill { min-height: 44px; max-width: 100%; padding: 10px 18px; font-size: 13px; white-space: normal; text-align: center; }
  .protocol-strip { grid-template-columns: minmax(0, 1fr); margin-top: 32px; }
  section.block { padding-top: 64px; }
  .forms > div, .deploy, .after, .host, .policy { grid-template-columns: minmax(0, 1fr); gap: 24px; }
  .more a { min-height: 44px; }
  .steps > li > pre, .steps > li > .chips { grid-column: 1 / -1; }
  .doc-head { padding: 36px 0 24px; }
  .spec-table th, .spec-table td { display: block; width: 100%; padding: 8px 12px; }
  .spec-table th { border-bottom: none; padding-bottom: 2px; }
  footer { margin-top: 80px; }
}
@media (max-width: 360px) { .forms code { white-space: normal; } }
@media (prefers-reduced-motion: reduce) { .pill { transition: none; } }
`;

type LandingCopy = { -readonly [K in keyof (typeof landingMessages)["en"]]: string };

function normalizeFormLabel(value: string): string {
  const match = /^https:\/\/edge\.forms\.takoform\.com\/forms\/([^/]+)\/([^/]+)\/?$/u.exec(
    value.trim(),
  );
  if (match?.[1] && match[2]) return `${match[1]} ${match[2]}`;
  return value.trim();
}

interface RenderedFormGroup {
  readonly title: keyof LandingCopy;
  readonly body: keyof LandingCopy;
  readonly forms: readonly string[];
}

function buildLandingFormView(
  options: LandingOptions,
  v1BasePath: string,
): {
  readonly messages: { readonly en: LandingCopy; readonly ja: LandingCopy };
  readonly groups: readonly RenderedFormGroup[];
} {
  const en: LandingCopy = { ...landingMessages.en };
  const ja: LandingCopy = { ...landingMessages.ja };

  if (options.supportedForms === undefined && options.activeFormCount === undefined) {
    return {
      messages: { en, ja },
      groups: FORM_GROUPS,
    };
  }

  if (options.supportedForms !== undefined) {
    const normalized = Array.from(
      new Set(options.supportedForms.map(normalizeFormLabel).filter((entry) => entry.length > 0)),
    );
    const activeSet = new Set(normalized);
    const knownSet = new Set<string>(FORM_GROUPS.flatMap((group) => group.forms));
    const groups: RenderedFormGroup[] = [];

    for (const group of FORM_GROUPS) {
      const activeForms = group.forms.filter((form) => activeSet.has(form));
      if (activeForms.length === 0) continue;
      groups.push({ title: group.title, body: group.body, forms: activeForms });
      if (group.title === "artifactsTitle") {
        en.artifactsTitle = `Artifacts (${activeForms.length})`;
        ja.artifactsTitle = `成果物（${activeForms.length}種）`;
      } else if (group.title === "workersTitle") {
        en.workersTitle = `Workers and HTTPS (${activeForms.length})`;
        ja.workersTitle = `WorkerとHTTPS公開（${activeForms.length}種）`;
      } else if (group.title === "dataTitle") {
        en.dataTitle = `Data (${activeForms.length})`;
        ja.dataTitle = `データ（${activeForms.length}種）`;
      } else if (group.title === "asyncTitle") {
        const hasContainer = activeSet.has("Container 1.0.0");
        en.asyncTitle = hasContainer
          ? `Queues, actors, workflows and containers (${activeForms.length})`
          : `Queues, actors and workflows (${activeForms.length})`;
        en.asyncBody = hasContainer
          ? "At-least-once queues and consumers, stateful actors, durable workflows, and OCI containers."
          : "At-least-once queues and consumers, stateful actors, and durable workflows.";
        ja.asyncTitle = hasContainer
          ? `キュー・Actor・Workflow・Container（${activeForms.length}種）`
          : `キュー・Actor・Workflow（${activeForms.length}種）`;
        ja.asyncBody = hasContainer
          ? "少なくとも一度届くキューとそのコンシューマー、状態を持つActor、永続するWorkflow、OCIコンテナを実行します。"
          : "少なくとも一度届くキューとそのコンシューマー、状態を持つActor、永続するWorkflowを実行します。";
      }
    }

    const extraForms = normalized.filter((form) => !knownSet.has(form));
    if (extraForms.length > 0) {
      en.extraFormsTitle = `Additional Forms (${extraForms.length})`;
      ja.extraFormsTitle = `その他のForm（${extraForms.length}種）`;
      en.extraFormsBody = `Additional Forms advertised by this Host at GET ${v1BasePath}/forms.`;
      ja.extraFormsBody = `このHostが GET ${v1BasePath}/forms で公開している追加Formです。`;
      groups.push({
        title: "extraFormsTitle",
        body: "extraFormsBody",
        forms: extraForms,
      });
    }

    const activeCount = normalized.length;
    const hasContainer = activeSet.has("Container 1.0.0");
    en.stripFormsLabel = `Edge Forms (${activeCount} live)`;
    ja.stripFormsLabel = `Edge Forms（${activeCount}種稼働中）`;
    en.formsTitle = `Live Edge Forms 1.0.0 (${activeCount})`;
    ja.formsTitle = `このHostで稼働中のEdge Forms 1.0.0（${activeCount}種）`;
    en.lede = `Takoserver implements the Takoform v1 protocol (takoform.com/v1) and runs ${activeCount} live Edge Forms 1.0.0 on this Host. Deploy with OpenTofu or Terraform, CLI Direct Login, or plain HTTP/JSON, and manage your account and USD wallet at /account.`;
    ja.lede = `TakoserverはTakoform v1プロトコル（takoform.com/v1）を実装し、このHost上で ${activeCount} 種のEdge Forms 1.0.0を実行します。OpenTofu・Terraform、CLI Direct Login、または標準のHTTP/JSONからデプロイでき、アカウントとUSDウォレットは同一オリジンの /account で管理できます。`;
    en.description = `Takoserver Takoform v1 Host running ${activeCount} live Edge Forms 1.0.0 at ${v1BasePath}/forms. Deploy with OpenTofu/Terraform, CLI Direct Login, or HTTP/JSON, and manage your account and USD wallet at /account.`;
    ja.description = `このTakoserver Takoform v1 Hostでは ${activeCount} 種のEdge Forms 1.0.0が ${v1BasePath}/forms で稼働しています。OpenTofu・Terraform、CLI Direct Login、HTTP/JSONでデプロイでき、アカウントとUSDウォレットは /account から管理できます。`;
    if (hasContainer && activeCount === 18) {
      en.formsLaunchNote = `This Host runs all 18 Edge Forms 1.0.0 live. Inspect schemas and capabilities at GET /.well-known/takoform and GET ${v1BasePath}/forms.`;
      ja.formsLaunchNote = `このHostでは全18種のEdge Forms 1.0.0が稼働中です。スキーマと対応状況は GET /.well-known/takoform と GET ${v1BasePath}/forms から確認できます。`;
    } else if (!hasContainer) {
      en.formsLaunchNote = `This Host runs ${activeCount} live Edge Forms 1.0.0 (listed below). Forms not advertised at GET ${v1BasePath}/forms — including Container 1.0.0 — are not enabled on this Host.`;
      ja.formsLaunchNote = `このHostでは以下に示す ${activeCount} 種のEdge Forms 1.0.0が稼働中です。Container 1.0.0 を含め、GET ${v1BasePath}/forms に掲載されないFormはこのHostでは無効です。`;
    } else {
      en.formsLaunchNote = `This Host runs ${activeCount} live Edge Forms 1.0.0 (listed below). Inspect schemas and capabilities at GET /.well-known/takoform and GET ${v1BasePath}/forms.`;
      ja.formsLaunchNote = `このHostでは以下に示す ${activeCount} 種のEdge Forms 1.0.0が稼働中です。スキーマと対応状況は GET /.well-known/takoform と GET ${v1BasePath}/forms から確認できます。`;
    }

    return { messages: { en, ja }, groups };
  }

  const count = Math.max(0, Math.trunc(options.activeFormCount ?? 0));
  en.stripFormsLabel = `Edge Forms (${count} live)`;
  ja.stripFormsLabel = `Edge Forms（${count}種稼働中）`;
  en.formsLaunchNote = `This Host advertises ${count} live Edge Forms 1.0.0 at GET ${v1BasePath}/forms. Inspect live capabilities and schemas at GET /.well-known/takoform and GET ${v1BasePath}/forms.`;
  ja.formsLaunchNote = `このHostは GET ${v1BasePath}/forms で ${count} 種のEdge Forms 1.0.0を公開しています。稼働中の対応状況とスキーマは GET /.well-known/takoform と GET ${v1BasePath}/forms から確認できます。`;
  return { messages: { en, ja }, groups: FORM_GROUPS };
}

export function landingHtml(options: LandingOptions): string {
  const locale = options.locale ?? "en";
  const siteAssets = options.siteAssets ?? options.apiOrigin !== null;
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const { messages: pageMessages, groups: renderedGroups } = buildLandingFormView(
    options,
    v1BasePath,
  );
  const copy = pageMessages[locale];
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);

  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  // Direct same-origin links on a Host root, or prefixed with apiOrigin on the static apex site.
  const accountBase = safeApiOrigin ?? "";
  const accountHref = `${accountBase}/account`;
  const signInHref = `${accountBase}/account/signin`;

  // A Host's own root is that Host's page: a shared link names the Host, and
  // search leaves it out rather than list a copy of takoserver.com's page.
  const pageUrl = safeHostOrigin
    ? `${safeHostOrigin}/`
    : `https://takoserver.com/${locale === "ja" ? "ja/" : ""}`;

  // Code snippets name the concrete origin when known, or fill location.origin on a bare Host root.
  const hostAddress = safeHostOrigin ?? "<span data-origin>$HOST</span>";
  const endpointOrigin = siteAssets ? (safeApiOrigin ?? "https://api.takoserver.com") : hostAddress;
  const v1Root = `${endpointOrigin}${safeV1BasePath}`;

  const brandHref = siteAssets && locale === "ja" ? "/ja/" : "/";
  const overviewHref = locale === "ja" ? README_JA : README_EN;
  const text = (key: keyof LandingCopy, tag = "span", attributes = "") =>
    `<${tag}${attributes} data-i18n="${key}">${escapeHtml(copy[key])}</${tag}>`;

  const formGroups = renderedGroups
    .map(
      (group) =>
        `<div><dt>${text(group.title, "h3")}${text(group.body, "p")}</dt><dd>${group.forms
          .map((form) => `<code>${escapeHtml(form)}</code>`)
          .join("")}</dd></div>`,
    )
    .join("\n");

  const here = siteAssets
    ? ""
    : `<section class="here" aria-labelledby="here-title">
${text("hereTitle", "h2", ' id="here-title"')}
${text("hereBody", "p")}
<p class="address"><code>${hostAddress}${safeV1BasePath}</code></p>
<div class="actions start"><a class="pill primary" href="${signInHref}" data-i18n="hereSignIn">${copy.hereSignIn}</a><a class="pill secondary" href="${accountHref}" data-i18n="hereAccount">${copy.hereAccount}</a></div>
<p class="more"><a href="${base}/.well-known/takoform" data-i18n="discovery">${copy.discovery}</a><a href="${base}${safeV1BasePath}/forms" data-i18n="formsLink">${copy.formsLink}</a><a href="${base}${safeV1BasePath}/offerings" data-i18n="offeringsLink">${copy.offeringsLink}</a><a href="${base}/openapi.json" data-i18n="openapi">${copy.openapi}</a></p>
</section>`;

  const locales = `<link rel="alternate" hreflang="en" href="https://takoserver.com/en/">
<link rel="alternate" hreflang="ja" href="https://takoserver.com/ja/">
<link rel="alternate" hreflang="x-default" href="https://takoserver.com/">`;

  // At the public root a Japanese browser goes to /ja/ before the body renders.
  const rootLanguage = siteAssets
    ? `<script>if(location.pathname==="/"&&(navigator.languages??[navigator.language]).map(l=>String(l).toLowerCase().split("-")[0]).find(l=>l==="ja"||l==="en")==="ja")location.replace("/ja/")</script>`
    : "";

  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Takoserver</title>
<meta name="description" content="${copy.description}">
<meta property="og:title" content="Takoserver">
<meta property="og:description" content="${copy.description}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Takoserver">
<meta property="og:locale" content="${locale === "ja" ? "ja_JP" : "en_US"}">
<meta property="og:url" content="${pageUrl}">
<meta property="og:image" content="https://takoserver.com/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
${siteAssets ? `<link rel="canonical" href="${pageUrl}">` : '<meta name="robots" content="noindex">'}
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Takoserver">
<meta name="twitter:description" content="${copy.description}">
<meta name="twitter:image" content="https://takoserver.com/og.png">
<meta name="color-scheme" content="light dark">
${siteAssets ? locales : ""}
${rootLanguage}
<link rel="icon" href="${FAVICON_HREF}">
${siteAssets ? '<link rel="preload" href="/fonts/bricolage-grotesque-latin.woff2" as="font" type="font/woff2" crossorigin>' : ""}
<style>${pageStyles}
${siteAssets ? '@font-face { font-family: "Bricolage Grotesque"; font-style: normal; font-display: swap; font-weight: 200 800; src: url("/fonts/bricolage-grotesque-latin.woff2") format("woff2"); }' : ""}
</style>
</head>
<body>
<a class="skip" href="#main" data-i18n="skip">${copy.skip}</a>
<div class="shell">
<header class="top">
<a class="brand" href="${brandHref}" aria-label="Takoserver">${takoMark(26)}<span>takoserver</span></a>
<nav class="top-nav" aria-label="${copy.navPrimary}" data-i18n-aria-label="navPrimary">
<a class="top-link" href="#forms" data-i18n="navForms">${copy.navForms}</a>
<a class="top-link" href="#quickstart" data-i18n="navQuickstart">${copy.navQuickstart}</a>
<a class="top-link" href="#account" data-i18n="navAccount">${copy.navAccount}</a>
<a class="top-link" href="#policy" data-i18n="navPolicy">${copy.navPolicy}</a>
<a class="top-link" href="#self-host" data-i18n="navSelfHost">${copy.navSelfHost}</a>
<a class="top-link" href="${signInHref}" data-i18n="navSignIn">${copy.navSignIn}</a>
<a class="top-link" href="${REPOSITORY}">GitHub</a>
</nav>
</header>
<main id="main" tabindex="-1">
<section class="hero" aria-labelledby="headline">
<div class="hero-title">${takoMark(56)}<h1 id="headline">Takoserver</h1></div>
${here}
${text("lead", "p", ' class="lead"')}
${text("lede", "p", ' class="lede"')}
<div class="actions"><a class="pill primary" href="${signInHref}" data-i18n="heroSignIn">${copy.heroSignIn}</a><a class="pill secondary" href="#quickstart" data-i18n="heroQuickstart">${copy.heroQuickstart}</a><a class="pill secondary external" href="${REPOSITORY}" data-i18n="source">${copy.source}</a></div>
<div class="protocol-strip">
<div class="protocol-card">${text("stripProtocolLabel")}<code>takoform.com/v1</code></div>
<div class="protocol-card">${text("stripDiscoveryLabel")}<a href="${base}/.well-known/takoform">GET /.well-known/takoform</a></div>
<div class="protocol-card">${text("stripFormsLabel")}<a href="${base}${safeV1BasePath}/forms">GET ${safeV1BasePath}/forms</a></div>
<div class="protocol-card">${text("stripOfferingsLabel")}<a href="${base}${safeV1BasePath}/offerings">GET ${safeV1BasePath}/offerings</a></div>
<div class="protocol-card">${text("stripAccountLabel")}<a href="${accountHref}">/account</a> · <a href="${signInHref}">/account/signin</a></div>
</div>
</section>

<section class="block" id="forms" aria-labelledby="forms-title">
${text("formsTitle", "h2", ' id="forms-title"')}
${text("formsBody", "p", ' class="intro"')}
${text("formsLaunchNote", "p", ' class="intro"')}
<dl class="forms">
${formGroups}
</dl>
<p class="more"><a href="${TAKOFORM}" data-i18n="takoform">${copy.takoform}</a><a href="${EDGE_FORMS}" data-i18n="edgeFormsLink">${copy.edgeFormsLink}</a><a href="${base}/.well-known/takoform" data-i18n="discoveryLink">${copy.discoveryLink}</a><a href="${base}${safeV1BasePath}/forms" data-i18n="formsCatalogLink">${copy.formsCatalogLink}</a></p>
</section>

<section class="block" id="quickstart" aria-labelledby="quickstart-title">
${text("quickstartTitle", "h2", ' id="quickstart-title"')}
${text("quickstartBody", "p", ' class="intro"')}
<div class="deploy">
<div>
${text("tofuTitle", "h3")}
${text("tofuBody", "p")}
<ol class="chain">
<li>${text("tofuStep1", "p")}</li>
<li>${text("tofuStep2", "p")}</li>
<li>${text("tofuStep3", "p")}</li>
</ol>
<div class="code">
<pre tabindex="0"><span class="file">main.tf</span>terraform {
  required_providers {
    takoform = {
      source = "registry.terraform.io/tako0614/takoform"
    }
  }
}

provider "takoform" {
  endpoint = "${endpointOrigin}"
  # Set TAKOFORM_TOKEN or token_file (keep tokens out of HCL)
}

resource "takoform_module_worker" "hello" {
  name = "hello"
}

resource "takoform_edge_kv_namespace" "cache" {
  name = "hello-cache"
}</pre>
${text("tofuCmdLabel", "p")}
<pre tabindex="0">export TAKOFORM_TOKEN="&lt;bearer token&gt;"
tofu init
tofu apply</pre>
</div>
<p class="more"><a href="${PROVIDER_REGISTRY}" data-i18n="providerLink">${copy.providerLink}</a><a href="${signInHref}" data-i18n="accountSignInAction">${copy.accountSignInAction}</a></p>
</div>
<div>
${text("cliHttpTitle", "h3")}
<div class="code">
${text("cliLoginLabel", "p")}
<pre tabindex="0">curl -sS ${endpointOrigin}/.well-known/takoform

curl -sS -X POST ${v1Root}/login \\
  -H "Content-Type: application/json" \\
  -d '{"clientName":"my-cli"}'
# Open verificationUrl, sign in at /account/signin, approve,
# then poll POST ${v1Root}/login/&lt;id&gt;/poll</pre>
${text("httpCreateLabel", "p")}
<pre tabindex="0">curl -sS -X POST ${v1Root}/resources \\
  -H "Authorization: Bearer $TAKOFORM_TOKEN" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: create-hello-worker-001" \\
  -d '{"form":"${EDGE_FORMS}/forms/ModuleWorker/1.0.0/","name":"hello","spec":{}}'</pre>
${text("httpUpdateLabel", "p")}
<pre tabindex="0">curl -sS -X PUT "${v1Root}/resources/$DEPLOYMENT_UID" \\
  -H "Authorization: Bearer $TAKOFORM_TOKEN" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: deploy-hello-v2-001" \\
  -H "Expected-Generation: 1" \\
  -d '{"spec":{"worker":{"resourceUid":"&lt;worker UID&gt;"},"versions":[{"workerVersion":{"resourceUid":"&lt;version UID&gt;"},"weight":10000}]}}'</pre>
</div>
</div>
</div>
</section>

<section class="block" id="account" aria-labelledby="account-title">
${text("accountTitle", "h2", ' id="account-title"')}
${text("accountIntro", "p", ' class="intro"')}
<div class="after">
<div>
${text("accountSurfaceTitle", "h3")}
${text("accountSurfaceBody", "p")}
<div class="actions start"><a class="pill primary" href="${signInHref}" data-i18n="accountSignInAction">${copy.accountSignInAction}</a><a class="pill secondary" href="${accountHref}" data-i18n="accountOpenAction">${copy.accountOpenAction}</a></div>
</div>
<div>
${text("billingSurfaceTitle", "h3")}
${text("billingSurfaceBody", "p")}
<p class="more"><a href="${base}${safeV1BasePath}/offerings" data-i18n="offeringsAction">${copy.offeringsAction}</a><a href="${accountHref}" data-i18n="accountOpenAction">${copy.accountOpenAction}</a></p>
</div>
</div>
</section>

<section class="block" id="policy" aria-labelledby="policy-title">
${text("policyTitle", "h2", ' id="policy-title"')}
${text("policyIntro", "p", ' class="intro"')}
<div class="policy">
<article id="pricing">
${text("pricingTitle", "h3")}
${text("pricingBody", "p")}
<p class="more"><a href="${base}${safeV1BasePath}/offerings" data-i18n="pricingLink">${copy.pricingLink}</a><a href="/payment-methods/org-wallet/1.0.0" data-i18n="paymentMethodLink">${copy.paymentMethodLink}</a></p>
</article>
<article id="billing-policy">
${text("billingPolicyTitle", "h3")}
${text("billingPolicyBody", "p")}
<p class="more"><a href="${accountHref}" data-i18n="billingPolicyLink">${copy.billingPolicyLink}</a></p>
</article>
<article id="terms">
${text("termsTitle", "h3")}
${text("termsBody", "p")}
<p class="more"><a href="/terms" data-i18n="termsPageLink">${copy.termsPageLink}</a><a href="${base}/.well-known/takoform" data-i18n="termsDiscoveryLink">${copy.termsDiscoveryLink}</a><a href="${LICENSE_URL}" data-i18n="licenseLink">${copy.licenseLink}</a></p>
</article>
<article id="privacy">
${text("privacyTitle", "h3")}
${text("privacyBody", "p")}
<p class="more"><a href="${SECURITY_POLICY}" data-i18n="securityPolicyLink">${copy.securityPolicyLink}</a><a href="${SECURITY_GUIDE}" data-i18n="security">${copy.security}</a></p>
</article>
</div>
</section>

<section class="block" id="self-host" aria-labelledby="self-host-title">
${text("selfHostTitle", "h2", ' id="self-host-title"')}
${text("selfHostIntro", "p", ' class="intro"')}
<div class="host">
<ol class="steps">
<li>${text("selfHostStep1", "p")}<pre tabindex="0">git clone ${REPOSITORY}
cd takoserver
COMMIT=$(git rev-parse origin/main)
git checkout --detach "$COMMIT"
bun install --frozen-lockfile</pre></li>
<li>${text("selfHostStep2", "p")}<span class="chips"><code>TAKOSERVER_PUBLIC_ORIGIN</code><code>TAKOSERVER_TAKOFORM_V1_CONFIG</code><code>TAKOSERVER_TAKOFORM_V1_CURSOR_KEY</code></span><pre tabindex="0">bun --no-env-file src/entry-bun.ts</pre><p class="more"><a href="${WORKERD_RELEASE}" data-i18n="releases">${copy.releases}</a></p></li>
<li>${text("selfHostStep3", "p")}<p class="more"><a href="${MONITORING}" data-i18n="monitoring">${copy.monitoring}</a><a href="${BACKUP}" data-i18n="backup">${copy.backup}</a><a href="${UPDATE}" data-i18n="update">${copy.update}</a></p></li>
</ol>
<aside>
${text("selfHostNote", "p", ' class="note"')}
<div class="actions start"><a class="pill primary external" href="${INSTALL_GUIDE}" data-i18n="install">${copy.install}</a></div>
<p class="more"><a href="${overviewHref}" data-locale-href-en="${README_EN}" data-locale-href-ja="${README_JA}" data-i18n="overview">${copy.overview}</a><a href="${PREREQUISITES}" data-i18n="prerequisites">${copy.prerequisites}</a><a href="${DOCKER_GUIDE}" data-i18n="docker">${copy.docker}</a><a href="${SECURITY_GUIDE}" data-i18n="security">${copy.security}</a></p>
</aside>
</div>
</section>

<section class="block" id="ecosystem" aria-labelledby="ecosystem-title">
${text("ecosystemTitle", "h2", ' id="ecosystem-title"')}
${text("ecosystemIntro", "p", ' class="intro"')}
<div class="fit">
<div>${text("ecoTakoformTitle", "h3")}${text("ecoTakoformBody", "p")}<p class="more"><a href="${TAKOFORM}" data-i18n="takoform">${copy.takoform}</a><a href="${EDGE_FORMS}" data-i18n="edgeFormsLink">${copy.edgeFormsLink}</a></p></div>
<div>${text("ecoHostTitle", "h3")}${text("ecoHostBody", "p")}<p class="more"><a href="${SECURITY_GUIDE}" data-i18n="security">${copy.security}</a></p></div>
<div>${text("ecoTakosumiTitle", "h3")}${text("ecoTakosumiBody", "p")}<p class="more"><a href="${TAKOSUMI}" data-i18n="takosumi">${copy.takosumi}</a></p></div>
</div>
</section>
</main>
<footer>
<span class="footer-brand">takoserver</span>
<nav class="footer-links" aria-label="${copy.navFooter}" data-i18n-aria-label="navFooter">
<a href="${base}/.well-known/takoform" data-i18n="discovery">${copy.discovery}</a>
<a href="${base}${safeV1BasePath}/forms" data-i18n="formsLink">${copy.formsLink}</a>
<a href="${base}${safeV1BasePath}/offerings" data-i18n="offeringsLink">${copy.offeringsLink}</a>
<a href="${accountHref}" data-i18n="accountLink">${copy.accountLink}</a>
<a href="${signInHref}" data-i18n="signInLink">${copy.signInLink}</a>
<a href="#policy" data-i18n="policyLink">${copy.policyLink}</a>
<a href="/terms" data-i18n="termsFooterLink">${copy.termsFooterLink}</a>
<a href="/payment-methods/org-wallet/1.0.0" data-i18n="paymentMethodFooterLink">${copy.paymentMethodFooterLink}</a>
<a href="${base}/openapi.json" data-i18n="openapi">${copy.openapi}</a>
<a href="${base}/.well-known/takoserver" data-i18n="product">${copy.product}</a>
<a href="${TAKOFORM}">Takoform</a>
<a href="${EDGE_FORMS}">Edge Forms</a>
<a href="${TAKOSUMI}">Takosumi</a>
<a href="${REPOSITORY}" data-i18n="source">${copy.source}</a>
</nav>
</footer>
</div>
<script>
const messages=${JSON.stringify(pageMessages).replaceAll("<", "\\u003c")};
const pathLocale=location.pathname.split("/")[1];
const setLocale=(locale)=>{const lang=locale==="ja"?"ja":"en";document.documentElement.lang=lang;for(const selector of['meta[name="description"]','meta[property="og:description"]','meta[name="twitter:description"]'])document.querySelector(selector).content=messages[lang].description;for(const node of document.querySelectorAll("[data-i18n]"))node.textContent=messages[lang][node.dataset.i18n];for(const node of document.querySelectorAll("[data-i18n-aria-label]"))node.setAttribute("aria-label",messages[lang][node.dataset.i18nAriaLabel]);for(const node of document.querySelectorAll("[data-locale-href-en]"))node.href=lang==="ja"?node.dataset.localeHrefJa:node.dataset.localeHrefEn};
const browserLocale=(navigator.languages??[navigator.language]).map(language=>String(language).toLowerCase().split("-")[0]).find(language=>language==="ja"||language==="en")??"en";
setLocale(pathLocale==="ja"||pathLocale==="en"?pathLocale:browserLocale);
${siteAssets ? "" : 'for(const node of document.querySelectorAll("[data-origin]"))node.textContent=location.origin;'}
</script>
</body>
</html>
`;
}

const staticDocumentShell = (input: {
  readonly title: string;
  readonly description: string;
  readonly canonicalPath: string;
  readonly kicker: string;
  readonly heading: string;
  readonly lede: string;
  readonly body: string;
  readonly options?: StaticDocumentOptions;
}): string => {
  const options = input.options ?? {};
  const siteAssets =
    options.siteAssets ?? (options.apiOrigin !== null && options.hostOrigin === undefined);
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);
  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountBase = safeApiOrigin ?? "";
  const accountHref = `${accountBase}/account`;
  const canonicalUrl = `https://takoserver.com${input.canonicalPath}`;
  const pageUrl = safeHostOrigin ? `${safeHostOrigin}${input.canonicalPath}` : canonicalUrl;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(input.title)}</title>
<meta name="description" content="${escapeHtml(input.description)}">
<meta property="og:title" content="${escapeHtml(input.title)}">
<meta property="og:description" content="${escapeHtml(input.description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Takoserver">
<meta property="og:url" content="${pageUrl}">
${siteAssets ? `<link rel="canonical" href="${canonicalUrl}">` : '<meta name="robots" content="noindex">'}
<meta name="color-scheme" content="light dark">
<link rel="icon" href="${FAVICON_HREF}">
${siteAssets ? '<link rel="preload" href="/fonts/bricolage-grotesque-latin.woff2" as="font" type="font/woff2" crossorigin>' : ""}
<style>${pageStyles}
${siteAssets ? '@font-face { font-family: "Bricolage Grotesque"; font-style: normal; font-display: swap; font-weight: 200 800; src: url("/fonts/bricolage-grotesque-latin.woff2") format("woff2"); }' : ""}
</style>
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<div class="shell">
<header class="top">
<a class="brand" href="/" aria-label="Takoserver">${takoMark(26)}<span>takoserver</span></a>
<nav class="top-nav" aria-label="Primary">
<a class="top-link" href="/">Home</a>
<a class="top-link" href="/terms">Terms</a>
<a class="top-link" href="/payment-methods/org-wallet/1.0.0">Payment Method</a>
<a class="top-link" href="${accountHref}">Account</a>
<a class="top-link" href="${REPOSITORY}">GitHub</a>
</nav>
</header>
<main id="main" tabindex="-1" class="doc-body">
<header class="doc-head">
<p class="doc-kicker">${escapeHtml(input.kicker)}</p>
<h1>${escapeHtml(input.heading)}</h1>
<p class="doc-lede">${escapeHtml(input.lede)}</p>
</header>
${input.body}
</main>
<footer>
<span class="footer-brand">takoserver</span>
<nav class="footer-links" aria-label="Resources and links">
<a href="/">Home</a>
<a href="/terms">Terms of Service</a>
<a href="/payment-methods/org-wallet/1.0.0">Organization Wallet 1.0.0</a>
<a href="${base}/.well-known/takoform">Takoform v1 discovery</a>
<a href="${base}${safeV1BasePath}/offerings">Offerings</a>
<a href="${accountHref}">Account</a>
<a href="${LICENSE_URL}">AGPL-3.0-or-later</a>
<a href="${REPOSITORY}">Source code</a>
</nav>
</footer>
</div>
</body>
</html>
`;
};

/**
 * Static zero-JS Terms of Service page served at `/terms` (and `/terms/`) by
 * both the Host Worker and the static apex site (`takoserver.com`).
 */
export function termsHtml(options: StaticDocumentOptions = {}): string {
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);
  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountHref = `${safeApiOrigin ?? ""}/account`;

  const body = `
<section class="doc-section" id="scope">
<h2>1. Service Scope &amp; Machine-Readable Discovery</h2>
<p>Takoserver Hosted operates an independent Takoform v1 (<code>takoform.com/v1</code>) Host on Host-owned supply. Takoserver is not a BYOC control plane and never asks for your cloud-provider credentials.</p>
<p>Live supported Edge Forms, published Offerings, pricing revisions, tax handling, and settlement limits are advertised machine-readably at <a href="${base}/.well-known/takoform"><code>GET /.well-known/takoform</code></a>, <a href="${base}${safeV1BasePath}/forms"><code>GET ${safeV1BasePath}/forms</code></a>, and <a href="${base}${safeV1BasePath}/offerings"><code>GET ${safeV1BasePath}/offerings</code></a>.</p>
</section>

<section class="doc-section" id="billing">
<h2>2. Prepaid Organization Wallet Billing (USD)</h2>
<p>Paid metered Resources on Takoserver Hosted are billed in <code>USD</code> at micro-dollar precision (<code>billingPrecision: 6</code>) using the <a href="/payment-methods/org-wallet/1.0.0"><code>https://takoserver.com/payment-methods/org-wallet/1.0.0</code></a> payment method.</p>
<ul>
<li>Organizations pre-fund their shared USD wallet via Stripe Checkout at <a href="${accountHref}"><code>/account</code></a> and manage payment methods and receipts in Stripe Billing Portal.</li>
<li>Postpaid billing is not supported. Standing and windowed Allowances require prepaid Organization Wallet balance.</li>
<li>Unit prices and billing precision are pinned per immutable Offering revision before you bind a Resource.</li>
</ul>
</section>

<section class="doc-section" id="taxes">
<h2>3. Taxes (<code>taxMode: &quot;exclusive&quot;</code>)</h2>
<p>Published Offering unit prices exclude applicable taxes (<code>taxMode: &quot;exclusive&quot;</code>). Any applicable sales tax, VAT, or similar government levy is calculated and disclosed prior to payment confirmation or checkout settlement.</p>
</section>

<section class="doc-section" id="refunds">
<h2>4. Refund Policy (<code>refundPolicy: &quot;credit_only&quot;</code>)</h2>
<p>When a Takoform v1 Allowance closes, usage metering drains and freezes, exact billed USD micros are settled, and any unused prepaid escrow is returned to the Organization&apos;s wallet as non-expiring purchased USD credit.</p>
<p>Prepaid Organization Wallet balances are refundable only as Organization Wallet credit (<code>credit_only</code>) and are not refunded to the original payment instrument, except where a cash refund is required by applicable law. Failed resource operations release holds at $0.</p>
</section>

<section class="doc-section" id="exit-grace">
<h2>5. Exit Grace Period (24 Hours / <code>86400s</code>)</h2>
<p>When an Allowance is closed, exhausted, or expires, bound Resources are not immediately destroyed. Resources enter a minimum 24-hour (<code>86400</code> seconds) Exit Grace Period with a visible <code>exitDeadline</code> timestamp.</p>
<p>During the Exit Grace Period, the Principal may attach a new funded Allowance, export data, or <code>DELETE</code> bound Resources at no additional charge.</p>
</section>

<section class="doc-section" id="fair-use">
<h2>6. Fair Use &amp; Abuse Suspension (Takoform v1 Settlement &sect;7)</h2>
<p>You may not use Takoserver Hosted for unlawful activity, unauthorized network scanning or attack traffic, malware distribution, credential abuse, or attempts to bypass Host isolation, rate limits, or capacity boundaries.</p>
<p>If Takoserver suspends execution for abuse or a policy violation, active execution is halted while preserving a data-export window in accordance with Takoform v1 Settlement &sect;7, except where immediate deletion or preservation lock is required by law or to prevent ongoing harm.</p>
</section>

<section class="doc-section" id="open-source">
<h2>7. Open-Source Software &amp; Self-Host Portability</h2>
<p>Takoserver&apos;s Host software is open source under <a href="${LICENSE_URL}"><code>AGPL-3.0-or-later</code></a>. Infrastructure definitions use the portable Takoform v1 Edge Forms 1.0.0 contract so you can self-host Takoserver on your own infrastructure or move workloads to any other conforming Takoform v1 Host without vendor lock-in.</p>
<p class="more"><a href="/payment-methods/org-wallet/1.0.0">Organization Wallet Payment Method Spec</a><a href="${accountHref}">Manage Organization Wallet (/account)</a><a href="${SECURITY_POLICY}">Security Policy</a><a href="${LICENSE_URL}">AGPL-3.0-or-later License</a></p>
</section>`;

  return staticDocumentShell({
    title: "Terms of Service | Takoserver",
    description:
      "Takoserver Hosted Takoform v1 Terms of Service: prepaid USD Organization Wallet billing, credit_only refund policy, taxMode exclusive, 24-hour (86400s) Exit Grace Period, Settlement §7 export window protection, and AGPL-3.0-or-later self-host portability.",
    canonicalPath: "/terms",
    kicker: "TAKOSERVER HOSTED · TAKOFORM V1",
    heading: "Terms of Service",
    lede: "Commercial and operational terms for Takoserver Hosted Takoform v1 service. Machine-readable settlement limits, active Offerings, and this termsUrl are published at GET /.well-known/takoform.",
    body,
    options,
  });
}

/**
 * Static zero-JS Payment Method Specification page served at
 * `/payment-methods/org-wallet/1.0.0` (and with trailing slash) by both the
 * Host Worker and the static apex site (`takoserver.com`).
 */
export function orgWalletPaymentMethodHtml(options: StaticDocumentOptions = {}): string {
  const v1BasePath = normalizeV1BasePath(options.v1BasePath);
  const safeApiOrigin = options.apiOrigin ? escapeHtml(options.apiOrigin) : null;
  const safeHostOrigin = options.hostOrigin ? escapeHtml(options.hostOrigin) : null;
  const safeV1BasePath = escapeHtml(v1BasePath);
  const base = safeApiOrigin ?? safeHostOrigin ?? "";
  const accountHref = `${safeApiOrigin ?? ""}/account`;

  const body = `
<section class="doc-section" id="contract">
<h2>1. Declared Payment Method Contract</h2>
<p>This document specifies the canonical Takoform v1 Settlement Payment Method identified by the <code>ExactUrl</code> <code>https://takoserver.com/payment-methods/org-wallet/1.0.0</code>.</p>
<table class="spec-table">
<tbody>
<tr><th scope="row">method</th><td><code>https://takoserver.com/payment-methods/org-wallet/1.0.0</code></td></tr>
<tr><th scope="row">label</th><td><code>Organization wallet</code></td></tr>
<tr><th scope="row">asset</th><td><code>USD</code></td></tr>
<tr><th scope="row">billingModel</th><td><code>prepaid</code></td></tr>
<tr><th scope="row">settlementQuantum</th><td><code>0.000001</code> (1 USD micro)</td></tr>
<tr><th scope="row">minAmount</th><td><code>0.000001</code></td></tr>
<tr><th scope="row">maxAmount</th><td><code>90071992547409.91</code></td></tr>
<tr><th scope="row">supportsStanding</th><td><code>true</code></td></tr>
<tr><th scope="row">maxWindowSeconds</th><td><code>null</code> (unbounded standing Allowances supported via prepaid escrow)</td></tr>
<tr><th scope="row">supportsTopUp</th><td><code>true</code></td></tr>
<tr><th scope="row">refundPolicy</th><td><code>credit_only</code></td></tr>
<tr><th scope="row">autonomous</th><td><code>true</code></td></tr>
<tr><th scope="row">challengeRequired</th><td><code>false</code></td></tr>
</tbody>
</table>
</section>

<section class="doc-section" id="funding">
<h2>2. Funding Source &amp; Principal Binding</h2>
<p>The Organization Wallet rail draws exclusively from the authenticated Organization Principal&apos;s (<code>org:&lt;organizationId&gt;</code>) prepaid, non-expiring purchased USD wallet balance.</p>
<ul>
<li>Organizations add funds to their shared USD wallet via Stripe Checkout at <a href="${accountHref}"><code>/account</code></a> and manage payment methods and receipts through Stripe Billing Portal.</li>
<li>Because wallet funds are pre-deposited before Allowance creation, opening or topping up an Allowance executes autonomously (<code>autonomous: true</code>, <code>challengeRequired: false</code>) with no interactive browser redirect.</li>
<li>Only non-expiring purchased USD wallet credit is eligible to back Allowance escrow, ensuring unused balances returned on Allowance close remain non-expiring purchased credit.</li>
</ul>
</section>

<section class="doc-section" id="lifecycle">
<h2>3. Allowance Lifecycle</h2>
<ul>
<li><strong>Open (<code>POST ${safeV1BasePath}/allowances</code>):</strong> Accepts <code>asset: &quot;USD&quot;</code>, <code>method: &quot;https://takoserver.com/payment-methods/org-wallet/1.0.0&quot;</code>, and a positive whole USD-micro <code>maxAmount</code> (at least <code>0.000001</code>), with either a finite <code>windowSeconds</code> or standing <code>windowSeconds: null</code>. Atomically reserves and escrows funds under the request&apos;s <code>Idempotency-Key</code>. Insufficient balance fails closed without creating partial funding.</li>
<li><strong>Top-up / extend (<code>POST ${safeV1BasePath}/allowances/{id}/fund</code>):</strong> Adds whole USD-micro prepaid escrow (<code>supportsTopUp: true</code>) or extends a finite window when existing backing covers the extended deadline.</li>
<li><strong>Close (<code>POST ${safeV1BasePath}/allowances/{id}/close</code>):</strong> Drains and freezes metered usage at <code>billingPrecision: 6</code>, settles exact billed USD micros, and credits any unused prepaid escrow back to the Organization&apos;s non-expiring purchased wallet balance (<code>refundPolicy: &quot;credit_only&quot;</code>).</li>
</ul>
</section>

<section class="doc-section" id="references">
<h2>4. Related Resources</h2>
<p>Use of this payment method is governed by the <a href="/terms">Takoserver Terms of Service</a> (<code>taxMode: &quot;exclusive&quot;</code>, 24-hour / <code>86400s</code> Exit Grace Period).</p>
<p class="more"><a href="/terms">Terms of Service (/terms)</a><a href="${accountHref}">Fund Organization Wallet (/account)</a><a href="${base}${safeV1BasePath}/offerings">Live Offerings (${safeV1BasePath}/offerings)</a><a href="${base}/.well-known/takoform">Host Discovery (/.well-known/takoform)</a></p>
</section>`;

  return staticDocumentShell({
    title: "Organization Wallet Payment Method 1.0.0 | Takoserver",
    description:
      "Takoform v1 Payment Method specification for https://takoserver.com/payment-methods/org-wallet/1.0.0: prepaid USD Organization Wallet funded via Stripe Checkout at /account.",
    canonicalPath: "/payment-methods/org-wallet/1.0.0",
    kicker: "TAKOFORM V1 PAYMENT METHOD SPECIFICATION",
    heading: "Organization Wallet (1.0.0)",
    lede: "Canonical ExactUrl specification for https://takoserver.com/payment-methods/org-wallet/1.0.0 — autonomous prepaid USD Settlement Allowances backed by an Organization's shared wallet funded via Stripe Checkout at /account.",
    body,
    options,
  });
}

/**
 * The missing-page response, in the same visual system: one page for every
 * missing address. It reads in the language the rest of the site would:
 * Japanese under /ja/, English under /en/, and otherwise the browser's first
 * choice of the two.
 */
export function notFoundHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>404 | Takoserver</title>
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<link rel="icon" href="${FAVICON_HREF}">
<style>${pageStyles}</style>
</head>
<body class="error">
<main>
<a class="brand" href="/" aria-label="Takoserver">${takoMark(26)}<span>takoserver</span></a>
<p class="code-label">404</p>
<h1 data-404="title">Page not found</h1>
<p data-404="body">This address does not name a page on takoserver.com.</p>
<a class="pill primary" href="/" data-404="back">Back to takoserver.com</a>
</main>
<script>
const ja={title:"ページが見つかりません",body:"このアドレスにtakoserver.comのページはありません。",back:"takoserver.comに戻る"};
const first=location.pathname.split("/")[1];
const browser=(navigator.languages??[navigator.language]).map(l=>String(l).toLowerCase().split("-")[0]).find(l=>l==="ja"||l==="en");
if(first==="ja"||(first!=="en"&&browser==="ja")){document.documentElement.lang="ja";for(const node of document.querySelectorAll("[data-404]"))node.textContent=ja[node.dataset["404"]];for(const link of document.querySelectorAll('[data-404="back"],.brand'))link.href="/ja/";}
</script>
</body>
</html>
`;
}
