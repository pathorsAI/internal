import { addDays, addMonths, format, isAfter, parseISO } from "date-fns";
import { sql, eq, desc, and, or, lte, gte, lt, inArray, isNull, isNotNull, aliasedTable } from "drizzle-orm";
import { getDb } from "./index";
import { nextChargeDate, todayStr } from "@/lib/mcp/shared";
import { periodRange, type LedgerTransaction } from "@/lib/recurring-expenses";
import { settleKindOf } from "@/lib/advance-payee";
import { getOrgTaxSetting } from "./org-tax";
import {
  billingItemCollected,
  contractCollected,
  subscriptionPeriodCollected,
  type Collected,
} from "./allocations";
import {
  effectiveTaxSetting,
  taxedAmount,
  taxedAmountOrNull,
  collectionProgress,
} from "@/lib/tax-amounts";
import type { AmountBasis, TaxSetting, TaxTreatment } from "@/lib/tax-treatment";
import { monthWindow, shiftMonth, yearMonthIn } from "@/lib/spend-trend";
import { projectChildStatuses } from "@/lib/linking/hints";
import { deriveProjectStatus } from "@/lib/linking/project-status";
import {
  belongsToProject,
  linkedExpenseTwd,
  linkedIncomeTwd,
  projectLinkedTransactions,
  projectTransactionIds,
} from "./project-links";
import { PENDING_REVIEW_REASONS } from "@/lib/linking/match";
import {
  transactions,
  categories,
  bankAccounts,
  invoices,
  employees,
  payrollRuns,
  payslips,
  payrollItemTypes,
  parties,
  accountReconciliations,
  documents,
  projects,
  subscriptions,
  subscriptionPeriods,
  contracts,
  billingItems,
  activityLog,
  employeeBankAccounts,
  vendorInvoices,
} from "./schema";
import {
  oauthApplication,
  oauthAccessToken,
  oauthConsent,
  member,
  organization,
  user,
} from "./auth-schema";

export type Book = "internal" | "external" | "both";

/**
 * 頭像版本（avatar_updated_at 的毫秒 epoch，字串）；沒有頭像回 NULL。
 * 用整數字串而不是 timestamptz 原樣：Postgres 的 "2026-10-12 10:00:00+00" 不是 JS 認得的 ISO 格式。
 */
function avatarVersionSql() {
  return sql<string | null>`case when ${parties.avatarR2Key} is not null and ${parties.avatarUpdatedAt} is not null
    then (extract(epoch from ${parties.avatarUpdatedAt}) * 1000)::bigint::text end`;
}

export async function getOverview(orgId: string) {
  const db = getDb();

  // 依幣別分組（不同幣別不能混加）：收入=type income，支出=type expense+advance
  const rows = await db
    .select({
      currency: transactions.currency,
      income: sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.type} = 'income'), 0)`,
      expense: sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.type} in ('expense','advance')), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.organizationId, orgId),
        sql`${transactions.type} in ('income','expense','advance')`,
        isNull(transactions.deletedAt),
      ),
    )
    .groupBy(transactions.currency)
    .orderBy(transactions.currency);

  return rows.map((r) => {
    const income = Number(r.income);
    const expense = Number(r.expense);
    return { currency: r.currency, income, expense, net: income - expense };
  });
}

export type TxnFilters = {
  book?: Book;
  /** "none" = 未分類 */
  categoryId?: number | "none";
  accountId?: number;
  projectId?: number;
  period?: string; // YYYY-MM
  /** 只看自動匯入、還沒人確認的列（Wise 同步）。 */
  needsReview?: boolean;
  /** 只看某個交易對象（總覽「支出去向」點進來的）；"none" = 未指定對象。 */
  partyId?: number | "none";
  /** 只看指定的交易 id（Discord 通知連結用）；仍受 organization 範圍限制。 */
  ids?: number[];
  /** 只看待連結（review_reason 在 PENDING_REVIEW_REASONS 裡；跟 needsReview 分開）。 */
  pendingLink?: boolean;
  /** 文字搜尋：說明、銀行備註、銀行參考號、對象名稱（不分大小寫、部分符合）。 */
  q?: string;
};

/** ILIKE 的樣式：% 與 _ 是萬用字元，使用者打的要跳脫。 */
const LIKE_ESCAPE = String.raw`\$&`;

export function likePattern(q: string): string {
  return `%${q.replaceAll(/[\\%_]/g, LIKE_ESCAPE)}%`;
}

/** 收支紀錄的文字搜尋（說明、銀行備註、參考號、對象名稱）。count 沒有 join parties，所以對象用子查詢。 */
function txnTextFilter(q: string | undefined) {
  const text = q?.trim();
  if (!text) return undefined;
  const pattern = likePattern(text);
  return or(
    sql`${transactions.description} ILIKE ${pattern}`,
    sql`${transactions.bankMemo} ILIKE ${pattern}`,
    sql`${transactions.bankRef} ILIKE ${pattern}`,
    sql`EXISTS (SELECT 1 FROM ${parties} WHERE ${parties.id} = ${transactions.partyId} AND ${parties.name} ILIKE ${pattern})`,
  );
}

/** id 篩選："none" = 沒有指定（IS NULL），數字 = 等於，沒給 = 不篩。 */
function idFilter(column: typeof transactions.categoryId | typeof transactions.partyId, v?: number | "none") {
  if (v === undefined) return undefined;
  return v === "none" ? isNull(column) : eq(column, v);
}

// 收支紀錄列表與筆數共用的 where（篩選條件的 single source of truth）
function txnWhere(orgId: string, filters: TxnFilters) {
  const { book, categoryId, accountId, projectId, period, needsReview, partyId, ids, pendingLink, q } = filters;
  return and(
    eq(transactions.organizationId, orgId),
    book ? eq(transactions.book, book) : undefined,
    idFilter(transactions.categoryId, categoryId),
    accountId
      ? or(
          eq(transactions.fromAccountId, accountId),
          eq(transactions.toAccountId, accountId),
        )
      : undefined,
    // 專案篩選跟專案損益同一套歸屬：直接標專案，或經由合約 / 訂閱 / 請款項連到專案都算。
    projectId ? inArray(transactions.id, projectTransactionIds(orgId, projectId)) : undefined,
    idFilter(transactions.partyId, partyId),
    period ? sql`to_char(${transactions.txnDate}, 'YYYY-MM') = ${period}` : undefined,
    needsReview === undefined ? undefined : eq(transactions.needsReview, needsReview),
    ids && ids.length > 0 ? inArray(transactions.id, ids) : undefined,
    pendingLink ? inArray(transactions.reviewReason, [...PENDING_REVIEW_REASONS]) : undefined,
    txnTextFilter(q),
    isNull(transactions.deletedAt),
  );
}

// 符合篩選條件的交易總筆數（分頁用）
export async function countTransactions(
  orgId: string,
  filters: TxnFilters = {},
): Promise<number> {
  const db = getDb();
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(transactions)
    .where(txnWhere(orgId, filters));
  return row?.count ?? 0;
}

export async function listTransactions(
  orgId: string,
  filters: TxnFilters = {},
  limit = 50,
  offset = 0,
) {
  const db = getDb();
  const fromAcct = aliasedTable(bankAccounts, "from_acct");
  const toAcct = aliasedTable(bankAccounts, "to_acct");
  // 撥款 / 薪資匯入的員工帳戶：只取遮罩後能顯示的欄位（沒有帳號密文）
  const settleTo = aliasedTable(employeeBankAccounts, "settle_to_acct");
  // 代墊人／撥款對象是公司時（settle_party_id）的交易對象；跟廠商那個 parties join 分開。
  const settleParty = aliasedTable(parties, "settle_party");

  const rows = await db
    .select({
      id: transactions.id,
      txnDate: transactions.txnDate,
      description: transactions.description,
      amount: transactions.amount,
      currency: transactions.currency,
      amountTwd: transactions.amountTwd,
      book: transactions.book,
      type: transactions.type,
      createdAt: transactions.createdAt,
      updatedAt: transactions.updatedAt,
      categoryId: transactions.categoryId,
      billedToCompanyTaxId: transactions.billedToCompanyTaxId,
      categoryName: categories.name,
      categoryKind: categories.kind,
      fromAccountId: transactions.fromAccountId,
      toAccountId: transactions.toAccountId,
      partyId: transactions.partyId,
      settleEmployeeId: transactions.settleEmployeeId,
      settlePartyId: transactions.settlePartyId,
      projectId: transactions.projectId,
      projectName: projects.name,
      contractId: transactions.contractId,
      fromAccount: fromAcct.name,
      toAccount: toAcct.name,
      partyName: parties.name,
      // 代墊人／撥款對象：員工或公司（兩欄二擇一，見 migrations/0036）
      settleName: sql<string | null>`coalesce(${employees.name}, ${settleParty.name})`,
      settleToAccountId: transactions.settleToAccountId,
      settleToBankName: sql<string | null>`coalesce(${settleTo.bankName}, ${settleTo.label}, ${settleTo.bankCode})`,
      settleToAccountLast5: settleTo.accountLast5,
      needsReview: transactions.needsReview,
      externalSource: transactions.externalSource,
      externalRef: transactions.externalRef,
      externalMeta: transactions.externalMeta,
      bankMemo: transactions.bankMemo,
      bankRef: transactions.bankRef,
    })
    .from(transactions)
    .leftJoin(categories, eq(categories.id, transactions.categoryId))
    .leftJoin(fromAcct, eq(fromAcct.id, transactions.fromAccountId))
    .leftJoin(toAcct, eq(toAcct.id, transactions.toAccountId))
    .leftJoin(parties, eq(parties.id, transactions.partyId))
    .leftJoin(employees, eq(employees.id, transactions.settleEmployeeId))
    .leftJoin(settleParty, eq(settleParty.id, transactions.settlePartyId))
    .leftJoin(settleTo, eq(settleTo.id, transactions.settleToAccountId))
    .leftJoin(projects, eq(projects.id, transactions.projectId))
    .where(txnWhere(orgId, filters))
    .orderBy(desc(transactions.txnDate), desc(transactions.id))
    .limit(limit)
    .offset(offset);

  return rows;
}

// 有交易的年月清單（新到舊），給篩選下拉用
export async function listTransactionMonths(orgId: string): Promise<string[]> {
  const db = getDb();
  const rows = await db
    .selectDistinct({ ym: sql<string>`to_char(${transactions.txnDate}, 'YYYY-MM')`.as("ym") })
    .from(transactions)
    .where(and(eq(transactions.organizationId, orgId), isNull(transactions.deletedAt)));
  return rows
    .map((r) => r.ym)
    .filter((ym): ym is string => !!ym)
    .sort()
    .reverse();
}

// ---- 總覽頁趨勢圖表：近 N 個月的收支與各帳戶餘額走勢 ----

export type MonthlyTrends = {
  /** 視窗內的月份（YYYY-MM，由舊到新），含當月 */
  months: string[];
  /** 各幣別每月收支（全組織，口徑同 getOverview：收入=income，支出=expense+advance） */
  totals: { month: string; currency: string; income: number; expense: number }[];
  /** 各帳戶每月收支與淨流量（淨流量含轉帳，供餘額走勢累加用） */
  accountFlows: {
    month: string;
    accountId: number;
    income: number;
    expense: number;
    net: number;
  }[];
  /** 各帳戶在視窗起點前的餘額（期初餘額 + 起點前所有交易淨額） */
  startBalances: { accountId: number; balance: number }[];
};

export async function getMonthlyTrends(
  orgId: string,
  monthsBack = 12,
): Promise<MonthlyTrends> {
  const db = getDb();
  // 月份以台北時間切（Workers 跑在 UTC，月初 00:00–08:00 會差一個月），與支出分析頁一致
  const months = monthWindow(yearMonthIn(new Date()), monthsBack);
  const windowStart = `${months[0]}-01`;
  const txnMonth = sql<string>`to_char(${transactions.txnDate}, 'YYYY-MM')`;

  const [totals, accountFlows, startBalances] = await Promise.all([
    db
      .select({
        month: txnMonth.as("month"),
        currency: transactions.currency,
        income: sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.type} = 'income'), 0)`,
        expense: sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.type} in ('expense','advance')), 0)`,
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.organizationId, orgId),
          sql`${transactions.txnDate} >= ${windowStart}`,
          sql`${transactions.type} in ('income','expense','advance')`,
          isNull(transactions.deletedAt),
        ),
      )
      .groupBy(sql`1`, transactions.currency),
    db
      .select({
        month: txnMonth.as("month"),
        accountId: bankAccounts.id,
        income: sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.toAccountId} = ${bankAccounts.id} and ${transactions.type} = 'income'), 0)`,
        expense: sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.fromAccountId} = ${bankAccounts.id} and ${transactions.type} in ('expense','advance')), 0)`,
        net: sql<string>`(
          coalesce(sum(${transactions.amount}) filter (where ${transactions.toAccountId} = ${bankAccounts.id}), 0)
          - coalesce(sum(${transactions.amount}) filter (where ${transactions.fromAccountId} = ${bankAccounts.id}), 0)
        )`,
      })
      .from(bankAccounts)
      .innerJoin(
        transactions,
        and(
          or(
            eq(transactions.fromAccountId, bankAccounts.id),
            eq(transactions.toAccountId, bankAccounts.id),
          ),
          isNull(transactions.deletedAt),
        ),
      )
      .where(
        and(
          eq(bankAccounts.organizationId, orgId),
          isNull(bankAccounts.deletedAt),
          sql`${transactions.txnDate} >= ${windowStart}`,
        ),
      )
      .groupBy(sql`1`, bankAccounts.id),
    db
      .select({
        accountId: bankAccounts.id,
        balance: sql<string>`(
          ${bankAccounts.openingBalance}
          + coalesce(sum(${transactions.amount}) filter (where ${transactions.toAccountId} = ${bankAccounts.id}), 0)
          - coalesce(sum(${transactions.amount}) filter (where ${transactions.fromAccountId} = ${bankAccounts.id}), 0)
        )`,
      })
      .from(bankAccounts)
      .leftJoin(
        transactions,
        and(
          or(
            eq(transactions.fromAccountId, bankAccounts.id),
            eq(transactions.toAccountId, bankAccounts.id),
          ),
          isNull(transactions.deletedAt),
          sql`${transactions.txnDate} < ${windowStart}`,
        ),
      )
      .where(and(eq(bankAccounts.organizationId, orgId), isNull(bankAccounts.deletedAt)))
      .groupBy(bankAccounts.id),
  ]);

  return {
    months,
    totals: totals.map((r) => ({
      month: r.month,
      currency: r.currency,
      income: Number(r.income),
      expense: Number(r.expense),
    })),
    accountFlows: accountFlows.map((r) => ({
      month: r.month,
      accountId: r.accountId,
      income: Number(r.income),
      expense: Number(r.expense),
      net: Number(r.net),
    })),
    startBalances: startBalances.map((r) => ({
      accountId: r.accountId,
      balance: Number(r.balance),
    })),
  };
}

// ---- 支出口徑（總覽「支出去向」與報表「支出分析」共用）----

/** 台幣金額：amount_twd，沒有的話台幣交易用 amount；外幣又沒換算的是 NULL（不計入、只計筆數）。 */
function spendTwdSql() {
  return sql`coalesce(${transactions.amountTwd}, case when ${transactions.currency} = 'TWD' then ${transactions.amount} end)`;
}

/**
 * 「支出」的定義。查詢須 leftJoin categories（條件裡會用到 categories.kind）。
 * - 只算真正花出去的錢：type = expense（含成本類分類）。
 *   不算：收入、轉帳、代墊（advance）與撥款（reimbursement）這類結算列。
 * - 型別是 expense 但被歸到轉帳 / 業主往來 / 收入分類的，是記錯的列，也不算進支出。
 */
function spendConditions(
  orgId: string,
  t: typeof transactions = transactions,
  c: typeof categories = categories,
) {
  return [
    eq(t.organizationId, orgId),
    isNull(t.deletedAt),
    eq(t.type, "expense"),
    sql`(${c.kind} is null or ${c.kind} not in ('transfer','equity','income'))`,
  ];
}

// ---- 總覽頁「支出去向」：近 12 個月的支出，依 交易對象 × 分類 × 月 彙總 ----

/**
 * 一列 = 某個月、某個交易對象、某個分類的支出合計（台幣）。12 個月一次抓完，
 * 範圍（本月 / 3 / 12 個月）與「依廠商 / 依分類」都在 client 端切（src/lib/spend.ts），
 * 跟收支趨勢圖同一個做法，切換不用重新載入。
 */
export type SpendRow = {
  month: string;
  partyId: number | null;
  partyName: string | null;
  partyAvatarVersion: string | null;
  categoryId: number | null;
  categoryName: string | null;
  /** 台幣合計：amount_twd，沒有的話台幣交易用 amount；外幣又沒換算的不計入。 */
  totalTwd: number;
  /** 計入的筆數 */
  count: number;
  /** 外幣、沒有 amount_twd 而沒計入的筆數（畫面上會註明） */
  unconverted: number;
};

export type SpendBreakdown = { months: string[]; rows: SpendRow[] };

export async function getSpendBreakdown(orgId: string, monthsBack = 12): Promise<SpendBreakdown> {
  const db = getDb();
  // 月份視窗與 getMonthlyTrends 同一個算法（含當月，由舊到新）
  // 月份以台北時間切（Workers 跑在 UTC，月初 00:00–08:00 會差一個月），與支出分析頁一致
  const months = monthWindow(yearMonthIn(new Date()), monthsBack);
  const windowStart = `${months[0]}-01`;
  const txnMonth = sql<string>`to_char(${transactions.txnDate}, 'YYYY-MM')`;
  const twd = spendTwdSql();

  const rows = await db
    .select({
      month: txnMonth.as("month"),
      partyId: transactions.partyId,
      partyName: parties.name,
      partyAvatarVersion: avatarVersionSql(),
      categoryId: transactions.categoryId,
      categoryName: categories.name,
      totalTwd: sql<string>`coalesce(sum(${twd}), 0)`,
      count: sql<number>`(count(*) filter (where ${twd} is not null))::int`,
      unconverted: sql<number>`(count(*) filter (where ${twd} is null))::int`,
    })
    .from(transactions)
    // join 條件也帶 org：transactions.party_id / category_id 理論上只會指向自己組織的列，
    // 但萬一有髒資料，也不會把別的組織的名稱或頭像版本帶出來。
    .leftJoin(
      parties,
      and(eq(parties.id, transactions.partyId), eq(parties.organizationId, orgId)),
    )
    .leftJoin(
      categories,
      and(eq(categories.id, transactions.categoryId), eq(categories.organizationId, orgId)),
    )
    .where(
      and(...spendConditions(orgId), sql`${transactions.txnDate} >= ${windowStart}`),
    )
    .groupBy(
      sql`1`,
      transactions.partyId,
      parties.name,
      parties.avatarR2Key,
      parties.avatarUpdatedAt,
      transactions.categoryId,
      categories.name,
    );

  return {
    months,
    rows: rows.map((r) => ({
      month: r.month,
      partyId: r.partyId,
      partyName: r.partyName,
      partyAvatarVersion: r.partyAvatarVersion,
      categoryId: r.categoryId,
      categoryName: r.categoryName,
      totalTwd: Number(r.totalTwd),
      count: Number(r.count),
      unconverted: Number(r.unconverted),
    })),
  };
}

// ---- 報表「支出分析」：依 類別 / 廠商 的月趨勢（台幣）----

/**
 * 一列 = 某個月、某個交易對象、某個分類的支出合計，形狀同 SpendRow 再多兩個「第一次出現的月份」。
 * 口徑同 getSpendBreakdown（spendConditions），未指定對象 / 未分類照樣保留（party/category 為 null）。
 */
export type MonthlySpendRow = SpendRow & {
  /** 這個交易對象有史以來第一筆支出的月份（同一個支出口徑）；未指定對象為 null */
  partyFirstMonth: string | null;
  /** 這個分類有史以來第一筆支出的月份；未分類為 null */
  categoryFirstMonth: string | null;
};

export type MonthlySpendBreakdown = { months: string[]; rows: MonthlySpendRow[] };

/**
 * 近 monthsBack 個月（以台北時間的「本月」結尾）的支出，依 月 × 交易對象 × 分類 一支 group by 查詢。
 * 維度（類別 / 廠商）、6 / 12 個月與前 8 名 + 其他都在 src/lib/spend-trend.ts 切。
 * partyId / categoryId 給了就只看那一個（"none" = 未指定 / 未分類），給 MCP 工具用。
 */
export async function getMonthlySpendBreakdown(
  orgId: string,
  monthsBack = 12,
  opts: { partyId?: number | "none"; categoryId?: number | "none"; now?: Date } = {},
): Promise<MonthlySpendBreakdown> {
  const db = getDb();
  const months = monthWindow(yearMonthIn(opts.now ?? new Date()), monthsBack);
  const windowStart = `${months[0]}-01`;
  const windowEnd = `${shiftMonth(months.at(-1)!, 1)}-01`;
  const twd = spendTwdSql();

  // 同一個支出口徑下，某個交易對象 / 分類最早的一筆（不限視窗），判斷「本期新出現」用
  const firstMonthOf = (column: "partyId" | "categoryId", prefix: string) => {
    const tName = `${prefix}_txn`;
    const cName = `${prefix}_cat`;
    const t = aliasedTable(transactions, tName);
    const c = aliasedTable(categories, cName);
    // 內插 aliasedTable 只會印出別名，所以 from / join 要自己寫「表 as 別名」
    return sql<string | null>`(
      select to_char(min(${t.txnDate}), 'YYYY-MM')
      from ${transactions} as ${sql.identifier(tName)}
      left join ${categories} as ${sql.identifier(cName)} on ${c.id} = ${t.categoryId} and ${c.organizationId} = ${orgId}
      where ${and(...spendConditions(orgId, t, c), eq(t[column], transactions[column]))}
    )`;
  };

  const rows = await db
    .select({
      month: sql<string>`to_char(${transactions.txnDate}, 'YYYY-MM')`.as("month"),
      partyId: transactions.partyId,
      partyName: parties.name,
      partyAvatarVersion: avatarVersionSql(),
      categoryId: transactions.categoryId,
      categoryName: categories.name,
      totalTwd: sql<string>`coalesce(sum(${twd}), 0)`,
      count: sql<number>`(count(*) filter (where ${twd} is not null))::int`,
      unconverted: sql<number>`(count(*) filter (where ${twd} is null))::int`,
      partyFirstMonth: firstMonthOf("partyId", "first_party"),
      categoryFirstMonth: firstMonthOf("categoryId", "first_category"),
    })
    .from(transactions)
    .leftJoin(parties, and(eq(parties.id, transactions.partyId), eq(parties.organizationId, orgId)))
    .leftJoin(
      categories,
      and(eq(categories.id, transactions.categoryId), eq(categories.organizationId, orgId)),
    )
    .where(
      and(
        ...spendConditions(orgId),
        sql`${transactions.txnDate} >= ${windowStart}`,
        sql`${transactions.txnDate} < ${windowEnd}`,
        idFilter(transactions.partyId, opts.partyId),
        idFilter(transactions.categoryId, opts.categoryId),
      ),
    )
    .groupBy(
      sql`1`,
      transactions.partyId,
      parties.name,
      parties.avatarR2Key,
      parties.avatarUpdatedAt,
      transactions.categoryId,
      categories.name,
    );

  return {
    months,
    rows: rows.map((r) => ({
      month: r.month,
      partyId: r.partyId,
      partyName: r.partyName,
      partyAvatarVersion: r.partyAvatarVersion,
      categoryId: r.categoryId,
      categoryName: r.categoryName,
      totalTwd: Number(r.totalTwd),
      count: Number(r.count),
      unconverted: Number(r.unconverted),
      partyFirstMonth: r.partyFirstMonth,
      categoryFirstMonth: r.categoryFirstMonth,
    })),
  };
}

export type TxnDocument = {
  id: number;
  docType: string;
  invoiceKind: string | null;
  fileName: string | null;
  contentType: string | null;
  r2Key: string;
  uploadedAt: string;
  /** 從哪裡上傳的（web／line／whatsapp／mcp；舊資料是 null）。 */
  source: string | null;
  /** 上傳的人（聊天收件匣的檔案才有）。 */
  uploadedByName: string | null;
};

// 一批交易的憑證 / 相關證明，回傳以 transactionId 分組的 Map
export async function listDocumentsForTransactions(
  orgId: string,
  ids: number[],
): Promise<Map<number, TxnDocument[]>> {
  const map = new Map<number, TxnDocument[]>();
  if (ids.length === 0) return map;
  const db = getDb();
  const rows = await db
    .select({
      id: documents.id,
      transactionId: documents.transactionId,
      docType: documents.docType,
      invoiceKind: documents.invoiceKind,
      fileName: documents.fileName,
      contentType: documents.contentType,
      r2Key: documents.r2Key,
      uploadedAt: documents.uploadedAt,
      source: documents.source,
      uploadedByName: user.name,
    })
    .from(documents)
    .leftJoin(user, eq(user.id, documents.uploadedBy))
    .where(
      and(
        eq(documents.organizationId, orgId),
        inArray(documents.transactionId, ids),
        isNull(documents.deletedAt),
      ),
    )
    .orderBy(desc(documents.uploadedAt));
  for (const r of rows) {
    if (r.transactionId == null) continue;
    const { transactionId, ...doc } = r;
    const arr = map.get(transactionId) ?? [];
    arr.push(doc);
    map.set(transactionId, arr);
  }
  return map;
}

// 待通知 / 已通知會計師的「其他發票（三聯式等）」
export async function listAccountantNotices(orgId: string) {
  const db = getDb();
  return db
    .select({
      id: documents.id,
      fileName: documents.fileName,
      r2Key: documents.r2Key,
      notifiedAt: documents.accountantNotifiedAt,
      uploadedAt: documents.uploadedAt,
      txnId: transactions.id,
      txnDate: transactions.txnDate,
      amount: transactions.amount,
      currency: transactions.currency,
      description: transactions.description,
      partyName: parties.name,
      categoryName: categories.name,
    })
    .from(documents)
    .innerJoin(transactions, eq(transactions.id, documents.transactionId))
    .leftJoin(parties, eq(parties.id, transactions.partyId))
    .leftJoin(categories, eq(categories.id, transactions.categoryId))
    .where(
      and(
        eq(documents.organizationId, orgId),
        eq(documents.invoiceKind, "paper"),
        isNull(documents.deletedAt),
        isNull(transactions.deletedAt),
      ),
    )
    .orderBy(desc(transactions.txnDate), desc(documents.id));
}

/**
 * 代墊／應付未還：type=advance 且還沒有任何 reimbursement 連回它。
 * 代墊人可以是員工（settleEmployeeId）或公司（settlePartyId，migrations/0036）；
 * settleKind 標出是哪一種，settleName 是員工姓名或公司名稱。依代墊人加總見 @/lib/advance-payee。
 */
export async function listOutstandingAdvances(orgId: string) {
  const db = getDb();
  const vendor = aliasedTable(parties, "adv_vendor");
  const settleParty = aliasedTable(parties, "adv_settle_party");
  const rows = await db
    .select({
      id: transactions.id,
      txnDate: transactions.txnDate,
      amount: transactions.amount,
      amountTwd: transactions.amountTwd,
      currency: transactions.currency,
      description: transactions.description,
      vendorName: vendor.name,
      settleEmployeeId: transactions.settleEmployeeId,
      settlePartyId: transactions.settlePartyId,
      settleName: sql<string | null>`coalesce(${employees.name}, ${settleParty.name})`,
      categoryName: categories.name,
    })
    .from(transactions)
    .leftJoin(vendor, eq(vendor.id, transactions.partyId))
    .leftJoin(employees, eq(employees.id, transactions.settleEmployeeId))
    .leftJoin(settleParty, eq(settleParty.id, transactions.settlePartyId))
    .leftJoin(categories, eq(categories.id, transactions.categoryId))
    .where(
      and(
        eq(transactions.organizationId, orgId),
        eq(transactions.type, "advance"),
        sql`NOT EXISTS (SELECT 1 FROM ${transactions} r WHERE r.related_to_id = ${transactions.id} AND r.deleted_at IS NULL)`,
        isNull(transactions.deletedAt),
      ),
    )
    .orderBy(desc(transactions.txnDate), desc(transactions.id));
  return rows.map((r) => ({ ...r, settleKind: settleKindOf(r) }));
}

export async function listInvoices(orgId: string, limit = 100) {
  const db = getDb();
  return db
    .select()
    .from(invoices)
    .where(and(eq(invoices.organizationId, orgId), isNull(invoices.deletedAt)))
    .orderBy(desc(invoices.invoiceDate), desc(invoices.id))
    .limit(limit);
}

/**
 * 發票列表（含綁定的客戶／合約／請款項目名稱）。
 * direction 預設 issued —— 「發票該開給誰」看的是開給客戶的那一邊。
 */
export async function listInvoicesDetailed(
  orgId: string,
  direction: "issued" | "received" = "issued",
  limit = 200,
) {
  const db = getDb();
  const rows = await db
    .select({
      id: invoices.id,
      direction: invoices.direction,
      invoiceNumber: invoices.invoiceNumber,
      invoiceDate: invoices.invoiceDate,
      counterpartyName: invoices.counterpartyName,
      counterpartyTaxId: invoices.counterpartyTaxId,
      amountNet: invoices.amountNet,
      tax: invoices.tax,
      amountGross: invoices.amountGross,
      currency: invoices.currency,
      status: invoices.status,
      note: invoices.note,
      partyId: invoices.partyId,
      partyName: parties.name,
      contractId: invoices.contractId,
      contractTitle: contracts.title,
      billingItemId: invoices.billingItemId,
      billingItemTitle: billingItems.title,
      externalStatus: invoices.externalStatus,
      externalRef: invoices.externalRef,
      taxTreatment: invoices.taxTreatment,
      zeroRateReason: invoices.zeroRateReason,
      invoiceType: invoices.invoiceType,
      voidedAt: invoices.voidedAt,
      voidReason: invoices.voidReason,
    })
    .from(invoices)
    .leftJoin(parties, eq(parties.id, invoices.partyId))
    .leftJoin(contracts, eq(contracts.id, invoices.contractId))
    .leftJoin(billingItems, eq(billingItems.id, invoices.billingItemId))
    .where(
      and(
        eq(invoices.organizationId, orgId),
        eq(invoices.direction, direction),
        isNull(invoices.deletedAt),
      ),
    )
    .orderBy(desc(invoices.invoiceDate), desc(invoices.id))
    .limit(limit);
  // 有綁 party 就以 parties.name 為準，否則退回手 key 的 counterparty_name。
  return rows.map((r) => ({ ...r, displayName: r.partyName ?? r.counterpartyName }));
}

// ============================================================================
// Simpany 發票對帳（migrations/0019）
//
// Simpany 是發票的真相來源，本系統不假裝能開票。這裡回答兩個問題：
//   1. 「該開卻還沒開」—— 已請款、需要發票、系統裡卻沒有對應發票的請款項目
//   2. 「開了沒對上」—— 本系統有紀錄但 Simpany 沒有，或反過來（靠匯出檔比對）
// ============================================================================

export type MissingInvoiceRow = {
  key: string;
  billingItemId: number | null;
  customerName: string | null;
  title: string;
  billedOn: string | null;
  amount: number;
  currency: string;
};

/**
 * 該開未開清單：已請款（或已收到錢）、需要發票、卻還沒有開發票日的請款項目。
 * 資料來源就是看板本身的 needsInvoice —— 兩邊用同一個判準，不會各說各話。
 */
export async function listMissingInvoices(orgId: string): Promise<MissingInvoiceRow[]> {
  const rows = await listBillingBoard(orgId, { includeAllHistory: true });
  return rows
    .filter((r) => r.needsInvoice)
    .map((r) => ({
      key: r.key,
      billingItemId: r.billingItemId,
      customerName: r.customerName,
      title: r.title,
      billedOn: r.billedOn,
      amount: r.expected,
      currency: r.currency,
    }));
}

/** 本系統這邊的銷項發票，供與 Simpany 匯出檔比對。 */
export async function listIssuedInvoicesForReconcile(orgId: string) {
  const db = getDb();
  const rows = await db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      invoiceDate: invoices.invoiceDate,
      amountGross: invoices.amountGross,
      currency: invoices.currency,
      status: invoices.status,
      externalStatus: invoices.externalStatus,
      externalRef: invoices.externalRef,
      counterpartyName: invoices.counterpartyName,
      partyName: parties.name,
    })
    .from(invoices)
    .leftJoin(parties, eq(parties.id, invoices.partyId))
    .where(
      and(
        eq(invoices.organizationId, orgId),
        eq(invoices.direction, "issued"),
        isNull(invoices.deletedAt),
      ),
    )
    .orderBy(desc(invoices.invoiceDate), desc(invoices.id));
  return rows.map((r) => ({
    ...r,
    amountGross: r.amountGross == null ? null : Number(r.amountGross),
    displayName: r.partyName ?? r.counterpartyName,
  }));
}

/** 尚未開發票的請款項目，給發票表單的「對應請款」下拉用。 */
export async function listInvoiceableBillingItems(orgId: string) {
  const rows = await listBillingBoard(orgId, { includeAllHistory: true });
  return rows
    .filter((r) => r.source === "billing_item" && r.billingItemId != null)
    .map((r) => ({
      id: r.billingItemId as number,
      name: `${r.customerName ?? "—"} · ${r.title}`,
      invoiced: r.invoicedOn != null,
    }));
}

export async function listBankAccounts(orgId: string) {
  const db = getDb();
  return db
    .select()
    .from(bankAccounts)
    .where(and(eq(bankAccounts.organizationId, orgId), isNull(bankAccounts.deletedAt)))
    .orderBy(desc(bankAccounts.isActive), bankAccounts.name);
}

export async function listEmployees(orgId: string, limit = 200) {
  const db = getDb();
  return db
    .select()
    .from(employees)
    .where(and(eq(employees.organizationId, orgId), isNull(employees.deletedAt)))
    .orderBy(desc(employees.isActive), employees.name)
    .limit(limit);
}

/** 單一對象的往來累計：依幣別分開（不同幣別不能混加，本系統不做匯率換算）。 */
export type PartyTotal = { currency: string; received: number; paid: number };

export async function listParties(orgId: string) {
  const db = getDb();
  const rows = await db
    .select({
      id: parties.id,
      name: parties.name,
      label: parties.label,
      taxId: parties.taxId,
      defaultCurrency: parties.defaultCurrency,
      defaultAccountId: parties.defaultAccountId,
      typicalAmount: parties.typicalAmount,
      contact: parties.contact,
      note: parties.note,
      aliases: parties.aliases,
      isActive: parties.isActive,
      accountName: bankAccounts.name,
      // 頭像：只給「有沒有」與版本（cache buster），不給 R2 key —— key 是內部細節，
      // 網址由 partyAvatarUrl(id, avatarVersion) 組。
      hasAvatar: sql<boolean>`(${parties.avatarR2Key} is not null)`,
      avatarVersion: avatarVersionSql(),
      txnCount: sql<number>`(select count(*)::int from ${transactions} t where t.party_id = ${parties.id} and t.deleted_at is null)`,
    })
    .from(parties)
    .leftJoin(bankAccounts, eq(bankAccounts.id, parties.defaultAccountId))
    .where(and(eq(parties.organizationId, orgId), isNull(parties.deletedAt)))
    .orderBy(desc(parties.isActive), parties.name);

  // 往來金額依「對象 × 幣別」分組（不同幣別不能混加）：
  // received = 對方付我們（type income）、paid = 我們付對方（type expense/advance）。
  const totalRows = await db
    .select({
      partyId: transactions.partyId,
      currency: transactions.currency,
      received: sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.type} = 'income'), 0)`,
      paid: sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.type} in ('expense','advance')), 0)`,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.organizationId, orgId),
        isNull(transactions.deletedAt),
        sql`${transactions.partyId} is not null`,
        sql`${transactions.type} in ('income','expense','advance')`,
      ),
    )
    .groupBy(transactions.partyId, transactions.currency)
    .orderBy(transactions.currency);

  const byParty = new Map<number, PartyTotal[]>();
  for (const t of totalRows) {
    if (t.partyId == null) continue;
    const received = Number(t.received);
    const paid = Number(t.paid);
    if (received === 0 && paid === 0) continue;
    const list = byParty.get(t.partyId) ?? [];
    list.push({ currency: t.currency, received, paid });
    byParty.set(t.partyId, list);
  }

  return rows.map((r) => ({ ...r, totals: byParty.get(r.id) ?? [] }));
}

export async function getParty(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(parties)
    .where(and(eq(parties.organizationId, orgId), eq(parties.id, id), isNull(parties.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function getBankAccount(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(bankAccounts)
    .where(and(eq(bankAccounts.organizationId, orgId), eq(bankAccounts.id, id), isNull(bankAccounts.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function getEmployee(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(employees)
    .where(and(eq(employees.organizationId, orgId), eq(employees.id, id), isNull(employees.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function getInvoice(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(invoices)
    .where(and(eq(invoices.organizationId, orgId), eq(invoices.id, id), isNull(invoices.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function getDocument(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.organizationId, orgId), eq(documents.id, id), isNull(documents.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function getReconciliation(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(accountReconciliations)
    .where(
      and(
        eq(accountReconciliations.organizationId, orgId),
        eq(accountReconciliations.id, id),
        isNull(accountReconciliations.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function getTransaction(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(transactions)
    .where(and(eq(transactions.organizationId, orgId), eq(transactions.id, id), isNull(transactions.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function getPayrollRun(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(payrollRuns)
    .where(and(eq(payrollRuns.organizationId, orgId), eq(payrollRuns.id, id), isNull(payrollRuns.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function listCategories(orgId: string) {
  const db = getDb();
  return db
    .select({ id: categories.id, name: categories.name, kind: categories.kind })
    .from(categories)
    .where(and(eq(categories.organizationId, orgId), eq(categories.isActive, true), isNull(categories.deletedAt)))
    .orderBy(categories.kind, categories.name);
}

// 帳面餘額 = 期初 + 流入 − 流出。用 left join + filter 聚合（相關子查詢在 drizzle sql 模板會關聯失效）。
export async function listAccountBalances(
  orgId: string,
  opts: { includeInactive?: boolean } = {},
) {
  const db = getDb();
  const balances = await db
    .select({
      id: bankAccounts.id,
      name: bankAccounts.name,
      currency: bankAccounts.currency,
      kind: bankAccounts.kind,
      isActive: bankAccounts.isActive,
      openingBalance: bankAccounts.openingBalance,
      bookBalance: sql<string>`(
        ${bankAccounts.openingBalance}
        + coalesce(sum(${transactions.amount}) filter (where ${transactions.toAccountId} = ${bankAccounts.id}), 0)
        - coalesce(sum(${transactions.amount}) filter (where ${transactions.fromAccountId} = ${bankAccounts.id}), 0)
      )`,
    })
    .from(bankAccounts)
    .leftJoin(
      transactions,
      and(
        or(
          eq(transactions.fromAccountId, bankAccounts.id),
          eq(transactions.toAccountId, bankAccounts.id),
        ),
        isNull(transactions.deletedAt),
      ),
    )
    .where(
      and(
        eq(bankAccounts.organizationId, orgId),
        opts.includeInactive ? undefined : eq(bankAccounts.isActive, true),
        isNull(bankAccounts.deletedAt),
      ),
    )
    .groupBy(bankAccounts.id)
    .orderBy(desc(bankAccounts.isActive), bankAccounts.name);

  // 最後對帳日（另外查，避免和上面的 join 產生笛卡兒積把金額重複加）
  const lastRows = await db
    .select({
      accountId: accountReconciliations.accountId,
      last: sql<string>`max(${accountReconciliations.asOfDate})`,
    })
    .from(accountReconciliations)
    .where(and(eq(accountReconciliations.organizationId, orgId), isNull(accountReconciliations.deletedAt)))
    .groupBy(accountReconciliations.accountId);
  const lastMap = new Map(lastRows.map((r) => [r.accountId, r.last]));

  return balances.map((b) => ({ ...b, lastReconciledAt: lastMap.get(b.id) ?? null }));
}

// Reconciliation snapshots with the book balance computed as of each snapshot date.
export async function listReconciliations(orgId: string, limit = 100) {
  const db = getDb();
  return db
    .select({
      id: accountReconciliations.id,
      accountId: accountReconciliations.accountId,
      accountName: bankAccounts.name,
      currency: bankAccounts.currency,
      asOfDate: accountReconciliations.asOfDate,
      statementBalance: accountReconciliations.statementBalance,
      note: accountReconciliations.note,
      // 截止日(含)前的帳面餘額：left join + filter，不用相關子查詢
      bookBalance: sql<string>`(
        ${bankAccounts.openingBalance}
        + coalesce(sum(${transactions.amount}) filter (where ${transactions.toAccountId} = ${accountReconciliations.accountId}), 0)
        - coalesce(sum(${transactions.amount}) filter (where ${transactions.fromAccountId} = ${accountReconciliations.accountId}), 0)
      )`,
    })
    .from(accountReconciliations)
    .leftJoin(bankAccounts, eq(bankAccounts.id, accountReconciliations.accountId))
    .leftJoin(
      transactions,
      and(
        or(
          eq(transactions.fromAccountId, accountReconciliations.accountId),
          eq(transactions.toAccountId, accountReconciliations.accountId),
        ),
        lte(transactions.txnDate, accountReconciliations.asOfDate),
        isNull(transactions.deletedAt),
      ),
    )
    .where(and(eq(accountReconciliations.organizationId, orgId), isNull(accountReconciliations.deletedAt)))
    .groupBy(accountReconciliations.id, bankAccounts.id)
    .orderBy(desc(accountReconciliations.asOfDate), desc(accountReconciliations.id))
    .limit(limit);
}

export async function listPayrollRuns(orgId: string, limit = 50) {
  const db = getDb();
  return db
    .select({
      id: payrollRuns.id,
      periodYear: payrollRuns.periodYear,
      periodMonth: payrollRuns.periodMonth,
      payDate: payrollRuns.payDate,
      status: payrollRuns.status,
      note: payrollRuns.note,
      payslipCount: sql<number>`(select count(*)::int from ${payslips} ps where ps.payroll_run_id = ${payrollRuns.id})`,
      netTotal: sql<string>`coalesce((select sum(ps.net_pay) from ${payslips} ps where ps.payroll_run_id = ${payrollRuns.id}), 0)`,
    })
    .from(payrollRuns)
    .where(and(eq(payrollRuns.organizationId, orgId), isNull(payrollRuns.deletedAt)))
    .orderBy(desc(payrollRuns.periodYear), desc(payrollRuns.periodMonth))
    .limit(limit);
}

export async function listPayrollItemTypes(orgId: string) {
  const db = getDb();
  // direction desc → 'earning' 在 'deduction' 之前
  return db
    .select({
      id: payrollItemTypes.id,
      name: payrollItemTypes.name,
      direction: payrollItemTypes.direction,
      isTaxable: payrollItemTypes.isTaxable,
      isStatutory: payrollItemTypes.isStatutory,
    })
    .from(payrollItemTypes)
    .where(eq(payrollItemTypes.organizationId, orgId))
    .orderBy(desc(payrollItemTypes.direction), payrollItemTypes.id);
}

// 薪資發放紀錄（每位員工每月一張）
export async function listPayslipRecords(orgId: string, limit = 200) {
  const db = getDb();
  return db
    .select({
      id: payslips.id,
      employeeName: employees.name,
      periodYear: payrollRuns.periodYear,
      periodMonth: payrollRuns.periodMonth,
      payDate: payrollRuns.payDate,
      taxableTotal: payslips.taxableTotal,
      nontaxableTotal: payslips.nontaxableTotal,
      deductionTotal: payslips.deductionTotal,
      netPay: payslips.netPay,
      paidTransactionId: payslips.paidTransactionId,
      paidToAccountId: payslips.paidToAccountId,
      paidToBankName: sql<string | null>`coalesce(${employeeBankAccounts.bankName}, ${employeeBankAccounts.label}, ${employeeBankAccounts.bankCode})`,
      paidToAccountLast5: employeeBankAccounts.accountLast5,
    })
    .from(payslips)
    .innerJoin(payrollRuns, eq(payrollRuns.id, payslips.payrollRunId))
    .leftJoin(employees, eq(employees.id, payslips.employeeId))
    .leftJoin(employeeBankAccounts, eq(employeeBankAccounts.id, payslips.paidToAccountId))
    .where(and(eq(payrollRuns.organizationId, orgId), isNull(payslips.deletedAt)))
    .orderBy(desc(payrollRuns.periodYear), desc(payrollRuns.periodMonth), employees.name)
    .limit(limit);
}

// ---- 客戶營運（專案 / 訂閱 / 合約）----

// 專案清單，附帶以 TWD 彙總的收入 / 支出（per-project P&L）與推導狀態。
// 歸屬定義見 src/db/project-links.ts：交易直接標專案，或經由合約 / 訂閱 / 請款項連到專案都算，
// 同一筆交易對同一個專案只算一次。
export async function listProjects(orgId: string) {
  const db = getDb();
  const client = aliasedTable(parties, "client_party");
  const plt = projectLinkedTransactions(orgId);
  const rows = await db
    .select({
      id: projects.id,
      name: projects.name,
      status: projects.status,
      description: projects.description,
      clientPartyId: projects.clientPartyId,
      clientName: client.name,
      income: linkedIncomeTwd(plt),
      expense: linkedExpenseTwd(plt),
    })
    .from(projects)
    .leftJoin(client, eq(client.id, projects.clientPartyId))
    .leftJoin(plt, belongsToProject(plt, projects.id))
    .where(and(eq(projects.organizationId, orgId), isNull(projects.deletedAt)))
    .groupBy(projects.id, client.name)
    .orderBy(desc(projects.createdAt));
  const children = await projectChildStatuses(
    db,
    orgId,
    rows.map((r) => r.id),
  );
  return rows.map((r) => {
    const income = Number(r.income);
    const expense = Number(r.expense);
    const ch = children.get(r.id) ?? { contractStatuses: [], subscriptionStatuses: [] };
    const derivedStatus = deriveProjectStatus({ manualStatus: r.status, ...ch });
    return {
      ...r,
      income,
      expense,
      net: income - expense,
      derivedStatus,
      /** 合約都結束了、還沒封存 → 提示可以結案 */
      readyToClose: derivedStatus === "completed",
      contractCount: ch.contractStatuses.length,
      subscriptionCount: ch.subscriptionStatuses.length,
    };
  });
}

export type ProjectListRow = Awaited<ReturnType<typeof listProjects>>[number];

// 還沒歸到任何專案的合約（專案頁「未歸類的合約」）。不自動指派，由人逐筆決定。
export async function listUnassignedContracts(orgId: string) {
  const db = getDb();
  return db
    .select({
      id: contracts.id,
      title: contracts.title,
      customerPartyId: contracts.customerPartyId,
      customerName: parties.name,
      status: contracts.status,
      amount: contracts.amount,
      currency: contracts.currency,
    })
    .from(contracts)
    .leftJoin(parties, eq(parties.id, contracts.customerPartyId))
    .where(
      and(
        eq(contracts.organizationId, orgId),
        isNull(contracts.projectId),
        isNull(contracts.deletedAt),
      ),
    )
    .orderBy(desc(contracts.createdAt));
}

export async function getProject(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.organizationId, orgId), eq(projects.id, id), isNull(projects.deletedAt)))
    .limit(1);
  return row ?? null;
}

/**
 * 訂閱的讀取路徑有三條（清單 / 單筆 / 請款看板），欄位與 join 一模一樣。
 * 收成一個 builder，往後加欄位只要改這裡，三邊不會漂移。
 */
function subscriptionRows(db: ReturnType<typeof getDb>) {
  return db
    .select({
      id: subscriptions.id,
      customerPartyId: subscriptions.customerPartyId,
      customerName: parties.name,
      /** 開發票草稿要預填的統編 */
      customerTaxId: parties.taxId,
      projectId: subscriptions.projectId,
      projectName: projects.name,
      contractId: subscriptions.contractId,
      contractTitle: contracts.title,
      name: subscriptions.name,
      amount: subscriptions.amount,
      currency: subscriptions.currency,
      intervalMonths: subscriptions.intervalMonths,
      startDate: subscriptions.startDate,
      endDate: subscriptions.endDate,
      status: subscriptions.status,
      note: subscriptions.note,
      /** 訂閱自己存的稅別（NULL＝沿用）；編輯表單回填用。有效稅別另外算。 */
      ownTaxTreatment: subscriptions.taxTreatment,
      ownAmountBasis: subscriptions.amountBasis,
      contractTaxTreatment: contracts.taxTreatment,
      contractAmountBasis: contracts.amountBasis,
    })
    .from(subscriptions)
    .leftJoin(parties, eq(parties.id, subscriptions.customerPartyId))
    .leftJoin(projects, eq(projects.id, subscriptions.projectId))
    .leftJoin(contracts, eq(contracts.id, subscriptions.contractId));
}

type SubscriptionTaxSource = {
  contractId: number | null;
  ownTaxTreatment: string | null;
  ownAmountBasis: string | null;
  contractTaxTreatment: string | null;
  contractAmountBasis: string | null;
};

/** 訂閱的有效稅別：綁了合約跟合約，沒綁看自己，NULL 沿用組織。 */
function subscriptionTaxSetting(org: TaxSetting, s: SubscriptionTaxSource): TaxSetting {
  return effectiveTaxSetting(
    org,
    { taxTreatment: s.ownTaxTreatment, amountBasis: s.ownAmountBasis },
    s.contractId,
    { taxTreatment: s.contractTaxTreatment, amountBasis: s.contractAmountBasis },
  );
}

/** 訂閱清單：每列附上每期金額的 net / tax / gross（gross＝客戶每期實際要付）與有效稅別。 */
export async function listSubscriptions(orgId: string) {
  const [rows, org] = await Promise.all([
    subscriptionRows(getDb())
      .where(and(eq(subscriptions.organizationId, orgId), isNull(subscriptions.deletedAt)))
      .orderBy(desc(subscriptions.createdAt)),
    getOrgTaxSetting(orgId),
  ]);
  return rows.map((r) => ({
    ...r,
    ...taxedAmount(Number(r.amount), subscriptionTaxSetting(org, r), r.currency),
  }));
}

export type ContractSubscription = {
  id: number;
  name: string;
  amount: string;
  currency: string;
  intervalMonths: number;
  status: string;
  net: number;
  tax: number;
  gross: number;
  taxTreatment: TaxTreatment;
  amountBasis: AmountBasis;
};

/**
 * 各合約底下綁的訂閱，一次查完再分組（合約頁每張合約各查一次就是 N+1）。
 * 比照 listContracts 只回顯示需要的欄位。
 */
export async function listSubscriptionsByContract(
  orgId: string,
): Promise<Map<number, ContractSubscription[]>> {
  const db = getDb();
  const [rows, org] = await Promise.all([
    db
      .select({
        contractId: subscriptions.contractId,
        id: subscriptions.id,
        name: subscriptions.name,
        amount: subscriptions.amount,
        currency: subscriptions.currency,
        intervalMonths: subscriptions.intervalMonths,
        status: subscriptions.status,
        contractTaxTreatment: contracts.taxTreatment,
        contractAmountBasis: contracts.amountBasis,
      })
      .from(subscriptions)
      .leftJoin(contracts, eq(contracts.id, subscriptions.contractId))
      .where(
        and(
          eq(subscriptions.organizationId, orgId),
          isNotNull(subscriptions.contractId),
          isNull(subscriptions.deletedAt),
        ),
      )
      .orderBy(desc(subscriptions.createdAt)),
    getOrgTaxSetting(orgId),
  ]);
  const out = new Map<number, ContractSubscription[]>();
  for (const { contractId, contractTaxTreatment, contractAmountBasis, ...sub } of rows) {
    if (contractId == null) continue;
    // 這裡全都綁了合約，稅別一律跟合約。
    const setting = effectiveTaxSetting(org, null, contractId, {
      taxTreatment: contractTaxTreatment,
      amountBasis: contractAmountBasis,
    });
    const list = out.get(contractId) ?? [];
    list.push({ ...sub, ...taxedAmount(Number(sub.amount), setting, sub.currency) });
    out.set(contractId, list);
  }
  return out;
}

export async function getSubscription(orgId: string, id: number) {
  const [row] = await subscriptionRows(getDb())
    .where(and(eq(subscriptions.organizationId, orgId), eq(subscriptions.id, id), isNull(subscriptions.deletedAt)))
    .limit(1);
  return row ?? null;
}

// 某訂閱各期已收金額（含吸收的手續費）：有效分配（src/db/allocations.ts）裡分給此訂閱、同幣別的，依期別加總。
export async function subscriptionPaidByPeriod(
  orgId: string,
  subscriptionId: number,
): Promise<{ periodStart: string; paid: number; fee: number }[]> {
  const map = await subscriptionPeriodCollected(orgId, [subscriptionId]);
  return map.get(subscriptionId) ?? [];
}

export type SubscriptionForSchedule = {
  amount: string;
  intervalMonths: number;
  startDate: string;
  endDate: string | null;
  /**
   * 有效稅別（src/lib/tax-amounts.ts 的 effectiveTaxSetting）。每期的 amount（含覆寫）跟訂閱本身同一個基準，
   * 應收（expected）一律換成含稅 gross 再跟入帳比。沒給就當成不加稅（expected = amount）。
   */
  taxSetting?: TaxSetting;
  currency?: string;
};

export type SubscriptionPeriodStatus = "paid" | "partial" | "overdue" | "upcoming";

export type SubscriptionPeriod = {
  periodStart: string;
  periodLabel: string;
  /** 該期金額原樣（訂閱預設或 set_subscription_period 覆寫），基準跟訂閱的 amountBasis 一樣。 */
  amount: number;
  /** 未稅 */
  net: number;
  /** 稅額 */
  tax: number;
  /** 應收＝含稅 gross（客戶實際要付）；收款狀態拿這個跟已收比。 */
  expected: number;
  /** 已收（含吸收的手續費 feeAbsorbed）；收款狀態拿這個跟 expected 比。 */
  paid: number;
  /** 已收裡面「同意少收」的手續費／匯差（收款分配的 fee 加總），不是錢。 */
  feeAbsorbed: number;
  status: SubscriptionPeriodStatus;
  note: string | null;
  isOverride: boolean;
  // 該期的實際動作（migrations/0017）。訂閱期別本身是算出來的，只有這些「人做了什麼」
  // 會落地到 subscription_periods。
  dueDate: string | null;
  billedOn: string | null;
  invoicedOn: string | null;
};

/** 每期落地的資料：金額覆寫（可為 NULL＝不覆寫）與實際請款/開發票日。 */
export type SubscriptionPeriodOverride = {
  periodStart: string;
  expectedAmount: number | null;
  note: string | null;
  dueDate: string | null;
  billedOn: string | null;
  invoicedOn: string | null;
};

// 某訂閱各期落地的資料：未刪除的每期覆寫與實際動作，依期別排序。
export async function listSubscriptionPeriods(
  orgId: string,
  subscriptionId: number,
): Promise<SubscriptionPeriodOverride[]> {
  const db = getDb();
  const rows = await db
    .select({
      periodStart: subscriptionPeriods.periodStart,
      expectedAmount: subscriptionPeriods.expectedAmount,
      note: subscriptionPeriods.note,
      dueDate: subscriptionPeriods.dueDate,
      billedOn: subscriptionPeriods.billedOn,
      invoicedOn: subscriptionPeriods.invoicedOn,
    })
    .from(subscriptionPeriods)
    .where(
      and(
        eq(subscriptionPeriods.organizationId, orgId),
        eq(subscriptionPeriods.subscriptionId, subscriptionId),
        isNull(subscriptionPeriods.deletedAt),
      ),
    )
    .orderBy(subscriptionPeriods.periodStart);
  return rows.map((r) => ({
    periodStart: r.periodStart,
    expectedAmount: r.expectedAmount == null ? null : Number(r.expectedAmount),
    note: r.note,
    dueDate: r.dueDate,
    billedOn: r.billedOn,
    invoicedOn: r.invoicedOn,
  }));
}

// 純函式：把「排程期別」與「已收（依期別）」合併成各期收款狀態。
// - 排程期別：從 startDate 起，每隔 intervalMonths 一期，涵蓋所有 ≤ today 的期別，
//   再加上第一個 > today 的期別（下一期，標記 upcoming）；有 endDate 則不超過它。
// - 另外把已收資料中出現、但不在排程上的期別（提前 / 轉換 / 臨時期）也一併納入。
// - explicitPeriods：某期的「應收金額」覆寫（可含備註）；有覆寫的期別用覆寫金額，
//   其餘退回 sub.amount。覆寫的期別也一律納入顯示（即使還沒排到 / 沒收款）。
export function computeSubscriptionSchedule(
  sub: SubscriptionForSchedule,
  paidByPeriod: { periodStart: string; paid: number; fee?: number }[],
  explicitPeriods: SubscriptionPeriodOverride[],
  today: string,
): { periods: SubscriptionPeriod[]; totalOutstanding: number } {
  const defaultAmount = Number(sub.amount);
  const setting: TaxSetting = sub.taxSetting ?? { treatment: "none", basis: "net" };
  const currency = sub.currency ?? "TWD";
  const paidMap = new Map(paidByPeriod.map((p) => [p.periodStart, p.paid]));
  const feeMap = new Map(paidByPeriod.map((p) => [p.periodStart, p.fee ?? 0]));
  const overrideByStart = new Map(explicitPeriods.map((p) => [p.periodStart, p]));

  const starts = new Set<string>();
  if (sub.startDate && sub.intervalMonths >= 1) {
    const todayDate = parseISO(today);
    const end = sub.endDate ? parseISO(sub.endDate) : null;
    let d = parseISO(sub.startDate);
    let guard = 0;
    // 收集 ≤ today 的期別，並多帶一個 > today 的期別（下一期）。
    while (guard < 1000) {
      if (end && isAfter(d, end)) break;
      const iso = format(d, "yyyy-MM-dd");
      starts.add(iso);
      if (isAfter(d, todayDate)) break; // 已收到第一個未到期的期別，停止
      d = addMonths(d, sub.intervalMonths);
      guard++;
    }
  }
  // 已收資料中出現的期別也要顯示（即使不在排程上）。
  for (const p of paidByPeriod) starts.add(p.periodStart);
  // 有應收覆寫的期別也一律納入。
  for (const p of explicitPeriods) starts.add(p.periodStart);

  const sorted = [...starts].sort((a, b) => a.localeCompare(b));
  let totalOutstanding = 0;
  const periods: SubscriptionPeriod[] = sorted.map((periodStart) => {
    const override = overrideByStart.get(periodStart);
    // expectedAmount 可為 NULL（只記請款/開發票日、不覆寫金額）→ 退回 sub.amount。
    const amount = override?.expectedAmount ?? defaultAmount;
    const { net, tax, gross: expected } = taxedAmount(amount, setting, currency);
    const paid = paidMap.get(periodStart) ?? 0;
    const upcoming = periodStart > today;
    let status: SubscriptionPeriodStatus;
    if (paid >= expected) status = "paid";
    else if (paid > 0) status = "partial";
    else if (upcoming) status = "upcoming";
    else status = "overdue";
    if (!upcoming) totalOutstanding += Math.max(0, expected - paid);
    return {
      periodStart,
      periodLabel: periodStart,
      amount,
      net,
      tax,
      expected,
      paid,
      feeAbsorbed: feeMap.get(periodStart) ?? 0,
      status,
      note: override?.note ?? null,
      dueDate: override?.dueDate ?? null,
      billedOn: override?.billedOn ?? null,
      invoicedOn: override?.invoicedOn ?? null,
      isOverride: override?.expectedAmount != null,
    };
  });
  return { periods, totalOutstanding: Math.round(totalOutstanding * 100) / 100 };
}

export type SubscriptionSchedule = {
  id: number;
  name: string;
  customerName: string | null;
  amount: string;
  currency: string;
  intervalMonths: number;
  startDate: string;
  endDate: string | null;
  status: string;
  nextChargeDate: string | null;
  /** 預設每期金額（amount）拆出來的未稅／稅額／含稅 */
  net: number;
  tax: number;
  gross: number;
  /** 有效稅別（綁合約跟合約，否則自己，NULL 沿用組織） */
  taxTreatment: TaxTreatment;
  amountBasis: AmountBasis;
  periods: SubscriptionPeriod[];
  /** 已到期各期的未收合計（含稅） */
  totalOutstanding: number;
};

// 抓一張訂閱 + 各期已收，算出各期收款狀態。MCP 工具與訂閱頁共用。
export async function getSubscriptionSchedule(
  orgId: string,
  id: number,
): Promise<SubscriptionSchedule | null> {
  const sub = await getSubscription(orgId, id);
  if (!sub) return null;
  const today = todayStr();
  const [paidByPeriod, explicitPeriods, org] = await Promise.all([
    subscriptionPaidByPeriod(orgId, id),
    listSubscriptionPeriods(orgId, id),
    getOrgTaxSetting(orgId),
  ]);
  const taxSetting = subscriptionTaxSetting(org, sub);
  const { periods, totalOutstanding } = computeSubscriptionSchedule(
    { ...sub, taxSetting },
    paidByPeriod,
    explicitPeriods,
    today,
  );
  return {
    id: sub.id,
    name: sub.name,
    customerName: sub.customerName,
    amount: sub.amount,
    currency: sub.currency,
    intervalMonths: sub.intervalMonths,
    startDate: sub.startDate,
    endDate: sub.endDate,
    status: sub.status,
    nextChargeDate:
      sub.status === "active"
        ? nextChargeDate(sub.startDate, sub.intervalMonths, today, sub.endDate)
        : null,
    ...taxedAmount(Number(sub.amount), taxSetting, sub.currency),
    periods,
    totalOutstanding,
  };
}

export type SubscriptionPeriodRow = {
  periodStart: string;
  expectedAmount: number;
  note: string | null;
};

// 新增 / 更新某訂閱某期的「應收金額」覆寫（org 內）。
// 因為唯一索引是 partial（deleted_at IS NULL），drizzle 的 onConflict 不易表達，
// 改用「先查存活的同期覆寫→有則更新、無則新增」的手動 upsert，語意較清楚。
export async function upsertSubscriptionPeriod(
  orgId: string,
  subscriptionId: number,
  periodStart: string,
  expectedAmount: number,
  note: string | null,
): Promise<SubscriptionPeriodRow> {
  const db = getDb();
  const amountStr = expectedAmount.toString();
  const [existing] = await db
    .select({ id: subscriptionPeriods.id })
    .from(subscriptionPeriods)
    .where(
      and(
        eq(subscriptionPeriods.organizationId, orgId),
        eq(subscriptionPeriods.subscriptionId, subscriptionId),
        eq(subscriptionPeriods.periodStart, periodStart),
        isNull(subscriptionPeriods.deletedAt),
      ),
    )
    .limit(1);

  const [row] = existing
    ? await db
        .update(subscriptionPeriods)
        .set({ expectedAmount: amountStr, note })
        .where(eq(subscriptionPeriods.id, existing.id))
        .returning({
          periodStart: subscriptionPeriods.periodStart,
          expectedAmount: subscriptionPeriods.expectedAmount,
          note: subscriptionPeriods.note,
        })
    : await db
        .insert(subscriptionPeriods)
        .values({
          organizationId: orgId,
          subscriptionId,
          periodStart,
          expectedAmount: amountStr,
          note,
        })
        .returning({
          periodStart: subscriptionPeriods.periodStart,
          expectedAmount: subscriptionPeriods.expectedAmount,
          note: subscriptionPeriods.note,
        });

  return { periodStart: row.periodStart, expectedAmount: Number(row.expectedAmount), note: row.note };
}

// 軟刪某訂閱某期的應收覆寫（該期退回訂閱預設金額）。回傳是否有刪到。
export async function deleteSubscriptionPeriod(
  orgId: string,
  subscriptionId: number,
  periodStart: string,
): Promise<boolean> {
  const db = getDb();
  const rows = await db
    .update(subscriptionPeriods)
    .set({ deletedAt: new Date().toISOString() })
    .where(
      and(
        eq(subscriptionPeriods.organizationId, orgId),
        eq(subscriptionPeriods.subscriptionId, subscriptionId),
        eq(subscriptionPeriods.periodStart, periodStart),
        isNull(subscriptionPeriods.deletedAt),
      ),
    )
    .returning({ id: subscriptionPeriods.id });
  return rows.length > 0;
}

// 合約選單用的精簡清單（綁交易時的下拉選項）。
export async function listContractOptions(orgId: string) {
  const db = getDb();
  return db
    .select({
      id: contracts.id,
      title: contracts.title,
      customerName: parties.name,
      currency: contracts.currency,
      status: contracts.status,
    })
    .from(contracts)
    .leftJoin(parties, eq(parties.id, contracts.customerPartyId))
    .where(and(eq(contracts.organizationId, orgId), isNull(contracts.deletedAt)))
    .orderBy(desc(contracts.createdAt));
}

export async function listContracts(orgId: string) {
  const db = getDb();
  // 收款進度：已收（received）來自有效分配（src/db/allocations.ts 的 contractCollected）——
  // 直接分給合約 + 分給它的請款項目 + 分給綁了它的訂閱期別，同幣別，含吸收的手續費（feeAbsorbed）。
  // cost = 綁定此合約、同幣別的 expense/advance（成本，僅供參考，不從合約金額扣）。
  const costSum = sql<string>`coalesce(sum(${transactions.amount}) filter (where ${transactions.type} in ('expense','advance')), 0)`;
  const [rows, org, collected] = await Promise.all([
    db
      .select({
        id: contracts.id,
        customerPartyId: contracts.customerPartyId,
        customerName: parties.name,
        projectId: contracts.projectId,
        projectName: projects.name,
        title: contracts.title,
        amount: contracts.amount,
        currency: contracts.currency,
        startDate: contracts.startDate,
        endDate: contracts.endDate,
        signedDate: contracts.signedDate,
        paymentTermsDays: contracts.paymentTermsDays,
        status: contracts.status,
        note: contracts.note,
        fileUrl: contracts.fileUrl,
        billingPlan: contracts.billingPlan,
        installmentCount: contracts.installmentCount,
        installmentSplit: contracts.installmentSplit,
        billingIntervalMonths: contracts.billingIntervalMonths,
        dueRule: contracts.dueRule,
        dueDay: contracts.dueDay,
        /** 合約自己存的稅別（NULL＝沿用組織預設）；編輯表單回填用。 */
        ownTaxTreatment: contracts.taxTreatment,
        ownAmountBasis: contracts.amountBasis,
        cost: costSum,
      })
      .from(contracts)
      .leftJoin(parties, eq(parties.id, contracts.customerPartyId))
      .leftJoin(projects, eq(projects.id, contracts.projectId))
      .leftJoin(
        transactions,
        and(
          eq(transactions.contractId, contracts.id),
          eq(transactions.currency, contracts.currency),
          isNull(transactions.deletedAt),
        ),
      )
      .where(and(eq(contracts.organizationId, orgId), isNull(contracts.deletedAt)))
      .groupBy(contracts.id, parties.name, projects.name)
      .orderBy(desc(contracts.createdAt)),
    getOrgTaxSetting(orgId),
    contractCollected(orgId),
  ]);
  return rows.map((r) => {
    const got = collected.get(r.id);
    const received = got?.paid ?? 0;
    const feeAbsorbed = got?.fee ?? 0;
    const cost = Number(r.cost);
    const setting = effectiveTaxSetting(org, {
      taxTreatment: r.ownTaxTreatment,
      amountBasis: r.ownAmountBasis,
    });
    // 入帳是客戶實際付的錢（含稅），未收一律拿含稅應收去減。
    const taxed = taxedAmountOrNull(r.amount, setting, r.currency);
    const { remaining } = collectionProgress(taxed.gross, received);
    return { ...r, ...taxed, received, feeAbsorbed, cost, remaining };
  });
}

// ============================================================================
// 請款看板（migrations/0017）
//
// 兩個來源合併成同一種列：
//   1. billing_items —— 一次性合約分期 / 專案里程碑 / 臨時請款（資料庫實列）
//   2. subscriptions —— 週期性月費／年費（期別是算出來的，見 computeSubscriptionSchedule）
// 刻意不把訂閱期別物化進 billing_items：那會產生兩份狀態、必然漂移。
// ============================================================================

export type BillingItemStatus =
  | "upcoming" // 還沒到應請款日
  | "due" // 該請款了（到期未請）
  | "billed" // 已請款、等收款
  | "partial" // 收了一部分
  | "paid" // 已收齊
  | "overdue"; // 已請款且超過應收期限仍未收齊

export type BillingSource = "billing_item" | "subscription";

export type BillingRow = {
  /** 穩定 key，同時作為 Google 日曆事件的對應鍵：`bi:<id>` 或 `sub:<id>:<periodStart>` */
  key: string;
  source: BillingSource;
  billingItemId: number | null;
  subscriptionId: number | null;
  periodStart: string | null;
  customerPartyId: number | null;
  customerName: string | null;
  /** 開發票草稿要預填的統編 */
  customerTaxId: string | null;
  title: string;
  contractId: number | null;
  contractTitle: string | null;
  projectId: number | null;
  projectName: string | null;
  dueDate: string | null;
  /** 應該收到錢的那天：有付款條件就是「實際請款日 + 月結天數」，否則退回應請款日。
   *  逾期判斷與應收帳齡都以此為準，兩邊不會各算各的。 */
  deadline: string | null;
  billedOn: string | null;
  paidOn: string | null;
  invoicedOn: string | null;
  /** 該開發票卻還沒開 */
  needsInvoice: boolean;
  /** 金額原樣（請款項目的 amount／訂閱該期金額），基準看 amountBasis */
  amount: number;
  /** 未稅 */
  net: number;
  /** 稅額 */
  tax: number;
  /** 含稅 gross（客戶實際要付）；跟 expected 同一個數字，給只認 net/tax/gross 的呼叫端用 */
  gross: number;
  /** 應收＝含稅 gross（客戶實際要付）。收款狀態、未收、帳齡都拿這個比。 */
  expected: number;
  /** 已收（含吸收的手續費 feeAbsorbed），來自有效收款分配（src/db/allocations.ts）。 */
  paid: number;
  /** 已收裡面「同意少收」的手續費／匯差，不是錢。 */
  feeAbsorbed: number;
  currency: string;
  /** 有效稅別：綁合約跟合約，否則自己，NULL 沿用組織 */
  taxTreatment: TaxTreatment;
  amountBasis: AmountBasis;
  /** 這一筆自己存的稅別（NULL＝沿用）；編輯表單回填用 */
  ownTaxTreatment: string | null;
  ownAmountBasis: string | null;
  /** 推導出來的顯示狀態 */
  status: BillingItemStatus;
  note: string | null;
  /** billing_items 資料庫裡存的原始 status；訂閱期別沒有實體列故為 null。
   *  看板的編輯表單要用它回填，不能拿推導出來的 status 覆寫。 */
  rawStatus: string | null;
};

/**
 * 純函式：由日期與金額推導請款狀態。獨立出來方便單獨驗證，
 * 風格比照 computeSubscriptionSchedule。
 *
 * 逾期的判斷基準：有付款條件（月結 N 天）就用「實際請款日 + N 天」，
 * 否則退回應請款日。兩者都沒有就永遠不算逾期（無從判斷）。
 */
export function billingDeadline(input: {
  dueDate: string | null;
  billedOn: string | null;
  paymentTermsDays: number | null;
}): string | null {
  const { dueDate, billedOn, paymentTermsDays } = input;
  return billedOn && paymentTermsDays != null
    ? format(addDays(parseISO(billedOn), paymentTermsDays), "yyyy-MM-dd")
    : dueDate;
}

export function deriveBillingStatus(
  input: {
    dueDate: string | null;
    billedOn: string | null;
    expected: number;
    paid: number;
    paymentTermsDays: number | null;
    cancelled?: boolean;
  },
  today: string,
): BillingItemStatus {
  const { dueDate, billedOn, expected, paid } = input;
  if (paid >= expected && expected > 0) return "paid";
  if (paid > 0) return "partial";

  const deadline = billingDeadline(input);
  if (billedOn) return deadline != null && deadline < today ? "overdue" : "billed";
  if (dueDate != null && dueDate <= today) return "due";
  return "upcoming";
}

/**
 * 這一期「已經動過」了嗎 —— 請過款、開過票、或收到過錢。
 *
 * 合約按「重新產生排程」時，動過的期別一律不刪：那些日期與金額背後有實際發生的
 * 事（帳單寄出去了、發票開了、錢進來了），被計畫覆寫等於竄改紀錄。
 */
export function isLockedScheduleRow(
  row: Pick<BillingRow, "billedOn" | "paidOn" | "invoicedOn" | "paid">,
): boolean {
  return row.billedOn != null || row.paidOn != null || row.invoicedOn != null || row.paid > 0;
}

/** 各請款項目已收金額（含吸收的手續費）：有效收款分配裡分給該項目、同幣別的加總。 */
export async function billingItemPaidById(orgId: string): Promise<Map<number, number>> {
  const collected = await billingItemCollected(orgId);
  return new Map([...collected].map(([id, c]) => [id, c.paid]));
}

/** 全 org 各訂閱的每期落地資料（一次查完，避免看板 N+1）。 */
async function subscriptionPeriodsAll(
  orgId: string,
): Promise<Map<number, SubscriptionPeriodOverride[]>> {
  const db = getDb();
  const rows = await db
    .select({
      subscriptionId: subscriptionPeriods.subscriptionId,
      periodStart: subscriptionPeriods.periodStart,
      expectedAmount: subscriptionPeriods.expectedAmount,
      note: subscriptionPeriods.note,
      dueDate: subscriptionPeriods.dueDate,
      billedOn: subscriptionPeriods.billedOn,
      invoicedOn: subscriptionPeriods.invoicedOn,
    })
    .from(subscriptionPeriods)
    .where(
      and(eq(subscriptionPeriods.organizationId, orgId), isNull(subscriptionPeriods.deletedAt)),
    )
    .orderBy(subscriptionPeriods.periodStart);
  const out = new Map<number, SubscriptionPeriodOverride[]>();
  for (const r of rows) {
    const list = out.get(r.subscriptionId) ?? [];
    list.push({
      periodStart: r.periodStart,
      expectedAmount: r.expectedAmount == null ? null : Number(r.expectedAmount),
      note: r.note,
      dueDate: r.dueDate,
      billedOn: r.billedOn,
      invoicedOn: r.invoicedOn,
    });
    out.set(r.subscriptionId, list);
  }
  return out;
}

/** 看板預設只回溯這麼多天的「已收齊」紀錄；未結清的項目不受此限，永遠留在板上。 */
const BOARD_PAID_LOOKBACK_DAYS = 90;

export type BillingBoardOptions = {
  /** 顯示全部歷史（含久遠的已收齊項目）。預設 false。 */
  includeAllHistory?: boolean;
};

/**
 * 請款看板的單一資料來源：合併 billing_items 與各訂閱期別。
 *
 * 預設會濾掉「很久以前就已收齊」的列（看板要能一眼看完），但**任何未結清的項目
 * 都不會被濾掉**，逾期的東西不會因為太舊就從板上消失。
 */
export async function listBillingBoard(
  orgId: string,
  opts: BillingBoardOptions = {},
): Promise<BillingRow[]> {
  const db = getDb();
  const today = todayStr();
  const cutoff = format(addDays(parseISO(today), -BOARD_PAID_LOOKBACK_DAYS), "yyyy-MM-dd");

  const [itemRows, itemPaid, subRows, subPaidAll, subPeriodsAll, org] = await Promise.all([
    db
      .select({
        id: billingItems.id,
        customerPartyId: billingItems.customerPartyId,
        customerName: parties.name,
        customerTaxId: parties.taxId,
        contractId: billingItems.contractId,
        contractTitle: contracts.title,
        paymentTermsDays: contracts.paymentTermsDays,
        projectId: billingItems.projectId,
        projectName: projects.name,
        title: billingItems.title,
        amount: billingItems.amount,
        currency: billingItems.currency,
        dueDate: billingItems.dueDate,
        billedOn: billingItems.billedOn,
        paidOn: billingItems.paidOn,
        invoicedOn: billingItems.invoicedOn,
        needsInvoice: billingItems.needsInvoice,
        status: billingItems.status,
        note: billingItems.note,
        ownTaxTreatment: billingItems.taxTreatment,
        ownAmountBasis: billingItems.amountBasis,
        contractTaxTreatment: contracts.taxTreatment,
        contractAmountBasis: contracts.amountBasis,
      })
      .from(billingItems)
      .leftJoin(parties, eq(parties.id, billingItems.customerPartyId))
      .leftJoin(contracts, eq(contracts.id, billingItems.contractId))
      .leftJoin(projects, eq(projects.id, billingItems.projectId))
      .where(and(eq(billingItems.organizationId, orgId), isNull(billingItems.deletedAt)))
      .orderBy(billingItems.dueDate),
    billingItemCollected(orgId),
    subscriptionRows(db).where(
      and(eq(subscriptions.organizationId, orgId), isNull(subscriptions.deletedAt)),
    ),
    subscriptionPeriodCollected(orgId),
    subscriptionPeriodsAll(orgId),
    getOrgTaxSetting(orgId),
  ]);

  const rows: BillingRow[] = [];

  for (const it of itemRows) {
    if (it.status === "cancelled") continue;
    const taxed = taxedAmount(
      Number(it.amount),
      effectiveTaxSetting(
        org,
        { taxTreatment: it.ownTaxTreatment, amountBasis: it.ownAmountBasis },
        it.contractId,
        { taxTreatment: it.contractTaxTreatment, amountBasis: it.contractAmountBasis },
      ),
      it.currency,
    );
    // 應收是含稅 gross：入帳是客戶實際付的錢，拿未稅去比會永遠「部分收款」。
    const expected = taxed.gross;
    const collected: Collected = itemPaid.get(it.id) ?? { paid: 0, fee: 0 };
    const paid = collected.paid;
    const status = deriveBillingStatus(
      {
        dueDate: it.dueDate,
        billedOn: it.billedOn,
        expected,
        paid,
        paymentTermsDays: it.paymentTermsDays,
      },
      today,
    );
    rows.push({
      key: `bi:${it.id}`,
      source: "billing_item",
      billingItemId: it.id,
      subscriptionId: null,
      periodStart: null,
      customerPartyId: it.customerPartyId,
      customerName: it.customerName,
      customerTaxId: it.customerTaxId,
      title: it.title,
      contractId: it.contractId,
      contractTitle: it.contractTitle,
      projectId: it.projectId,
      projectName: it.projectName,
      dueDate: it.dueDate,
      deadline: billingDeadline({
        dueDate: it.dueDate,
        billedOn: it.billedOn,
        paymentTermsDays: it.paymentTermsDays,
      }),
      billedOn: it.billedOn,
      paidOn: it.paidOn,
      invoicedOn: it.invoicedOn,
      needsInvoice: it.needsInvoice && !it.invoicedOn && (it.billedOn != null || paid > 0),
      amount: Number(it.amount),
      net: taxed.net,
      tax: taxed.tax,
      gross: expected,
      expected,
      paid,
      feeAbsorbed: collected.fee,
      currency: it.currency,
      taxTreatment: taxed.taxTreatment,
      amountBasis: taxed.amountBasis,
      ownTaxTreatment: it.ownTaxTreatment,
      ownAmountBasis: it.ownAmountBasis,
      status,
      note: it.note,
      rawStatus: it.status,
    });
  }

  for (const sub of subRows) {
    if (sub.status === "ended") continue;
    const taxSetting = subscriptionTaxSetting(org, sub);
    const { periods } = computeSubscriptionSchedule(
      { ...sub, taxSetting },
      subPaidAll.get(sub.id) ?? [],
      subPeriodsAll.get(sub.id) ?? [],
      today,
    );
    for (const p of periods) {
      // 訂閱沒有付款條件欄位，逾期以該期的應請款日（未設則為期別起日）判斷。
      const dueDate = p.dueDate ?? p.periodStart;
      const status = deriveBillingStatus(
        {
          dueDate,
          billedOn: p.billedOn,
          expected: p.expected,
          paid: p.paid,
          paymentTermsDays: null,
        },
        today,
      );
      rows.push({
        key: `sub:${sub.id}:${p.periodStart}`,
        source: "subscription",
        billingItemId: null,
        subscriptionId: sub.id,
        periodStart: p.periodStart,
        customerPartyId: sub.customerPartyId,
        customerName: sub.customerName,
        customerTaxId: sub.customerTaxId,
        title: `${sub.name} (${p.periodLabel})`,
        contractId: sub.contractId,
        contractTitle: sub.contractTitle,
        projectId: sub.projectId,
        projectName: sub.projectName,
        dueDate,
        // 訂閱沒有付款條件欄位，期限就是該期的應請款日。
        deadline: dueDate,
        billedOn: p.billedOn,
        paidOn: null,
        invoicedOn: p.invoicedOn,
        needsInvoice: !p.invoicedOn && (p.billedOn != null || p.paid > 0),
        amount: p.amount,
        net: p.net,
        tax: p.tax,
        gross: p.expected,
        expected: p.expected,
        paid: p.paid,
        feeAbsorbed: p.feeAbsorbed,
        currency: sub.currency,
        taxTreatment: taxSetting.treatment,
        amountBasis: taxSetting.basis,
        ownTaxTreatment: sub.ownTaxTreatment,
        ownAmountBasis: sub.ownAmountBasis,
        status,
        note: p.note,
        rawStatus: null,
      });
    }
  }

  const visible = opts.includeAllHistory
    ? rows
    : rows.filter(
        (r) =>
          // 未結清的一律留著；已收齊的只留最近 N 天，避免看板被歷史淹沒。
          r.status !== "paid" || r.needsInvoice || (r.dueDate ?? "9999-12-31") >= cutoff,
      );

  // 應請款日由近到遠；沒設日期的排最後。
  return visible.sort((a, b) => (a.dueDate ?? "9999-12-31").localeCompare(b.dueDate ?? "9999-12-31"));
}

export type BillingBucket = { count: number; amounts: Record<string, number> };
export type BillingSummary = {
  due: BillingBucket;
  awaiting: BillingBucket;
  overdue: BillingBucket;
  needsInvoice: BillingBucket;
};

/**
 * 摘要卡數字：該請款 / 待收款 / 逾期 / 待開發票。
 * 金額依幣別分開加總 —— 本系統一律不做匯率換算（比照 listContracts 只比同幣別交易）。
 */
export function summarizeBilling(rows: BillingRow[]): BillingSummary {
  const empty = (): BillingBucket => ({ count: 0, amounts: {} });
  const out: BillingSummary = {
    due: empty(),
    awaiting: empty(),
    overdue: empty(),
    needsInvoice: empty(),
  };
  const add = (bucket: BillingBucket, currency: string, amount: number) => {
    bucket.count += 1;
    bucket.amounts[currency] = (bucket.amounts[currency] ?? 0) + amount;
  };
  for (const r of rows) {
    const outstanding = Math.max(0, r.expected - r.paid);
    if (r.status === "due") add(out.due, r.currency, outstanding);
    if (r.status === "billed" || r.status === "partial") add(out.awaiting, r.currency, outstanding);
    if (r.status === "overdue") add(out.overdue, r.currency, outstanding);
    if (r.needsInvoice) add(out.needsInvoice, r.currency, r.expected);
  }
  return out;
}

// ============================================================================
// 收入循環的三張報表（migrations/0019）
//
// 都建立在既有的看板資料之上，不另外開一本帳 —— 報表跟看板永遠是同一組數字。
// 金額一律依幣別分開，本系統不做匯率換算。
// ============================================================================

/** 應收帳齡的分桶，以「應該收到錢的那天」起算的逾期天數為準。 */
export const AGING_BUCKETS = ["current", "d1_30", "d31_60", "d61_90", "d90p"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

// 分桶顯示文字交給 reports 命名空間的元件處理（AGING_BUCKETS 本身就是 i18n key）。

export type AgingRow = {
  customerPartyId: number | null;
  /** 找不到客戶名稱時為 null，交由畫面層決定怎麼顯示。 */
  customerName: string | null;
  currency: string;
  buckets: Record<AgingBucket, number>;
  total: number;
};

function bucketOf(daysOverdue: number): AgingBucket {
  if (daysOverdue <= 0) return "current";
  if (daysOverdue <= 30) return "d1_30";
  if (daysOverdue <= 60) return "d31_60";
  if (daysOverdue <= 90) return "d61_90";
  return "d90p";
}

/**
 * 應收帳齡：誰欠我錢、欠多久了。
 *
 * 帳齡的基準日跟看板判斷逾期用同一個 —— 有付款條件就是「實際請款日 + 月結天數」，
 * 否則退回應請款日。沒有任何日期可依據的項目歸到「未逾期」，不會憑空算出天數。
 * 只算已請款而未收齊的部分：還沒請款的不叫應收帳款。
 */
export function computeReceivableAging(rows: BillingRow[], today: string): AgingRow[] {
  const byKey = new Map<string, AgingRow>();

  for (const r of rows) {
    if (r.billedOn == null) continue;
    const outstanding = r.expected - r.paid;
    if (outstanding <= 0) continue;

    const deadline = r.deadline;
    const daysOverdue =
      deadline == null
        ? 0
        : Math.floor(
            (parseISO(today).getTime() - parseISO(deadline).getTime()) / (24 * 60 * 60 * 1000),
          );
    const key = `${r.customerPartyId ?? 0}:${r.currency}`;
    const entry = byKey.get(key) ?? {
      customerPartyId: r.customerPartyId,
      customerName: r.customerName ?? null,
      currency: r.currency,
      buckets: { current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90p: 0 },
      total: 0,
    };
    entry.buckets[bucketOf(daysOverdue)] += outstanding;
    entry.total += outstanding;
    byKey.set(key, entry);
  }

  return [...byKey.values()].sort((a, b) => b.total - a.total);
}

export type TaxPeriodSummary = {
  /** 本系統認為這期該開的（已請款、需要發票的請款項目） */
  shouldIssue: { count: number; amount: number };
  /** 這期已經開出去的銷項發票（含稅） */
  issued: { count: number; amount: number };
  /** 已建立但 Simpany 還沒開 */
  pending: { count: number; amount: number };
  /** 該開卻連發票紀錄都還沒有的請款項目 */
  missing: { count: number; amount: number };
};

/**
 * 某一個營業稅期（雙月）的發票概況。
 *
 * 「該開」以請款項目的實際請款日落在本期為準 —— 發票開立時點跟著請款走，
 * 這也是決定它落在哪一期申報的依據。TWD 以外的幣別不進這張表：營業稅只管台幣。
 */
export async function summarizeTaxPeriod(
  orgId: string,
  board: BillingRow[],
  start: string,
  end: string,
): Promise<TaxPeriodSummary> {
  const invoiceRows = await getDb()
    .select({
      amountGross: invoices.amountGross,
      externalStatus: invoices.externalStatus,
    })
    .from(invoices)
    .where(
      and(
        eq(invoices.organizationId, orgId),
        eq(invoices.direction, "issued"),
        eq(invoices.status, "valid"),
        isNull(invoices.deletedAt),
        sql`${invoices.invoiceDate} between ${start} and ${end}`,
        eq(invoices.currency, "TWD"),
      ),
    );

  const inPeriod = board.filter(
    (r) =>
      r.currency === "TWD" &&
      r.billedOn != null &&
      r.billedOn >= start &&
      r.billedOn <= end,
  );
  const shouldIssueRows = inPeriod.filter((r) => r.invoicedOn != null || r.needsInvoice);
  const missingRows = inPeriod.filter((r) => r.needsInvoice);

  const sum = (rows: { expected: number }[]) => rows.reduce((s, r) => s + r.expected, 0);
  const pendingRows = invoiceRows.filter((i) => i.externalStatus === "pending");
  const gross = (rows: { amountGross: string | null }[]) =>
    rows.reduce((s, r) => s + (r.amountGross == null ? 0 : Number(r.amountGross)), 0);

  return {
    shouldIssue: { count: shouldIssueRows.length, amount: sum(shouldIssueRows) },
    issued: { count: invoiceRows.length, amount: gross(invoiceRows) },
    pending: { count: pendingRows.length, amount: gross(pendingRows) },
    missing: { count: missingRows.length, amount: sum(missingRows) },
  };
}

export type ContractCoverageRow = {
  id: number;
  title: string;
  customerName: string | null;
  currency: string;
  amount: number | null;
  scheduled: number;
  billed: number;
  paid: number;
  /** 合約金額 − 已排程；> 0 表示有錢沒排進來 */
  unscheduled: number | null;
};

/**
 * 合約完整性：合約談了多少、排了多少、請了多少、收了多少。
 *
 * 這是最容易漏錢的一道對帳 —— 合約談 100 萬只排了 80 萬的請款，沒有人會提醒你。
 * 沒填合約金額的合約 unscheduled 為 null（無從比較），不會假裝算得出差額。
 */
export async function listContractCoverage(
  orgId: string,
  board: BillingRow[],
): Promise<ContractCoverageRow[]> {
  const contractRows = await listContracts(orgId);

  const byContract = new Map<number, BillingRow[]>();
  for (const r of board) {
    if (r.source !== "billing_item" || r.contractId == null) continue;
    const list = byContract.get(r.contractId) ?? [];
    list.push(r);
    byContract.set(r.contractId, list);
  }

  return contractRows
    .filter((c) => c.status !== "cancelled")
    .map((c) => {
      const items = byContract.get(c.id) ?? [];
      // 排程對的是合約金額本身：綁合約的請款項目跟合約同一個稅別基準，所以比原樣金額，
      // 不比含稅（逐期四捨五入的稅額加總會跟合約總額差幾塊，誤報「漏排」）。
      const scheduled = items.reduce((s, r) => s + r.amount, 0);
      const billed = items.filter((r) => r.billedOn != null).reduce((s, r) => s + r.amount, 0);
      const amount = c.amount == null ? null : Number(c.amount);
      return {
        id: c.id,
        title: c.title,
        customerName: c.customerName,
        currency: c.currency,
        amount,
        scheduled,
        billed,
        // 已收金額沿用合約頁的口徑（綁定此合約、同幣別的收入交易），
        // 這樣「合約收了多少」在兩個畫面上是同一個數字。
        paid: c.received,
        unscheduled: amount == null ? null : Math.round((amount - scheduled) * 100) / 100,
      };
    })
    .sort((a, b) => (b.unscheduled ?? -1) - (a.unscheduled ?? -1));
}

/** 單一合約底下的分期請款項目（合約編輯 dialog 用）。 */
export async function listBillingItemsByContract(orgId: string, contractId: number) {
  const db = getDb();
  const [rows, paid] = await Promise.all([
    db
      .select()
      .from(billingItems)
      .where(
        and(
          eq(billingItems.organizationId, orgId),
          eq(billingItems.contractId, contractId),
          isNull(billingItems.deletedAt),
        ),
      )
      .orderBy(billingItems.dueDate, billingItems.id),
    billingItemPaidById(orgId),
  ]);
  return rows.map((r) => ({
    ...r,
    amount: Number(r.amount),
    paid: paid.get(r.id) ?? 0,
  }));
}

export async function getBillingItem(orgId: string, id: number) {
  const db = getDb();
  const [row] = await db
    .select()
    .from(billingItems)
    .where(
      and(
        eq(billingItems.organizationId, orgId),
        eq(billingItems.id, id),
        isNull(billingItems.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

// 廠商 / infra 成本報表：把支出（含代墊）依交易對象彙總（TWD）。
export async function listVendorCosts(orgId: string) {
  const db = getDb();
  const rows = await db
    .select({
      partyId: parties.id,
      partyName: parties.name,
      label: parties.label,
      txnCount: sql<number>`count(${transactions.id})`,
      total: sql<string>`coalesce(sum(coalesce(${transactions.amountTwd}, ${transactions.amount})), 0)`,
    })
    .from(transactions)
    .innerJoin(parties, eq(parties.id, transactions.partyId))
    .where(
      and(
        eq(transactions.organizationId, orgId),
        sql`${transactions.type} in ('expense','advance')`,
        isNull(transactions.deletedAt),
      ),
    )
    .groupBy(parties.id, parties.name, parties.label)
    .orderBy(sql`coalesce(sum(coalesce(${transactions.amountTwd}, ${transactions.amount})), 0) desc`);
  return rows.map((r) => ({ ...r, total: Number(r.total), txnCount: Number(r.txnCount) }));
}

export type OrgMemberOption = { userId: string; name: string; email: string };

/** 組織內可綁定到員工的登入使用者（member × user），給員工表單的綁定下拉用。 */
export async function listOrgMembers(orgId: string): Promise<OrgMemberOption[]> {
  return getDb()
    .select({ userId: member.userId, name: user.name, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, orgId))
    .orderBy(user.name);
}

// ---- MCP / OAuth clients ----

/** The current user's role in the given org (owner/admin/member), or null. */
export async function getMemberRole(orgId: string, userId: string) {
  const rows = await getDb()
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.userId, userId), eq(member.organizationId, orgId)))
    .limit(1);
  return rows[0]?.role ?? null;
}

export type McpClient = {
  id: string;
  clientId: string;
  name: string | null;
  type: string;
  disabled: boolean;
  createdAt: Date;
  activeTokens: number;
};

/**
 * 這位使用者已經授權過的 MCP OAuth client（better-auth `mcp` plugin）。
 *
 * ⚠️ oauth_application 是**部署層級**的：client 透過 Dynamic Client Registration
 * 自己註冊一次，之後每個使用者各自授權（ChatGPT、Claude 都是這樣）。所以整張表
 * 不能直接列給使用者看 —— 那會把別的組織連了哪些 app、有幾條有效連線通通攤開。
 *
 * 「跟我有關」的定義：我對它發過 token、我同意過它、或它是我自己註冊的。
 * activeTokens 也只算我自己的 token（join 條件就帶了 user_id），否則光是數字
 * 也會洩漏別人的使用狀況。
 */
export async function listMcpClients(userId: string): Promise<McpClient[]> {
  // 我同意過這個 client（授權後 token 過期／被清掉，同意紀錄還在）。
  const consentedByMe = sql`exists (
    select 1 from ${oauthConsent} c
    where c.client_id = ${oauthApplication.clientId} and c.user_id = ${userId}
  )`;
  const rows = await getDb()
    .select({
      id: oauthApplication.id,
      clientId: oauthApplication.clientId,
      name: oauthApplication.name,
      type: oauthApplication.type,
      disabled: oauthApplication.disabled,
      createdAt: oauthApplication.createdAt,
      activeTokens: sql<number>`count(${oauthAccessToken.accessToken}) filter (where ${oauthAccessToken.accessTokenExpiresAt} > now())`,
    })
    .from(oauthApplication)
    .leftJoin(
      oauthAccessToken,
      and(
        eq(oauthAccessToken.clientId, oauthApplication.clientId),
        eq(oauthAccessToken.userId, userId),
      ),
    )
    .where(
      or(
        // 我自己註冊的 client（DCR 註冊時有帶登入身分的話）。
        eq(oauthApplication.userId, userId),
        consentedByMe,
        // join 條件已經限定 user_id，所以有配到 token 就代表是我的 token。
        sql`${oauthAccessToken.id} is not null`,
      ),
    )
    .groupBy(
      oauthApplication.id,
      oauthApplication.clientId,
      oauthApplication.name,
      oauthApplication.type,
      oauthApplication.disabled,
      oauthApplication.createdAt,
    )
    .orderBy(desc(oauthApplication.createdAt));
  return rows.map((r) => ({ ...r, activeTokens: Number(r.activeTokens) }));
}

export type MyOrg = { id: string; name: string; slug: string | null };

/** Orgs the given user belongs to — for building per-org MCP connection URLs. */
export async function listMyOrgs(userId: string): Promise<MyOrg[]> {
  return getDb()
    .select({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
    })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, userId))
    .orderBy(organization.name);
}

export type ActivityRow = {
  id: number; actorName: string | null; actorEmail: string | null; channel: string;
  action: string; entityType: string; entityId: number | null; summary: string | null; createdAt: string;
};
export async function listActivity(
  orgId: string,
  opts: { entityType?: string; action?: string; limit?: number } = {},
): Promise<ActivityRow[]> {
  const db = getDb();
  return db
    .select({
      id: activityLog.id,
      actorName: activityLog.actorName,
      actorEmail: activityLog.actorEmail,
      channel: activityLog.channel,
      action: activityLog.action,
      entityType: activityLog.entityType,
      entityId: activityLog.entityId,
      summary: activityLog.summary,
      createdAt: activityLog.createdAt,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.organizationId, orgId),
        opts.entityType ? eq(activityLog.entityType, opts.entityType) : undefined,
        opts.action ? eq(activityLog.action, opts.action) : undefined,
      ),
    )
    .orderBy(desc(activityLog.createdAt))
    .limit(opts.limit ?? 200);
}

/**
 * 操作紀錄每一列 actor 的頭像網址（user.image），給操作紀錄頁畫頭像。
 * 不併進 listActivity：那個形狀是 MCP list_activity 的 outputSchema，改了要跟著改 schema。
 */
export async function activityActorImages(orgId: string, ids: number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const rows = await getDb()
    .select({ id: activityLog.id, image: user.image })
    .from(activityLog)
    .innerJoin(user, eq(user.id, activityLog.actorUserId))
    .where(and(eq(activityLog.organizationId, orgId), inArray(activityLog.id, ids), isNotNull(user.image)));
  return new Map(rows.filter((r) => r.image).map((r) => [r.id, r.image as string]));
}

// 每筆資料的「誰、何時建立 / 最後修改」，從 activity_log 衍生（不需在各表加欄位）。
// 一次查一批 id：取每個 entity 最後一筆 create 與最後一筆 update。
// #15（操作紀錄）之前的舊資料在 log 裡沒有紀錄，呼叫端可退回該列自己的 createdAt。
export type AuditMeta = {
  createdBy: string | null;
  createdChannel: string | null;
  createdAt: string | null;
  updatedBy: string | null;
  updatedChannel: string | null;
  updatedAt: string | null;
};

export async function getAuditMeta(
  orgId: string,
  entityType: string,
  ids: number[],
): Promise<Map<number, AuditMeta>> {
  const map = new Map<number, AuditMeta>();
  if (ids.length === 0) return map;
  const db = getDb();
  const rows = await db
    .selectDistinctOn([activityLog.entityId, activityLog.action], {
      entityId: activityLog.entityId,
      action: activityLog.action,
      actorName: activityLog.actorName,
      actorEmail: activityLog.actorEmail,
      channel: activityLog.channel,
      createdAt: activityLog.createdAt,
    })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.organizationId, orgId),
        eq(activityLog.entityType, entityType),
        inArray(activityLog.entityId, ids),
        inArray(activityLog.action, ["create", "update"]),
      ),
    )
    // DISTINCT ON 要求排序前導欄位 = distinct 欄位；同一 (entity, action) 取最新那筆
    .orderBy(activityLog.entityId, activityLog.action, desc(activityLog.createdAt));

  for (const r of rows) {
    if (r.entityId == null) continue;
    const actor = r.actorName ?? r.actorEmail ?? null;
    const meta = map.get(r.entityId) ?? {
      createdBy: null,
      createdChannel: null,
      createdAt: null,
      updatedBy: null,
      updatedChannel: null,
      updatedAt: null,
    };
    if (r.action === "create") {
      meta.createdBy = actor;
      meta.createdChannel = r.channel;
      meta.createdAt = r.createdAt;
    } else if (r.action === "update") {
      meta.updatedBy = actor;
      meta.updatedChannel = r.channel;
      meta.updatedAt = r.createdAt;
    }
    map.set(r.entityId, meta);
  }
  return map;
}

// ---- 固定支出的交易（固定支出 = 有排程的廠商計費帳戶，src/lib/recurring-expenses.ts）----

/** 這筆交易被哪些帳戶的雲端帳單綁住（match_status = matched / manual / created）。 */
const invoiceAccountIdsOfTxn = sql<number[] | null>`(
  select json_agg(distinct ${vendorInvoices.billingAccountId})
  from ${vendorInvoices}
  where ${vendorInvoices.matchedTransactionId} = ${transactions.id}
    and ${vendorInvoices.organizationId} = ${transactions.organizationId}
    and ${vendorInvoices.matchStatus} in ('matched', 'manual', 'created')
)`;

/**
 * [start, endExclusive)（台北日曆）的支出與代墊，給固定支出回顧與「這期付了沒」用：實際付款帳戶、
 * 對象、代墊的員工，以及判斷屬於哪個廠商計費帳戶要的欄位（vendor_billing_account_id、
 * 綁到這筆交易的雲端帳單帳戶）。金額在這裡轉成 number（領域模組只吃 number）。
 *
 * relatedTo：只要跟這些帳戶有關的交易（vendor_billing_account_id 在 accountIds 內、對象在
 * partyIds 內、或被這些帳戶的雲端帳單綁住）—— 範圍長（年繳）時不必把整個組織的支出都撈出來。
 */
export async function listLedgerTransactionsInRange(
  orgId: string,
  start: string,
  endExclusive: string,
  relatedTo?: { accountIds: number[]; partyIds: number[] },
): Promise<LedgerTransaction[]> {
  const db = getDb();
  const settleParty = aliasedTable(parties, "period_settle_party");
  const accountIds = relatedTo?.accountIds.length ? relatedTo.accountIds : [0];
  const partyIds = relatedTo?.partyIds.length ? relatedTo.partyIds : [0];
  const rows = await db
    .select({
      id: transactions.id,
      txnDate: transactions.txnDate,
      type: transactions.type,
      amount: transactions.amount,
      currency: transactions.currency,
      fromAccountId: transactions.fromAccountId,
      fromAccountName: bankAccounts.name,
      cardLast4: sql<string | null>`${transactions.externalMeta}->>'cardLastFour'`,
      partyId: transactions.partyId,
      partyName: parties.name,
      description: transactions.description,
      // 代墊人：員工姓名，或代墊的公司名稱（migrations/0036）
      settleEmployeeName: sql<string | null>`coalesce(${employees.name}, ${settleParty.name})`,
      vendorBillingAccountId: transactions.vendorBillingAccountId,
      invoiceAccountIds: invoiceAccountIdsOfTxn,
    })
    .from(transactions)
    .leftJoin(bankAccounts, eq(bankAccounts.id, transactions.fromAccountId))
    .leftJoin(parties, eq(parties.id, transactions.partyId))
    .leftJoin(employees, eq(employees.id, transactions.settleEmployeeId))
    .leftJoin(settleParty, eq(settleParty.id, transactions.settlePartyId))
    .where(
      and(
        eq(transactions.organizationId, orgId),
        inArray(transactions.type, ["expense", "advance"]),
        gte(transactions.txnDate, start),
        lt(transactions.txnDate, endExclusive),
        isNull(transactions.deletedAt),
        relatedTo
          ? or(
              inArray(transactions.vendorBillingAccountId, accountIds),
              inArray(transactions.partyId, partyIds),
              sql`exists (
                select 1 from ${vendorInvoices}
                where ${vendorInvoices.matchedTransactionId} = ${transactions.id}
                  and ${vendorInvoices.organizationId} = ${transactions.organizationId}
                  and ${inArray(vendorInvoices.billingAccountId, accountIds)}
              )`,
            )
          : undefined,
      ),
    )
    .orderBy(transactions.txnDate, transactions.id);
  return rows.map((r) => ({
    ...r,
    currency: r.currency.trim(),
    type: r.type === "advance" ? "advance" : "expense",
    amount: Number(r.amount),
    invoiceAccountIds: (r.invoiceAccountIds ?? []).map(Number),
  }));
}

/** 某個月（台北日曆，'YYYY-MM'）的支出與代墊（整個組織），給固定支出回顧比對用。 */
export async function listLedgerTransactionsForPeriod(
  orgId: string,
  period: string,
): Promise<LedgerTransaction[]> {
  const { start, endExclusive } = periodRange(period);
  return listLedgerTransactionsInRange(orgId, start, endExclusive);
}
