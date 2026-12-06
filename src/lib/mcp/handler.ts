import { type ToolContext, tools } from "./tools";
import { type ToolAnnotations, type ToolDef, resolveOrg } from "./shared";
import { logAi, logApi, logChat, logMcp, type ActivityAction, type ToolCallChannel } from "@/db/activity";
import { publicBaseUrl, trustedOrigins } from "@/lib/base-url";
import { MCP_SERVER_ICONS } from "./mcp-icons";
import { getOrgSummary, type OrgSummary } from "./org";
import { recordToolCall } from "@/lib/usage/record";

type McpAudit = {
  action: ActivityAction;
  entityType: string;
  entityId: number | null;
  // Org to log under when it can't be derived from the call's args — e.g.
  // accept_invitation, where the org only becomes the user's *after* the call.
  organizationId?: string;
};

// Verb prefixes whose entity type is simply the rest of the tool name.
const AUDIT_VERB_PREFIXES: ReadonlyArray<[prefix: string, action: ActivityAction]> = [
  ["create_", "create"],
  ["update_", "update"],
  ["delete_", "delete"],
];

// Tools whose name doesn't follow the verb_entity convention. Read tools are
// normally not logged — except employee reads, which carry PII (email/phone +
// masked national id/account) and are logged as "read". Employee bank-account
// writes (create_/update_/delete_employee_bank_account) are covered by the verb
// prefixes above with entityType "employee_bank_account", same as the web side.
const AUDIT_BY_NAME: Record<string, Pick<McpAudit, "action" | "entityType">> = {
  bulk_create_transactions: { action: "create", entityType: "transaction" },
  pay_employee_salary: { action: "create", entityType: "payslip" },
  unlink_payslip_payment: { action: "update", entityType: "payslip" },
  mark_accountant_notified: { action: "update", entityType: "transaction" },
  unmark_accountant_notified: { action: "update", entityType: "transaction" },
  list_employees: { action: "read", entityType: "employee" },
  get_employee: { action: "read", entityType: "employee" },
  list_employee_bank_accounts: { action: "read", entityType: "employee_bank_account" },
  accept_invitation: { action: "create", entityType: "member" },
  // 廠商計費（tools-vendor-billing.ts）：entity type 與網頁端一致
  upsert_vendor_billing_account: { action: "update", entityType: "vendor_billing_account" },
  upsert_payment_method: { action: "update", entityType: "payment_method" },
  resolve_vendor_invoice: { action: "update", entityType: "vendor_invoice" },
  // 合併交易對象：記在目標上（結果的 id）；來源同時被軟刪除。
  merge_parties: { action: "update", entityType: "party" },
  // 待連結：掛上候選 / 略過 / 指定對象，都記在交易上
  resolve_transaction_link: { action: "update", entityType: "transaction" },
  // 收款分配（0043）：記在交易上（結果的 id 就是 transactionId），與網頁端 logWeb 一致。
  set_payment_allocations: { action: "update", entityType: "transaction" },
  // 成員提交自己的代墊（tools-transactions.ts）：建一筆 advance 交易。
  submit_advance: { action: "create", entityType: "transaction" },
  // API / MCP 上傳檔案到收件匣（tools-documents.ts）：記在新建的 document 上（結果的 documentId）。
  upload_document: { action: "create", entityType: "document" },
  // AI 規則（tools-ai-rules.ts）：remove_ 是軟刪。
  remove_ai_rule: { action: "delete", entityType: "ai_rule" },
};

/** The numeric entity id a tool result names, if any (`id`, then `documentId`, else first of `ids`). */
function auditEntityId(out: unknown): number | null {
  if (!out || typeof out !== "object") return null;
  const o = out as Record<string, unknown>;
  if (typeof o.id === "number") return o.id;
  if (typeof o.documentId === "number") return o.documentId;
  if (Array.isArray(o.ids) && typeof o.ids[0] === "number") return o.ids[0];
  return null;
}

// Derive an audit-log entry from a tool name + its result. Returns null for
// most read-only tools (list_/get_/...) so only writes get logged. Entity
// types match the web side.
export function deriveMcpAudit(name: string, out: unknown): McpAudit | null {
  const entityId = auditEntityId(out);
  const byPrefix = AUDIT_VERB_PREFIXES.find(([prefix]) => name.startsWith(prefix));
  if (byPrefix) {
    const [prefix, action] = byPrefix;
    return { action, entityType: name.slice(prefix.length), entityId };
  }
  const byName = AUDIT_BY_NAME[name];
  if (!byName) return null;
  const audit: McpAudit = { ...byName, entityId };
  if (name === "accept_invitation") {
    const orgId = (out as { organizationId?: unknown } | null)?.organizationId;
    if (typeof orgId === "string") audit.organizationId = orgId;
  }
  return audit;
}

// Minimal MCP server over JSON-RPC 2.0 (Streamable HTTP, stateless). No SDK
// dependency — Workers-friendly. Handles initialize / tools.list / tools.call /
// ping and ignores notifications. Auth (OAuth bearer token -> userId, or an
// organization API key -> its creator + ctx.apiKey) is done in the route; this
// module trusts ctx.userId.

// ---------------------------------------------------------------------------
// Server identity
// ---------------------------------------------------------------------------

/** Bump on every published change to tools, schemas or instructions. Clients
 *  (and OpenAI's plugin "Scan Tools") key their cached snapshot off this. */
export const SERVER_VERSION = "1.19.0";

/** Public base URL of this deployment; doubles as the OAuth issuer.
 *  Keep in sync with the `resource` passed to `mcp()` in src/lib/auth.ts. */
export const PUBLIC_BASE_URL = publicBaseUrl();

/** Canonical resource identifier of this MCP server (RFC 8707 / RFC 9728).
 *  ChatGPT echoes this exact string as the `resource` OAuth parameter. */
export const MCP_RESOURCE = `${PUBLIC_BASE_URL}/mcp`;

/** RFC 9728 metadata URL, using the path-insertion form the MCP authorization
 *  spec requires for a resource that lives under a path (`/mcp`). */
export const MCP_RESOURCE_METADATA_URL = `${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource/mcp`;

/** Scopes better-auth's `mcp` plugin advertises and issues. Mirrored per tool
 *  as `securitySchemes` so ChatGPT can render an accurate consent screen. */
export const MCP_SCOPES = ["openid", "profile", "email", "offline_access"];

const SERVER_INFO = {
  name: "pathors-internal",
  // Human-readable display name (MCP `BaseMetadata.title`); this is what a
  // client shows in its UI instead of the machine name.
  title: "Pathors Internal — 內部帳務",
  version: SERVER_VERSION,
  websiteUrl: PUBLIC_BASE_URL,
  // MCP 2025-11-25 `Implementation.icons`（SEP-973）：沿用 src/app/icon.svg 的 logo，
  // 讓會畫 server icon 的 client（例如 Codex）能把 Internal 跟其他 *.pathors.com
  // connector 分開。舊版 client 不認得這個欄位會直接忽略，所以不必跟著升 protocol version。
  icons: MCP_SERVER_ICONS,
};

/** Protocol revisions this server speaks, newest first. */
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

// Returned to the client at initialize. 組織預設是使用者「目前的組織」（網頁切換器選的那個，
// migrations/0046），不再要模型每段對話先問一次；每個 tools/call 結果都帶它實際跑在哪個組織
// （_meta["pathors/organization"] 與一行 "Organization: <name>"）。
const INSTRUCTIONS = [
  "This server is the operational surface for one organization's bookkeeping: ledger transactions (management & tax books), parties, categories, bank accounts, invoices, projects, subscriptions, contracts, employees, payroll records, and reconciliations.",
  "It is a bookkeeping system and nothing else. Every write creates or edits a record in this organization's own books. No tool moves money: none of them initiates, authorizes or executes a payment, transfer, payout or trade, and the server cannot instruct any bank, card or payment provider — the only bank link is an optional, read-only Wise integration (wise_* tools) that reads balances and statements and can import them into the ledger. The Azure / GCP billing integrations are read-only too: they record which platform account is paid by which card or invoice and reconcile cloud invoices against existing ledger rows (vendor billing tools). Words like pay, payment, transfer, salary, reimbursement and advance always describe an entry being recorded, never money being sent.",
  "The signed-in account may belong to multiple organizations. Tools act on the user's current organization (the one selected in the web app) unless you pass organizationId; every tool result says which organization it ran in. Do not ask the user which organization to use.",
  "Pass organizationId (id or slug from list_organizations) only to act on another organization. When something the user names (a party, contract or project) is not found in the current organization, look for it in their other organizations (list_organizations, then retry with organizationId) and tell the user which organization the answer comes from.",
  "If list_organizations is empty, or the user says they were invited to an organization, call list_my_invitations and offer to accept the right one with accept_invitation after the user confirms — invitations are sent from the web app, and this is the only way to join an organization over MCP.",
  "Before creating or editing a record that references another entity (categoryId, accountId, partyName/Id, projectId, contractId, subscriptionId), look the id up first with the relevant list_* tool (list_categories, list_bank_accounts, list_parties, list_projects, …) — never invent ids. Valid values for fixed fields are listed as enums in each tool's input schema.",
].join(" ");

// ---------------------------------------------------------------------------
// HTTP / CORS helpers (shared with src/app/mcp/route.ts)
// ---------------------------------------------------------------------------

const CORS_ALLOW_HEADERS =
  "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID";
// WWW-Authenticate must be readable by browser-side clients or they can never
// discover the OAuth metadata URL from a 401.
const CORS_EXPOSE_HEADERS = "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version";

// Browser origins allowed to talk to /mcp. The MCP spec requires servers to
// validate `Origin` (DNS-rebinding defence). Requests with no Origin header —
// which is how ChatGPT, Codex and Claude actually connect, server-to-server —
// are unaffected. Add a host here if a new browser-based client shows up.
// 自家的 origin 不寫死：跟 better-auth 的 trustedOrigins 同一份（BETTER_AUTH_URL +
// TRUSTED_ORIGINS，非 production 再加 localhost:3000），自架的人改 env 就好。
const ALLOWED_ORIGINS = new Set(
  [
    PUBLIC_BASE_URL,
    ...trustedOrigins(),
    "https://chatgpt.com",
    "https://chat.openai.com",
    "https://platform.openai.com",
    "https://codex.openai.com",
    "https://claude.ai",
    "https://claude.com",
    // 其他常見的 agentic client（瀏覽器版或 webview 會帶 Origin 的那些）。
    // 桌面 / CLI 版（Cursor、Codex CLI、Claude Code、Gemini CLI、Grok Bot）是 server 端
    // 直接連，不帶 Origin，本來就不受這份清單影響。
    "https://cursor.com",
    "https://www.cursor.com",
    "https://vscode.dev",
    "https://insiders.vscode.dev",
    "https://perplexity.ai",
    "https://www.perplexity.ai",
    "https://grok.com",
    ...(process.env.NODE_ENV === "production" ? [] : ["http://127.0.0.1:3000"]),
  ].map((u) => {
    try {
      return new URL(u).origin;
    } catch {
      return u;
    }
  }),
);

/**
 * 本機 loopback（任何 port）：MCP Inspector 這類在使用者自己電腦上跑的瀏覽器工具。
 * /mcp 只吃 Bearer token、不吃 cookie，放行 loopback 不會變成 CSRF；DNS rebinding
 * 要防的是「外部網域假裝成本機」，而 Origin 是瀏覽器寫的，外部網頁偽造不出 localhost。
 */
export function isLoopbackOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

export function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true; // non-browser client
  return ALLOWED_ORIGINS.has(origin) || isLoopbackOrigin(origin);
}

export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  return {
    "Access-Control-Allow-Origin": origin && isAllowedOrigin(origin) ? origin : "*",
    "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
    "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

/** Copy CORS headers onto a response we didn't build ourselves (e.g. the 401
 *  that better-auth's `withMcpAuth` returns). */
export function withCors(res: Response, req: Request): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(corsHeaders(req))) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * RFC 9728 §5.1 challenge. `resource_metadata` points at the path-inserted
 * metadata document so a client that has never seen this server can bootstrap
 * the whole OAuth flow from a single 401.
 */
export function mcpWwwAuthenticate(error?: string, errorDescription?: string): string {
  const parts = [
    `Bearer resource_metadata="${MCP_RESOURCE_METADATA_URL}"`,
    `scope="${MCP_SCOPES.join(" ")}"`,
  ];
  if (error) parts.push(`error="${error}"`);
  if (errorDescription) parts.push(`error_description="${errorDescription}"`);
  return parts.join(", ");
}

/** 401 with a spec-shaped challenge plus a JSON-RPC error body. */
export function unauthorizedResponse(
  req: Request,
  errorDescription = "Authentication required. Complete the OAuth flow and retry with a bearer token.",
): Response {
  const challenge = mcpWwwAuthenticate("invalid_token", errorDescription);
  return Response.json(
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32001, message: `Unauthorized: ${errorDescription}` },
    },
    {
      status: 401,
      headers: { ...corsHeaders(req), "WWW-Authenticate": challenge },
    },
  );
}

// ---------------------------------------------------------------------------
// JSON-RPC plumbing
// ---------------------------------------------------------------------------

type JsonRpcId = string | number | null;
type JsonRpcMessage = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

function ok(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function fail(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// ---------------------------------------------------------------------------
// Tool metadata
// ---------------------------------------------------------------------------

// Categorize a tool from its verb (standard MCP annotations) so clients can
// group read vs write and gate destructive ops. Explicit per-tool annotations win.
function toolAnnotations(name: string, explicit?: ToolAnnotations): ToolAnnotations {
  const read = name.startsWith("list_") || name.startsWith("get_");
  const del = name.startsWith("delete_");
  const update = name.startsWith("update_");
  return {
    title: humanTitle(name),
    readOnlyHint: read,
    destructiveHint: del,
    idempotentHint: read || update || del,
    // Everything here writes to this organization's own private books. The one
    // tool that reaches a third-party system (Google Calendar) overrides this.
    openWorldHint: false,
    ...OPENWORLD_OVERRIDES[name],
    ...DESTRUCTIVE_OVERRIDES[name],
    ...IDEMPOTENT_OVERRIDES[name],
    ...explicit,
  };
}

// Reaches outside our own database, so it cannot claim a closed world.
const OPENWORLD_OVERRIDES: Record<string, Partial<ToolAnnotations>> = {
  sync_billing_calendar: { openWorldHint: true },
  // Read-only calls to the Wise API (GET only); sync writes only our own ledger.
  wise_list_balances: { openWorldHint: true },
  wise_get_statement: { openWorldHint: true },
  wise_sync_transactions: { openWorldHint: true },
  // Simpany e-invoice (src/lib/mcp/tools-simpany.ts): every tool calls Simpany's
  // API; issue/void create or cancel legal e-invoices and email the buyer.
  simpany_list_invoices: { openWorldHint: true },
  simpany_get_invoice: { openWorldHint: true },
  simpany_sync_invoices: { openWorldHint: true },
  simpany_preview_invoice: { openWorldHint: true },
  simpany_issue_invoice: { openWorldHint: true },
  simpany_void_invoice: { openWorldHint: true },
  simpany_list_zero_rate_reasons: { openWorldHint: true },
  simpany_list_tax_uploads: { openWorldHint: true },
  simpany_preview_tax_upload: { openWorldHint: true },
  simpany_upload_tax_files: { openWorldHint: true },
  // Salary declarations: GET-only reads from Simpany (assertSalaryReadOnly); the
  // sync writes only our own simpany_salary_* tables. salary_arrears reads only
  // our tables, so it keeps the closed-world default.
  simpany_list_salary_declarations: { openWorldHint: true },
  simpany_sync_salary_declarations: { openWorldHint: true },
  // Salary filing writes (src/lib/simpany-payroll.ts, assertSalaryWrite whitelist):
  // prepare (calculate + optional copy), apply (PUT declarations), settle (submits
  // the month to the bookkeeper), send payslips (emails employees).
  simpany_prepare_salary_filing: { openWorldHint: true },
  simpany_apply_salary_filing: { openWorldHint: true },
  simpany_settle_salary_filing: { openWorldHint: true },
  simpany_send_payslips: { openWorldHint: true },
  // Runs the daily auto-sync for the caller's org: Simpany invoice + salary sync
  // (GET-only for this path), Wise transaction sync (GET-only) and Azure / GCP billing
  // sync (read-only allowlists); writes only our books.
  run_integration_sync: { openWorldHint: true },
  // Dry run by default; send=true posts the recurring-expense (scheduled vendor billing account) recap to the org's
  // Discord channel via its webhook (src/lib/billing-notify.ts).
  preview_billing_notifications: { openWorldHint: true },
};

// Writes that are irreversible from MCP even though the verb isn't "delete".
// (Irreversible as a *bookkeeping entry* — no tool here moves real money.)
const DESTRUCTIVE_OVERRIDES: Record<string, Partial<ToolAnnotations>> = {
  // Voids a legal e-invoice at the Ministry of Finance; cannot be undone.
  simpany_void_invoice: { destructiveHint: true },
  // Submits the month's salary declarations to the bookkeeper; cannot be undone here.
  simpany_settle_salary_filing: { destructiveHint: true },
  // Writes the payslip AND the matching salary-expense ledger entry; the month
  // cannot be recorded twice and there is no tool that reverses the entry.
  pay_employee_salary: { destructiveHint: true },
  // Moves every record off the source parties and deletes them; no unmerge tool.
  merge_parties: { destructiveHint: true },
};

// Writes that are safe to repeat with the same arguments, but whose verb isn't
// caught by the update_/delete_ prefix rule above.
const IDEMPOTENT_OVERRIDES: Record<string, Partial<ToolAnnotations>> = {
  // Upsert: same subscription + period + amount always lands the same row.
  set_subscription_period: { idempotentHint: true },
  // Clears a flag to null; running it twice changes nothing the second time.
  unmark_accountant_notified: { idempotentHint: true },
  // Replaces a transaction's whole allocation set; the same set lands the same rows.
  set_payment_allocations: { idempotentHint: true },
};

// Human-readable tool titles (MCP `BaseMetadata.title`; required for the OpenAI
// plugin directory). Derived from the tool name so new tools get one for free —
// the table only covers names that don't read well when de-snake-cased.
//
// NOTE: titles are derived here on purpose. Do not push them down into
// src/lib/mcp/tools-*.ts.
//
// Titles for anything payroll- or payment-shaped must read as bookkeeping, not
// as moving money: this server only writes ledger rows in the workspace's own
// books and has no payment rail of any kind.
const TITLE_OVERRIDES: Record<string, string> = {
  accept_invitation: "Accept an organization invitation",
  bulk_create_transactions: "Create transactions in bulk",
  create_invoice: "Record an invoice",
  create_reimbursement: "Record an advance reimbursement",
  get_financial_overview: "Financial overview",
  get_subscription_schedule: "Subscription schedule",
  list_accountant_notices: "Notices for the accountant",
  list_billing_status: "Billing board",
  list_my_invitations: "My pending invitations",
  list_org_members: "List organization members",
  list_outstanding_advances: "Outstanding advances",
  list_payroll_runs: "Payroll runs",
  list_salary_status: "Salary status by month",
  list_upcoming_billing: "Upcoming billing",
  mark_accountant_notified: "Mark as sent to the accountant",
  merge_parties: "Merge duplicate counterparties",
  salary_arrears: "Salary arrears by employee",
  pay_employee_salary: "Record a salary payslip",
  preview_billing_notifications: "Preview or post the vendor charge notifications",
  run_integration_sync: "Run the integration auto-sync now",
  list_vendor_billing_accounts: "List vendor billing accounts",
  get_vendor_billing_account: "Vendor billing account detail",
  upsert_vendor_billing_account: "Save a vendor billing account",
  list_payment_methods: "List payment methods",
  upsert_payment_method: "Save a payment method record",
  list_vendor_invoices: "List cloud invoices and reconciliation",
  monthly_spend_breakdown: "Monthly spend by category or vendor",
  resolve_vendor_invoice: "Reconcile a cloud invoice",
  sync_billing_calendar: "Sync the billing calendar",
  simpany_get_invoice: "Simpany e-invoice detail",
  simpany_issue_invoice: "Issue a Simpany e-invoice",
  simpany_list_invoices: "List Simpany e-invoices",
  simpany_list_salary_declarations: "List Simpany salary declarations",
  simpany_list_zero_rate_reasons: "Simpany zero-rate reasons",
  simpany_apply_salary_filing: "Write a salary filing draft to Simpany",
  simpany_prepare_salary_filing: "Prepare a Simpany salary filing",
  simpany_preview_invoice: "Preview a Simpany e-invoice",
  simpany_send_payslips: "Email payslips via Simpany",
  simpany_settle_salary_filing: "Submit a salary month to the bookkeeper",
  simpany_sync_invoices: "Sync invoices from Simpany",
  simpany_sync_salary_declarations: "Sync salary declarations from Simpany",
  simpany_void_invoice: "Void a Simpany e-invoice",
  unmark_accountant_notified: "Unmark as sent to the accountant",
};

export function humanTitle(name: string): string {
  const override = TITLE_OVERRIDES[name];
  if (override) return override;
  const words = name.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function categoryTag(a: ToolAnnotations): string {
  if (a.readOnlyHint) return "[read]";
  if (a.destructiveHint) return "[delete]";
  return "[write]";
}

/** Some tool descriptions already start with their own `[write]` / `[delete]`
 *  tag. Strip it so we never emit `[write] [write] …`. */
function stripCategoryTag(description: string): string {
  return description.replace(/^\s*\[(read|write|delete)\]\s*/i, "");
}

function clamp64(s: string): string {
  return s.length <= 64 ? s : `${s.slice(0, 63)}…`;
}

// Every tool touches org-private data, so every tool requires an OAuth token.
// ChatGPT only shows its account-linking UI when a tool declares this.
const SECURITY_SCHEMES = [{ type: "oauth2", scopes: MCP_SCOPES }];

export function describeTool(name: string, t: ToolDef) {
  const annotations = toolAnnotations(name, t.annotations);
  const title = annotations.title ?? humanTitle(name);
  return {
    name,
    title,
    description: `${categoryTag(annotations)} ${stripCategoryTag(t.description)}`,
    inputSchema: t.inputSchema,
    ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
    annotations,
    securitySchemes: SECURITY_SCHEMES,
    _meta: {
      // Back-compat mirror for clients that only read `_meta`.
      securitySchemes: SECURITY_SCHEMES,
      // Status line ChatGPT shows while the call is in flight (≤ 64 chars).
      "openai/toolInvocation/invoking": clamp64(`${title}…`),
      "openai/toolInvocation/invoked": clamp64(`${title} — done`),
    },
  };
}

// ---------------------------------------------------------------------------
// Method handlers
// ---------------------------------------------------------------------------

export type ToolRunResult =
  /** activityId：這次呼叫寫進 activity_log 的那一筆（有寫才有；站內 AI 的確認卡拿它做「復原」）。 */
  | { ok: true; out: unknown; activityId?: number }
  | { ok: false; error: string; code?: ToolRunErrorCode };

/** Why a call never reached `execute` (REST maps these to HTTP status codes). */
export type ToolRunErrorCode = "unknown_tool" | "forbidden";

/**
 * Tools an API key may not call at all: they act on the *user's* account
 * (joining another organization), not on the key's organization.
 */
export const API_KEY_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([
  "list_my_invitations",
  "accept_invitation",
]);

/** `[read]` tools (readOnlyHint) — the only ones a read-only API key may call. */
export function isReadOnlyTool(name: string): boolean {
  const tool = tools[name];
  return Boolean(tool && toolAnnotations(name, tool.annotations).readOnlyHint);
}

/**
 * Whether this caller may run the tool at all. OAuth MCP and the in-app AI see
 * every tool; an API key loses the account-level tools, and a read-only key is
 * limited to `[read]` tools.
 */
export function toolAllowedFor(name: string, ctx: ToolContext): boolean {
  if (!tools[name]) return false;
  if (!ctx.apiKey) return true;
  if (API_KEY_EXCLUDED_TOOLS.has(name)) return false;
  return ctx.apiKey.scope === "write" || isReadOnlyTool(name);
}

/** The tool names this caller may see / call, in registry order. */
export function toolNamesFor(ctx: ToolContext): string[] {
  return Object.keys(tools).filter((name) => toolAllowedFor(name, ctx));
}

/** API key calls: every call is logged (reads too), channel 'api', key name in the summary. */
async function auditApiKeyCall(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext & { apiKey: NonNullable<ToolContext["apiKey"]> },
  out: unknown,
  error: string | null,
): Promise<void> {
  // undo_activity 自己寫操作紀錄（帶 undo_of），成功時不再多記一筆
  if (error === null && SELF_LOGGING_TOOLS.has(name)) return;
  try {
    const audit = error === null ? deriveMcpAudit(name, out) : null;
    const orgId = await resolveOrg(args, ctx).catch(() => ctx.apiKey.organizationId);
    const action: ActivityAction = audit?.action ?? (isReadOnlyTool(name) ? "read" : "update");
    const summary = error === null ? name : `${name}（失敗：${error.slice(0, 200)}）`;
    await logApi({
      orgId,
      userId: ctx.userId,
      keyName: ctx.apiKey.name,
      action,
      entityType: audit?.entityType ?? "tool",
      entityId: audit?.entityId ?? null,
      summary,
      extra: { toolName: name },
    });
  } catch {
    // ignore audit failures
  }
}

/** 自己在 execute 裡寫操作紀錄的工具：handler 不再替它記，避免重複。 */
const SELF_LOGGING_TOOLS: ReadonlySet<string> = new Set(["undo_activity"]);

/** 自己寫操作紀錄的工具把新紀錄的 id 放在結果的 activityId。 */
function selfLoggedActivityId(name: string, out: unknown): number | undefined {
  if (!SELF_LOGGING_TOOLS.has(name) || !out || typeof out !== "object") return undefined;
  const id = (out as { activityId?: unknown }).activityId;
  return typeof id === "number" ? id : undefined;
}

/**
 * Run one tool and write its best-effort audit entry. Shared by the MCP
 * endpoint (channel "mcp"), the in-app AI assistant (channel "ai",
 * src/lib/ai/engine.ts) and the REST API (src/app/api/v1), so every transport
 * resolves the org, enforces API-key scope and logs writes the same way.
 * A call carrying `ctx.apiKey` is always logged under channel "api".
 * `summary` overrides the activity-log summary (default: the tool name).
 */
export async function runToolWithAudit(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  channel: ToolCallChannel = "mcp",
  summary?: string,
): Promise<ToolRunResult> {
  const started = Date.now();
  const result = await runToolAndAudit(name, args, ctx, channel, summary);
  // 功能使用紀錄（src/lib/usage/record.ts）：每次呼叫都記，讀取也算；只記名稱、成敗、耗時。
  // 寫入排在回應之後，不影響這次呼叫。不存在的工具名稱不記（避免任意字串灌進統計）。
  if (tools[name]) {
    recordToolCall({
      name,
      userId: ctx.userId,
      channel: ctx.apiKey ? "api" : channel,
      ok: result.ok,
      durationMs: Date.now() - started,
      resolveOrg: () => resolveOrg(args, ctx).catch(() => ctx.apiKey?.organizationId ?? null),
    });
  }
  return result;
}

async function runToolAndAudit(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  channel: ToolCallChannel,
  summary?: string,
): Promise<ToolRunResult> {
  const tool = tools[name];
  if (!tool) return { ok: false, error: `Unknown tool: ${name}`, code: "unknown_tool" };
  const apiKey = ctx.apiKey;
  // An API-key call is logged exactly once per call (reads, refusals and failures included).
  const auditKey = (out: unknown, error: string | null) =>
    apiKey ? auditApiKeyCall(name, args, { ...ctx, apiKey }, out, error) : Promise.resolve();

  if (!toolAllowedFor(name, ctx)) {
    const reason = refusalReason(name);
    await auditKey(undefined, `refused: ${reason}`);
    return { ok: false, error: reason, code: "forbidden" };
  }
  let out: unknown;
  try {
    out = await tool.execute(args, ctx);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await auditKey(undefined, message);
    return { ok: false, error: message };
  }
  let activityId: number | null | undefined = selfLoggedActivityId(name, out);
  if (apiKey) await auditKey(out, null);
  else activityId ??= await auditToolWrite(name, args, ctx, channel, out, summary);
  return typeof activityId === "number" ? { ok: true, out, activityId } : { ok: true, out };
}

function refusalReason(name: string): string {
  return API_KEY_EXCLUDED_TOOLS.has(name)
    ? `${name} acts on a user account and is not available to API keys.`
    : `${name} is not a [read] tool; this API key is read-only. Create a read-write key to call it.`;
}

/** Best-effort audit log for writes over OAuth MCP / the in-app AI (never affects the response). Returns the activity id. */
async function auditToolWrite(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
  channel: ToolCallChannel,
  out: unknown,
  summary?: string,
): Promise<number | null> {
  const audit = deriveMcpAudit(name, out);
  if (!audit) return null;
  try {
    const orgId = await resolveOrg(
      audit.organizationId ? { organizationId: audit.organizationId } : args,
      ctx,
    );
    const label = summary ?? name;
    const extra = { toolName: name };
    if (channel === "line" || channel === "whatsapp") {
      return await logChat({
        channel,
        orgId,
        userId: ctx.userId,
        action: audit.action,
        entityType: audit.entityType,
        entityId: audit.entityId,
        summary: label,
        extra,
      });
    }
    const log = channel === "ai" ? logAi : logMcp;
    return await log(orgId, ctx.userId, audit.action, audit.entityType, audit.entityId, label, extra);
  } catch {
    // ignore audit failures
    return null;
  }
}

/** 每個 tools/call 結果帶的組織（_meta["pathors/organization"]）。 */
export type ToolCallOrg = OrgSummary;

/** 依這次呼叫的參數找出它跑在哪個組織；不屬於任何組織（例如 list_organizations 時還沒加入）回 null。 */
export type ToolCallOrgResolver = (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolCallOrg | null>;

/** 正式版：跟工具本身一樣用 resolveOrg（args.organizationId → ?org → 目前的組織）。 */
async function defaultToolCallOrg(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolCallOrg | null> {
  return getOrgSummary(await resolveOrg(args, ctx));
}

/**
 * 同一個 request（含 batch）裡同一個 organizationId 只查一次。查失敗（沒組織、不是成員）回 null：
 * 工具本身會回它自己的錯誤，_meta 不該讓整個結果失敗。
 */
function cachedOrgResolver(resolve: ToolCallOrgResolver): ToolCallOrgResolver {
  const cache = new Map<string, Promise<ToolCallOrg | null>>();
  return (args, ctx) => {
    const requested = typeof args.organizationId === "string" ? args.organizationId : "";
    let hit = cache.get(requested);
    if (!hit) {
      hit = resolve(args, ctx).catch(() => null);
      cache.set(requested, hit);
    }
    return hit;
  };
}

/** 把組織附到 tools/call 結果：_meta 一份給 client，最後一個 text 給模型看（structuredContent 不動）。 */
export function withOrgMeta<T extends { content: { type: string; text: string }[]; _meta?: Record<string, unknown> }>(
  result: T,
  org: ToolCallOrg | null,
): T {
  if (!org) return result;
  return {
    ...result,
    content: [...result.content, { type: "text", text: `Organization: ${org.name}` }],
    _meta: { ...result._meta, "pathors/organization": { id: org.id, name: org.name, slug: org.slug } },
  };
}

async function handleToolCall(
  id: JsonRpcId,
  params: Record<string, unknown> | undefined,
  ctx: ToolContext,
  orgOf: ToolCallOrgResolver,
): Promise<object> {
  const name = params?.name as string | undefined;
  const args = (params?.arguments as Record<string, unknown>) ?? {};
  const tool = name ? tools[name] : undefined;
  if (!name || !tool) {
    return ok(id, {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    });
  }
  const result = await runToolWithAudit(name, args, ctx, "mcp");
  if (!result.ok) {
    return ok(id, {
      content: [{ type: "text", text: `Error: ${result.error}` }],
      isError: true,
    });
  }
  // 跑完才查組織：accept_invitation 這類呼叫之前還沒有組織。
  const org = await orgOf(args, ctx);
  const out = result.out;
  // A declared outputSchema is a promise that `structuredContent` matches it,
  // so only emit it for tools that opted in with an object-shaped schema. The
  // JSON text block stays either way (MCP's recommended back-compat shape).
  const structured =
    tool.outputSchema && out && typeof out === "object" && !Array.isArray(out)
      ? { structuredContent: out as Record<string, unknown> }
      : {};
  return ok(
    id,
    withOrgMeta(
      {
        ...structured,
        content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      },
      org,
    ),
  );
}

async function handleMessage(
  msg: JsonRpcMessage,
  ctx: ToolContext,
  orgOf: ToolCallOrgResolver,
): Promise<object | null> {
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined || msg.id === null;

  switch (msg.method) {
    case "initialize": {
      // Version negotiation: echo the client's revision when we speak it,
      // otherwise answer with our newest and let the client decide.
      const requested = msg.params?.protocolVersion;
      const protocolVersion =
        typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : LATEST_PROTOCOL_VERSION;
      return ok(id, {
        protocolVersion,
        // Stateless server: the tool list never changes mid-session, and we
        // expose no resources, prompts, logging or completions.
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }

    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "ping":
      return ok(id, {});

    case "tools/list":
      return ok(id, {
        tools: toolNamesFor(ctx).map((name) => describeTool(name, tools[name])),
      });

    case "tools/call":
      return handleToolCall(id, msg.params, ctx, orgOf);

    default:
      if (isNotification) return null;
      return fail(id, -32601, `Method not found: ${msg.method}`);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function handleMcpRequest(
  req: Request,
  session: { userId: string; apiKey?: ToolContext["apiKey"] },
  /** 測試用：換掉「這次呼叫跑在哪個組織」的查詢（正式版查 DB）。 */
  opts: { toolCallOrg?: ToolCallOrgResolver } = {},
): Promise<Response> {
  const cors = corsHeaders(req);

  // MCP spec (Streamable HTTP): validate Origin to block DNS-rebinding.
  if (!isAllowedOrigin(req.headers.get("origin"))) {
    return Response.json(fail(null, -32600, "Origin not allowed"), {
      status: 403,
      headers: cors,
    });
  }

  // MCP spec: an unsupported MCP-Protocol-Version MUST be rejected with 400.
  const declaredVersion = req.headers.get("mcp-protocol-version");
  if (declaredVersion && !SUPPORTED_PROTOCOL_VERSIONS.includes(declaredVersion)) {
    return Response.json(
      fail(
        null,
        -32600,
        `Unsupported MCP-Protocol-Version: ${declaredVersion}. Supported: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}.`,
      ),
      { status: 400, headers: cors },
    );
  }

  // Defence in depth: the route already 401s unauthenticated requests, but if a
  // caller ever reaches here without an identity, answer with the tool-level
  // challenge shape OpenAI uses to trigger its account-linking UI.
  if (!session?.userId) {
    return Response.json(
      ok(null, {
        content: [
          { type: "text", text: "Authentication required: no access token provided." },
        ],
        _meta: { "mcp/www_authenticate": [mcpWwwAuthenticate("invalid_token", "Sign in to continue.")] },
        isError: true,
      }),
      { status: 401, headers: { ...cors, "WWW-Authenticate": mcpWwwAuthenticate() } },
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json(fail(null, -32700, "Parse error"), { status: 400, headers: cors });
  }

  // Optional per-connection org pin: /mcp?org=<id-or-slug>. Lets a
  // multi-org user run one connection per org. Validated in resolveOrgId.
  const orgHint = new URL(req.url).searchParams.get("org") ?? undefined;
  // An API key is pinned to its own organization; ?org can't move it elsewhere.
  const ctx: ToolContext = session.apiKey
    ? { userId: session.userId, apiKey: session.apiKey }
    : { userId: session.userId, orgHint };

  const orgOf = cachedOrgResolver(opts.toolCallOrg ?? defaultToolCallOrg);

  if (Array.isArray(body)) {
    const responses = (
      await Promise.all(body.map((m) => handleMessage(m as JsonRpcMessage, ctx, orgOf)))
    ).filter((r): r is object => r !== null);
    if (responses.length === 0) return new Response(null, { status: 202, headers: cors });
    return Response.json(responses, { headers: cors });
  }

  const res = await handleMessage(body as JsonRpcMessage, ctx, orgOf);
  if (!res) return new Response(null, { status: 202, headers: cors });
  return Response.json(res, { headers: cors });
}
