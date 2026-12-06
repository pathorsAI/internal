"use server";

import { revalidatePath } from "next/cache";
import { getTranslations } from "next-intl/server";
import { headers } from "next/headers";
import { eq, and, isNull, inArray, desc, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { getDb } from "./index";
import { billingItemPaidById, listBillingBoard, listContracts } from "./queries";
import {
  AllocationWriteError,
  listEffectiveAllocations,
  releaseLegacyMirror,
  replaceTransactionAllocations,
} from "./allocations";
import {
  isLegacyMirror,
  parseTargetKey,
  targetKey,
  type AllocationInput,
  type AllocationTarget,
  type AllocationTargetType,
} from "@/lib/payment-allocation";
import {
  parties,
  employees,
  bankAccounts,
  accountReconciliations,
  transactions,
  paymentAllocations,
  invoices,
  documents,
  categories,
  payrollRuns,
  payslips,
  payslipItems,
  projects,
  subscriptions,
  subscriptionPeriods,
  contracts,
  billingItems,
  payrollItemTypes,
} from "./schema";
import { oauthAccessToken, oauthConsent, member, organization } from "./auth-schema";
import { isAmountBasis, isTaxTreatment } from "@/lib/tax-treatment";
import { uploadDocument } from "@/lib/storage";
import { validateAvatarBytes } from "@/lib/party-avatar";
import { removePartyAvatar, replacePartyAvatar } from "@/lib/party-avatar-store";
import { partyAvatarDeps } from "@/lib/party-avatar-deps";
import { resolveOrCreateParty } from "@/lib/party-resolve";
import { parseAliasesText } from "@/lib/party-aliases";
import { canManageOrg, requireOrg, requireOrgWithRole } from "@/lib/session";
import { auth } from "@/lib/auth";
import { logWeb } from "@/db/activity";
import { isValidEmail } from "@/lib/pii";
import {
  generateSchedule,
  type BillingPlan,
  type DueRule,
  type ScheduleInput,
} from "@/lib/billing-schedule";
import { findAccountCurrencyMismatches } from "@/lib/account-currency";
import { nationalIdColumns, resolvePayoutAccount, type PayoutPurpose } from "./employee-accounts";
import { EmployeeAccountError } from "@/lib/employee-accounts";
import { externalSingleLegSide, type SingleLegSide } from "@/lib/external-transfer";
import { advancePayeeKind, pickAdvancePayee } from "@/lib/advance-payee";
import { hasReimbursement } from "./advance-reimbursed";
import {
  insertTransaction,
  updateTransactionLinked,
  updateTransactionsPlainByIds,
} from "@/lib/linking/write";
import { resolvePartyForWrite } from "@/lib/linking/party";
import { linkPatchFromForm } from "@/lib/linking/form-links";
import { createProjectForContract, parseProjectChoice } from "./project-choice";

export type ActionState = { ok: boolean; error?: string };

function str(v: FormDataEntryValue | null) {
  const s = typeof v === "string" ? v.trim() : "";
  return s === "" ? null : s;
}
function num(v: FormDataEntryValue | null) {
  const s = str(v);
  return s === null ? null : Number(s);
}
/**
 * 選填外鍵下拉：Radix Select 不接受空字串當值，「不綁定」那一項送的是 "none"
 * （比照 employees 的 userId），照 num() 解會變成 NaN。
 */
function optRefNum(v: FormDataEntryValue | null) {
  const s = str(v);
  return s === null || s === "none" ? null : Number(s);
}

// ---- 營業稅別（migrations/0040）----

/** 表單上「沿用」那一項的值（Radix Select 不收空字串）。 */
const TAX_INHERIT = "inherit";

type TaxFormColumns = { taxTreatment?: string | null; amountBasis?: string | null };

/**
 * 合約／訂閱／請款項目表單的兩個稅別欄位。
 * - 表單根本沒有這個欄位（例如綁了合約、只顯示「跟隨合約」）→ 不放進回傳，update 時不動它；
 * - 空字串或 "inherit" → NULL（沿用合約或組織預設）；
 * - 其他值必須合法，否則回 null 讓呼叫端擋下。
 */
function taxFormColumns(formData: FormData): TaxFormColumns | null {
  const out: TaxFormColumns = {};
  for (const [key, valid] of [
    ["taxTreatment", isTaxTreatment],
    ["amountBasis", isAmountBasis],
  ] as const) {
    if (!formData.has(key)) continue;
    const v = str(formData.get(key));
    if (v === null || v === TAX_INHERIT) out[key] = null;
    else if (valid(v)) out[key] = v;
    else return null;
  }
  return out;
}

/**
 * 組織的營業稅別預設。只有擁有者／管理員能改；組織一律取 session 的，不吃表單傳來的 id。
 */
export async function updateOrgTaxSettings(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const treatment = str(formData.get("taxTreatment"));
  const basis = str(formData.get("amountBasis"));
  if (!isTaxTreatment(treatment) || !isAmountBasis(basis)) {
    return { ok: false, error: t("validation.taxSettingInvalid") };
  }
  try {
    const { orgId, role } = await requireOrgWithRole();
    if (!canManageOrg(role)) return { ok: false, error: t("forbidden.manageOrgSettings") };
    await getDb()
      .update(organization)
      .set({ taxTreatment: treatment, amountBasis: basis })
      .where(eq(organization.id, orgId));
    await logWeb(orgId, "update", "organization", null, `tax_treatment=${treatment} amount_basis=${basis}`);
    for (const path of [
      "/dashboard/settings",
      "/dashboard/contracts",
      "/dashboard/subscriptions",
      "/dashboard/billing",
      "/dashboard/reports",
    ]) {
      revalidatePath(path);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

// ---- 外鍵歸屬驗證 ----

/**
 * 這個 repo 是多租戶的：任何人都能註冊、開自己的 organization，資料只靠
 * `organization_id` 隔離。表單送上來的每一個外鍵 id（帳戶、分類、專案、合約…）
 * 都是使用者可控的 —— 偽造一次 POST 就能把別的組織的 row id 塞進來。
 *
 * DB 的 FK constraint 擋不住這件事：別的組織的 id 一樣是合法的 FK 值。寫進去之後
 * 資料列雖然還掛在自己的 org 底下，但讀取路徑的 join（src/db/queries.ts）是純粹
 * 用 id 對的、沒帶 org 條件，於是對方的帳戶名／分類名／合約名就會顯示在自己的
 * 畫面上 —— 那就是跨租戶資訊洩漏。
 *
 * 這裡是 web 這側的統一檢查點，語意等同 MCP 的 `assertInOrg`
 * （src/lib/mcp/shared.ts），只是照本檔慣例回傳 i18n 過的字串而不是 throw。
 */
type OrgScopedTable = PgTable & {
  id: AnyPgColumn;
  organizationId: AnyPgColumn;
  /** 沒有軟刪除欄位的表（例如 payroll_item_types）就不帶。 */
  deletedAt?: AnyPgColumn;
};

/** 一張表 + 這次要驗的一組 id。null／undefined（欄位留空）一律放行。 */
type OrgRef = readonly [OrgScopedTable, readonly (number | null | undefined)[]];

/** 去掉留空與重複，回傳真的需要查的 id。 */
function refIds(ids: readonly (number | null | undefined)[]): number[] {
  return [...new Set(ids.filter((id): id is number => typeof id === "number"))];
}

/** 單一張表的歸屬檢查：查得到的筆數要跟丟進去的 id 數一樣多。 */
async function allIdsOwned(
  db: ReturnType<typeof getDb>,
  orgId: string,
  table: OrgScopedTable,
  ids: number[],
): Promise<boolean> {
  const rows = await db
    .select({ id: table.id })
    .from(table)
    .where(
      and(
        eq(table.organizationId, orgId),
        inArray(table.id, ids),
        // 指向已軟刪除的 row 也不該通過：那筆在使用者眼中已經不存在了。
        table.deletedAt ? isNull(table.deletedAt) : undefined,
      ),
    );
  return rows.length === ids.length;
}

/**
 * 驗證一批外鍵 id 全都屬於這個 org；有任何一個不是就回傳已翻譯的錯誤字串。
 *
 * 一張表一次查完（`in (...)`），不會因為欄位多就變成 N+1；不同表之間平行送。
 * 錯誤訊息刻意只說「找不到」：講「這個 id 屬於別的組織」等於幫攻擊者確認
 * 某個 id 存在於系統中的哪裡，是另一種洩漏。
 */
async function unownedRefError(
  db: ReturnType<typeof getDb>,
  orgId: string,
  refs: readonly OrgRef[],
): Promise<string | null> {
  const pending = refs
    .map(([table, ids]) => [table, refIds(ids)] as const)
    .filter(([, ids]) => ids.length > 0);
  if (pending.length === 0) return null;

  const results = await Promise.all(
    pending.map(([table, ids]) => allIdsOwned(db, orgId, table, ids)),
  );
  if (results.every(Boolean)) return null;
  const t = await getTranslations("errors");
  return t("notFound.referencedRecord");
}

// 「類型」下拉值 → (doc_type, invoice_kind)
// 電子發票：會計師會自動在進項總表看到;其他發票(三聯式等)：要主動通知會計師
const DOC_KIND_MAP: Record<string, { docType: string; invoiceKind: string | null }> = {
  e_invoice: { docType: "invoice", invoiceKind: "electronic" },
  paper_invoice: { docType: "invoice", invoiceKind: "paper" },
  receipt: { docType: "receipt", invoiceKind: null },
  other: { docType: "other", invoiceKind: null },
};

// 憑證 / 相關證明：有附檔就建立一筆 documents；
// 另外「有報公司統編」(billed) 時，即使沒附檔也要記下發票類型（電子 / 其他）。
async function storeTransactionDocument(
  db: ReturnType<typeof getDb>,
  orgId: string,
  transactionId: number,
  formData: FormData,
  billed = false,
) {
  const file = formData.get("attachment");
  const hasFile = file instanceof File && file.size > 0;
  if (!hasFile && !billed) return;

  const kind = str(formData.get("docKind")) ?? "other";
  const { docType, invoiceKind } = DOC_KIND_MAP[kind] ?? DOC_KIND_MAP.other;

  let r2Key = `meta/${transactionId}-${crypto.randomUUID()}`;
  let fileName: string | null = null;
  let contentType: string | null = null;
  let sizeBytes: number | null = null;
  if (file instanceof File && file.size > 0) {
    const up = await uploadDocument(file, `transactions/${transactionId}`);
    r2Key = up.key;
    fileName = up.fileName;
    contentType = up.contentType;
    sizeBytes = up.size;
  }
  await db.insert(documents).values({
    docType,
    invoiceKind,
    r2Key,
    fileName,
    contentType,
    sizeBytes,
    transactionId,
    organizationId: orgId,
  });
}

export async function createParty(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const name = str(formData.get("name"));
  if (!name) return { ok: false, error: t("required.counterpartyName") };

  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const defaultAccountId = num(formData.get("defaultAccountId"));
    const refError = await unownedRefError(db, orgId, [[bankAccounts, [defaultAccountId]]]);
    if (refError) return { ok: false, error: refError };
    const [inserted] = await db
      .insert(parties)
      .values({
        organizationId: orgId,
        name,
        label: str(formData.get("label")) ?? "vendor",
        taxId: str(formData.get("taxId")),
        defaultCurrency: str(formData.get("defaultCurrency")),
        defaultAccountId,
        typicalAmount: str(formData.get("typicalAmount")),
        contact: str(formData.get("contact")),
        note: str(formData.get("note")),
        aliases: parseAliasesText(str(formData.get("aliases")), name),
      })
      .returning({ id: parties.id });
    await logWeb(orgId, "create", "party", inserted.id, name);
    revalidatePath("/dashboard/parties");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function createReconciliation(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const accountId = num(formData.get("accountId"));
  const asOfDate = str(formData.get("asOfDate"));
  const statementBalance = str(formData.get("statementBalance"));

  if (!accountId) return { ok: false, error: t("required.account") };
  if (!asOfDate) return { ok: false, error: t("required.endDate") };
  if (statementBalance === null) return { ok: false, error: t("required.statementBalance") };

  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const refError = await unownedRefError(db, orgId, [[bankAccounts, [accountId]]]);
    if (refError) return { ok: false, error: refError };
    const [inserted] = await db
      .insert(accountReconciliations)
      .values({
        organizationId: orgId,
        accountId,
        asOfDate,
        statementBalance,
        note: str(formData.get("note")),
      })
      .returning({ id: accountReconciliations.id });
    await logWeb(orgId, "create", "reconciliation", inserted.id);
    revalidatePath("/dashboard/reconciliation");
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : t("failed.create");
    return {
      ok: false,
      error: msg.includes("uq_recon_account_date")
        ? t("conflict.reconciliationExists")
        : msg,
    };
  }
}

/**
 * 交易表單的對象名稱 → id（比對名稱 / 別名，只看未刪除的；查無就新建）。
 * 走連結層的 resolvePartyForWrite（mode "create"）：人明確打的名字照建，
 * 跟既有對象很像的話相似候選會留在 PartyResolution.similar（待連結頁可合併）。
 */
async function getOrCreateParty(
  db: ReturnType<typeof getDb>,
  orgId: string,
  name: string,
  label: string,
): Promise<number> {
  const r = await resolvePartyForWrite(db, orgId, name, label, "create");
  if (r.partyId == null) throw new Error(`無法建立交易對象：${name}`);
  return r.partyId;
}

/**
 * 表單上的「客戶」欄一律收名稱而不是 id：使用者可以直接打一個新客戶，存檔時才
 * 建立，不必先跳去「交易對象」頁建好再回來。名稱或別名已存在就連到既有那筆（src/lib/party-aliases.ts）。
 *
 * 回傳 `created` 讓呼叫端決定要不要 revalidate /parties —— 沒新建就不用。
 */
async function resolvePartyName(
  db: ReturnType<typeof getDb>,
  orgId: string,
  name: string | null,
  label = "customer",
): Promise<{ id: number | null; created: boolean }> {
  if (!name) return { id: null, created: false };
  return resolveOrCreateParty(db, orgId, name, label);
}

/**
 * 必填的客戶欄：名稱轉 id，查無就新建；名稱空白時回錯誤而不是 id。
 *
 * 合約與訂閱的新增／編輯都要做這件事，之前每個 mutation 各抄一遍「先檢查名稱、
 * 解析、再檢查 id」—— 後面那道檢查其實永遠跟前面同時成立，是抄出來的贅肉。
 */
async function requireCustomer(
  db: ReturnType<typeof getDb>,
  orgId: string,
  name: string | null,
): Promise<{ id: number; created: boolean } | { error: string }> {
  const t = await getTranslations("errors");
  const party = await resolvePartyName(db, orgId, name);
  if (party.id == null) return { error: t("required.client") };
  return { id: party.id, created: party.created };
}

async function getOrCreateEmployee(
  db: ReturnType<typeof getDb>,
  orgId: string,
  name: string,
): Promise<number> {
  const found = await db
    .select({ id: employees.id })
    .from(employees)
    .where(and(eq(employees.organizationId, orgId), eq(employees.name, name)))
    .limit(1);
  if (found.length) return found[0].id;
  const [created] = await db
    .insert(employees)
    .values({ organizationId: orgId, name })
    .returning({ id: employees.id });
  return created.id;
}

type TxnFields = {
  fromAccountId: number | null;
  toAccountId: number | null;
  categoryId: number | null;
  partyId: number | null;
  settleEmployeeId: number | null;
  settlePartyId: number | null;
};

type TxnResult = { fields: TxnFields } | { error: string };
const blankFields: TxnFields = {
  fromAccountId: null,
  toAccountId: null,
  categoryId: null,
  partyId: null,
  settleEmployeeId: null,
  settlePartyId: null,
};

async function resolveExpenseIncome(
  db: ReturnType<typeof getDb>,
  orgId: string,
  isIncome: boolean,
  formData: FormData,
): Promise<TxnResult> {
  const t = await getTranslations("errors");
  const accountId = num(formData.get("accountId"));
  if (!accountId) return { error: isIncome ? t("required.receivingAccount") : t("required.payingAccount") };
  const partyName = str(formData.get("partyName"));
  if (!partyName) return { error: isIncome ? t("required.client") : t("required.counterparty") };
  // 分類可留空 → categoryId 為 null＝未分類（不再強制選分類，避免用另一個帳戶暫存）
  const categoryId = num(formData.get("categoryId"));
  // 帳戶與分類都是表單直接送 id 上來的，先確認是自己組織的東西才往下走。
  const refError = await unownedRefError(db, orgId, [
    [bankAccounts, [accountId]],
    [categories, [categoryId]],
  ]);
  if (refError) return { error: refError };
  const partyId = await getOrCreateParty(db, orgId, partyName, isIncome ? "customer" : "vendor");
  return {
    fields: {
      ...blankFields,
      categoryId,
      partyId,
      fromAccountId: isIncome ? null : accountId,
      toAccountId: isIncome ? accountId : null,
    },
  };
}

async function resolveAdvance(
  db: ReturnType<typeof getDb>,
  orgId: string,
  formData: FormData,
): Promise<TxnResult> {
  const t = await getTranslations("errors");
  const partyName = str(formData.get("partyName"));
  if (!partyName) return { error: t("required.vendor") };
  const categoryId = num(formData.get("categoryId")); // 可留空＝未分類
  const refError = await unownedRefError(db, orgId, [[categories, [categoryId]]]);
  if (refError) return { error: refError };
  // 代墊人是員工還是公司（交易對象）：表單上的切換決定讀哪一欄，另一欄就算有值也不看。
  const kind = advancePayeeKind(str(formData.get("settleKind")));
  const payee = pickAdvancePayee(
    kind === "party"
      ? { partyName: str(formData.get("settlePartyName")) }
      : { employeeName: str(formData.get("settleEmployeeName")) },
  );
  if ("error" in payee) return { error: t(kind === "party" ? "required.payerCompany" : "required.payer") };
  const fields: TxnFields = {
    ...blankFields,
    categoryId,
    partyId: await getOrCreateParty(db, orgId, partyName, "vendor"),
  };
  if (payee.kind === "party") {
    // 公司名稱或別名已存在就連到那筆，查無就新建（跟廠商欄同一套比對）。
    fields.settlePartyId = await getOrCreateParty(db, orgId, payee.name ?? "", "vendor");
  } else {
    fields.settleEmployeeId = await getOrCreateEmployee(db, orgId, payee.name);
  }
  return { fields };
}

async function resolveTransfer(
  db: ReturnType<typeof getDb>,
  orgId: string,
  formData: FormData,
): Promise<TxnResult> {
  const fromAccountId = num(formData.get("fromAccountId"));
  const toAccountId = num(formData.get("toAccountId"));
  if (!fromAccountId || !toAccountId) {
    const t = await getTranslations("errors");
    return { error: t("required.transferAccounts") };
  }
  // 轉帳的兩隻腳都是使用者送上來的 id，兩個都要驗。
  const refError = await unownedRefError(db, orgId, [
    [bankAccounts, [fromAccountId, toAccountId]],
  ]);
  if (refError) return { error: refError };
  return { fields: { ...blankFields, fromAccountId, toAccountId } };
}

/**
 * 外部同步的單腳轉帳（Wise 換匯的一腳）：只有原本那一腳的帳戶，另一腳固定留空。
 * 只在編輯既有的外部同步列時使用 —— 一般轉帳照 resolveTransfer 要求兩個帳戶。
 */
async function resolveSingleLegTransfer(
  db: ReturnType<typeof getDb>,
  orgId: string,
  side: SingleLegSide,
  formData: FormData,
): Promise<TxnResult> {
  const accountId = num(formData.get(side === "from" ? "fromAccountId" : "toAccountId"));
  if (!accountId) {
    const t = await getTranslations("errors");
    return { error: t("required.transferAccounts") };
  }
  const refError = await unownedRefError(db, orgId, [[bankAccounts, [accountId]]]);
  if (refError) return { error: refError };
  return {
    fields: {
      ...blankFields,
      fromAccountId: side === "from" ? accountId : null,
      toAccountId: side === "to" ? accountId : null,
    },
  };
}

// 依情境（type）解析交易要寫的欄位，順便驗證；回傳欄位或錯誤訊息。
async function resolveTxnFields(
  db: ReturnType<typeof getDb>,
  orgId: string,
  type: string,
  formData: FormData,
): Promise<TxnResult> {
  if (type === "expense" || type === "income")
    return resolveExpenseIncome(db, orgId, type === "income", formData);
  if (type === "advance") return resolveAdvance(db, orgId, formData);
  if (type === "transfer") return resolveTransfer(db, orgId, formData);
  const t = await getTranslations("errors");
  return { error: t("unsupported.transactionType") };
}

type TxnHeader = {
  type: string;
  txnDate: string;
  amount: string;
  currency: string;
  book: "both" | "internal";
  billed: boolean;
};

/**
 * 新增與編輯交易共用的表頭解析與驗證。
 *
 * 兩支 action 的差別只在「有沒有 id」與最後是 insert 還是 update；日期、金額、幣別、
 * 報稅與統編這幾條規則必須一模一樣，分開寫遲早會走鐘。
 */
async function readTransactionHeader(
  formData: FormData,
): Promise<{ error: string } | { header: TxnHeader }> {
  const t = await getTranslations("errors");
  const type = str(formData.get("type"));
  const txnDate = str(formData.get("txnDate"));
  const amount = str(formData.get("amount"));
  const currency = str(formData.get("currency")) ?? "TWD";

  if (!type) return { error: t("required.transactionType") };
  if (!txnDate) return { error: t("required.date") };
  if (amount === null) return { error: t("required.amount") };

  // 帳別：transfer 固定 both；其餘看「計入稅務帳」勾選（勾→both，不勾→internal）
  const reported = type === "transfer" || formData.get("reported") === "on";
  const book = reported ? "both" : "internal";

  // 是否有報公司統編：獨立的勾選。有報統編就一定有發票，
  // 且必須知道是電子發票還是其他發票（三聯式等）。
  const billed = formData.get("billedToCompanyTaxId") === "on";
  if (billed) {
    const kind = str(formData.get("docKind"));
    if (kind !== "e_invoice" && kind !== "paper_invoice") {
      return { error: t("validation.billedDocKind") };
    }
  }

  return { header: { type, txnDate, amount, currency, book, billed } };
}

/**
 * 交易表單的「綁定」欄位：專案／合約／訂閱。這三個不分交易類型都會原封不動寫進
 * transactions，所以獨立於 resolveTxnFields（那支只管各情境自己的帳戶與分類）之外
 * 驗一次，新增與編輯共用。
 */
async function transactionLinkError(
  db: ReturnType<typeof getDb>,
  orgId: string,
  formData: FormData,
): Promise<string | null> {
  const links = linkPatchFromForm(formData);
  return unownedRefError(db, orgId, [
    [projects, [links.projectId]],
    [contracts, [links.contractId]],
    [subscriptions, [links.subscriptionId]],
    [billingItems, [links.billingItemId]],
  ]);
}

/**
 * insert 與 update 共用的欄位（type 只在新增時寫入，所以不在這裡）。
 * 連結欄位（專案 / 合約 / 訂閱 / 請款項）只帶表單上真的有的 —— 見 linkPatchFromForm。
 */
function transactionColumns(formData: FormData, header: TxnHeader, f: TxnFields) {
  return {
    txnDate: header.txnDate,
    amount: header.amount,
    currency: header.currency,
    amountTwd: header.currency === "TWD" ? header.amount : null,
    description: str(formData.get("description")),
    // 銀行備註與參考號（0049）：只有編輯表單有這兩格；新增表單沒有就不帶，不會把值清掉。
    ...(formData.has("bankMemo") ? { bankMemo: str(formData.get("bankMemo")) } : {}),
    ...(formData.has("bankRef") ? { bankRef: str(formData.get("bankRef")) } : {}),
    categoryId: f.categoryId,
    partyId: f.partyId,
    settleEmployeeId: f.settleEmployeeId,
    settlePartyId: f.settlePartyId,
    ...linkPatchFromForm(formData),
    fromAccountId: f.fromAccountId,
    toAccountId: f.toAccountId,
    book: header.book,
    billedToCompanyTaxId: header.billed,
  };
}

/**
 * 交易幣別必須等於它所屬帳戶的幣別（見 @/lib/account-currency 的說明）。
 * 相符回傳 null，不符回傳已翻譯的錯誤字串，讓呼叫端照本檔慣例包成 ActionState。
 *
 * 轉帳是「一列兩腳」：from 與 to 各自要跟自己的帳戶對得起來，所以兩個都丟進來驗。
 *
 * ⚠️ 一定要排在帳戶歸屬檢查（unownedRefError）之後：這支只查得到本 org 的帳戶，
 * 別人的帳戶 id 在這裡查無資料 → 沒有「幣別不符」可回報 → 靜悄悄地通過。先報
 * 「找不到帳戶」也比較好懂，使用者不會收到一則在講幣別、實際上帳戶根本不存在的訊息。
 */
async function accountCurrencyError(
  db: ReturnType<typeof getDb>,
  orgId: string,
  currency: string,
  accountIds: readonly (number | null | undefined)[],
): Promise<string | null> {
  const [bad] = await findAccountCurrencyMismatches(db, orgId, currency, accountIds);
  if (!bad) return null;
  const t = await getTranslations("errors");
  return t("validation.accountCurrencyMismatch", {
    account: bad.accountName,
    accountCurrency: bad.accountCurrency,
    txnCurrency: bad.txnCurrency,
  });
}

// 情境優先：type 決定行為，各情境只讀自己需要的欄位。所有金額目前以 TWD 計。
export async function createTransaction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const parsed = await readTransactionHeader(formData);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  const { header } = parsed;

  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const resolved = await resolveTxnFields(db, orgId, header.type, formData);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    const f = resolved.fields;
    const linkError = await transactionLinkError(db, orgId, formData);
    if (linkError) return { ok: false, error: linkError };
    const currencyError = await accountCurrencyError(db, orgId, header.currency, [
      f.fromAccountId,
      f.toAccountId,
    ]);
    if (currencyError) return { ok: false, error: currencyError };

    const { row: inserted } = await insertTransaction(
      { db, orgId, source: "web" },
      { organizationId: orgId, type: header.type, ...transactionColumns(formData, header, f) },
    );

    await storeTransactionDocument(db, orgId, inserted.id, formData, header.billed);

    await logWeb(orgId, "create", "transaction", inserted.id, str(formData.get("description")) ?? header.type);

    revalidatePath("/dashboard/transactions");
    revalidatePath("/dashboard/accountant-notices");
    revalidatePath("/dashboard");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

// ---- 交易對象頭像 ----

/**
 * 編輯表單送上來的頭像變更。表單裡有兩個欄位（src/app/dashboard/parties/party-avatar-field.tsx）：
 * - avatarAction：keep（沒動）/ replace（換圖，附 avatar 檔）/ remove（移除）
 * - avatar：瀏覽器已裁成正方形、縮到 256×256 的 WebP（或 JPEG）
 * 頭像跟其他欄位一起按「儲存變更」才生效，按「取消」就什麼都不會發生。
 */
type AvatarChange = { kind: "keep" } | { kind: "remove" } | { kind: "replace"; bytes: Uint8Array };

async function readAvatarChange(
  formData: FormData,
): Promise<{ change: AvatarChange } | { error: string }> {
  const t = await getTranslations("errors");
  const action = str(formData.get("avatarAction"));
  if (action === "remove") return { change: { kind: "remove" } };
  if (action !== "replace") return { change: { kind: "keep" } };
  const file = formData.get("avatar");
  if (!(file instanceof File)) return { error: t("avatar.empty") };
  const bytes = new Uint8Array(await file.arrayBuffer());
  // 先驗再寫其他欄位：格式不對就整張表單不存，使用者改完檔案再按一次就好。
  const check = validateAvatarBytes(bytes);
  if (!check.ok) return { error: t(`avatar.${check.reason}`) };
  return { change: { kind: "replace", bytes } };
}

async function applyAvatarChange(
  orgId: string,
  partyId: number,
  change: AvatarChange,
): Promise<string | null> {
  if (change.kind === "keep") return null;
  const t = await getTranslations("errors");
  try {
    const res =
      change.kind === "remove"
        ? await removePartyAvatar(partyAvatarDeps(), { orgId, partyId })
        : await replacePartyAvatar(partyAvatarDeps(), { orgId, partyId, bytes: change.bytes });
    if (res.ok) return null;
    return res.error === "notFound" ? t("notFound.party") : t(`avatar.${res.error}`);
  } catch (e) {
    console.error("[party-avatar] save failed", e);
    return t("avatar.uploadFailed");
  }
}

export async function updateParty(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  const name = str(formData.get("name"));
  if (!id) return { ok: false, error: t("required.id") };
  if (!name) return { ok: false, error: t("required.name") };

  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const defaultAccountId = num(formData.get("defaultAccountId"));
    const refError = await unownedRefError(db, orgId, [[bankAccounts, [defaultAccountId]]]);
    if (refError) return { ok: false, error: refError };
    const avatar = await readAvatarChange(formData);
    if ("error" in avatar) return { ok: false, error: avatar.error };
    await db
      .update(parties)
      .set({
        name,
        label: str(formData.get("label")) ?? "vendor",
        taxId: str(formData.get("taxId")),
        defaultCurrency: str(formData.get("defaultCurrency")),
        defaultAccountId,
        typicalAmount: str(formData.get("typicalAmount")),
        contact: str(formData.get("contact")),
        note: str(formData.get("note")),
        // 沒帶這個欄位（舊版表單）就不動別名，免得一存就清空。
        ...(formData.has("aliases") ? { aliases: parseAliasesText(str(formData.get("aliases")), name) } : {}),
        isActive: formData.get("isActive") === "on",
      })
      .where(and(eq(parties.organizationId, orgId), eq(parties.id, id)));
    await logWeb(orgId, "update", "party", id, name);
    revalidatePath("/dashboard/parties");
    revalidatePath(`/dashboard/parties/${id}`);
    // 其他欄位已經存好了；頭像失敗就只回報頭像的錯，使用者重選圖再存一次即可。
    const avatarError = await applyAvatarChange(orgId, id, avatar.change);
    if (avatar.change.kind !== "keep") {
      revalidatePath("/dashboard/transactions");
      revalidatePath("/dashboard");
    }
    if (avatarError) return { ok: false, error: avatarError };
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : t("failed.update");
    return {
      ok: false,
      error: msg.includes("parties_name_key") ? t("conflict.partyNameExists") : msg,
    };
  }
}

/**
 * 撥款前讀原代墊：代墊人、幣別，以及是不是已經有撥款連回它（未刪除的 reimbursement）。
 * 只認 type=advance —— 別的交易不能拿來「撥款」。
 */
async function loadAdvanceForReimbursement(
  db: ReturnType<typeof getDb>,
  orgId: string,
  advanceId: number,
) {
  const [adv] = await db
    .select({
      settleEmployeeId: transactions.settleEmployeeId,
      settlePartyId: transactions.settlePartyId,
      currency: transactions.currency,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.organizationId, orgId),
        eq(transactions.id, advanceId),
        eq(transactions.type, "advance"),
        isNull(transactions.deletedAt),
      ),
    )
    .limit(1);
  if (!adv) return null;
  return { ...adv, alreadyReimbursed: await hasReimbursement(db, orgId, advanceId) };
}

// 記錄撥款：把某筆代墊（type=advance）結掉 → 建一筆 type=reimbursement、related_to=該代墊
export async function createReimbursement(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const tRec = await getTranslations("lib");
  const advanceId = num(formData.get("advanceId"));
  const fromAccountId = num(formData.get("fromAccountId"));
  const payDate = str(formData.get("payDate"));
  const amount = str(formData.get("amount"));

  if (!advanceId) return { ok: false, error: t("required.advanceRecord") };
  if (!fromAccountId) return { ok: false, error: t("required.payingAccount") };
  if (!payDate) return { ok: false, error: t("required.reimbursementDate") };
  if (amount === null) return { ok: false, error: t("required.amount") };

  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    // 讀原代墊，拿到代墊人（員工或公司）＝撥款對象
    const adv = await loadAdvanceForReimbursement(db, orgId, advanceId);
    if (!adv) return { ok: false, error: t("notFound.advanceRecord") };
    if (adv.alreadyReimbursed) return { ok: false, error: t("validation.advanceAlreadyReimbursed") };
    const refError = await unownedRefError(db, orgId, [[bankAccounts, [fromAccountId]]]);
    if (refError) return { ok: false, error: refError };
    // 匯入代墊人的哪個帳戶（選填）：員工沒選就用他的報銷預設帳戶；公司沒有員工帳戶，一律不記。
    const payout =
      adv.settlePartyId == null
        ? await payoutAccountFromForm(orgId, adv.settleEmployeeId, "reimbursement", formData)
        : { accountId: null };
    if ("error" in payout) return { ok: false, error: payout.error };
    const advCurrency = adv.currency ?? "TWD";
    // 撥款的幣別跟著原代墊走，所以要驗的是「付款帳戶是不是同一種幣別」。
    const currencyError = await accountCurrencyError(db, orgId, advCurrency, [fromAccountId]);
    if (currencyError) return { ok: false, error: currencyError };

    // relatedToId 指向原代墊：連結層會讓撥款繼承代墊的專案與合約。
    const { row: inserted } = await insertTransaction(
      { db, orgId, source: "reimbursement" },
      {
        organizationId: orgId,
        type: "reimbursement",
        txnDate: payDate,
        // 付給代墊人：員工或公司，跟原代墊同一個
        settleEmployeeId: adv.settleEmployeeId,
        settlePartyId: adv.settlePartyId,
        settleToAccountId: payout.accountId,
        amount,
        currency: advCurrency,
        amountTwd: advCurrency === "TWD" ? amount : null,
        fromAccountId,
        book: "internal",
        relatedToId: advanceId,
        description: tRec("records.advanceSettled"),
      },
    );

    await logWeb(orgId, "create", "transaction", inserted.id, tRec("activity.advanceReimbursed"));

    revalidatePath("/dashboard/advances");
    revalidatePath("/dashboard/transactions");
    revalidatePath("/dashboard");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.reimburse") };
  }
}

// ---- 分類（科目）----
const CATEGORY_KINDS = new Set(["income", "cogs", "expense"]);

export async function createCategory(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const name = str(formData.get("name"));
  const kind = str(formData.get("kind")) ?? "expense";
  if (!name) return { ok: false, error: t("required.categoryName") };
  if (!CATEGORY_KINDS.has(kind)) return { ok: false, error: t("validation.categoryKindInvalid") };
  try {
    const { orgId } = await requireOrg();
    const [inserted] = await getDb()
      .insert(categories)
      .values({ organizationId: orgId, name, kind })
      .returning({ id: categories.id });
    await logWeb(orgId, "create", "category", inserted.id, name);
    revalidatePath("/dashboard/categories");
    revalidatePath("/dashboard/transactions");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function updateCategory(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  const name = str(formData.get("name"));
  if (!id) return { ok: false, error: t("required.id") };
  if (!name) return { ok: false, error: t("required.categoryName") };
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(categories)
      .set({ name })
      .where(and(eq(categories.organizationId, orgId), eq(categories.id, id)));
    await logWeb(orgId, "update", "category", id, name);
    revalidatePath("/dashboard/categories");
    revalidatePath("/dashboard/transactions");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function deleteCategory(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(categories)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(categories.organizationId, orgId), eq(categories.id, id)));
    await logWeb(orgId, "delete", "category", id);
    revalidatePath("/dashboard/categories");
    revalidatePath("/dashboard/transactions");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// ---- 銀行帳戶 ----
export async function createBankAccount(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const name = str(formData.get("name"));
  if (!name) return { ok: false, error: t("required.name") };
  try {
    const { orgId } = await requireOrg();
    const [inserted] = await getDb()
      .insert(bankAccounts)
      .values({
        organizationId: orgId,
        name,
        kind: str(formData.get("kind")) ?? "bank",
        currency: str(formData.get("currency")) ?? "TWD",
        openingBalance: str(formData.get("openingBalance")) ?? "0",
        isActive: true,
      })
      .returning({ id: bankAccounts.id });
    await logWeb(orgId, "create", "bank_account", inserted.id, name);
    revalidatePath("/dashboard/bank-accounts");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function updateBankAccount(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  const name = str(formData.get("name"));
  if (!id) return { ok: false, error: t("required.id") };
  if (!name) return { ok: false, error: t("required.name") };
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(bankAccounts)
      .set({
        name,
        kind: str(formData.get("kind")) ?? "bank",
        currency: str(formData.get("currency")) ?? "TWD",
        openingBalance: str(formData.get("openingBalance")) ?? "0",
        isActive: formData.get("isActive") === "on",
      })
      .where(and(eq(bankAccounts.organizationId, orgId), eq(bankAccounts.id, id)));
    await logWeb(orgId, "update", "bank_account", id, name);
    revalidatePath("/dashboard/bank-accounts");
    revalidatePath(`/dashboard/bank-accounts/${id}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function deleteBankAccount(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(bankAccounts)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(bankAccounts.organizationId, orgId), eq(bankAccounts.id, id)));
    await logWeb(orgId, "delete", "bank_account", id);
    revalidatePath("/dashboard/bank-accounts");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// ---- 員工收款帳戶（發薪 / 撥款的匯入帳戶）----

/**
 * 表單的 toEmployeeAccountId → 要記錄的員工帳戶 id。
 * - 欄位不存在：用該用途的預設帳戶（沒有預設就是 null）
 * - "none"：使用者明確選了「不記錄」→ null
 * - 其他值：必須是這位員工、這個組織、啟用中的帳戶
 */
async function payoutAccountFromForm(
  orgId: string,
  employeeId: number | null,
  purpose: PayoutPurpose,
  formData: FormData,
): Promise<{ accountId: number | null } | { error: string }> {
  const raw = str(formData.get("toEmployeeAccountId"));
  if (raw === "none") return { accountId: null };
  try {
    const acct = await resolvePayoutAccount(orgId, employeeId, purpose, raw === null ? null : Number(raw));
    return { accountId: acct?.id ?? null };
  } catch (e) {
    if (e instanceof EmployeeAccountError) {
      const t = await getTranslations("errors");
      return { error: t(`employeeAccount.${e.code}`) };
    }
    throw e;
  }
}

// ---- 員工 ----

/**
 * 員工資料的寫入只給 owner / admin（成員仍可讀非敏感欄位）。
 * 隱藏按鈕只擋得住誤按，擋不住直接呼叫 action，所以在 server 端重驗角色。
 */
async function requireEmployeeManager(): Promise<{ orgId: string } | { error: string }> {
  const { orgId, role } = await requireOrgWithRole();
  if (!canManageOrg(role)) {
    const t = await getTranslations("errors");
    return { error: t("forbidden.manageEmployees") };
  }
  return { orgId };
}

/**
 * 員工表單的 user 綁定值 → user_id。空值/未選 = 不綁定（NULL）。
 * 綁定前檢查：該 user 是本組織成員、且尚未綁到其他員工（不強制 1:1，但不能一人綁多筆）。
 */
async function resolveEmployeeUserId(
  orgId: string,
  raw: string | null,
  excludeEmployeeId?: number,
): Promise<string | null> {
  const t = await getTranslations("errors");
  if (!raw || raw === "none") return null;
  const db = getDb();
  const [m] = await db
    .select({ userId: member.userId })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, raw)))
    .limit(1);
  if (!m) throw new Error(t("validation.notOrgMember"));
  const [taken] = await db
    .select({ id: employees.id })
    .from(employees)
    .where(and(eq(employees.organizationId, orgId), eq(employees.userId, raw), isNull(employees.deletedAt)))
    .limit(1);
  if (taken && taken.id !== excludeEmployeeId) {
    throw new Error(t("validation.userAlreadyBoundToEmployee"));
  }
  return raw;
}

/** 員工表單的 email 欄位檢查：空值放行，有填就要是合法格式。 */
async function employeeEmailError(formData: FormData): Promise<string | null> {
  const work = str(formData.get("workEmail"));
  const personal = str(formData.get("personalEmail"));
  const t = await getTranslations("errors");
  if (work && !isValidEmail(work)) return t("validation.workEmailFormat");
  if (personal && !isValidEmail(personal)) return t("validation.personalEmailFormat");
  return null;
}

/**
 * 新增與編輯員工共用的欄位。差別只有 isActive：新增一律 true，編輯看勾選。
 * 身分證字號另外走 nationalIdColumns（加密），薪轉帳戶由 employee_bank_accounts 管理，
 * 這裡都不碰。
 */
function employeeColumns(
  formData: FormData,
  name: string,
  userId: string | null,
) {
  const laborInsured = str(formData.get("laborInsuredSalary"));
  const healthInsured = str(formData.get("healthInsuredSalary"));
  return {
    name,
    employmentType: str(formData.get("employmentType")) ?? "full_time",
    hasLaborInsurance: laborInsured !== null,
    hasHealthInsurance: healthInsured !== null,
    hasPension: formData.get("hasPension") === "on",
    baseSalary: str(formData.get("baseSalary")),
    laborInsuredSalary: laborInsured,
    healthInsuredSalary: healthInsured,
    startDate: str(formData.get("startDate")),
    endDate: str(formData.get("endDate")),
    workEmail: str(formData.get("workEmail")),
    personalEmail: str(formData.get("personalEmail")),
    phone: str(formData.get("phone")),
    note: str(formData.get("note")),
    userId,
  };
}

export async function createEmployee(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const name = str(formData.get("name"));
  if (!name) return { ok: false, error: t("required.employeeName") };
  const emailErr = await employeeEmailError(formData);
  if (emailErr) return { ok: false, error: emailErr };
  try {
    const auth = await requireEmployeeManager();
    if ("error" in auth) return { ok: false, error: auth.error };
    const { orgId } = auth;
    const userId = await resolveEmployeeUserId(orgId, str(formData.get("userId")));
    const [inserted] = await getDb()
      .insert(employees)
      .values({
        organizationId: orgId,
        ...employeeColumns(formData, name, userId),
        ...(await nationalIdColumns(orgId, str(formData.get("nationalId")))),
        isActive: true,
      })
      .returning({ id: employees.id });
    await logWeb(orgId, "create", "employee", inserted.id, name);
    revalidatePath("/dashboard/employees");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function updateEmployee(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  const name = str(formData.get("name"));
  if (!id) return { ok: false, error: t("required.id") };
  if (!name) return { ok: false, error: t("required.employeeName") };
  const emailErr = await employeeEmailError(formData);
  if (emailErr) return { ok: false, error: emailErr };
  try {
    const auth = await requireEmployeeManager();
    if ("error" in auth) return { ok: false, error: auth.error };
    const { orgId } = auth;
    const userId = await resolveEmployeeUserId(orgId, str(formData.get("userId")), id);
    // 身分證字號欄位有送上來才改（寫密文）；沒送就維持原值。
    const nationalId = formData.has("nationalId")
      ? await nationalIdColumns(orgId, str(formData.get("nationalId")))
      : {};
    await getDb()
      .update(employees)
      .set({
        ...employeeColumns(formData, name, userId),
        ...nationalId,
        isActive: formData.get("isActive") === "on",
      })
      .where(and(eq(employees.organizationId, orgId), eq(employees.id, id)));
    await logWeb(orgId, "update", "employee", id, name);
    revalidatePath("/dashboard/employees");
    revalidatePath(`/dashboard/employees/${id}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function deleteEmployee(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const auth = await requireEmployeeManager();
    if ("error" in auth) return { ok: false, error: auth.error };
    const { orgId } = auth;
    await getDb()
      .update(employees)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(employees.organizationId, orgId), eq(employees.id, id)));
    await logWeb(orgId, "delete", "employee", id);
    revalidatePath("/dashboard/employees");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// ---- 交易對象 / 交易 刪除 ----
export async function deleteParty(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(parties)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(parties.organizationId, orgId), eq(parties.id, id)));
    await logWeb(orgId, "delete", "party", id);
    revalidatePath("/dashboard/parties");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

export async function deleteTransaction(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    // 確認這筆交易屬於目前 org，否則不准刪
    const [owned] = await db
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(eq(transactions.organizationId, orgId), eq(transactions.id, id)))
      .limit(1);
    if (!owned) return { ok: false, error: t("notFound.transaction") };
    // 薪資發放產生的交易：要刪請到「薪資」頁撤銷該筆發放（會連這筆交易一起刪）
    const [slip] = await db
      .select({ id: payslips.id })
      .from(payslips)
      .where(eq(payslips.paidTransactionId, id))
      .limit(1);
    if (slip) {
      return {
        ok: false,
        error: t("validation.cannotDeletePayrollTransaction"),
      };
    }
    // 軟刪除這筆交易的憑證（保留 R2 檔，不移除 storage）
    await db
      .update(documents)
      .set({ deletedAt: new Date().toISOString() })
      .where(eq(documents.transactionId, id));
    await updateTransactionsPlainByIds(db, orgId, [id], { deletedAt: new Date().toISOString() });
    await logWeb(orgId, "delete", "transaction", id);
    revalidatePath("/dashboard/transactions");
    revalidatePath("/dashboard/advances");
    revalidatePath("/dashboard/accountant-notices");
    revalidatePath("/dashboard");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// 軟刪除交易的某筆憑證（保留 R2 檔，不移除 storage）
export async function deleteTransactionDocument(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const [doc] = await db
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.organizationId, orgId), eq(documents.id, id)))
      .limit(1);
    if (!doc) return { ok: false, error: t("notFound.document") };
    await db
      .update(documents)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(documents.organizationId, orgId), eq(documents.id, id)));
    await logWeb(orgId, "delete", "document", id);
    revalidatePath("/dashboard/transactions");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// 標記 / 取消標記「已通知會計師」（針對其他發票憑證）
export async function markAccountantNotified(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(documents)
      .set({ accountantNotifiedAt: new Date().toISOString() })
      .where(and(eq(documents.organizationId, orgId), eq(documents.id, id)));
    revalidatePath("/dashboard/accountant-notices");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function unmarkAccountantNotified(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(documents)
      .set({ accountantNotifiedAt: null })
      .where(and(eq(documents.organizationId, orgId), eq(documents.id, id)));
    revalidatePath("/dashboard/accountant-notices");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

// 編輯交易：類型不可改，其餘（日期/金額/幣別/對象/帳戶/分類/摘要/報稅/統編/憑證）比照新增
export async function updateTransaction(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  if (!id) return { ok: false, error: t("required.id") };
  const parsed = await readTransactionHeader(formData);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  const { header } = parsed;

  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    // 這筆交易本身也要先確認是自己的。底下的 update 有帶 org 條件、擋得住，但
    // storeTransactionDocument 會拿同一個 id 新建一列 documents —— 沒先驗的話，
    // 就能在自己 org 底下插進一列指向別人交易的憑證，而「待通知會計師」頁的
    // join（queries.ts listAccountantNotices）是純用 id 對的，會把對方的金額、
    // 對象名稱與分類一起顯示出來。
    const [owned] = await db
      .select({
        id: transactions.id,
        type: transactions.type,
        book: transactions.book,
        externalSource: transactions.externalSource,
        fromAccountId: transactions.fromAccountId,
        toAccountId: transactions.toAccountId,
      })
      .from(transactions)
      .where(and(eq(transactions.organizationId, orgId), eq(transactions.id, id)))
      .limit(1);
    if (!owned) return { ok: false, error: t("notFound.transaction") };
    // 外部同步的單腳轉帳（Wise 換匯）：只驗原本那一腳，且保留原本的 book（同步進來是 internal，
    // 一般轉帳「固定 both」的規則不套用）。type 以 DB 為準，不聽表單。
    const singleLeg = externalSingleLegSide(owned);
    if (singleLeg) {
      header.type = owned.type;
      header.book = owned.book === "internal" ? "internal" : "both";
    }
    const resolved = singleLeg
      ? await resolveSingleLegTransfer(db, orgId, singleLeg, formData)
      : await resolveTxnFields(db, orgId, header.type, formData);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    const f = resolved.fields;
    const linkError = await transactionLinkError(db, orgId, formData);
    if (linkError) return { ok: false, error: linkError };
    const currencyError = await accountCurrencyError(db, orgId, header.currency, [
      f.fromAccountId,
      f.toAccountId,
    ]);
    if (currencyError) return { ok: false, error: currencyError };

    // 收款分配（0043）：分配列若只是舊綁定的鏡像，先拿掉，讓這次改的合約／金額直接生效；
    // 真正拆分過的分配不動（收齊判斷照分配列，跟這裡的合約欄位無關）。
    if (owned.type === "income") await releaseLegacyMirror(db, orgId, id);

    // 表單沒有的連結欄位（訂閱、期別、請款項）不在 patch 裡 → 連結層保留既有值。
    await updateTransactionLinked({ db, orgId, source: "web" }, id, {
      ...transactionColumns(formData, header, f),
      // 自動匯入（Wise 同步）的列：有人在編輯時指定了分類，就算確認過了。
      ...(f.categoryId === null ? {} : { needsReview: false }),
    });
    // 編輯時若有補上憑證，新增一筆 documents
    await storeTransactionDocument(db, orgId, id, formData, header.billed);
    await logWeb(orgId, "update", "transaction", id);
    revalidatePath("/dashboard/transactions");
    revalidatePath("/dashboard/accountant-notices");
    revalidatePath("/dashboard");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

// ---- 發票 ----
const INVOICE_EXTERNAL_STATUS = new Set(["pending", "issued", "void", "n_a"]);

/**
 * Simpany 端的開立狀態（migrations/0019）。
 *
 * 表單有明確選就聽表單的；沒選就推導 —— 進項發票不經 Simpany（n_a）、
 * 有號碼代表已經開出來了（issued）、沒號碼就是本系統認為該開但還沒開（pending）。
 */
function resolveExternalStatus(
  raw: string | null,
  direction: string,
  externalRef: string | null,
): string {
  // 進項發票不經 Simpany，表單選了什麼都不算數。
  if (direction === "received") return "n_a";
  if (raw && INVOICE_EXTERNAL_STATUS.has(raw)) return raw;
  return externalRef ? "issued" : "pending";
}

const INVOICE_TAX_TREATMENTS = new Set(["taxable", "zero_rated", "exempt"]);

function invoiceTaxTreatmentField(v: string | null): { taxTreatment?: string } {
  return v && INVOICE_TAX_TREATMENTS.has(v) ? { taxTreatment: v } : {};
}

function invoiceValues(formData: FormData) {
  const direction = str(formData.get("direction")) ?? "received";
  // Simpany 的單號就是發票號碼，兩個欄位共用一個輸入框（任一有值即補齊另一個）。
  const externalRef = str(formData.get("externalRef")) ?? str(formData.get("invoiceNumber"));
  return {
    direction,
    invoiceNumber: str(formData.get("invoiceNumber")) ?? externalRef,
    externalRef,
    externalStatus: resolveExternalStatus(
      str(formData.get("externalStatus")),
      direction,
      externalRef,
    ),
    invoiceDate: str(formData.get("invoiceDate")),
    counterpartyName: str(formData.get("counterpartyName")),
    counterpartyTaxId: str(formData.get("counterpartyTaxId")),
    amountNet: str(formData.get("amountNet")),
    tax: str(formData.get("tax")),
    amountGross: str(formData.get("amountGross")),
    // 只有帶了這個欄位的表單（看板的開發票對話框）才寫；其他發票表單維持資料庫預設（應稅）。
    ...invoiceTaxTreatmentField(str(formData.get("taxTreatment"))),
    currency: str(formData.get("currency")) ?? "TWD",
    status: str(formData.get("status")) ?? "valid",
    note: str(formData.get("note")),
    // 對象／來源綁定（migrations/0017）：讓「這張發票是哪個客戶、對應哪一筆請款」有答案。
    // 對象收名稱（查無就在存檔時新建），與合約／訂閱／請款項目一致。
    partyName: str(formData.get("partyName")),
    contractId: num(formData.get("contractId")),
    billingItemId: num(formData.get("billingItemId")),
  };
}

/** 發票表單上使用者可控的外鍵：綁定的合約與請款項目。 */
async function invoiceRefError(
  db: ReturnType<typeof getDb>,
  orgId: string,
  formData: FormData,
): Promise<string | null> {
  return unownedRefError(db, orgId, [
    [contracts, [num(formData.get("contractId"))]],
    [billingItems, [num(formData.get("billingItemId"))]],
  ]);
}

/** 把表單值裡的 partyName 換成 partyId（查無就新建）。銷項對象是客戶、進項是廠商。 */
async function invoiceColumns(orgId: string, formData: FormData) {
  const { partyName, ...columns } = invoiceValues(formData);
  const party = await resolvePartyName(
    getDb(),
    orgId,
    partyName,
    columns.direction === "received" ? "vendor" : "customer",
  );
  return { columns: { ...columns, partyId: party.id }, created: party.created };
}

export async function createInvoice(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    const refError = await invoiceRefError(getDb(), orgId, formData);
    if (refError) return { ok: false, error: refError };
    const { columns: v, created } = await invoiceColumns(orgId, formData);
    const [inserted] = await getDb()
      .insert(invoices)
      .values({ organizationId: orgId, ...v })
      .returning({ id: invoices.id });
    await logWeb(orgId, "create", "invoice", inserted.id);
    if (created) revalidatePath("/dashboard/parties");
    // 綁到請款項目時順手回填開發票日，看板的「待開發票」才會自己消掉，
    // 不必再手動標記一次。已經有日期就不覆蓋。
    if (v.billingItemId && v.invoiceDate) {
      await getDb()
        .update(billingItems)
        .set({ invoicedOn: v.invoiceDate })
        .where(
          and(
            eq(billingItems.organizationId, orgId),
            eq(billingItems.id, v.billingItemId),
            isNull(billingItems.invoicedOn),
          ),
        );
      revalidatePath("/dashboard/billing");
    }
    revalidatePath("/dashboard/invoices");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function updateInvoice(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  if (!id) return { ok: false, error: t("required.id") };
  try {
    const { orgId } = await requireOrg();
    const refError = await invoiceRefError(getDb(), orgId, formData);
    if (refError) return { ok: false, error: refError };
    const { columns, created } = await invoiceColumns(orgId, formData);
    await getDb()
      .update(invoices)
      .set(columns)
      .where(and(eq(invoices.organizationId, orgId), eq(invoices.id, id)));
    await logWeb(orgId, "update", "invoice", id);
    if (created) revalidatePath("/dashboard/parties");
    revalidatePath("/dashboard/invoices");
    revalidatePath(`/dashboard/invoices/${id}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function deleteInvoice(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(invoices)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(invoices.organizationId, orgId), eq(invoices.id, id)));
    await logWeb(orgId, "delete", "invoice", id);
    revalidatePath("/dashboard/invoices");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

/**
 * 對帳頁的就地更新：把 Simpany 的實際狀態與單號寫回這張發票。
 *
 * 發票號碼與 Simpany 單號在台灣是同一個東西，所以兩個欄位一起寫，
 * 之後不管從哪邊比對都對得起來。
 */
export async function markInvoiceExternal(
  id: number,
  externalStatus: string,
  externalRef: string | null,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  if (!INVOICE_EXTERNAL_STATUS.has(externalStatus)) {
    return { ok: false, error: t("validation.statusInvalid") };
  }
  try {
    const { orgId } = await requireOrg();
    const ref = externalRef?.trim() ? externalRef.trim() : null;
    await getDb()
      .update(invoices)
      .set({
        externalStatus,
        externalRef: ref,
        // 已開立才回填發票號碼；還沒開／作廢時不動既有號碼。
        ...(externalStatus === "issued" && ref ? { invoiceNumber: ref } : {}),
      })
      .where(and(eq(invoices.organizationId, orgId), eq(invoices.id, id)));
    await logWeb(orgId, "update", "invoice", id, `Simpany ${externalStatus}`);
    revalidatePath("/dashboard/invoices");
    revalidatePath("/dashboard/invoices/reconcile");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

// ---- 對帳 ----
export async function updateReconciliation(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  const accountId = num(formData.get("accountId"));
  const asOfDate = str(formData.get("asOfDate"));
  const statementBalance = str(formData.get("statementBalance"));
  if (!id) return { ok: false, error: t("required.id") };
  if (!accountId) return { ok: false, error: t("required.account") };
  if (!asOfDate) return { ok: false, error: t("required.endDate") };
  if (statementBalance === null) return { ok: false, error: t("required.statementBalance") };
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const refError = await unownedRefError(db, orgId, [[bankAccounts, [accountId]]]);
    if (refError) return { ok: false, error: refError };
    await db
      .update(accountReconciliations)
      .set({ accountId, asOfDate, statementBalance, note: str(formData.get("note")) })
      .where(and(eq(accountReconciliations.organizationId, orgId), eq(accountReconciliations.id, id)));
    await logWeb(orgId, "update", "reconciliation", id);
    revalidatePath("/dashboard/reconciliation");
    revalidatePath(`/dashboard/reconciliation/${id}`);
    return { ok: true };
  } catch (e) {
    const msg = e instanceof Error ? e.message : t("failed.update");
    return {
      ok: false,
      error: msg.includes("uq_recon_account_date") ? t("conflict.reconciliationExists") : msg,
    };
  }
}

export async function deleteReconciliation(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(accountReconciliations)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(accountReconciliations.organizationId, orgId), eq(accountReconciliations.id, id)));
    await logWeb(orgId, "delete", "reconciliation", id);
    revalidatePath("/dashboard/reconciliation");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// ---- 薪資（軟刪除整期；payslips 隨之軟刪除）----
export async function deletePayrollRun(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    // payslips 沒有 organization_id（歸屬只能靠 payroll_run），所以要先確認這一期
    // 真的是自己的，否則下面那句會把別的組織的薪資單整批軟刪除。
    const [run] = await db
      .select({ id: payrollRuns.id })
      .from(payrollRuns)
      .where(and(eq(payrollRuns.organizationId, orgId), eq(payrollRuns.id, id)))
      .limit(1);
    if (!run) return { ok: false, error: t("notFound.referencedRecord") };
    const deletedAt = new Date().toISOString();
    await db
      .update(payslips)
      .set({ deletedAt })
      .where(eq(payslips.payrollRunId, id));
    await db
      .update(payrollRuns)
      .set({ deletedAt })
      .where(and(eq(payrollRuns.organizationId, orgId), eq(payrollRuns.id, id)));
    await logWeb(orgId, "delete", "payroll_run", id);
    revalidatePath("/dashboard/payroll");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

type PayItem = {
  itemTypeId: number | null;
  name: string;
  direction: string;
  isTaxable: boolean;
  amount: number;
};

function sumPayItems(items: PayItem[]) {
  let taxable = 0;
  let nontaxable = 0;
  let otherDeduction = 0;
  for (const r of items) {
    if (r.direction === "deduction") otherDeduction += r.amount;
    else if (r.isTaxable) taxable += r.amount;
    else nontaxable += r.amount;
  }
  return { taxable, nontaxable, otherDeduction };
}

async function getOrCreatePayrollRunId(
  db: ReturnType<typeof getDb>,
  orgId: string,
  year: number,
  month: number,
  payDate: string,
): Promise<number> {
  const [run] = await db
    .select({ id: payrollRuns.id })
    .from(payrollRuns)
    .where(
      and(
        eq(payrollRuns.organizationId, orgId),
        eq(payrollRuns.periodYear, year),
        eq(payrollRuns.periodMonth, month),
      ),
    )
    .limit(1);
  if (run) return run.id;
  const [created] = await db
    .insert(payrollRuns)
    .values({ organizationId: orgId, periodYear: year, periodMonth: month, payDate, status: "paid" })
    .returning({ id: payrollRuns.id });
  return created.id;
}

// 直接幫某位員工發放薪資（從員工頁觸發）：
// - 自動歸到該年月的薪資批次（沒有就建）
// - 寫一張薪資單（含底薪/加減項 + 勞健保自付）、快照勞健保
// - 建一筆薪資支出交易並回寫 paid_transaction_id
/** 發薪表單解析後的樣子；金額都已經加總完，呼叫端只管寫入。 */
type PayslipInput = {
  employeeId: number;
  year: number;
  month: number;
  payDate: string;
  fromAccountId: number;
  book: string;
  items: PayItem[];
  taxable: number;
  nontaxable: number;
  deductionTotal: number;
  net: number;
};

/**
 * 發薪表單的欄位解析與純輸入驗證（不碰 DB）。
 *
 * 抽出來是因為這一段有近十個提早 return，全部留在 payEmployeeSalary 裡會讓它的
 * cognitive complexity 超過門檻（Sonar S3776）；分開之後「哪些是輸入問題、哪些是
 * 資料庫狀態問題」也比較好讀。
 */
async function parsePayslipForm(
  formData: FormData,
): Promise<{ error: string } | { input: PayslipInput }> {
  const t = await getTranslations("errors");
  const employeeId = num(formData.get("employeeId"));
  const year = num(formData.get("periodYear"));
  const month = num(formData.get("periodMonth"));
  const payDate = str(formData.get("payDate"));
  const fromAccountId = num(formData.get("fromAccountId"));
  if (!employeeId) return { error: t("required.employee") };
  if (!year || !month) return { error: t("required.payPeriod") };
  if (!payDate) return { error: t("required.payDate") };
  if (!fromAccountId) return { error: t("required.payingAccount") };
  // 帳別由使用者選，預設兩本都記（both）
  const bookRaw = str(formData.get("book")) ?? "both";
  const book = ["internal", "external", "both"].includes(bookRaw) ? bookRaw : "both";

  // 薪資項目（底薪、加班費、獎金、請假扣…）
  let items: PayItem[];
  try {
    items = JSON.parse(str(formData.get("items")) ?? "[]") as PayItem[];
  } catch {
    return { error: t("validation.payItemFormat") };
  }
  items = items.filter((r) => r?.name && Number.isFinite(r.amount) && r.amount !== 0);

  const { taxable, nontaxable, otherDeduction } = sumPayItems(items);
  if (taxable + nontaxable <= 0) return { error: t("required.atLeastOnePayItem") };

  return {
    input: {
      employeeId,
      year,
      month,
      payDate,
      fromAccountId,
      book,
      items,
      taxable,
      nontaxable,
      deductionTotal: otherDeduction,
      net: taxable + nontaxable - otherDeduction,
    },
  };
}

export async function payEmployeeSalary(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const tRec = await getTranslations("lib");
  const parsed = await parsePayslipForm(formData);
  if ("error" in parsed) return { ok: false, error: parsed.error };
  const {
    employeeId,
    year,
    month,
    payDate,
    fromAccountId,
    book,
    items,
    taxable,
    nontaxable,
    deductionTotal,
    net,
  } = parsed.input;

  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    // 員工、發薪帳戶、薪資項目類別都是表單送 id 上來的，先確認全是自己組織的。
    // 特別是 employeeId：底下取員工姓名的查詢有帶 org，但查不到也只是姓名留白，
    // 不會擋下寫入，所以歸屬得在這裡驗。
    const refError = await unownedRefError(db, orgId, [
      [employees, [employeeId]],
      [bankAccounts, [fromAccountId]],
      [payrollItemTypes, items.map((r) => r.itemTypeId)],
    ]);
    if (refError) return { ok: false, error: refError };
    // 薪資匯入員工的哪個帳戶（選填）：沒選就用他的薪資預設帳戶
    const payout = await payoutAccountFromForm(orgId, employeeId, "salary", formData);
    if ("error" in payout) return { ok: false, error: payout.error };
    const runId = await getOrCreatePayrollRunId(db, orgId, year, month, payDate);

    // 一個員工一個月一張：已發放就擋
    const [existing] = await db
      .select({ id: payslips.id, paidTransactionId: payslips.paidTransactionId })
      .from(payslips)
      .where(and(eq(payslips.payrollRunId, runId), eq(payslips.employeeId, employeeId)))
      .limit(1);
    if (existing?.paidTransactionId)
      return { ok: false, error: t("conflict.payslipAlreadyPaid") };

    // 薪資支出交易（每人一筆）
    const [cat] = await db
      .select({ id: categories.id })
      .from(categories)
      .where(and(eq(categories.organizationId, orgId), eq(categories.name, "薪資費用")))
      .limit(1);
    const [emp] = await db
      .select({ name: employees.name })
      .from(employees)
      .where(and(eq(employees.organizationId, orgId), eq(employees.id, employeeId)))
      .limit(1);
    const period = `${year}-${String(month).padStart(2, "0")}`;
    // 薪資固定以 TWD 記帳，所以發薪帳戶也必須是 TWD 帳戶。
    const currencyError = await accountCurrencyError(db, orgId, "TWD", [fromAccountId]);
    if (currencyError) return { ok: false, error: currencyError };
    const { row: txn } = await insertTransaction(
      { db, orgId, source: "payroll" },
      {
        organizationId: orgId,
        type: "expense",
        txnDate: payDate,
        description: tRec("records.salary", { period, name: emp?.name ?? "" }).trim(),
        categoryId: cat?.id ?? null,
        settleEmployeeId: employeeId,
        settleToAccountId: payout.accountId,
        amount: String(net),
        currency: "TWD",
        amountTwd: String(net),
        fromAccountId,
        book,
        billedToCompanyTaxId: false,
      },
    );

    const slipValues = {
      taxableTotal: String(taxable),
      nontaxableTotal: String(nontaxable),
      deductionTotal: String(deductionTotal),
      netPay: String(net),
      paidTransactionId: txn.id,
      paidToAccountId: payout.accountId,
    };

    let payslipId: number;
    if (existing) {
      payslipId = existing.id;
      await db.update(payslips).set(slipValues).where(eq(payslips.id, payslipId));
      await db.delete(payslipItems).where(eq(payslipItems.payslipId, payslipId));
    } else {
      const [ins] = await db
        .insert(payslips)
        .values({ payrollRunId: runId, employeeId, ...slipValues })
        .returning({ id: payslips.id });
      payslipId = ins.id;
    }

    // 明細
    const allItems = items.map((r) => ({
      payslipId,
      itemTypeId: r.itemTypeId,
      name: r.name,
      direction: r.direction === "deduction" ? "deduction" : "earning",
      isTaxable: r.direction === "deduction" ? false : !!r.isTaxable,
      amount: String(r.amount),
      hours: null,
    }));
    if (allItems.length > 0) await db.insert(payslipItems).values(allItems);

    await logWeb(orgId, "create", "transaction", txn.id, tRec("activity.salaryPaid"));

    revalidatePath("/dashboard/payroll");
    revalidatePath("/dashboard/employees");
    revalidatePath("/dashboard/transactions");
    revalidatePath("/dashboard");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.pay") };
  }
}

// 刪除（撤銷）一張薪資單，連同它產生的薪資支出交易
export async function deletePayslip(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const [slip] = await db
      .select({ paidTransactionId: payslips.paidTransactionId })
      .from(payslips)
      .innerJoin(payrollRuns, eq(payslips.payrollRunId, payrollRuns.id))
      .where(and(eq(payrollRuns.organizationId, orgId), eq(payslips.id, id)))
      .limit(1);
    if (!slip) return { ok: false, error: t("notFound.payslip") };
    const deletedAt = new Date().toISOString();
    await db.update(payslips).set({ deletedAt }).where(eq(payslips.id, id));
    if (slip?.paidTransactionId) {
      await updateTransactionsPlainByIds(db, orgId, [slip.paidTransactionId], { deletedAt });
    }
    await logWeb(orgId, "delete", "payslip", id);
    revalidatePath("/dashboard/payroll");
    revalidatePath("/dashboard/transactions");
    revalidatePath("/dashboard");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// ---- 專案 ----
const PROJECT_STATUS = new Set(["active", "archived"]);

export async function createProject(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const name = str(formData.get("name"));
  if (!name) return { ok: false, error: t("required.projectName") };
  const status = str(formData.get("status")) ?? "active";
  if (!PROJECT_STATUS.has(status)) return { ok: false, error: t("validation.statusInvalid") };
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const client = await resolvePartyName(db, orgId, str(formData.get("clientPartyName")));
    const [inserted] = await db
      .insert(projects)
      .values({
        organizationId: orgId,
        name,
        clientPartyId: client.id,
        status,
        description: str(formData.get("description")),
      })
      .returning({ id: projects.id });
    await logWeb(orgId, "create", "project", inserted.id, name);
    revalidatePath("/dashboard/projects");
    if (client.created) revalidatePath("/dashboard/parties");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function updateProject(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  const name = str(formData.get("name"));
  if (!id) return { ok: false, error: t("required.id") };
  if (!name) return { ok: false, error: t("required.projectName") };
  const status = str(formData.get("status")) ?? "active";
  if (!PROJECT_STATUS.has(status)) return { ok: false, error: t("validation.statusInvalid") };
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const client = await resolvePartyName(db, orgId, str(formData.get("clientPartyName")));
    await db
      .update(projects)
      .set({
        name,
        clientPartyId: client.id,
        status,
        description: str(formData.get("description")),
      })
      .where(and(eq(projects.organizationId, orgId), eq(projects.id, id)));
    await logWeb(orgId, "update", "project", id, name);
    revalidatePath("/dashboard/projects");
    if (client.created) revalidatePath("/dashboard/parties");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function deleteProject(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(projects)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(projects.organizationId, orgId), eq(projects.id, id)));
    await logWeb(orgId, "delete", "project", id);
    revalidatePath("/dashboard/projects");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// ---- 訂閱 / 月費 ----
const SUBSCRIPTION_STATUS = new Set(["active", "paused", "ended"]);

function subscriptionValues(formData: FormData) {
  return {
    customerPartyName: str(formData.get("customerPartyName")),
    projectId: num(formData.get("projectId")),
    contractId: optRefNum(formData.get("contractId")),
    name: str(formData.get("name")),
    amount: str(formData.get("amount")),
    currency: str(formData.get("currency")) ?? "TWD",
    intervalMonths: num(formData.get("intervalMonths")) ?? 1,
    startDate: str(formData.get("startDate")),
    endDate: str(formData.get("endDate")),
    status: str(formData.get("status")) ?? "active",
    note: str(formData.get("note")),
    tax: taxFormColumns(formData),
  };
}

type SubscriptionValues = ReturnType<typeof subscriptionValues>;

/**
 * 必填欄位驗證：過了就回傳收窄成 non-null 的值，讓 subscriptionColumns 直接可用。
 * 散著寫 if-return 的話，型別收窄只在該函式內成立，抽出共用 helper 就會失效。
 */
async function requiredSubscriptionFields(
  v: SubscriptionValues,
): Promise<{ name: string; amount: string; startDate: string } | { error: string }> {
  const t = await getTranslations("errors");
  if (!v.name) return { error: t("required.planName") };
  if (v.amount === null) return { error: t("required.amount") };
  if (!v.startDate) return { error: t("required.startDate") };
  if (!SUBSCRIPTION_STATUS.has(v.status)) return { error: t("validation.statusInvalid") };
  if (v.tax === null) return { error: t("validation.taxSettingInvalid") };
  return { name: v.name, amount: v.amount, startDate: v.startDate };
}

/** 新增與編輯寫入的是同一組欄位，集中在這裡定義，兩邊不會漂移。 */
function subscriptionColumns(
  v: SubscriptionValues,
  customerPartyId: number,
  required: { name: string; amount: string; startDate: string },
) {
  return {
    ...required,
    customerPartyId,
    projectId: v.projectId,
    contractId: v.contractId,
    currency: v.currency,
    intervalMonths: v.intervalMonths,
    endDate: v.endDate,
    status: v.status,
    note: v.note,
    ...v.tax,
  };
}

export async function createSubscription(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const v = subscriptionValues(formData);
  const required = await requiredSubscriptionFields(v);
  if ("error" in required) return { ok: false, error: required.error };
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const refError = await unownedRefError(db, orgId, [
      [projects, [v.projectId]],
      [contracts, [v.contractId]],
    ]);
    if (refError) return { ok: false, error: refError };
    const customer = await requireCustomer(db, orgId, v.customerPartyName);
    if ("error" in customer) return { ok: false, error: customer.error };
    const [inserted] = await db
      .insert(subscriptions)
      .values({ organizationId: orgId, ...subscriptionColumns(v, customer.id, required) })
      .returning({ id: subscriptions.id });
    await logWeb(orgId, "create", "subscription", inserted.id, v.name ?? undefined);
    revalidatePath("/dashboard/subscriptions");
    if (customer.created) revalidatePath("/dashboard/parties");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function updateSubscription(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  if (!id) return { ok: false, error: t("required.id") };
  const v = subscriptionValues(formData);
  const required = await requiredSubscriptionFields(v);
  if ("error" in required) return { ok: false, error: required.error };
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const refError = await unownedRefError(db, orgId, [
      [projects, [v.projectId]],
      [contracts, [v.contractId]],
    ]);
    if (refError) return { ok: false, error: refError };
    const customer = await requireCustomer(db, orgId, v.customerPartyName);
    if ("error" in customer) return { ok: false, error: customer.error };
    await db
      .update(subscriptions)
      .set(subscriptionColumns(v, customer.id, required))
      .where(and(eq(subscriptions.organizationId, orgId), eq(subscriptions.id, id)));
    await logWeb(orgId, "update", "subscription", id, v.name ?? undefined);
    revalidatePath("/dashboard/subscriptions");
    if (customer.created) revalidatePath("/dashboard/parties");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function deleteSubscription(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(subscriptions)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(subscriptions.organizationId, orgId), eq(subscriptions.id, id)));
    await logWeb(orgId, "delete", "subscription", id);
    revalidatePath("/dashboard/subscriptions");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// ---- 合約 ----
const CONTRACT_STATUS = new Set(["draft", "active", "completed", "cancelled"]);
const CONTRACT_BILLING_PLAN = new Set(["single", "installments", "milestones", "subscription"]);
const CONTRACT_DUE_RULE = new Set(["signed_date", "day_of_month", "business_day_of_month"]);

/** 夾在合法區間內；超出範圍的值退回預設，不擋存檔。 */
function clampInt(v: number | null, min: number, max: number, fallback: number | null) {
  if (v == null || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.round(v)));
}

function contractValues(formData: FormData) {
  const billingPlan = str(formData.get("billingPlan"));
  const dueRule = str(formData.get("dueRule"));
  return {
    customerPartyName: str(formData.get("customerPartyName")),
    projectId: num(formData.get("projectId")),
    title: str(formData.get("title")),
    amount: str(formData.get("amount")),
    currency: str(formData.get("currency")) ?? "TWD",
    startDate: str(formData.get("startDate")),
    endDate: str(formData.get("endDate")),
    signedDate: str(formData.get("signedDate")),
    paymentTermsDays: num(formData.get("paymentTermsDays")),
    status: str(formData.get("status")) ?? "active",
    note: str(formData.get("note")),
    fileUrl: str(formData.get("fileUrl")),
    // 請款計畫（migrations/0019）。不合法的值一律當成「未設定」——
    // 計畫只是產生排程的參數，不值得為了它擋掉整張合約的存檔。
    billingPlan: billingPlan && CONTRACT_BILLING_PLAN.has(billingPlan) ? billingPlan : null,
    installmentCount: clampInt(num(formData.get("installmentCount")), 1, 60, null),
    installmentSplit: str(formData.get("installmentSplit")),
    billingIntervalMonths: clampInt(num(formData.get("billingIntervalMonths")), 1, 12, 1) ?? 1,
    dueRule: dueRule && CONTRACT_DUE_RULE.has(dueRule) ? dueRule : "signed_date",
    dueDay: clampInt(num(formData.get("dueDay")), 1, 31, null),
    regenerateSchedule: formData.get("regenerateSchedule") != null,
    tax: taxFormColumns(formData),
  };
}

type ContractValues = ReturnType<typeof contractValues>;

/**
 * 把合約表單的值轉成排程引擎吃的輸入。
 *
 * amount 用明確的參數覆寫，而不是讓呼叫端寫 `{ ...scheduleInputOf(v), amount }`
 * —— 那種寫法靠「後面的 key 蓋掉前面的」才會對，spread 一旦被移到後面，可重排
 * 金額就會靜悄悄地變回合約總額，排出來的總和超過合約金額也不會有人發現。
 */
function scheduleInputOf(v: ContractValues, amount?: number | null): ScheduleInput {
  // 沒指定覆寫（undefined）就用合約總額；明確傳 null 代表「沒有金額，展不出排程」。
  const contractAmount = v.amount == null ? null : Number(v.amount);
  return {
    billingPlan: v.billingPlan as BillingPlan | null,
    amount: amount === undefined ? contractAmount : amount,
    installmentCount: v.installmentCount,
    installmentSplit: v.installmentSplit,
    intervalMonths: v.billingIntervalMonths,
    dueRule: v.dueRule as DueRule,
    dueDay: v.dueDay,
    signedDate: v.signedDate,
    startDate: v.startDate,
  };
}

/**
 * 依請款計畫展開 billing_items。
 *
 * 兩個時機會展開：新合約設了計畫、或既有合約還沒有任何排程時第一次設計畫。
 * 已經有排程的合約要重排，必須明確勾「重新產生」（regenerate = true）——
 * 而且已請款 / 已開票 / 已收款的期別絕不刪除，只重排沒動過的那些，並把已鎖定
 * 期別的金額從總額裡扣掉，避免重排出來的總和超過合約金額。
 */
async function expandContractSchedule(
  db: ReturnType<typeof getDb>,
  orgId: string,
  contractId: number,
  customerPartyId: number,
  v: ContractValues,
  regenerate: boolean,
): Promise<number> {
  const tRec = await getTranslations("lib");
  const existing = await db
    .select({
      id: billingItems.id,
      amount: billingItems.amount,
      billedOn: billingItems.billedOn,
      paidOn: billingItems.paidOn,
      invoicedOn: billingItems.invoicedOn,
    })
    .from(billingItems)
    .where(
      and(
        eq(billingItems.organizationId, orgId),
        eq(billingItems.contractId, contractId),
        isNull(billingItems.deletedAt),
      ),
    );

  if (existing.length > 0 && !regenerate) return 0;

  const paidById = await billingItemPaidById(orgId);
  const locked = existing.filter(
    (r) =>
      r.billedOn != null ||
      r.paidOn != null ||
      r.invoicedOn != null ||
      (paidById.get(r.id) ?? 0) > 0,
  );
  const removable = existing.filter((r) => !locked.some((l) => l.id === r.id));

  // 鎖定的期別已經佔掉一部分合約金額，剩下的才拿去重排。
  const lockedTotal = locked.reduce((sum, r) => sum + Number(r.amount), 0);
  const total = v.amount == null ? null : Number(v.amount) - lockedTotal;
  const rows = generateSchedule(scheduleInputOf(v, total), {
    full: tRec("installment.full"),
    first: tRec("installment.first"),
    final: tRec("installment.final"),
    signing: tRec("installment.signing"),
    interim: tRec("installment.interim"),
    nth: (n: number) => tRec("installment.nth", { n }),
  });
  if (rows.length === 0) return 0;

  if (removable.length > 0) {
    await db
      .update(billingItems)
      .set({ deletedAt: new Date().toISOString() })
      .where(
        and(
          eq(billingItems.organizationId, orgId),
          inArray(
            billingItems.id,
            removable.map((r) => r.id),
          ),
        ),
      );
  }

  await db.insert(billingItems).values(
    rows.map((r) => ({
      organizationId: orgId,
      customerPartyId,
      contractId,
      projectId: v.projectId,
      title: r.title,
      amount: String(r.amount),
      currency: v.currency,
      dueDate: r.dueDate,
    })),
  );
  return rows.length;
}

/** 必填欄位驗證，過了就回傳收窄成 non-null 的值（同 requiredSubscriptionFields 的理由）。 */
async function requiredContractFields(
  v: ContractValues,
): Promise<{ title: string } | { error: string }> {
  const t = await getTranslations("errors");
  if (!v.title) return { error: t("required.contractTitle") };
  if (!CONTRACT_STATUS.has(v.status)) return { error: t("validation.statusInvalid") };
  if (v.tax === null) return { error: t("validation.taxSettingInvalid") };
  return { title: v.title };
}

/** 合約的新增與編輯寫入同一組欄位（含請款計畫），集中定義避免兩邊漂移。 */
function contractColumns(v: ContractValues, customerPartyId: number, title: string) {
  return {
    customerPartyId,
    title,
    projectId: v.projectId,
    amount: v.amount,
    currency: v.currency,
    startDate: v.startDate,
    endDate: v.endDate,
    signedDate: v.signedDate,
    paymentTermsDays: v.paymentTermsDays,
    status: v.status,
    note: v.note,
    fileUrl: v.fileUrl,
    billingPlan: v.billingPlan,
    installmentCount: v.installmentCount,
    installmentSplit: v.installmentSplit,
    billingIntervalMonths: v.billingIntervalMonths,
    dueRule: v.dueRule,
    dueDay: v.dueDay,
    ...v.tax,
  };
}

/**
 * 合約表單的「歸屬專案」：把 projectChoice（新專案 / 不歸屬 / 既有專案 id）收斂進 v.projectId。
 * 欄位沒送（舊呼叫端）就沿用 projectId 欄位。既有專案的歸屬驗證交給呼叫端的 unownedRefError。
 *
 * 換專案時，這張合約底下既有的請款項 / 訂閱不跟著改 —— 它們沒有自己的專案時，
 * 專案損益會經由合約算進來（src/db/project-links.ts）。
 */
async function applyProjectChoice(formData: FormData, v: ContractValues): Promise<string | null> {
  const choice = parseProjectChoice(formData.get("projectChoice"));
  if (choice === null) return null;
  if (choice.kind === "invalid") {
    const t = await getTranslations("errors");
    return t("notFound.referencedRecord");
  }
  v.projectId = choice.kind === "id" ? choice.id : null;
  return null;
}

/** 選了「新專案（同合約名）」→ 客戶確定之後才建，名稱用合約名、客戶用合約的客戶。 */
async function createChosenProject(
  db: ReturnType<typeof getDb>,
  orgId: string,
  formData: FormData,
  v: ContractValues,
  contract: { title: string; customerPartyId: number },
): Promise<boolean> {
  if (parseProjectChoice(formData.get("projectChoice"))?.kind !== "new") return false;
  v.projectId = await createProjectForContract(db, orgId, contract);
  await logWeb(orgId, "create", "project", v.projectId, contract.title);
  return true;
}

export async function createContract(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const v = contractValues(formData);
  const required = await requiredContractFields(v);
  if ("error" in required) return { ok: false, error: required.error };
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const choiceError = await applyProjectChoice(formData, v);
    if (choiceError) return { ok: false, error: choiceError };
    // projectId 也會被 expandContractSchedule 帶進 billing_items，一定要先驗。
    const refError = await unownedRefError(db, orgId, [[projects, [v.projectId]]]);
    if (refError) return { ok: false, error: refError };
    const customer = await requireCustomer(db, orgId, v.customerPartyName);
    if ("error" in customer) return { ok: false, error: customer.error };
    await createChosenProject(db, orgId, formData, v, {
      title: required.title,
      customerPartyId: customer.id,
    });
    const [inserted] = await db
      .insert(contracts)
      .values({ organizationId: orgId, ...contractColumns(v, customer.id, required.title) })
      .returning({ id: contracts.id });
    await logWeb(orgId, "create", "contract", inserted.id, v.title ?? undefined);
    // 新合約一定沒有既有排程，直接展開（展不出來就是 0 期，不是錯誤）。
    const created = await expandContractSchedule(db, orgId, inserted.id, customer.id, v, false);
    revalidatePath("/dashboard/contracts");
    revalidatePath("/dashboard/projects");
    if (customer.created) revalidatePath("/dashboard/parties");
    if (created > 0) {
      revalidatePath("/dashboard/billing");
      await syncCalendarBestEffort(orgId);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function updateContract(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  if (!id) return { ok: false, error: t("required.id") };
  const v = contractValues(formData);
  const required = await requiredContractFields(v);
  if ("error" in required) return { ok: false, error: required.error };
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const choiceError = await applyProjectChoice(formData, v);
    if (choiceError) return { ok: false, error: choiceError };
    const refError = await unownedRefError(db, orgId, [[projects, [v.projectId]]]);
    if (refError) return { ok: false, error: refError };
    const customer = await requireCustomer(db, orgId, v.customerPartyName);
    if ("error" in customer) return { ok: false, error: customer.error };
    await createChosenProject(db, orgId, formData, v, {
      title: required.title,
      customerPartyId: customer.id,
    });
    await db
      .update(contracts)
      .set(contractColumns(v, customer.id, required.title))
      .where(and(eq(contracts.organizationId, orgId), eq(contracts.id, id)));
    await logWeb(orgId, "update", "contract", id, v.title ?? undefined);
    // 沒有排程時第一次設計畫 → 直接展開；已有排程 → 只有勾了「重新產生」才重排。
    const changed = await expandContractSchedule(
      db,
      orgId,
      id,
      customer.id,
      v,
      v.regenerateSchedule,
    );
    revalidatePath("/dashboard/contracts");
    revalidatePath("/dashboard/projects");
    if (customer.created) revalidatePath("/dashboard/parties");
    if (changed > 0) {
      revalidatePath("/dashboard/billing");
      await syncCalendarBestEffort(orgId);
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function deleteContract(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(contracts)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(contracts.organizationId, orgId), eq(contracts.id, id)));
    await logWeb(orgId, "delete", "contract", id);
    revalidatePath("/dashboard/contracts");
    revalidatePath("/dashboard/projects");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

// ---- 請款項目（billing_items，migrations/0017）----

const BILLING_ITEM_STATUS = new Set(["scheduled", "billed", "paid", "cancelled"]);

function billingItemValues(formData: FormData) {
  return {
    customerPartyName: str(formData.get("customerPartyName")),
    // 「不綁定」選項送 "none"（Radix Select 不收空字串）
    contractId: optRefNum(formData.get("contractId")),
    projectId: num(formData.get("projectId")),
    title: str(formData.get("title")),
    amount: str(formData.get("amount")),
    currency: str(formData.get("currency")) ?? "TWD",
    dueDate: str(formData.get("dueDate")),
    billedOn: str(formData.get("billedOn")),
    paidOn: str(formData.get("paidOn")),
    invoicedOn: str(formData.get("invoicedOn")),
    needsInvoice: formData.get("needsInvoice") != null,
    status: str(formData.get("status")) ?? "scheduled",
    note: str(formData.get("note")),
    tax: taxFormColumns(formData),
  };
}

/** 建立請款項目時，客戶沒指定就沿用合約的客戶（看板一定要有客戶才有意義）。 */
async function resolveBillingCustomer(
  orgId: string,
  customerPartyName: string | null,
  contractId: number | null,
): Promise<{ id: number | null; created: boolean }> {
  const db = getDb();
  if (customerPartyName) return resolvePartyName(db, orgId, customerPartyName);
  if (!contractId) return { id: null, created: false };
  const [c] = await db
    .select({ customerPartyId: contracts.customerPartyId })
    .from(contracts)
    .where(and(eq(contracts.organizationId, orgId), eq(contracts.id, contractId)))
    .limit(1);
  return { id: c?.customerPartyId ?? null, created: false };
}

function revalidateBilling() {
  revalidatePath("/dashboard/billing");
  revalidatePath("/dashboard/contracts");
}

/**
 * 請款資料一變動就順手把 Google 日曆推成最新 —— 使用者不必記得按同步。
 *
 * 一律 best-effort：日曆是輔助，Google 掛掉、token 過期或根本沒連結，都不該讓
 * 存檔失敗。同步本身是冪等的，而且內容沒變的事件會被 content_hash 略過，
 * 所以這裡重推整份的成本只有實際變動的那幾顆。
 */
async function syncCalendarBestEffort(orgId: string) {
  try {
    const tRec = await getTranslations("lib");
    const { syncBillingCalendar } = await import("@/lib/google-calendar");
    const orgs = await auth.api.listOrganizations({ headers: await headers() });
    const name = orgs?.find((o) => o.id === orgId)?.name ?? tRec("records.orgFallback");
    await syncBillingCalendar(orgId, name);
  } catch {
    // 沒連結日曆 / 授權失效 / Google 暫時不可用 —— 都不影響這筆資料已經存好了。
  }
}

export async function createBillingItem(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const v = billingItemValues(formData);
  if (!v.title) return { ok: false, error: t("required.itemTitle") };
  if (!v.amount) return { ok: false, error: t("required.amount") };
  if (!BILLING_ITEM_STATUS.has(v.status)) return { ok: false, error: t("validation.statusInvalid") };
  if (v.tax === null) return { ok: false, error: t("validation.taxSettingInvalid") };
  try {
    const { orgId } = await requireOrg();
    const refError = await unownedRefError(getDb(), orgId, [
      [contracts, [v.contractId]],
      [projects, [v.projectId]],
    ]);
    if (refError) return { ok: false, error: refError };
    const customer = await resolveBillingCustomer(orgId, v.customerPartyName, v.contractId);
    if (!customer.id) return { ok: false, error: t("required.client") };
    const [inserted] = await getDb()
      .insert(billingItems)
      .values({
        organizationId: orgId,
        customerPartyId: customer.id,
        contractId: v.contractId,
        projectId: v.projectId,
        title: v.title,
        amount: v.amount,
        currency: v.currency,
        dueDate: v.dueDate,
        billedOn: v.billedOn,
        paidOn: v.paidOn,
        invoicedOn: v.invoicedOn,
        needsInvoice: v.needsInvoice,
        status: v.status,
        note: v.note,
        ...v.tax,
      })
      .returning({ id: billingItems.id });
    await logWeb(orgId, "create", "billing_item", inserted.id, v.title ?? undefined);
    revalidateBilling();
    if (customer.created) revalidatePath("/dashboard/parties");
    await syncCalendarBestEffort(orgId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.create") };
  }
}

export async function updateBillingItem(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const id = num(formData.get("id"));
  if (!id) return { ok: false, error: t("required.id") };
  const v = billingItemValues(formData);
  if (!v.title) return { ok: false, error: t("required.itemTitle") };
  if (!v.amount) return { ok: false, error: t("required.amount") };
  if (!BILLING_ITEM_STATUS.has(v.status)) return { ok: false, error: t("validation.statusInvalid") };
  if (v.tax === null) return { ok: false, error: t("validation.taxSettingInvalid") };
  try {
    const { orgId } = await requireOrg();
    const refError = await unownedRefError(getDb(), orgId, [
      [contracts, [v.contractId]],
      [projects, [v.projectId]],
    ]);
    if (refError) return { ok: false, error: refError };
    const customer = await resolveBillingCustomer(orgId, v.customerPartyName, v.contractId);
    if (!customer.id) return { ok: false, error: t("required.client") };
    await getDb()
      .update(billingItems)
      .set({
        customerPartyId: customer.id,
        contractId: v.contractId,
        projectId: v.projectId,
        title: v.title,
        amount: v.amount,
        currency: v.currency,
        dueDate: v.dueDate,
        billedOn: v.billedOn,
        paidOn: v.paidOn,
        invoicedOn: v.invoicedOn,
        needsInvoice: v.needsInvoice,
        status: v.status,
        note: v.note,
        ...v.tax,
      })
      .where(and(eq(billingItems.organizationId, orgId), eq(billingItems.id, id)));
    await logWeb(orgId, "update", "billing_item", id, v.title ?? undefined);
    revalidateBilling();
    if (customer.created) revalidatePath("/dashboard/parties");
    await syncCalendarBestEffort(orgId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

export async function deleteBillingItem(id: number): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    await getDb()
      .update(billingItems)
      .set({ deletedAt: new Date().toISOString() })
      .where(and(eq(billingItems.organizationId, orgId), eq(billingItems.id, id)));
    await logWeb(orgId, "delete", "billing_item", id);
    revalidateBilling();
    await syncCalendarBestEffort(orgId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.delete") };
  }
}

/**
 * 看板上的快捷動作：把某一列標記為「已請款 / 已收款 / 已開發票」，只寫日期欄位。
 *
 * 兩種來源分開處理：billing_items 直接 update；訂閱期別沒有實體列（期別是算出來的），
 * 所以往 subscription_periods 做 upsert —— 只帶日期、不動 expected_amount，
 * 才不會把「沒有金額覆寫」誤寫成覆寫。
 */
/**
 * 看板上「訂閱期別」那一半的推進。從 markBillingRow 抽出來的：兩個分支併在一起
 * 讓它的 cognitive complexity 超過門檻（Sonar S3776），而兩者除了共用 orgId 與
 * 錯誤處理之外沒有任何交集。key 的格式是 `sub:<subscriptionId>:<periodStart>`。
 */
async function markSubscriptionPeriod(
  db: ReturnType<typeof getDb>,
  orgId: string,
  key: string,
  field: "billedOn" | "paidOn" | "invoicedOn",
  date: string | null,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  // paid_on 在訂閱端沒有對應欄位（實收一律看綁定的交易），忽略。
  if (field === "paidOn") return { ok: false, error: t("validation.subscriptionPaymentViaTransaction") };
  const [, rawId, periodStart] = key.split(":");
  const subscriptionId = Number(rawId);
  if (!Number.isFinite(subscriptionId) || !periodStart) {
    return { ok: false, error: t("validation.invalidPeriodCode") };
  }
  // 這個分支查不到期別時會 insert 一列新的，subscriptionId 直接來自 key，
  // 沒驗的話就會在自己 org 底下插進一列指向別人訂閱的期別。
  const subRefError = await unownedRefError(db, orgId, [
    [subscriptions, [subscriptionId]],
  ]);
  if (subRefError) return { ok: false, error: subRefError };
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
  if (existing) {
    await db
      .update(subscriptionPeriods)
      .set({ [field]: date })
      .where(eq(subscriptionPeriods.id, existing.id));
  } else {
    await db.insert(subscriptionPeriods).values({
      organizationId: orgId,
      subscriptionId,
      periodStart,
      [field]: date,
    });
  }
  await logWeb(orgId, "update", "subscription", subscriptionId, `${periodStart} ${field}`);
  revalidatePath("/dashboard/billing");
  revalidatePath("/dashboard/subscriptions");
  await syncCalendarBestEffort(orgId);
  return { ok: true };
}

export async function markBillingRow(
  key: string,
  field: "billedOn" | "paidOn" | "invoicedOn",
  date: string | null,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    const db = getDb();

    if (key.startsWith("bi:")) {
      const id = Number(key.slice(3));
      if (!Number.isFinite(id)) return { ok: false, error: t("validation.invalidItemCode") };
      await db
        .update(billingItems)
        .set({ [field]: date })
        .where(and(eq(billingItems.organizationId, orgId), eq(billingItems.id, id)));
      await logWeb(orgId, "update", "billing_item", id, field);
      revalidateBilling();
      await syncCalendarBestEffort(orgId);
      return { ok: true };
    }

    if (key.startsWith("sub:")) {
      return markSubscriptionPeriod(db, orgId, key, field, date);
    }

    return { ok: false, error: t("validation.unrecognizedItem") };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.update") };
  }
}

// ---- 看板就地推進：登記收款（migrations/0019 的配套，無 schema 變動）----

export type PaymentCandidate = {
  id: number;
  txnDate: string;
  description: string | null;
  amount: number;
  currency: string;
  partyName: string | null;
  /** 與該期應收金額差多少（0 = 完全吻合）；已經分配過一部分的交易拿「還沒分配的」去比 */
  gap: number;
  /** 這筆已經分配出去的金額（收款分配，0043）；0 = 還沒分配 */
  allocated: number;
  /** 已經拆分給多個應收：不能再用「就是這筆」整筆綁，要走「分配收款」 */
  split: boolean;
};

/** 看板「登記收款」的候選交易：還沒綁到任何請款來源的收入。 */
const PAYMENT_MATCH_LIMIT = 8;

/**
 * 找出可能就是這一期收款的既有交易。
 *
 * 只看「收入、尚未綁到任何請款項目或訂閱期別、同幣別」的交易 —— 已經綁走的
 * 再列出來只會讓人重複綁。排序把同一個客戶、金額最接近的放前面；金額差距不設
 * 硬門檻，因為部分收款、扣手續費、匯差都會讓數字對不齊，讓人自己判斷比較準。
 */
export async function suggestPaymentMatches(input: {
  expected: number;
  currency: string;
  customerPartyId: number | null;
}): Promise<PaymentCandidate[]> {
  const { orgId } = await requireOrg();
  const rows = await getDb()
    .select({
      id: transactions.id,
      txnDate: transactions.txnDate,
      description: transactions.description,
      amount: transactions.amount,
      currency: transactions.currency,
      partyId: transactions.partyId,
      partyName: parties.name,
      contractId: transactions.contractId,
      subscriptionId: transactions.subscriptionId,
      subscriptionPeriod: transactions.subscriptionPeriod,
      billingItemId: transactions.billingItemId,
    })
    .from(transactions)
    .leftJoin(parties, eq(parties.id, transactions.partyId))
    .where(
      and(
        eq(transactions.organizationId, orgId),
        eq(transactions.type, "income"),
        eq(transactions.currency, input.currency),
        isNull(transactions.deletedAt),
        // 兩種：(1) 還沒綁請款項目／訂閱期別（只綁合約的也算；只分配給合約的也不算綁走）；
        // (2) 已經分配過、但還有沒分出去的錢。
        sql`(
          (${transactions.billingItemId} is null and ${transactions.subscriptionId} is null
            and not exists (select 1 from ${paymentAllocations} a
              where a.transaction_id = ${transactions.id} and a.target_type <> 'contract')
            and (select count(*) from ${paymentAllocations} a where a.transaction_id = ${transactions.id}) <= 1)
          or (exists (select 1 from ${paymentAllocations} a where a.transaction_id = ${transactions.id})
            and (select sum(a.amount) from ${paymentAllocations} a
              where a.transaction_id = ${transactions.id}) < ${transactions.amount})
        )`,
      ),
    )
    .orderBy(desc(transactions.txnDate))
    .limit(200);

  const allocRows =
    rows.length === 0
      ? []
      : await getDb()
          .select()
          .from(paymentAllocations)
          .where(
            and(
              eq(paymentAllocations.organizationId, orgId),
              inArray(
                paymentAllocations.transactionId,
                rows.map((r) => r.id),
              ),
            ),
          );
  const byTxn = new Map<number, AllocationInput[]>();
  for (const a of allocRows) {
    const list = byTxn.get(a.transactionId) ?? [];
    list.push(allocationInputOfRow(a));
    byTxn.set(a.transactionId, list);
  }
  const shaped = rows.map((r) => {
    const allocs = byTxn.get(r.id) ?? [];
    const amount = Number(r.amount);
    const split =
      allocs.length > 0 &&
      !isLegacyMirror(
        {
          amount,
          contractId: r.contractId,
          subscriptionId: r.subscriptionId,
          subscriptionPeriod: r.subscriptionPeriod,
          billingItemId: r.billingItemId,
        },
        allocs,
      );
    const allocated = split ? Math.round(allocs.reduce((s, a) => s + a.amount, 0) * 100) / 100 : 0;
    return { ...r, amount, allocated, split, open: Math.round((amount - allocated) * 100) / 100 };
  });

  const samePartyRank = (partyId: number | null) =>
    input.customerPartyId != null && partyId === input.customerPartyId ? 0 : 1;

  return shaped
    .sort(
      (a, b) =>
        samePartyRank(a.partyId) - samePartyRank(b.partyId) ||
        Math.abs(a.open - input.expected) - Math.abs(b.open - input.expected),
    )
    .slice(0, PAYMENT_MATCH_LIMIT)
    .map((r) => ({
      id: r.id,
      txnDate: r.txnDate,
      description: r.description,
      amount: r.amount,
      currency: r.currency,
      partyName: r.partyName,
      gap: Math.round(Math.abs(r.open - input.expected) * 100) / 100,
      allocated: r.allocated,
      split: r.split,
    }));
}

function allocationInputOfRow(a: typeof paymentAllocations.$inferSelect): AllocationInput {
  let target: AllocationTarget;
  if (a.targetType === "subscription_period") {
    target = { type: "subscription_period", subscriptionId: a.subscriptionId ?? 0, period: a.subscriptionPeriod ?? "" };
  } else if (a.targetType === "billing_item") {
    target = { type: "billing_item", billingItemId: a.billingItemId ?? 0 };
  } else {
    target = { type: "contract", contractId: a.contractId ?? 0 };
  }
  return { target, amount: Number(a.amount), fee: Number(a.fee), note: a.note };
}

type PaymentLinkCtx = { db: ReturnType<typeof getDb>; orgId: string; source: "billing_board" };

/**
 * linkPaymentToBillingRow 的請款項分支（key `bi:<id>`）。從主函式抽出來降低
 * cognitive complexity（Sonar S3776），行為不變。
 */
async function linkPaymentToBillingItem(
  ctx: PaymentLinkCtx,
  rowKey: string,
  txn: { partyId: number | null },
  transactionId: number,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const tRec = await getTranslations("lib");
  const { db, orgId } = ctx;
  const itemId = Number(rowKey.slice(3));
  if (!Number.isFinite(itemId)) return { ok: false, error: t("validation.invalidItemCode") };
  const [item] = await db
    .select({ id: billingItems.id, customerPartyId: billingItems.customerPartyId })
    .from(billingItems)
    .where(
      and(
        eq(billingItems.organizationId, orgId),
        eq(billingItems.id, itemId),
        isNull(billingItems.deletedAt),
      ),
    )
    .limit(1);
  if (!item) return { ok: false, error: t("notFound.billingItem") };

  // 合約、專案由連結層從請款項繼承（交易上已經有值的不覆蓋，人填的優先）；
  // 請款項的 paid_on 也由連結層補上。對象還空著就用請款項的客戶。
  await updateTransactionLinked(ctx, transactionId, {
    billingItemId: itemId,
    ...(txn.partyId == null ? { partyId: item.customerPartyId } : {}),
  });
  await logWeb(orgId, "update", "billing_item", itemId, tRec("activity.paymentMatched", { id: transactionId }));
  return { ok: true };
}

/**
 * linkPaymentToBillingRow 的訂閱期別分支（key `sub:<subscriptionId>:<periodStart>`）。
 * 同樣是為了 Sonar S3776 抽出來的，行為不變。
 */
async function linkPaymentToSubscriptionPeriod(
  ctx: PaymentLinkCtx,
  rowKey: string,
  txn: { partyId: number | null },
  transactionId: number,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  const tRec = await getTranslations("lib");
  const { db, orgId } = ctx;
  const [, rawId, periodStart] = rowKey.split(":");
  const subscriptionId = Number(rawId);
  if (!Number.isFinite(subscriptionId) || !periodStart) {
    return { ok: false, error: t("validation.invalidPeriodCode") };
  }
  const [sub] = await db
    .select({ customerPartyId: subscriptions.customerPartyId })
    .from(subscriptions)
    .where(
      and(eq(subscriptions.organizationId, orgId), eq(subscriptions.id, subscriptionId)),
    )
    .limit(1);
  if (!sub) return { ok: false, error: t("notFound.subscription") };
  // 訂閱的合約與專案由連結層繼承（以前只補專案、漏了合約）。
  await updateTransactionLinked(ctx, transactionId, {
    subscriptionId,
    subscriptionPeriod: periodStart,
    ...(txn.partyId == null ? { partyId: sub.customerPartyId } : {}),
  });
  await logWeb(
    orgId,
    "update",
    "subscription",
    subscriptionId,
    tRec("activity.paymentMatchedPeriod", { period: periodStart, id: transactionId }),
  );
  revalidatePath("/dashboard/subscriptions");
  return { ok: true };
}

/**
 * 把一筆既有交易認列為某一期的收款。
 *
 * 綁定後「已收多少」由交易金額自動算出（見 queries 的 billingItemPaidById），
 * 所以這裡只寫關聯與 paid_on，不去改任何金額欄位。
 */
export async function linkPaymentToBillingRow(
  rowKey: string,
  transactionId: number,
): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const [txn] = await db
      .select({ id: transactions.id, partyId: transactions.partyId })
      .from(transactions)
      .where(
        and(
          eq(transactions.organizationId, orgId),
          eq(transactions.id, transactionId),
          isNull(transactions.deletedAt),
        ),
      )
      .limit(1);
    if (!txn) return { ok: false, error: t("notFound.transaction") };
    // 收款分配（0043）：舊綁定的鏡像先拿掉，下面寫的綁定欄位才會生效；真的拆分過的就不能整筆綁。
    if ((await releaseLegacyMirror(db, orgId, transactionId)) > 0) {
      const tA = await getTranslations("allocations");
      return { ok: false, error: tA("error.splitTransaction") };
    }
    const ctx = { db, orgId, source: "billing_board" as const };

    let res: ActionState;
    if (rowKey.startsWith("bi:")) res = await linkPaymentToBillingItem(ctx, rowKey, txn, transactionId);
    else if (rowKey.startsWith("sub:")) res = await linkPaymentToSubscriptionPeriod(ctx, rowKey, txn, transactionId);
    else res = { ok: false, error: t("validation.unrecognizedItem") };
    if (!res.ok) return res;

    revalidateBilling();
    revalidatePath("/dashboard/transactions");
    await syncCalendarBestEffort(orgId);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.match") };
  }
}

// ---- 收款分配（migrations/0043）：一筆入帳分給多個應收、吸收手續費 ----

/** Sheet 上一列分配（目標用 targetKey：`sub:<id>:<period>`／`bi:<id>`／`c:<id>`）。 */
export type AllocationLineInput = { key: string; amount: number; fee: number; note?: string | null };

/** 可以分配的應收。outstanding 不算這筆交易自己已經分給它的（編輯時才看得出還差多少）。 */
export type AllocationTargetOption = {
  key: string;
  kind: AllocationTargetType;
  label: string;
  customerName: string | null;
  /** 跟這筆交易同一個客戶 */
  sameCustomer: boolean;
  /** 含稅應收 − 其他交易已收；合約金額未定為 null */
  outstanding: number | null;
  /** 這筆交易目前就分給它 */
  current: boolean;
};

export type AllocationEditorData = {
  txn: {
    id: number;
    txnDate: string;
    description: string | null;
    amount: number;
    currency: string;
    partyName: string | null;
  };
  /** 目前的有效分配；沒有分配列時是舊綁定退回的那一列（儲存後就變成分配列） */
  lines: AllocationLineInput[];
  /** 目前是不是真的有分配列（false＝照舊的單一綁定在算） */
  hasStoredAllocations: boolean;
  targets: AllocationTargetOption[];
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** 算可選應收時共用的脈絡：這筆交易的幣別、客戶、自己已經分出去的、目前分給哪些目標。 */
type TargetContext = {
  currency: string;
  partyId: number | null;
  own: Map<string, number>;
  currentKeys: Set<string>;
};

function effectiveLines(effective: Awaited<ReturnType<typeof listEffectiveAllocations>>): AllocationLineInput[] {
  const lines: AllocationLineInput[] = [];
  for (const r of effective) {
    const key = effectiveRowKey(r);
    if (key) lines.push({ key, amount: r.amount, fee: r.fee, note: r.note });
  }
  return lines;
}

/** 請款看板上同幣別、還沒收齊（或目前就分給它）的請款項目與訂閱期別。 */
function boardTargets(
  board: Awaited<ReturnType<typeof listBillingBoard>>,
  ctx: TargetContext,
): AllocationTargetOption[] {
  const out: AllocationTargetOption[] = [];
  for (const r of board) {
    if (r.currency.trim() !== ctx.currency) continue;
    const outstanding = round2(r.expected - r.paid + (ctx.own.get(r.key) ?? 0));
    if (outstanding <= 0 && !ctx.currentKeys.has(r.key)) continue;
    out.push({
      key: r.key,
      kind: r.source === "billing_item" ? "billing_item" : "subscription_period",
      label: r.title,
      customerName: r.customerName,
      sameCustomer: ctx.partyId != null && r.customerPartyId === ctx.partyId,
      outstanding,
      current: ctx.currentKeys.has(r.key),
    });
  }
  return out;
}

/** 合約還開著嗎：金額未定時看狀態，有金額就看還差多少。 */
function contractIsOpen(outstanding: number | null, status: string): boolean {
  if (outstanding == null) return status === "active" || status === "draft";
  return outstanding > 0;
}

/** 同幣別、沒取消、還開著（或目前就分給它）的合約。 */
function contractTargets(
  contractRows: Awaited<ReturnType<typeof listContracts>>,
  ctx: TargetContext,
): AllocationTargetOption[] {
  const out: AllocationTargetOption[] = [];
  for (const c of contractRows) {
    if (c.currency.trim() !== ctx.currency || c.status === "cancelled") continue;
    const key = `c:${c.id}`;
    const outstanding = c.remaining == null ? null : round2(c.remaining + (ctx.own.get(key) ?? 0));
    if (!contractIsOpen(outstanding, c.status) && !ctx.currentKeys.has(key)) continue;
    out.push({
      key,
      kind: "contract",
      label: c.title,
      customerName: c.customerName,
      sameCustomer: ctx.partyId != null && c.customerPartyId === ctx.partyId,
      outstanding,
      current: ctx.currentKeys.has(key),
    });
  }
  return out;
}

/** 目前分給的在前，再來同客戶，然後依客戶名、標題排。 */
function compareTargets(a: AllocationTargetOption, b: AllocationTargetOption): number {
  return (
    Number(b.current) - Number(a.current) ||
    Number(b.sameCustomer) - Number(a.sameCustomer) ||
    (a.customerName ?? "").localeCompare(b.customerName ?? "") ||
    a.label.localeCompare(b.label)
  );
}

/** 打開「分配收款」Sheet 時載入：交易、目前的分配、可以選的應收（同客戶在前）。 */
export async function loadAllocationEditor(
  transactionId: number,
): Promise<{ ok: true; data: AllocationEditorData } | { ok: false; error: string }> {
  const t = await getTranslations("allocations");
  try {
    const { orgId } = await requireOrg();
    const db = getDb();
    const [txn] = await db
      .select({
        id: transactions.id,
        type: transactions.type,
        txnDate: transactions.txnDate,
        description: transactions.description,
        amount: transactions.amount,
        currency: transactions.currency,
        partyId: transactions.partyId,
        partyName: parties.name,
      })
      .from(transactions)
      .leftJoin(parties, eq(parties.id, transactions.partyId))
      .where(
        and(
          eq(transactions.organizationId, orgId),
          eq(transactions.id, transactionId),
          isNull(transactions.deletedAt),
        ),
      )
      .limit(1);
    if (!txn) return { ok: false, error: t("error.transactionNotFound") };
    if (txn.type !== "income") return { ok: false, error: t("error.notIncome") };
    const currency = txn.currency.trim();

    const [effective, board, contractRows] = await Promise.all([
      listEffectiveAllocations(orgId, { transactionId }, db),
      listBillingBoard(orgId, { includeAllHistory: true }),
      listContracts(orgId),
    ]);

    const lines = effectiveLines(effective);
    // 這筆交易自己已經分給各目標的（含手續費）：算「還差多少」時要加回去。
    const ctx: TargetContext = {
      currency,
      partyId: txn.partyId,
      own: new Map(lines.map((l) => [l.key, round2(l.amount + l.fee)])),
      currentKeys: new Set(lines.map((l) => l.key)),
    };
    const targets = [...boardTargets(board, ctx), ...contractTargets(contractRows, ctx)];
    targets.sort(compareTargets);

    return {
      ok: true,
      data: {
        txn: {
          id: txn.id,
          txnDate: txn.txnDate,
          description: txn.description,
          amount: Number(txn.amount),
          currency,
          partyName: txn.partyName,
        },
        lines,
        hasStoredAllocations: effective.some((r) => r.source === "allocation"),
        targets,
      },
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("sheet.loadFailed") };
  }
}

function effectiveRowKey(r: {
  targetType: AllocationTargetType;
  subscriptionId: number | null;
  subscriptionPeriod: string | null;
  billingItemId: number | null;
  contractId: number | null;
}): string | null {
  if (r.targetType === "subscription_period" && r.subscriptionId != null && r.subscriptionPeriod) {
    return targetKey({ type: "subscription_period", subscriptionId: r.subscriptionId, period: r.subscriptionPeriod });
  }
  if (r.targetType === "billing_item" && r.billingItemId != null) {
    return targetKey({ type: "billing_item", billingItemId: r.billingItemId });
  }
  if (r.targetType === "contract" && r.contractId != null) {
    return targetKey({ type: "contract", contractId: r.contractId });
  }
  return null;
}

/**
 * 整組替換一筆 income 交易的收款分配（org 內）。空陣列＝清除，退回舊的單一綁定。
 * 檢查與寫入都在 src/db/allocations.ts 的 replaceTransactionAllocations（MCP 共用）。
 */
export async function setTransactionAllocations(
  transactionId: number,
  allocations: AllocationLineInput[],
): Promise<ActionState> {
  const t = await getTranslations("allocations");
  const tRec = await getTranslations("lib");
  try {
    const { orgId, userId } = await requireOrg();
    const inputs: AllocationInput[] = [];
    for (let i = 0; i < allocations.length; i++) {
      const a = allocations[i];
      const target = parseTargetKey(a.key);
      if (!target) return { ok: false, error: t("error.invalidTarget", { line: i + 1 }) };
      inputs.push({ target, amount: Number(a.amount), fee: Number(a.fee ?? 0), note: a.note ?? null });
    }
    const stored = await replaceTransactionAllocations(orgId, transactionId, inputs, userId);
    const fee = round2(stored.reduce((s, a) => s + a.fee, 0));
    await logWeb(
      orgId,
      "update",
      "transaction",
      transactionId,
      stored.length === 0
        ? tRec("activity.paymentAllocationCleared")
        : tRec("activity.paymentAllocated", { count: stored.length, fee: fee.toFixed(2) }),
    );
    revalidateBilling();
    revalidatePath("/dashboard/transactions");
    revalidatePath("/dashboard/subscriptions");
    revalidatePath("/dashboard/reports");
    revalidatePath("/dashboard");
    await syncCalendarBestEffort(orgId);
    return { ok: true };
  } catch (e) {
    if (e instanceof AllocationWriteError) {
      return { ok: false, error: t(`error.${e.code}`, { line: (e.index ?? 0) + 1 }) };
    }
    return { ok: false, error: e instanceof Error ? e.message : t("toast.saveFailed") };
  }
}

// ---- MCP / OAuth clients ----

/**
 * 撤銷「我自己」對某個 MCP 用戶端的授權：刪掉我發給它的 token 與我的同意紀錄。
 *
 * 刻意**不刪** oauth_application 那一列。OAuth client 是透過 Dynamic Client
 * Registration 註冊的，一個 client（ChatGPT、Claude…）註冊一次、所有使用者各自
 * 授權，刪掉註冊等於把整個部署上其他人的連線一起弄壞。
 *
 * 也刻意**不檢查組織角色**。這是個人授權，不是組織設定：一般成員本來就該能收回
 * 自己的連線，而管理員也不該有權收回別人的。where 條件同時帶 clientId 與自己的
 * userId，所以能撤銷的範圍就恰好是「自己的」。
 */
export async function revokeMcpClient(clientId: string): Promise<ActionState> {
  const t = await getTranslations("errors");
  try {
    const { userId } = await requireOrg();
    const db = getDb();
    await db
      .delete(oauthAccessToken)
      .where(
        and(eq(oauthAccessToken.clientId, clientId), eq(oauthAccessToken.userId, userId)),
      );
    await db
      .delete(oauthConsent)
      .where(and(eq(oauthConsent.clientId, clientId), eq(oauthConsent.userId, userId)));
    revalidatePath("/dashboard/settings/mcp");
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : t("failed.revoke") };
  }
}
