import { pgTable, check, bigint, text, boolean, char, numeric, timestamp, date, unique, integer, foreignKey, index, uniqueIndex, jsonb, smallint, primaryKey } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"



export const categories = pgTable("categories", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "categories_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	name: text().notNull(),
	kind: text().notNull(),
	isActive: boolean("is_active").default(true).notNull(),
	// 總帳科目（migrations/0044）。NULL = 用國家模組的預設對應（src/lib/ledger/jurisdictions）。
	glAccountId: bigint("gl_account_id", { mode: "number" }),
}, () => [
	check("chk_category_kind", sql`kind = ANY (ARRAY['income'::text, 'cogs'::text, 'expense'::text, 'non_operating'::text, 'transfer'::text, 'equity'::text])`),
]);

export const bankAccounts = pgTable("bank_accounts", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "bank_accounts_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	name: text().notNull(),
	kind: text().notNull(),
	currency: char({ length: 3 }).notNull(),
	openingBalance: numeric("opening_balance", { precision: 18, scale:  2 }).default('0').notNull(),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// 總帳（migrations/0044）。glAccountId NULL = 模組預設對應；ledgerScope = 'management' 的帳戶
	// 只進管理帳，政府帳上這側一律沖股東往來（docs/general-ledger.md）。
	glAccountId: bigint("gl_account_id", { mode: "number" }),
	ledgerScope: text("ledger_scope").default('government').notNull(),
});

export const invoices = pgTable("invoices", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "invoices_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	direction: text().notNull(),
	invoiceNumber: text("invoice_number"),
	invoiceDate: date("invoice_date"),
	counterpartyName: text("counterparty_name"),
	counterpartyTaxId: text("counterparty_tax_id"),
	amountNet: numeric("amount_net", { precision: 18, scale:  2 }),
	tax: numeric({ precision: 18, scale:  2 }),
	amountGross: numeric("amount_gross", { precision: 18, scale:  2 }),
	currency: char({ length: 3 }).default('TWD').notNull(),
	status: text().default('valid').notNull(),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// 對象／來源綁定（選填，migrations/0017）。counterparty_name 純文字保留不動，
	// 歷史資料與手 key 仍可用；有綁 party_id 時以 parties.name 為準。
	// FK 在 DB 端建立，這裡只放欄位避免與 parties / contracts 的宣告順序衝突。
	partyId: bigint("party_id", { mode: "number" }),
	contractId: bigint("contract_id", { mode: "number" }),
	billingItemId: bigint("billing_item_id", { mode: "number" }),
	// Simpany（外部發票系統）的開立狀態（migrations/0019）。Simpany 才是發票的真相
	// 來源，本系統只負責「該開什麼」與「開了沒」，差異用對帳頁呈現而非硬要同步。
	externalStatus: text("external_status").default('pending').notNull(),
	externalRef: text("external_ref"),
	// Simpany API 同步 / 開立（migrations/0025）。external_ref 仍是發票號碼；external_id 是
	// Simpany 的 R… id（取明細、作廢要用）。amount_gross 是發票上的台幣金額，外幣收款的
	// 換算依據另存 foreign_* 與 exchange_rate（水單匯率）。
	taxTreatment: text("tax_treatment").default('taxable').notNull(),
	zeroRateReason: text("zero_rate_reason"),
	exchangeRate: numeric("exchange_rate", { precision: 12, scale: 6 }),
	foreignCurrency: text("foreign_currency"),
	foreignAmount: numeric("foreign_amount", { precision: 14, scale: 2 }),
	invoiceType: text("invoice_type"),
	externalId: text("external_id"),
	voidedAt: timestamp("voided_at", { withTimezone: true, mode: 'string' }),
	voidReason: text("void_reason"),
	buyerEmails: text("buyer_emails").array(),
	// 訂閱期別綁定（期別不物化，同 transactions.subscription_id / subscription_period）。
	// FK 在 DB 端建立，這裡只放欄位避免與 subscriptions 的宣告順序衝突。
	subscriptionId: bigint("subscription_id", { mode: "number" }),
	subscriptionPeriod: date("subscription_period"),
	externalSyncedAt: timestamp("external_synced_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	index("idx_invoice_party").using("btree", table.partyId.asc().nullsLast().op("int8_ops")),
	index("idx_invoice_billing_item").using("btree", table.billingItemId.asc().nullsLast().op("int8_ops")),
	index("idx_invoice_external_status").using("btree", table.organizationId.asc().nullsLast().op("text_ops"), table.externalStatus.asc().nullsLast().op("text_ops")).where(sql`deleted_at IS NULL`),
	check("chk_invoice_direction", sql`direction = ANY (ARRAY['issued'::text, 'received'::text])`),
	check("chk_invoice_status", sql`status = ANY (ARRAY['valid'::text, 'void'::text, 'allowance'::text])`),
	check("chk_invoice_external_status", sql`external_status = ANY (ARRAY['pending'::text, 'issued'::text, 'void'::text, 'n_a'::text])`),
	check("chk_invoice_tax_treatment", sql`tax_treatment = ANY (ARRAY['taxable'::text, 'zero_rated'::text, 'exempt'::text])`),
	check("chk_invoice_type", sql`invoice_type IS NULL OR invoice_type = ANY (ARRAY['B2B'::text, 'B2C'::text])`),
	uniqueIndex("uq_invoice_external_id").on(table.organizationId, table.externalId).where(sql`external_id IS NOT NULL`),
	index("idx_invoice_subscription").using("btree", table.subscriptionId.asc().nullsLast().op("int8_ops"), table.subscriptionPeriod.asc().nullsLast().op("date_ops")).where(sql`subscription_id IS NOT NULL`),
]);

export const employees = pgTable("employees", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "employees_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	name: text().notNull(),
	// 身分證字號密文（src/lib/crypto.ts encryptField，context 見 src/lib/field-contexts.ts）。
	// 讀取走 src/db/employee-accounts.ts 的 readNationalId。舊的明文欄位 national_id 已由
	// migrations/0035 移除。
	nationalIdEnc: text("national_id_enc"),
	employmentType: text("employment_type").default('full_time').notNull(),
	hasLaborInsurance: boolean("has_labor_insurance").default(true).notNull(),
	hasHealthInsurance: boolean("has_health_insurance").default(true).notNull(),
	hasPension: boolean("has_pension").default(true).notNull(),
	baseSalary: numeric("base_salary", { precision: 18, scale:  2 }),
	// 勞健保投保薪資（記錄保多少，先不試算保費）；是否有勞退看 hasPension
	laborInsuredSalary: numeric("labor_insured_salary", { precision: 18, scale: 2 }),
	healthInsuredSalary: numeric("health_insured_salary", { precision: 18, scale: 2 }),
	// 薪轉帳戶在 employee_bank_accounts（migrations/0024）；舊的明文 salary_account 已由 0035 移除。
	startDate: date("start_date"),
	endDate: date("end_date"),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// 基本聯絡資訊（migrations/0015）
	workEmail: text("work_email"),
	personalEmail: text("personal_email"),
	phone: text(),
	note: text(),
	// 選填綁定登入使用者（"user".id）。NULL = 純名冊紀錄，不強制 1:1。
	// FK 與 (org, user) 唯一索引在 DB 端（migrations/0015）建立，避免跨檔宣告順序衝突。
	userId: text("user_id"),
}, () => [
	check("chk_emp_type", sql`employment_type = ANY (ARRAY['full_time'::text, 'part_time'::text, 'freelancer'::text, 'contractor'::text])`),
]);

// ---- 員工收款帳戶（migrations/0024）：薪轉 / 報銷撥款匯入的帳戶，一位員工可有多個。
// 帳號只存密文（accountNumberEnc），列表一律用末 5 碼；完整帳號只在 owner/admin
// 明確「顯示完整帳號」時於 server 端解密，並寫入 activity_log。----
export const employeeBankAccounts = pgTable("employee_bank_accounts", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "employee_bank_accounts_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id"),
	employeeId: bigint("employee_id", { mode: "number" }).notNull(),
	kind: text().default('bank').notNull(),
	bankCode: text("bank_code"),
	branchCode: text("branch_code"),
	bankName: text("bank_name"),
	accountHolder: text("account_holder"),
	accountNumberEnc: text("account_number_enc").notNull(),
	accountLast5: text("account_last5").notNull(),
	currency: text().default('TWD').notNull(),
	label: text(),
	defaultForSalary: boolean("default_for_salary").default(false).notNull(),
	defaultForReimbursement: boolean("default_for_reimbursement").default(false).notNull(),
	isActive: boolean("is_active").default(true).notNull(),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	foreignKey({
			columns: [table.employeeId],
			foreignColumns: [employees.id],
			name: "employee_bank_accounts_employee_id_fkey"
		}),
	index("idx_emp_acct_employee").using("btree", table.employeeId.asc().nullsLast().op("int8_ops")).where(sql`deleted_at IS NULL`),
	index("idx_emp_acct_org").using("btree", table.organizationId.asc().nullsLast().op("text_ops")).where(sql`deleted_at IS NULL`),
	uniqueIndex("uq_emp_acct_default_salary").using("btree", table.employeeId.asc().nullsLast().op("int8_ops")).where(sql`default_for_salary AND deleted_at IS NULL`),
	uniqueIndex("uq_emp_acct_default_reimbursement").using("btree", table.employeeId.asc().nullsLast().op("int8_ops")).where(sql`default_for_reimbursement AND deleted_at IS NULL`),
	check("chk_emp_acct_kind", sql`kind = ANY (ARRAY['bank'::text, 'wise'::text, 'other'::text])`),
	check("chk_emp_acct_bank_code", sql`((kind <> 'bank'::text) OR (bank_code IS NOT NULL)) AND ((bank_code IS NULL) OR (bank_code ~ '^[0-9]{3}$'::text))`),
	check("chk_emp_acct_branch_code", sql`(branch_code IS NULL) OR (branch_code ~ '^[0-9]{4}$'::text)`),
	check("chk_emp_acct_last5", sql`(char_length(account_last5) >= 1) AND (char_length(account_last5) <= 5)`),
	check("chk_emp_acct_currency", sql`currency ~ '^[A-Z]{3}$'::text`),
]);

export const payrollRuns = pgTable("payroll_runs", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "payroll_runs_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	periodYear: integer("period_year").notNull(),
	periodMonth: integer("period_month").notNull(),
	payDate: date("pay_date"),
	status: text().default('draft').notNull(),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_run_period").on(table.organizationId, table.periodYear, table.periodMonth),
	check("chk_run_status", sql`status = ANY (ARRAY['draft'::text, 'finalized'::text, 'paid'::text])`),
]);

export const payslips = pgTable("payslips", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "payslips_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	payrollRunId: bigint("payroll_run_id", { mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	employeeId: bigint("employee_id", { mode: "number" }).notNull(),
	taxableTotal: numeric("taxable_total", { precision: 18, scale:  2 }).default('0').notNull(),
	nontaxableTotal: numeric("nontaxable_total", { precision: 18, scale:  2 }).default('0').notNull(),
	deductionTotal: numeric("deduction_total", { precision: 18, scale:  2 }).default('0').notNull(),
	netPay: numeric("net_pay", { precision: 18, scale:  2 }).default('0').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	paidTransactionId: bigint("paid_transaction_id", { mode: "number" }),
	note: text(),
	// 薪資匯入的員工帳戶（migrations/0024），選填
	paidToAccountId: bigint("paid_to_account_id", { mode: "number" }),
}, (table) => [
	index("idx_payslip_paid_to").using("btree", table.paidToAccountId.asc().nullsLast().op("int8_ops")),
	foreignKey({
			columns: [table.paidToAccountId],
			foreignColumns: [employeeBankAccounts.id],
			name: "payslips_paid_to_account_id_fkey"
		}),
	foreignKey({
			columns: [table.payrollRunId],
			foreignColumns: [payrollRuns.id],
			name: "payslips_payroll_run_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.employeeId],
			foreignColumns: [employees.id],
			name: "payslips_employee_id_fkey"
		}),
	foreignKey({
			columns: [table.paidTransactionId],
			foreignColumns: [transactions.id],
			name: "payslips_paid_transaction_id_fkey"
		}),
	unique("uq_payslip").on(table.payrollRunId, table.employeeId),
]);

export const payslipItems = pgTable("payslip_items", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "payslip_items_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	payslipId: bigint("payslip_id", { mode: "number" }).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	itemTypeId: bigint("item_type_id", { mode: "number" }),
	name: text().notNull(),
	direction: text().notNull(),
	isTaxable: boolean("is_taxable").notNull(),
	amount: numeric({ precision: 18, scale:  2 }).notNull(),
	hours: numeric({ precision: 8, scale:  2 }),
}, (table) => [
	foreignKey({
			columns: [table.payslipId],
			foreignColumns: [payslips.id],
			name: "payslip_items_payslip_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.itemTypeId],
			foreignColumns: [payrollItemTypes.id],
			name: "payslip_items_item_type_id_fkey"
		}),
	check("chk_psitem_direction", sql`direction = ANY (ARRAY['earning'::text, 'deduction'::text])`),
]);

export const payrollItemTypes = pgTable("payroll_item_types", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "payroll_item_types_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id"),
	name: text().notNull(),
	direction: text().notNull(),
	isTaxable: boolean("is_taxable").notNull(),
	isStatutory: boolean("is_statutory").default(false).notNull(),
	note: text(),
}, () => [
	check("chk_pit_direction", sql`direction = ANY (ARRAY['earning'::text, 'deduction'::text])`),
]);

export const parties = pgTable("parties", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "suppliers_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	name: text().notNull(),
	label: text().default('vendor').notNull(),
	taxId: text("tax_id"),
	defaultCurrency: char("default_currency", { length: 3 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	defaultAccountId: bigint("default_account_id", { mode: "number" }),
	typicalAmount: numeric("typical_amount", { precision: 18, scale:  2 }),
	contact: text(),
	note: text(),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// 頭像 / logo（migrations/0030）。key 一律 org 命名空間：orgs/<org>/parties/<id>/avatar-<ts>.<ext>；
	// 讀取走 /api/parties/[id]/avatar（驗證組織後才從 R2 串流）。avatarUpdatedAt 是網址的 cache buster。
	avatarR2Key: text("avatar_r2_key"),
	avatarUpdatedAt: timestamp("avatar_updated_at", { withTimezone: true, mode: 'string' }),
	// 別名（migrations/0033）：不分大小寫；以 * 結尾 = 前綴比對。比對邏輯在 src/lib/party-aliases.ts。
	aliases: text().array().default(sql`'{}'::text[]`).notNull(),
}, (table) => [
	foreignKey({
			columns: [table.defaultAccountId],
			foreignColumns: [bankAccounts.id],
			name: "suppliers_default_account_id_fkey"
		}),
	check("chk_supplier_type", sql`label = ANY (ARRAY['vendor'::text, 'customer'::text, 'gov'::text, 'other'::text])`),
	unique("parties_name_key").on(table.organizationId, table.name),
]);

export const transactions = pgTable("transactions", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "transactions_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	txnDate: date("txn_date").notNull(),
	description: text(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	categoryId: bigint("category_id", { mode: "number" }),
	amount: numeric({ precision: 18, scale:  2 }).notNull(),
	currency: char({ length: 3 }).notNull(),
	amountTwd: numeric("amount_twd", { precision: 18, scale:  2 }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	fromAccountId: bigint("from_account_id", { mode: "number" }),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	toAccountId: bigint("to_account_id", { mode: "number" }),
	book: text().default('both').notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	invoiceId: bigint("invoice_id", { mode: "number" }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	billedToCompanyTaxId: boolean("billed_to_company_tax_id").default(false).notNull(),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	partyId: bigint("party_id", { mode: "number" }),
	settleEmployeeId: bigint("settle_employee_id", { mode: "number" }),
	// 代墊人是公司（交易對象）時填這欄，跟 settleEmployeeId 二擇一（migrations/0036，chk_txn_settle_one）。
	settlePartyId: bigint("settle_party_id", { mode: "number" }),
	relatedToId: bigint("related_to_id", { mode: "number" }),
	type: text().default('expense').notNull(),
	// 專案標籤：vendor ≠ project，交易同時帶 party_id（廠商/客戶）與 project_id（專案）。
	// FK 在 DB 端（migrations/0003）建立，這裡只放欄位避免與 projects 的宣告順序衝突。
	projectId: bigint("project_id", { mode: "number" }),
	// 合約綁定（選填）：收款進度用 income 交易追蹤已收/未收；expense/advance 僅算成本。
	// FK 在 DB 端（migrations/0009）建立，這裡只放欄位避免宣告順序衝突。
	contractId: bigint("contract_id", { mode: "number" }),
	// 訂閱綁定（選填）：把週期性收款掛到某張 subscription 的「某一期」，對帳哪期已收/未收。
	// subscriptionPeriod = 該期起始日。FK 在 DB 端（migrations/0013）建立，這裡只放欄位。
	subscriptionId: bigint("subscription_id", { mode: "number" }),
	subscriptionPeriod: date("subscription_period"),
	// 請款項目綁定（選填）：把 income 交易掛到某一筆 billing_items，讓該期「已收多少」
	// 自動算出來。FK 在 DB 端（migrations/0017）建立，這裡只放欄位避免宣告順序衝突。
	billingItemId: bigint("billing_item_id", { mode: "number" }),
	// 撥款 / 薪資匯入的員工帳戶（migrations/0024），選填。與 fromAccountId（公司帳本帳戶）無關。
	settleToAccountId: bigint("settle_to_account_id", { mode: "number" }),
	// 外部來源（migrations/0026）：自動匯入的交易（Wise 同步）用 (org, source, ref) 去重，
	// 原始細節放 externalMeta，needsReview = 還沒有人確認過（指定分類後清掉）。
	externalSource: text("external_source"),
	externalRef: text("external_ref"),
	externalMeta: jsonb("external_meta").$type<Record<string, unknown>>(),
	needsReview: boolean("needs_review").default(false).notNull(),
	// 待連結（migrations/0041，src/lib/linking）：跟 needsReview（分類待確認）分開。
	// link_suggested / link_ambiguous / link_amount_mismatch / party_similar / link_skipped；NULL = 不用人看。
	reviewReason: text("review_reason"),
	linkCandidates: jsonb("link_candidates").$type<Record<string, unknown>>(),
	// 這筆支出屬於哪個廠商計費帳戶（固定支出）。FK 在 DB 端（migrations/0041）。
	vendorBillingAccountId: bigint("vendor_billing_account_id", { mode: "number" }),
	// 銀行自己的備註原文與交易參考號（migrations/0049）。bankMemo 跟 description（人寫的摘要）分開，
	// 匯入／AI 只補空的，不覆蓋。對帳單匯入見 src/lib/bank-import。
	bankMemo: text("bank_memo"),
	bankRef: text("bank_ref"),
}, (table) => [
	index("idx_txn_bank_ref").on(table.organizationId, table.bankRef).where(sql`bank_ref IS NOT NULL`),
	uniqueIndex("uq_txn_external_ref").on(table.organizationId, table.externalSource, table.externalRef).where(sql`external_ref IS NOT NULL`),
	index("idx_txn_needs_review").on(table.organizationId).where(sql`needs_review AND deleted_at IS NULL`),
	index("idx_txn_settle_to").using("btree", table.settleToAccountId.asc().nullsLast().op("int8_ops")),
	foreignKey({
			columns: [table.settleToAccountId],
			foreignColumns: [employeeBankAccounts.id],
			name: "transactions_settle_to_account_id_fkey"
		}),
	index("idx_txn_book").using("btree", table.book.asc().nullsLast().op("text_ops")),
	index("idx_txn_category").using("btree", table.categoryId.asc().nullsLast().op("int8_ops")),
	index("idx_txn_date").using("btree", table.txnDate.asc().nullsLast().op("date_ops")),
	index("idx_txn_from").using("btree", table.fromAccountId.asc().nullsLast().op("int8_ops")),
	index("idx_txn_supplier").using("btree", table.partyId.asc().nullsLast().op("int8_ops")),
	index("idx_txn_to").using("btree", table.toAccountId.asc().nullsLast().op("int8_ops")),
	index("idx_txn_settle").using("btree", table.settleEmployeeId.asc().nullsLast().op("int8_ops")),
	index("idx_txn_settle_party").using("btree", table.settlePartyId.asc().nullsLast().op("int8_ops")),
	index("idx_txn_related").using("btree", table.relatedToId.asc().nullsLast().op("int8_ops")),
	index("idx_txn_subscription").using("btree", table.subscriptionId.asc().nullsLast().op("int8_ops")),
	index("idx_txn_billing_item").using("btree", table.billingItemId.asc().nullsLast().op("int8_ops")),
	foreignKey({
			columns: [table.categoryId],
			foreignColumns: [categories.id],
			name: "transactions_category_id_fkey"
		}),
	foreignKey({
			columns: [table.fromAccountId],
			foreignColumns: [bankAccounts.id],
			name: "transactions_from_account_id_fkey"
		}),
	foreignKey({
			columns: [table.toAccountId],
			foreignColumns: [bankAccounts.id],
			name: "transactions_to_account_id_fkey"
		}),
	foreignKey({
			columns: [table.invoiceId],
			foreignColumns: [invoices.id],
			name: "transactions_invoice_id_fkey"
		}),
	foreignKey({
			columns: [table.partyId],
			foreignColumns: [parties.id],
			name: "transactions_supplier_id_fkey"
		}),
	foreignKey({
			columns: [table.settleEmployeeId],
			foreignColumns: [employees.id],
			name: "transactions_settle_employee_id_fkey"
		}),
	foreignKey({
			columns: [table.settlePartyId],
			foreignColumns: [parties.id],
			name: "transactions_settle_party_id_fkey"
		}),
	foreignKey({
			columns: [table.relatedToId],
			foreignColumns: [table.id],
			name: "transactions_related_to_id_fkey"
		}),
	check("chk_txn_book", sql`book = ANY (ARRAY['both'::text, 'internal'::text, 'external'::text])`),
	check("chk_txn_type", sql`type = ANY (ARRAY['expense'::text, 'income'::text, 'advance'::text, 'reimbursement'::text, 'transfer'::text])`),
	check("chk_txn_settle_one", sql`settle_employee_id IS NULL OR settle_party_id IS NULL`),
	check("chk_txn_external_ref_source", sql`external_ref IS NULL OR external_source IS NOT NULL`),
	check("chk_txn_review_reason", sql`review_reason IS NULL OR review_reason = ANY (ARRAY['link_suggested'::text, 'link_ambiguous'::text, 'link_amount_mismatch'::text, 'party_similar'::text, 'link_skipped'::text])`),
	index("idx_txn_review_reason").on(table.organizationId).where(sql`review_reason IS NOT NULL AND review_reason <> 'link_skipped' AND deleted_at IS NULL`),
]);

export const accountReconciliations = pgTable("account_reconciliations", {
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "account_reconciliations_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	// You can use { mode: "bigint" } if numbers are exceeding js number limitations
	accountId: bigint("account_id", { mode: "number" }).notNull(),
	asOfDate: date("as_of_date").notNull(),
	statementBalance: numeric("statement_balance", { precision: 18, scale:  2 }).notNull(),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	foreignKey({
			columns: [table.accountId],
			foreignColumns: [bankAccounts.id],
			name: "account_reconciliations_account_id_fkey"
		}),
	unique("uq_recon_account_date").on(table.accountId, table.asOfDate),
]);

export const documents = pgTable("documents", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "documents_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	docType: text("doc_type").notNull(),
	r2Key: text("r2_key").notNull(),
	fileName: text("file_name"),
	contentType: text("content_type"),
	sizeBytes: bigint("size_bytes", { mode: "number" }),
	transactionId: bigint("transaction_id", { mode: "number" }),
	invoiceId: bigint("invoice_id", { mode: "number" }),
	note: text(),
	// 發票細分：電子發票(electronic)會計師會自動看到;其他發票(paper，三聯式等)要主動通知
	invoiceKind: text("invoice_kind"),
	// 其他發票主動通知會計師的時間（null = 尚未通知）
	accountantNotifiedAt: timestamp("accountant_notified_at", { withTimezone: true, mode: 'string' }),
	uploadedAt: timestamp("uploaded_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// 誰、從哪個入口上傳（migrations/0042）。聊天收到的檔案先是 transaction_id／invoice_id 都 NULL 的
	// 「收件匣」列，按確認才掛上交易（src/db/chat.ts attachInboxDocuments）。FK 在 DB 端。
	uploadedBy: text("uploaded_by"),
	source: text(),
}, (table) => [
	index("idx_doc_txn").using("btree", table.transactionId.asc().nullsLast().op("int8_ops")),
	index("idx_doc_invoice").using("btree", table.invoiceId.asc().nullsLast().op("int8_ops")),
	foreignKey({
			columns: [table.transactionId],
			foreignColumns: [transactions.id],
			name: "documents_transaction_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.invoiceId],
			foreignColumns: [invoices.id],
			name: "documents_invoice_id_fkey"
		}).onDelete("set null"),
	unique("documents_r2_key_key").on(table.r2Key),
	check("chk_doc_type", sql`doc_type = ANY (ARRAY['receipt'::text, 'invoice'::text, 'vat_return_401'::text, 'withholding'::text, 'payroll'::text, 'contract'::text, 'other'::text])`),
	check("chk_doc_invoice_kind", sql`invoice_kind IS NULL OR invoice_kind = ANY (ARRAY['electronic'::text, 'paper'::text])`),
	check("chk_doc_source", sql`source IS NULL OR source = ANY (ARRAY['web'::text, 'line'::text, 'whatsapp'::text, 'mcp'::text])`),
	index("idx_doc_inbox").on(table.organizationId, table.uploadedAt).where(sql`transaction_id IS NULL AND invoice_id IS NULL AND deleted_at IS NULL`),
]);

// ---- 客戶營運（專案 / 訂閱 / 合約）----

export const projects = pgTable("projects", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "projects_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	name: text().notNull(),
	clientPartyId: bigint("client_party_id", { mode: "number" }),
	status: text().default('active').notNull(),
	description: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	foreignKey({
			columns: [table.clientPartyId],
			foreignColumns: [parties.id],
			name: "projects_client_party_id_fkey"
		}),
	check("chk_project_status", sql`status = ANY (ARRAY['active'::text, 'archived'::text])`),
]);

export const subscriptions = pgTable("subscriptions", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "subscriptions_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	customerPartyId: bigint("customer_party_id", { mode: "number" }).notNull(),
	projectId: bigint("project_id", { mode: "number" }),
	// 合約綁定（選填）：合約裡談好的週期性費用要能追回是哪張合約。一次性分期走
	// billing_items.contract_id，週期性月費走這裡。
	// FK 在 DB 端（migrations/0022）建立，這裡只放欄位避免與 contracts 的宣告順序衝突。
	contractId: bigint("contract_id", { mode: "number" }),
	name: text().notNull(),
	amount: numeric({ precision: 18, scale: 2 }).notNull(),
	currency: char({ length: 3 }).default('TWD').notNull(),
	intervalMonths: integer("interval_months").default(1).notNull(),
	startDate: date("start_date").notNull(),
	endDate: date("end_date"),
	status: text().default('active').notNull(),
	note: text(),
	// 營業稅別（migrations/0040）：NULL = 沿用（綁合約跟合約、否則組織預設），見 src/lib/tax-treatment.ts
	taxTreatment: text("tax_treatment"),
	amountBasis: text("amount_basis"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	foreignKey({
			columns: [table.customerPartyId],
			foreignColumns: [parties.id],
			name: "subscriptions_customer_party_id_fkey"
		}),
	foreignKey({
			columns: [table.projectId],
			foreignColumns: [projects.id],
			name: "subscriptions_project_id_fkey"
		}),
	check("chk_subscription_status", sql`status = ANY (ARRAY['active'::text, 'paused'::text, 'ended'::text])`),
]);

// 每期「應收金額」覆寫：同一張訂閱不同期別可有不同應收（如過渡期只收 2 個月）。
// 沒有覆寫的期別退回 subscriptions.amount。FK 在 DB 端（migrations/0014）建立。
export const subscriptionPeriods = pgTable("subscription_periods", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "subscription_periods_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id"),
	subscriptionId: bigint("subscription_id", { mode: "number" }).notNull(),
	periodStart: date("period_start").notNull(),
	// NULL = 沒有覆寫，退回 subscriptions.amount。0017 起本表也用來記「該期實際請款/
	// 開發票日」，那種列不見得有金額覆寫，故放寬為可 NULL。
	expectedAmount: numeric("expected_amount", { precision: 18, scale: 2 }),
	// 該期的實際動作（migrations/0017）：訂閱期別本身是即時算出來的，不物化成資料列，
	// 只有「人做了什麼」需要落地。
	dueDate: date("due_date"),
	billedOn: date("billed_on"),
	invoicedOn: date("invoiced_on"),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	index("idx_subscription_period_sub").using("btree", table.subscriptionId.asc().nullsLast().op("int8_ops")),
	uniqueIndex("uq_subscription_period").on(table.subscriptionId, table.periodStart).where(sql`deleted_at IS NULL`),
	foreignKey({
			columns: [table.subscriptionId],
			foreignColumns: [subscriptions.id],
			name: "subscription_periods_subscription_id_fkey"
		}),
]);

export const contracts = pgTable("contracts", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "contracts_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	organizationId: text("organization_id"),
	customerPartyId: bigint("customer_party_id", { mode: "number" }).notNull(),
	projectId: bigint("project_id", { mode: "number" }),
	title: text().notNull(),
	amount: numeric({ precision: 18, scale: 2 }),
	currency: char({ length: 3 }).default('TWD').notNull(),
	startDate: date("start_date"),
	endDate: date("end_date"),
	// 簽約日：合約成立的日期，與 start_date（服務期間起日）刻意分開 —— 常常先簽約、
	// 過一陣子才開始執行。migrations/0017。
	signedDate: date("signed_date"),
	// 付款條件：請款後幾天應收到款（月結 30 天 → 30）。NULL = 未約定，逾期改以
	// 該期的應請款日判斷。
	paymentTermsDays: integer("payment_terms_days"),
	status: text().default('active').notNull(),
	note: text(),
	fileUrl: text("file_url"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// ---- 請款計畫（migrations/0019）：合約存檔即展開成 billing_items。
	// 計畫只是產生器，展開後的實體列才是真相 —— 人改過的分期不會被計畫蓋掉，
	// 除非明確按「重新產生」。
	billingPlan: text("billing_plan"),
	installmentCount: integer("installment_count"),
	/** 各期百分比，逗號分隔（例 '30,40,30'）；NULL = 平均分攤 */
	installmentSplit: text("installment_split"),
	billingIntervalMonths: integer("billing_interval_months").default(1).notNull(),
	// 營業稅別（migrations/0040）：NULL = 沿用（綁合約跟合約、否則組織預設），見 src/lib/tax-treatment.ts
	taxTreatment: text("tax_treatment"),
	amountBasis: text("amount_basis"),
	dueRule: text("due_rule").default('signed_date').notNull(),
	/** day_of_month 為第幾個日曆日；business_day_of_month 為第幾個工作日 */
	dueDay: integer("due_day"),
}, (table) => [
	foreignKey({
			columns: [table.customerPartyId],
			foreignColumns: [parties.id],
			name: "contracts_customer_party_id_fkey"
		}),
	foreignKey({
			columns: [table.projectId],
			foreignColumns: [projects.id],
			name: "contracts_project_id_fkey"
		}),
	check("chk_contract_status", sql`status = ANY (ARRAY['draft'::text, 'active'::text, 'completed'::text, 'cancelled'::text])`),
	check("chk_contract_billing_plan", sql`billing_plan IS NULL OR billing_plan = ANY (ARRAY['single'::text, 'installments'::text, 'milestones'::text, 'subscription'::text])`),
	check("chk_contract_installment_count", sql`installment_count IS NULL OR (installment_count >= 1 AND installment_count <= 60)`),
	check("chk_contract_billing_interval", sql`billing_interval_months >= 1 AND billing_interval_months <= 12`),
	check("chk_contract_due_rule", sql`due_rule = ANY (ARRAY['signed_date'::text, 'day_of_month'::text, 'business_day_of_month'::text])`),
	check("chk_contract_due_day", sql`due_day IS NULL OR (due_day >= 1 AND due_day <= 31)`),
]);

// ---- 請款項目（migrations/0017）：一次性合約分期 / 專案里程碑 / 臨時請款。
// 0010_drop_receivables 指示日後的日期化應收要做成 contracts 的子表而非平行帳本；
// 本表遵守該精神，但因為也要涵蓋專案里程碑與無合約的臨時請款，故 contract_id 與
// project_id 皆可為 NULL，真正的不變式是「一定有客戶」（customer_party_id NOT NULL），
// 因為看板是以客戶為中心。
//
// 訂閱的期別不進本表 —— 它由 start_date + interval_months 即時算出（見 queries.ts
// 的 computeSubscriptionSchedule），物化會造成兩份狀態漂移。看板在 query 層合併。
export const billingItems = pgTable("billing_items", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "billing_items_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id"),
	customerPartyId: bigint("customer_party_id", { mode: "number" }).notNull(),
	contractId: bigint("contract_id", { mode: "number" }),
	projectId: bigint("project_id", { mode: "number" }),
	// 這一期的名稱，例如「簽約金」「期中款」「尾款」
	title: text().notNull(),
	amount: numeric({ precision: 18, scale: 2 }).notNull(),
	currency: char({ length: 3 }).default('TWD').notNull(),
	dueDate: date("due_date"),           // 應請款日
	billedOn: date("billed_on"),         // 實際請款日
	paidOn: date("paid_on"),             // 收款日（人工註記；實收金額以綁定的交易為準）
	invoicedOn: date("invoiced_on"),     // 開發票日
	needsInvoice: boolean("needs_invoice").default(true).notNull(),
	status: text().default('scheduled').notNull(),
	note: text(),
	// 營業稅別（migrations/0040）：NULL = 沿用（綁合約跟合約、否則組織預設），見 src/lib/tax-treatment.ts
	taxTreatment: text("tax_treatment"),
	amountBasis: text("amount_basis"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	index("idx_billing_item_org_due").using("btree", table.organizationId.asc().nullsLast().op("text_ops"), table.dueDate.asc().nullsLast().op("date_ops")).where(sql`deleted_at IS NULL`),
	index("idx_billing_item_contract").using("btree", table.contractId.asc().nullsLast().op("int8_ops")),
	index("idx_billing_item_project").using("btree", table.projectId.asc().nullsLast().op("int8_ops")),
	index("idx_billing_item_customer").using("btree", table.customerPartyId.asc().nullsLast().op("int8_ops")),
	foreignKey({
			columns: [table.customerPartyId],
			foreignColumns: [parties.id],
			name: "billing_items_customer_party_id_fkey"
		}),
	foreignKey({
			columns: [table.contractId],
			foreignColumns: [contracts.id],
			name: "billing_items_contract_id_fkey"
		}),
	foreignKey({
			columns: [table.projectId],
			foreignColumns: [projects.id],
			name: "billing_items_project_id_fkey"
		}),
	check("chk_billing_item_status", sql`status = ANY (ARRAY['scheduled'::text, 'billed'::text, 'paid'::text, 'cancelled'::text])`),
]);

// ---- 收款分配（migrations/0043）：一筆入帳分給多個應收，並記下吸收的手續費／匯差。
// 一列 = 這筆入帳分給某一個應收（訂閱期別／請款項目／合約）的金額；fee 不是錢，是「同意少收」。
// 有分配列的交易只看分配列，沒有的退回舊的單一綁定欄位（規則見 src/lib/payment-allocation.ts）。
// organization / user 的 FK 在 DB 端，這裡不宣告（auth-schema 另檔，避免循環 import）。
export const paymentAllocations = pgTable("payment_allocations", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "payment_allocations_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	transactionId: bigint("transaction_id", { mode: "number" }).notNull(),
	targetType: text("target_type").notNull(),
	subscriptionId: bigint("subscription_id", { mode: "number" }),
	subscriptionPeriod: date("subscription_period"),
	billingItemId: bigint("billing_item_id", { mode: "number" }),
	contractId: bigint("contract_id", { mode: "number" }),
	amount: numeric({ precision: 18, scale: 2 }).notNull(),
	fee: numeric({ precision: 18, scale: 2 }).default('0').notNull(),
	note: text(),
	createdByUserId: text("created_by_user_id"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("idx_allocation_txn").using("btree", table.transactionId.asc().nullsLast().op("int8_ops")),
	index("idx_allocation_sub").using("btree", table.subscriptionId.asc().nullsLast().op("int8_ops"), table.subscriptionPeriod.asc().nullsLast().op("date_ops")).where(sql`subscription_id IS NOT NULL`),
	index("idx_allocation_item").using("btree", table.billingItemId.asc().nullsLast().op("int8_ops")).where(sql`billing_item_id IS NOT NULL`),
	index("idx_allocation_contract").using("btree", table.contractId.asc().nullsLast().op("int8_ops")).where(sql`contract_id IS NOT NULL`),
	index("idx_allocation_org").using("btree", table.organizationId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.transactionId],
			foreignColumns: [transactions.id],
			name: "payment_allocations_transaction_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.subscriptionId],
			foreignColumns: [subscriptions.id],
			name: "payment_allocations_subscription_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.billingItemId],
			foreignColumns: [billingItems.id],
			name: "payment_allocations_billing_item_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.contractId],
			foreignColumns: [contracts.id],
			name: "payment_allocations_contract_id_fkey"
		}).onDelete("cascade"),
	check("chk_allocation_target", sql`(target_type = 'subscription_period' AND subscription_id IS NOT NULL AND subscription_period IS NOT NULL AND billing_item_id IS NULL AND contract_id IS NULL) OR (target_type = 'billing_item' AND billing_item_id IS NOT NULL AND subscription_id IS NULL AND subscription_period IS NULL AND contract_id IS NULL) OR (target_type = 'contract' AND contract_id IS NOT NULL AND subscription_id IS NULL AND subscription_period IS NULL AND billing_item_id IS NULL)`),
	check("chk_allocation_amounts", sql`amount >= 0 AND fee >= 0 AND amount + fee > 0`),
]);

// ---- 操作紀錄（audit log）：org 內誰對哪個 entity 做了 create/update/delete，
// web 與 OAuth MCP 都記錄，用來追查亂紀錄 / 亂刪除。----
export const activityLog = pgTable("activity_log", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "activity_log_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id"),
	actorUserId: text("actor_user_id"),
	actorEmail: text("actor_email"),
	actorName: text("actor_name"),
	channel: text().default('web').notNull(),
	action: text().notNull(),
	entityType: text("entity_type").notNull(),
	entityId: bigint("entity_id", { mode: "number" }),
	summary: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	// 復原（migrations/0045）：操作前後的資料（敏感欄位已遮罩）、對到的 entity_changes 區間、
	// 工具名稱、以及「這筆是復原哪一筆」。FK 在 DB 端，這裡不宣告（避免自我參照的型別循環）。
	before: jsonb(),
	after: jsonb(),
	changeId: bigint("change_id", { mode: "number" }),
	firstChangeId: bigint("first_change_id", { mode: "number" }),
	toolName: text("tool_name"),
	undoOf: bigint("undo_of", { mode: "number" }),
}, (table) => [
	index("idx_activity_change").on(table.changeId).where(sql`change_id IS NOT NULL`),
	index("idx_activity_undo_of").on(table.undoOf).where(sql`undo_of IS NOT NULL`),
	index("idx_activity_org_time").using("btree", table.organizationId.asc().nullsLast(), table.createdAt.desc()),
	check("chk_activity_channel", sql`channel = ANY (ARRAY['web'::text, 'mcp'::text, 'system'::text, 'ai'::text, 'api'::text, 'line'::text, 'whatsapp'::text])`),
	check("chk_activity_action", sql`action = ANY (ARRAY['create'::text, 'update'::text, 'delete'::text, 'read'::text])`),
]);

// ---- 資料列變動紀錄（migrations/0045）：trigger record_entity_change() 寫，app 只讀。
// before / after 是完整的 to_jsonb(OLD / NEW)（含密文欄位），只給復原用，畫面不直接顯示。----
export const entityChanges = pgTable("entity_changes", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "entity_changes_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id"),
	tableName: text("table_name").notNull(),
	rowId: bigint("row_id", { mode: "number" }).notNull(),
	op: text().notNull(),
	before: jsonb(),
	after: jsonb(),
	changedAt: timestamp("changed_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	txid: bigint({ mode: "number" }).notNull(),
}, (table) => [
	index("idx_entity_changes_row").on(table.tableName, table.rowId, table.id),
	index("idx_entity_changes_org").on(table.organizationId, table.id),
	check("chk_entity_change_op", sql`op = ANY (ARRAY['insert'::text, 'update'::text, 'delete'::text])`),
]);

// ---- 功能使用紀錄（migrations/0047，docs/usage-tracking.md）。
// 頁面載入與工具呼叫的用量統計，跟稽核用的 activity_log 分開；保留 180 天。----
export const usageEvents = pgTable("usage_events", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "usage_events_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id"),
	userId: text("user_id"),
	kind: text().notNull(),
	channel: text().notNull(),
	feature: text().notNull(),
	ok: boolean(),
	durationMs: integer("duration_ms"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("idx_usage_org_time").using("btree", table.organizationId.asc().nullsLast(), table.createdAt.desc()),
	index("idx_usage_user_time").using("btree", table.userId.asc().nullsLast(), table.createdAt.desc()),
	index("idx_usage_time").using("btree", table.createdAt.asc()),
	check("chk_usage_kind", sql`kind = ANY (ARRAY['page'::text, 'tool'::text])`),
	check("chk_usage_channel", sql`channel = ANY (ARRAY['web'::text, 'mcp'::text, 'api'::text, 'ai'::text, 'line'::text, 'whatsapp'::text])`),
	check("chk_usage_feature_len", sql`char_length(feature) <= 200`),
]);

// ---- Google 日曆同步（migrations/0018）。
// 事件寫進 Google 之後提醒由 Google 自己發，所以本專案沒有、也不需要 cron。----

// 每個組織一本專屬子日曆。OAuth token 存在 better-auth 的 account 表
// （provider id = 'google-calendar'），這裡不重複存。
export const calendarSettings = pgTable("calendar_settings", {
	organizationId: text("organization_id").primaryKey(),
	googleCalendarId: text("google_calendar_id"),
	// 用誰的授權推事件；該成員取消授權後同步會失敗，需重新連結。
	ownerUserId: text("owner_user_id"),
	reminderDays: integer("reminder_days").default(3).notNull(),
	enabled: boolean().default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, () => [
	check("chk_calendar_reminder_days", sql`reminder_days >= 0 AND reminder_days <= 60`),
]);

// ERP 的一列 ↔ Google 事件的對應，讓同步是冪等的（改日期 patch 同一顆事件，
// 不會每同步一次就多一顆）。content_hash 用來略過沒變動的列。
export const calendarEventLinks = pgTable("calendar_event_links", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "calendar_event_links_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	// 對應 BillingRow.key：'bi:<id>' 或 'sub:<id>:<periodStart>'
	itemKey: text("item_key").notNull(),
	kind: text().notNull(),
	googleEventId: text("google_event_id").notNull(),
	contentHash: text("content_hash").notNull(),
	syncedAt: timestamp("synced_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	uniqueIndex("uq_calendar_event").on(table.organizationId, table.itemKey, table.kind),
	index("idx_calendar_event_org").using("btree", table.organizationId.asc().nullsLast().op("text_ops")),
	check("chk_calendar_event_kind", sql`kind = ANY (ARRAY['due'::text, 'payment'::text, 'invoice'::text])`),
]);

// ---- 組織層級外部整合（migrations/0023；azure / gcp 由 0031 加入）。一列 = 一個組織的一個 provider，
// 框架在 src/lib/integrations。連接後預設關閉；中斷連接即刪列。----
// credentials_enc / token_cache_enc 是 src/lib/crypto.ts 的密文，絕不存明文、
// 絕不回傳給 client 或 MCP —— 讀取一律走 src/lib/integrations/store.ts。
export const orgIntegrations = pgTable("org_integrations", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "org_integrations_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	provider: text().notNull(),
	enabled: boolean().default(false).notNull(),
	status: text().default('connected').notNull(),
	// 非機密設定（公司 id、帳戶對應等）
	config: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
	credentialsEnc: text("credentials_enc"),
	tokenCacheEnc: text("token_cache_enc"),
	tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true, mode: 'string' }),
	lastSyncedAt: timestamp("last_synced_at", { withTimezone: true, mode: 'string' }),
	lastError: text("last_error"),
	lastErrorAt: timestamp("last_error_at", { withTimezone: true, mode: 'string' }),
	connectedByUserId: text("connected_by_user_id"),
	connectedAt: timestamp("connected_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_org_integration").on(table.organizationId, table.provider),
	check("chk_org_integration_provider", sql`provider = ANY (ARRAY['simpany'::text, 'wise'::text, 'azure'::text, 'gcp'::text, 'discord'::text])`),
	check("chk_org_integration_status", sql`status = ANY (ARRAY['connected'::text, 'needs_reauth'::text, 'error'::text])`),
]);

// ---- Simpany 開立前的預覽草稿（migrations/0025）。preview 寫一列，issue 只收 draft id，
// 確保「使用者看過的」就是「送出去的」。2 小時過期。----
export const invoiceDrafts = pgTable("invoice_drafts", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "invoice_drafts_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	createdByUserId: text("created_by_user_id"),
	payload: jsonb().$type<Record<string, unknown>>().notNull(),
	summary: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
	links: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
	status: text().default('pending').notNull(),
	issuedInvoiceId: bigint("issued_invoice_id", { mode: "number" }),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).default(sql`(now() + '02:00:00'::interval)`).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("idx_invoice_draft_org").using("btree", table.organizationId.asc().nullsLast().op("text_ops"), table.createdAt.desc().nullsFirst().op("timestamptz_ops")),
	foreignKey({
			columns: [table.issuedInvoiceId],
			foreignColumns: [invoices.id],
			name: "invoice_drafts_issued_invoice_id_fkey"
		}),
	check("chk_invoice_draft_status", sql`status = ANY (ARRAY['pending'::text, 'issued'::text, 'cancelled'::text, 'expired'::text])`),
]);

// ---- Simpany 薪資申報（migrations/0027，唯讀同步 → 欠薪對帳，src/lib/simpany-salary.ts）。
// 月份層級狀態一張、員工明細一張。⚠️ 不存身分證字號 / 地址 / 國籍。----
export const simpanySalaryForms = pgTable("simpany_salary_forms", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "simpany_salary_forms_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	year: integer().notNull(),
	month: integer().notNull(),
	// NULL = Simpany 那個月沒建表單
	simpanyFormId: bigint("simpany_form_id", { mode: "number" }),
	payday: date(),
	isSettled: boolean("is_settled").default(false).notNull(),
	employeeCount: integer("employee_count").default(0).notNull(),
	filedCount: integer("filed_count").default(0).notNull(),
	syncedAt: timestamp("synced_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_simpany_salary_form").on(table.organizationId, table.year, table.month),
	check("chk_simpany_salary_form_month", sql`(month >= 1) AND (month <= 12)`),
]);

export type SimpanySalaryItem = { name: string; type: string; amount: number };

export const simpanySalaryDeclarations = pgTable("simpany_salary_declarations", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "simpany_salary_declarations_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	year: integer().notNull(),
	month: integer().notNull(),
	simpanyFormId: bigint("simpany_form_id", { mode: "number" }),
	payday: date(),
	isSettled: boolean("is_settled").default(false).notNull(),
	simpanyEmployeeId: bigint("simpany_employee_id", { mode: "number" }).notNull(),
	employeeName: text("employee_name").notNull(),
	employeeId: bigint("employee_id", { mode: "number" }),
	isCompanyOwner: boolean("is_company_owner").default(false).notNull(),
	baseSalary: numeric("base_salary", { precision: 18, scale: 2 }),
	bonus: numeric({ precision: 18, scale: 2 }),
	grossDeclared: numeric("gross_declared", { precision: 18, scale: 2 }),
	netPay: numeric("net_pay", { precision: 18, scale: 2 }),
	laborInsPersonal: numeric("labor_ins_personal", { precision: 18, scale: 2 }),
	healthInsPersonal: numeric("health_ins_personal", { precision: 18, scale: 2 }),
	laborInsCompany: numeric("labor_ins_company", { precision: 18, scale: 2 }),
	healthInsCompany: numeric("health_ins_company", { precision: 18, scale: 2 }),
	employmentInsCompany: numeric("employment_ins_company", { precision: 18, scale: 2 }),
	items: jsonb().$type<SimpanySalaryItem[]>().default([]).notNull(),
	filed: boolean().default(false).notNull(),
	syncedAt: timestamp("synced_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_simpany_salary_decl").on(table.organizationId, table.year, table.month, table.simpanyEmployeeId),
	index("idx_simpany_salary_decl_employee").using("btree", table.employeeId.asc().nullsLast().op("int8_ops")).where(sql`employee_id IS NOT NULL`),
	foreignKey({
			columns: [table.employeeId],
			foreignColumns: [employees.id],
			name: "simpany_salary_declarations_employee_id_fkey"
		}).onDelete("set null"),
	check("chk_simpany_salary_decl_month", sql`(month >= 1) AND (month <= 12)`),
]);

// ---- Simpany 薪資申報寫入的草稿（migrations/0029，src/lib/simpany-payroll.ts）。
// 準備申報時把要 PUT 給 Simpany 的每份申報明細 body 原樣存起來；寫入只接受 draft id
// （看過的 = 送出的），2 小時過期。⚠️ 不存身分證字號 / 地址 / 國籍。----
export const simpanySalaryDrafts = pgTable("simpany_salary_drafts", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "simpany_salary_drafts_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	year: integer().notNull(),
	month: integer().notNull(),
	simpanyFormId: bigint("simpany_form_id", { mode: "number" }).notNull(),
	payday: date().notNull(),
	// { declarations: [{ declarationId, simpanyEmployeeId, name, isCompanyOwner, ownerFlagChange, body }], companyOwner }
	payload: jsonb().$type<Record<string, unknown>>().notNull(),
	// 給人看的預覽（每人應發 / 個人負擔 / 公司負擔 / 扣繳 / 實發、警示）
	summary: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
	// 寫入結果：written / failedStep / error / verification
	applyResult: jsonb("apply_result").$type<Record<string, unknown>>().default({}).notNull(),
	status: text().default('pending').notNull(),
	createdByUserId: text("created_by_user_id"),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).default(sql`(now() + '02:00:00'::interval)`).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	appliedAt: timestamp("applied_at", { withTimezone: true, mode: 'string' }),
	settledAt: timestamp("settled_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	index("idx_simpany_salary_draft_org_month").using("btree", table.organizationId.asc().nullsLast().op("text_ops"), table.year.asc().nullsLast().op("int4_ops"), table.month.asc().nullsLast().op("int4_ops"), table.createdAt.desc().nullsFirst().op("timestamptz_ops")),
	check("chk_simpany_salary_draft_status", sql`status = ANY (ARRAY['pending'::text, 'applied'::text, 'settled'::text, 'cancelled'::text, 'expired'::text])`),
	check("chk_simpany_salary_draft_month", sql`(month >= 1) AND (month <= 12)`),
]);

// ---- 廠商計費帳號追蹤（migrations/0031，src/lib/vendor-billing）。
// 付款方式 → 平台計費帳號 → 底下資源；雲端帳單先比對既有交易，不重複記帳。
// 每張表都有 organization_id；跨表參照的同組織驗證在 src/lib/vendor-billing/guards.ts。
// owner_user_id → "user"(id) 的 FK 在 DB 端建立（user 表在 auth-schema.ts）。----

export const paymentMethods = pgTable("payment_methods", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "payment_methods_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	kind: text().notNull(),
	label: text().notNull(),
	brand: text(),
	// 只存末四碼，絕不存完整卡號
	last4: char({ length: 4 }),
	expiryMonth: smallint("expiry_month"),
	expiryYear: smallint("expiry_year"),
	holderName: text("holder_name"),
	settlesFromAccountId: bigint("settles_from_account_id", { mode: "number" }),
	source: text().default('manual').notNull(),
	externalRef: text("external_ref"),
	isActive: boolean("is_active").default(true).notNull(),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	index("idx_payment_method_org").using("btree", table.organizationId.asc().nullsLast().op("text_ops")).where(sql`deleted_at IS NULL`),
	uniqueIndex("uq_payment_method_external_ref").on(table.organizationId, table.source, table.externalRef).where(sql`external_ref IS NOT NULL`),
	foreignKey({
			columns: [table.settlesFromAccountId],
			foreignColumns: [bankAccounts.id],
			name: "payment_methods_settles_from_account_id_fkey"
		}).onDelete("set null"),
	check("chk_payment_method_kind", sql`kind = ANY (ARRAY['card'::text, 'reseller_invoice'::text, 'bank_transfer'::text, 'wise_card'::text, 'other'::text])`),
	check("chk_payment_method_source", sql`source = ANY (ARRAY['manual'::text, 'azure'::text])`),
	check("chk_payment_method_last4", sql`(last4 IS NULL) OR (last4 ~ '^[0-9]{4}$'::text)`),
	check("chk_payment_method_expiry_month", sql`(expiry_month IS NULL) OR ((expiry_month >= 1) AND (expiry_month <= 12))`),
	check("chk_payment_method_expiry_year", sql`(expiry_year IS NULL) OR ((expiry_year >= 2000) AND (expiry_year <= 2100))`),
	check("chk_payment_method_external_ref", sql`(external_ref IS NULL) OR (source <> 'manual'::text)`),
]);

export const vendorBillingAccounts = pgTable("vendor_billing_accounts", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "vendor_billing_accounts_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	partyId: bigint("party_id", { mode: "number" }),
	provider: text().notNull(),
	externalId: text("external_id"),
	displayName: text("display_name").notNull(),
	paymentMethodId: bigint("payment_method_id", { mode: "number" }),
	ownerUserId: text("owner_user_id"),
	source: text().default('manual').notNull(),
	status: text().default('active').notNull(),
	ledgerMode: text("ledger_mode").default('match_only').notNull(),
	lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true, mode: 'string' }),
	lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: 'string' }),
	// { masterBillingAccount, currency, reseller, billingAccountId … }
	meta: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	// 固定支出（migrations/0041，原本的 recurring_expenses）：一個廠商計費帳戶就是一筆固定支出。
	// schedule NULL = 不提醒；fixed = 依 anchorDate 每 intervalMonths 個月；usage = 用量計費每月扣。
	schedule: text(),
	anchorDate: date("anchor_date"),
	intervalMonths: integer("interval_months").default(1).notNull(),
	expectedAmount: numeric("expected_amount", { precision: 18, scale: 2 }),
	currency: char({ length: 3 }),
	billingUrl: text("billing_url"),
}, (table) => [
	check("chk_vendor_billing_account_schedule", sql`schedule IS NULL OR schedule = ANY (ARRAY['fixed'::text, 'usage'::text])`),
	check("chk_vendor_billing_account_anchor", sql`schedule IS DISTINCT FROM 'fixed' OR anchor_date IS NOT NULL`),
	check("chk_vendor_billing_account_interval", sql`interval_months >= 1 AND interval_months <= 36`),
	index("idx_vendor_billing_account_org").using("btree", table.organizationId.asc().nullsLast().op("text_ops")).where(sql`deleted_at IS NULL`),
	index("idx_vendor_billing_account_payment_method").using("btree", table.paymentMethodId.asc().nullsLast().op("int8_ops")).where(sql`payment_method_id IS NOT NULL`),
	index("idx_vendor_billing_account_party").using("btree", table.partyId.asc().nullsLast().op("int8_ops")).where(sql`party_id IS NOT NULL`),
	uniqueIndex("uq_vendor_billing_account_external").on(table.organizationId, table.provider, table.externalId).where(sql`external_id IS NOT NULL`),
	foreignKey({
			columns: [table.partyId],
			foreignColumns: [parties.id],
			name: "vendor_billing_accounts_party_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.paymentMethodId],
			foreignColumns: [paymentMethods.id],
			name: "vendor_billing_accounts_payment_method_id_fkey"
		}).onDelete("set null"),
	check("chk_vendor_billing_account_provider", sql`provider = ANY (ARRAY['azure'::text, 'gcp'::text, 'aws'::text, 'cloudflare'::text, 'other'::text])`),
	check("chk_vendor_billing_account_source", sql`source = ANY (ARRAY['manual'::text, 'synced'::text])`),
	check("chk_vendor_billing_account_status", sql`status = ANY (ARRAY['active'::text, 'closed'::text, 'missing'::text])`),
	check("chk_vendor_billing_account_ledger_mode", sql`ledger_mode = ANY (ARRAY['match_only'::text, 'create_unmatched'::text])`),
	check("chk_vendor_billing_account_synced_external_id", sql`(source = 'manual'::text) OR (external_id IS NOT NULL)`),
]);

export const vendorBillingResources = pgTable("vendor_billing_resources", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "vendor_billing_resources_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	billingAccountId: bigint("billing_account_id", { mode: "number" }).notNull(),
	kind: text().notNull(),
	externalId: text("external_id").notNull(),
	name: text(),
	labels: jsonb().$type<Record<string, string>>().default({}).notNull(),
	status: text().default('active').notNull(),
	lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_vendor_billing_resource").on(table.billingAccountId, table.externalId),
	index("idx_vendor_billing_resource_org").using("btree", table.organizationId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.billingAccountId],
			foreignColumns: [vendorBillingAccounts.id],
			name: "vendor_billing_resources_billing_account_id_fkey"
		}).onDelete("cascade"),
	check("chk_vendor_billing_resource_kind", sql`kind = ANY (ARRAY['azure_subscription'::text, 'gcp_project'::text, 'other'::text])`),
	check("chk_vendor_billing_resource_status", sql`status = ANY (ARRAY['active'::text, 'missing'::text])`),
]);

export const vendorInvoices = pgTable("vendor_invoices", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "vendor_invoices_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	billingAccountId: bigint("billing_account_id", { mode: "number" }).notNull(),
	// Azure：發票號碼；GCP：`<billingAccountId>:<YYYYMM>`
	externalRef: text("external_ref").notNull(),
	source: text().notNull(),
	periodStart: date("period_start"),
	periodEnd: date("period_end"),
	invoiceDate: date("invoice_date").notNull(),
	amount: numeric({ precision: 18, scale: 2 }).notNull(),
	currency: char({ length: 3 }).notNull(),
	status: text(),
	matchStatus: text("match_status").default('unmatched').notNull(),
	// 多張發票可以指向同一筆交易（卡費帳單合併列）
	matchedTransactionId: bigint("matched_transaction_id", { mode: "number" }),
	suggestedTransactionId: bigint("suggested_transaction_id", { mode: "number" }),
	matchedAt: timestamp("matched_at", { withTimezone: true, mode: 'string' }),
	meta: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_vendor_invoice").on(table.organizationId, table.source, table.externalRef),
	index("idx_vendor_invoice_org_status").using("btree", table.organizationId.asc().nullsLast().op("text_ops"), table.matchStatus.asc().nullsLast().op("text_ops")),
	index("idx_vendor_invoice_account").using("btree", table.billingAccountId.asc().nullsLast().op("int8_ops"), table.invoiceDate.desc().nullsFirst().op("date_ops")),
	index("idx_vendor_invoice_matched_txn").using("btree", table.matchedTransactionId.asc().nullsLast().op("int8_ops")).where(sql`matched_transaction_id IS NOT NULL`),
	foreignKey({
			columns: [table.billingAccountId],
			foreignColumns: [vendorBillingAccounts.id],
			name: "vendor_invoices_billing_account_id_fkey"
		}),
	foreignKey({
			columns: [table.matchedTransactionId],
			foreignColumns: [transactions.id],
			name: "vendor_invoices_matched_transaction_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.suggestedTransactionId],
			foreignColumns: [transactions.id],
			name: "vendor_invoices_suggested_transaction_id_fkey"
		}).onDelete("set null"),
	check("chk_vendor_invoice_source", sql`source = ANY (ARRAY['azure_invoice'::text, 'gcp_bigquery'::text])`),
	check("chk_vendor_invoice_match_status", sql`match_status = ANY (ARRAY['unmatched'::text, 'suggested'::text, 'matched'::text, 'manual'::text, 'created'::text, 'ignored'::text])`),
	check("chk_vendor_invoice_currency", sql`currency ~ '^[A-Z]{3}$'::text`),
]);

export const vendorCostLines = pgTable("vendor_cost_lines", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "vendor_cost_lines_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	billingAccountId: bigint("billing_account_id", { mode: "number" }).notNull(),
	// 該月 1 號
	month: date().notNull(),
	resourceExternalId: text("resource_external_id").default('').notNull(),
	resourceName: text("resource_name"),
	service: text().default('').notNull(),
	// GCP SKU 說明、GKE cluster（migrations/0048）；Azure 與舊列為 ''
	sku: text().default('').notNull(),
	cluster: text().default('').notNull(),
	// 原價 = 未扣任何 credits 的 cost；NULL（0048 前的舊列、Azure）視同 grossAmount
	listAmount: numeric("list_amount", { precision: 18, scale: 4 }),
	// 淨額 = grossAmount + promotionCredit（migrations/0037）
	amount: numeric({ precision: 18, scale: 4 }).notNull(),
	// 沒有抵用點數時要付的錢；NULL（0037 前的舊程式寫入）視同 amount
	grossAmount: numeric("gross_amount", { precision: 18, scale: 4 }),
	// GCP PROMOTION credits 加總（負數），Azure 為 0
	promotionCredit: numeric("promotion_credit", { precision: 18, scale: 4 }).default('0').notNull(),
	currency: char({ length: 3 }).notNull(),
	source: text().notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_vendor_cost_line").on(table.billingAccountId, table.month, table.resourceExternalId, table.service, table.sku, table.cluster, table.source),
	index("idx_vendor_cost_line_org_month").using("btree", table.organizationId.asc().nullsLast().op("text_ops"), table.month.asc().nullsLast().op("date_ops")),
	foreignKey({
			columns: [table.billingAccountId],
			foreignColumns: [vendorBillingAccounts.id],
			name: "vendor_cost_lines_billing_account_id_fkey"
		}).onDelete("cascade"),
	check("chk_vendor_cost_line_source", sql`source = ANY (ARRAY['azure_cost'::text, 'gcp_bigquery'::text])`),
	check("chk_vendor_cost_line_month", sql`EXTRACT(day FROM month) = (1)::numeric`),
	check("chk_vendor_cost_line_currency", sql`currency ~ '^[A-Z]{3}$'::text`),
]);

// ---- @deprecated 固定支出的舊表（migrations/0032）。0039 已把資料搬到 vendor_billing_accounts
// （一個廠商計費帳戶 = 一筆固定支出，排程欄位在帳戶上），下一支 migration 會 DROP 這張表。
// 表還在，所以定義先留著；app 程式不要再讀寫它 —— 唯一的例外是 src/lib/party-merge-deps.ts 的
// REPOINTS（合併對象時，表還在就要一起改指，免得外鍵擋住刪除來源對象）。----
export const recurringExpenses = pgTable("recurring_expenses", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "recurring_expenses_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	name: text().notNull(),
	partyId: bigint("party_id", { mode: "number" }),
	// | 分隔、不分大小寫的子字串；NULL = 用 name 比對
	matchPattern: text("match_pattern"),
	// 預期的付款方式；預期扣款的帳本帳戶 = 它的 settles_from_account_id
	paymentMethodId: bigint("payment_method_id", { mode: "number" }),
	schedule: text().notNull(),
	anchorDate: date("anchor_date"),
	intervalMonths: integer("interval_months").default(1).notNull(),
	expectedAmount: numeric("expected_amount", { precision: 18, scale: 2 }),
	currency: char({ length: 3 }),
	billingUrl: text("billing_url"),
	note: text(),
	isActive: boolean("is_active").default(true).notNull(),
}, (table) => [
	index("idx_recurring_expense_org").using("btree", table.organizationId.asc().nullsLast().op("text_ops")),
	foreignKey({
			columns: [table.partyId],
			foreignColumns: [parties.id],
			name: "recurring_expenses_party_id_fkey"
		}),
	foreignKey({
			columns: [table.paymentMethodId],
			foreignColumns: [paymentMethods.id],
			name: "recurring_expenses_payment_method_id_fkey"
		}).onDelete("set null"),
	check("chk_recurring_expense_schedule", sql`schedule = ANY (ARRAY['fixed'::text, 'usage'::text])`),
	check("chk_recurring_expense_anchor", sql`(schedule = 'usage'::text) OR (anchor_date IS NOT NULL)`),
	check("chk_recurring_expense_interval", sql`(interval_months >= 1) AND (interval_months <= 36)`),
]);

// ---- 對外通知的冪等紀錄（migrations/0032，src/lib/billing-notify.ts）：先搶到
// (org, channel, dedupe_key) 才送，送失敗就刪掉讓下一輪重試。----
export const notificationDeliveries = pgTable("notification_deliveries", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "notification_deliveries_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	channel: text().notNull(),
	// reminder:vba:<vendorBillingAccountId>:<chargeDate>、recap:<YYYY-MM>（0039 之前的提醒是 reminder:<recurringExpenseId>:<chargeDate>）
	dedupeKey: text("dedupe_key").notNull(),
	sentAt: timestamp("sent_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_notification_delivery").on(table.organizationId, table.channel, table.dedupeKey),
]);

// ---- 站內 AI 助理的對話（migrations/0036，src/db/ai.ts）。綁組織 + 使用者，只有本人看得到。----
export const aiConversations = pgTable("ai_conversations", {
	id: text().primaryKey(),
	organizationId: text("organization_id").notNull(),
	userId: text("user_id").notNull(),
	title: text().default('').notNull(),
	// 這段對話已載入的工具組（src/lib/ai/tool-groups.ts）
	toolGroups: text("tool_groups").array().default(sql`'{}'::text[]`).notNull(),
	// 從哪個入口開的對話（migrations/0042）：web | line | whatsapp
	channel: text().default('web').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("idx_ai_conversations_owner").using("btree", table.organizationId.asc().nullsLast(), table.userId.asc().nullsLast(), table.updatedAt.desc()),
	check("chk_ai_conversations_channel", sql`channel = ANY (ARRAY['web'::text, 'line'::text, 'whatsapp'::text])`),
]);

export const aiMessages = pgTable("ai_messages", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "ai_messages_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	conversationId: text("conversation_id").notNull(),
	role: text().notNull(),
	content: text(),
	// assistant 列：[{ id, name, arguments }]
	toolCalls: jsonb("tool_calls"),
	toolCallId: text("tool_call_id"),
	toolName: text("tool_name"),
	status: text(),
	inputTokens: integer("input_tokens"),
	outputTokens: integer("output_tokens"),
	// user 訊息附的檔案（migrations/0042）：[{ documentId, fileName, contentType }]
	attachments: jsonb(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("idx_ai_messages_conversation").using("btree", table.conversationId.asc().nullsLast(), table.id.asc().nullsLast()),
	foreignKey({
			columns: [table.conversationId],
			foreignColumns: [aiConversations.id],
			name: "ai_messages_conversation_id_fkey"
		}).onDelete("cascade"),
	check("chk_ai_messages_role", sql`role = ANY (ARRAY['user'::text, 'assistant'::text, 'tool'::text])`),
	check("chk_ai_messages_status", sql`(status IS NULL) OR (status = ANY (ARRAY['ok'::text, 'error'::text, 'pending'::text, 'cancelled'::text]))`),
]);

// ---- 組織層級的 API key（migrations/0038，src/lib/api-keys.ts）。只存 SHA-256，明文只顯示一次。----
export const apiKeys = pgTable("api_keys", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "api_keys_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	createdByUserId: text("created_by_user_id").notNull(),
	name: text().notNull(),
	prefix: text().notNull(),
	keyHash: text("key_hash").notNull().unique(),
	scope: text().default('read').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }),
	lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: 'string' }),
	revokedAt: timestamp("revoked_at", { withTimezone: true, mode: 'string' }),
	revokedByUserId: text("revoked_by_user_id"),
}, (table) => [
	index("idx_api_keys_org").using("btree", table.organizationId.asc().nullsLast(), table.createdAt.desc()),
	check("chk_api_keys_scope", sql`scope = ANY (ARRAY['read'::text, 'write'::text])`),
]);

// ---- LINE／WhatsApp bot（migrations/0042，src/db/chat.ts）。"user" / organization 的 FK 在 DB 端
// （better-auth 的表在 auth-schema.ts，這裡不跨檔宣告）。----

// 聊天平台帳號 ↔ internal 使用者。busy_until 是「同一人同時只跑一題」的鎖。
export const chatIdentities = pgTable("chat_identities", {
	id: text().primaryKey(),
	provider: text().notNull(),
	externalId: text("external_id").notNull(),
	userId: text("user_id").notNull(),
	activeOrgId: text("active_org_id"),
	displayName: text("display_name"),
	busyUntil: timestamp("busy_until", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_chat_identities_external").on(table.provider, table.externalId),
	unique("uq_chat_identities_user").on(table.provider, table.userId),
	check("chk_chat_identities_provider", sql`provider = ANY (ARRAY['line'::text, 'whatsapp'::text])`),
]);

// 網頁產生的綁定碼：只存 sha256(code)，10 分鐘過期、用一次。
export const chatLinkCodes = pgTable("chat_link_codes", {
	codeHash: text("code_hash").primaryKey(),
	userId: text("user_id").notNull(),
	orgId: text("org_id").notNull(),
	provider: text().notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	usedAt: timestamp("used_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	index("idx_chat_link_codes_user").on(table.userId, table.provider),
	check("chk_chat_link_codes_provider", sql`provider = ANY (ARRAY['line'::text, 'whatsapp'::text])`),
]);

// webhook 去重，保留 7 天。
export const chatInboundEvents = pgTable("chat_inbound_events", {
	provider: text().notNull(),
	eventId: text("event_id").notNull(),
	receivedAt: timestamp("received_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	primaryKey({ columns: [table.provider, table.eventId], name: "chat_inbound_events_pkey" }),
	index("idx_chat_inbound_events_received").on(table.receivedAt),
]);

// 送到聊天裡的確認卡；按鈕 payload 只帶 c:<id>:<action>。
export const chatCards = pgTable("chat_cards", {
	id: text().primaryKey(),
	identityId: text("identity_id").notNull(),
	conversationId: text("conversation_id").notNull(),
	toolCallIds: text("tool_call_ids").array().notNull(),
	status: text().default('open').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table) => [
	index("idx_chat_cards_open").on(table.identityId, table.status, table.expiresAt),
	foreignKey({
			columns: [table.identityId],
			foreignColumns: [chatIdentities.id],
			name: "chat_cards_identity_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.conversationId],
			foreignColumns: [aiConversations.id],
			name: "chat_cards_conversation_id_fkey"
		}).onDelete("cascade"),
	check("chk_chat_cards_status", sql`status = ANY (ARRAY['open'::text, 'done'::text, 'expired'::text])`),
]);

// 訊息暫存：安靜幾秒才把這些合成一題送給 AI。
export const chatBuffer = pgTable("chat_buffer", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "chat_buffer_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	identityId: text("identity_id").notNull(),
	provider: text().notNull(),
	externalMessageId: text("external_message_id"),
	kind: text().notNull(),
	text: text(),
	documentId: bigint("document_id", { mode: "number" }),
	quotedExternalId: text("quoted_external_id"),
	receivedAt: timestamp("received_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	consumedAt: timestamp("consumed_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	index("idx_chat_buffer_pending").on(table.identityId, table.receivedAt).where(sql`consumed_at IS NULL`),
	foreignKey({
			columns: [table.identityId],
			foreignColumns: [chatIdentities.id],
			name: "chat_buffer_identity_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.documentId],
			foreignColumns: [documents.id],
			name: "chat_buffer_document_id_fkey"
		}).onDelete("set null"),
	check("chk_chat_buffer_provider", sql`provider = ANY (ARRAY['line'::text, 'whatsapp'::text])`),
	check("chk_chat_buffer_kind", sql`kind = ANY (ARRAY['text'::text, 'media'::text, 'button'::text])`),
]);

// 平台訊息 id ↔ 對話／訊息／檔案／確認卡，解析「回覆某一則」用。保留 90 天。
export const chatMessageRefs = pgTable("chat_message_refs", {
	provider: text().notNull(),
	externalMessageId: text("external_message_id").notNull(),
	identityId: text("identity_id").notNull(),
	conversationId: text("conversation_id"),
	direction: text().notNull(),
	aiMessageId: bigint("ai_message_id", { mode: "number" }),
	documentId: bigint("document_id", { mode: "number" }),
	cardId: text("card_id"),
	snippet: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	primaryKey({ columns: [table.provider, table.externalMessageId], name: "chat_message_refs_pkey" }),
	index("idx_chat_message_refs_created").on(table.createdAt),
	foreignKey({
			columns: [table.identityId],
			foreignColumns: [chatIdentities.id],
			name: "chat_message_refs_identity_id_fkey"
		}).onDelete("cascade"),
	foreignKey({
			columns: [table.conversationId],
			foreignColumns: [aiConversations.id],
			name: "chat_message_refs_conversation_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.aiMessageId],
			foreignColumns: [aiMessages.id],
			name: "chat_message_refs_ai_message_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.documentId],
			foreignColumns: [documents.id],
			name: "chat_message_refs_document_id_fkey"
		}).onDelete("set null"),
	foreignKey({
			columns: [table.cardId],
			foreignColumns: [chatCards.id],
			name: "chat_message_refs_card_id_fkey"
		}).onDelete("set null"),
	check("chk_chat_message_refs_provider", sql`provider = ANY (ARRAY['line'::text, 'whatsapp'::text])`),
	check("chk_chat_message_refs_direction", sql`direction = ANY (ARRAY['in'::text, 'out'::text])`),
]);

// ---- AI 規則（migrations/0042，src/db/ai-rules.ts、src/lib/ai/rules.ts）----
export const aiRules = pgTable("ai_rules", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "ai_rules_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	// org = 全組織套用；user = 只套在 userId 本人
	scope: text().notNull(),
	userId: text("user_id"),
	// category = 對到就建議分類；advance_default = 個人預設（例如「我傳的收據都是我先墊的」）；note = 一段放進 prompt 的話
	kind: text().notNull(),
	// { partyContains?, taxId?, keyword? }
	match: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
	// { categoryId?, categoryName?, ... }
	action: jsonb().$type<Record<string, unknown>>().default({}).notNull(),
	// 使用者的原話
	text: text().notNull(),
	createdBy: text("created_by"),
	source: text().default('web').notNull(),
	applyCount: integer("apply_count").default(0).notNull(),
	lastAppliedAt: timestamp("last_applied_at", { withTimezone: true, mode: 'string' }),
	disabledAt: timestamp("disabled_at", { withTimezone: true, mode: 'string' }),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	index("idx_ai_rules_org").on(table.organizationId).where(sql`deleted_at IS NULL`),
	check("chk_ai_rules_scope", sql`scope = ANY (ARRAY['org'::text, 'user'::text])`),
	check("chk_ai_rules_scope_user", sql`(scope = 'org'::text) OR (user_id IS NOT NULL)`),
	check("chk_ai_rules_kind", sql`kind = ANY (ARRAY['category'::text, 'advance_default'::text, 'note'::text])`),
	check("chk_ai_rules_source", sql`source = ANY (ARRAY['web'::text, 'line'::text, 'whatsapp'::text, 'mcp'::text])`),
]);

// ---- 總帳與財務報表（migrations/0044、docs/general-ledger.md）----
// 交易與發票是輸入；src/lib/ledger 即時把它們轉成分錄。這裡只存人寫的東西（設定、科目表、
// 手動分錄、匯率、財產）和結帳快照。FK 在 DB 端建立。

export const orgAccountingSettings = pgTable("org_accounting_settings", {
	organizationId: text("organization_id").primaryKey(),
	jurisdiction: text().default('TW').notNull(),
	framework: text().default('TW-EAS').notNull(),
	vatRegime: text("vat_regime").default('general').notNull(),
	fiscalYearStartMonth: smallint("fiscal_year_start_month").default(1).notNull(),
	functionalCurrency: char("functional_currency", { length: 3 }).default('TWD').notNull(),
	booksStartDate: date("books_start_date"),
	openingEquityAccountId: bigint("opening_equity_account_id", { mode: "number" }),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, () => [
	check("chk_oas_vat_regime", sql`vat_regime = ANY (ARRAY['general', 'small_scale', 'none'])`),
	check("chk_oas_fy_month", sql`fiscal_year_start_month BETWEEN 1 AND 12`),
]);

export const glAccounts = pgTable("gl_accounts", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "gl_accounts_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	code: text().notNull(),
	name: text().notNull(),
	nameEn: text("name_en"),
	type: text().notNull(),
	section: text().notNull(),
	cashFlow: text("cash_flow").default('operating').notNull(),
	systemKey: text("system_key"),
	isActive: boolean("is_active").default(true).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_gl_code").on(table.organizationId, table.code),
	uniqueIndex("uq_gl_system_key").on(table.organizationId, table.systemKey).where(sql`system_key IS NOT NULL`),
	check("chk_gl_type", sql`type = ANY (ARRAY['asset', 'liability', 'equity', 'revenue', 'expense'])`),
	check("chk_gl_cash_flow", sql`cash_flow = ANY (ARRAY['cash', 'operating', 'investing', 'financing', 'none'])`),
]);

export const fxRates = pgTable("fx_rates", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "fx_rates_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	currency: char({ length: 3 }).notNull(),
	rateDate: date("rate_date").notNull(),
	rate: numeric({ precision: 14, scale: 6 }).notNull(),
	source: text().default('manual').notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_fx_rate").on(table.organizationId, table.currency, table.rateDate),
]);

export const journalEntries = pgTable("journal_entries", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "journal_entries_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	ledger: text().default('both').notNull(),
	kind: text().default('manual').notNull(),
	entryDate: date("entry_date").notNull(),
	memo: text(),
	snapshotYear: smallint("snapshot_year"),
	snapshotMonth: smallint("snapshot_month"),
	sourceType: text("source_type"),
	sourceId: bigint("source_id", { mode: "number" }),
	createdBy: text("created_by"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
}, () => [
	check("chk_je_ledger", sql`ledger = ANY (ARRAY['both', 'government', 'management'])`),
	check("chk_je_kind", sql`kind = ANY (ARRAY['manual', 'opening', 'adjustment', 'snapshot'])`),
]);

export const journalLines = pgTable("journal_lines", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "journal_lines_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	entryId: bigint("entry_id", { mode: "number" }).notNull(),
	glAccountId: bigint("gl_account_id", { mode: "number" }).notNull(),
	debit: numeric({ precision: 18, scale: 2 }).default('0').notNull(),
	credit: numeric({ precision: 18, scale: 2 }).default('0').notNull(),
	currency: char({ length: 3 }),
	fxAmount: numeric("fx_amount", { precision: 18, scale: 2 }),
	partyId: bigint("party_id", { mode: "number" }),
	employeeId: bigint("employee_id", { mode: "number" }),
	// 銀行科目那一行屬於哪個帳戶（快照的對帳與外幣評價要用）
	bankAccountId: bigint("bank_account_id", { mode: "number" }),
	memo: text(),
}, (table) => [
	index("idx_jl_entry").on(table.entryId),
	index("idx_jl_account").on(table.glAccountId),
	check("chk_jl_amounts", sql`debit >= 0 AND credit >= 0 AND NOT (debit > 0 AND credit > 0)`),
]);

export const fiscalPeriods = pgTable("fiscal_periods", {
	organizationId: text("organization_id").notNull(),
	year: smallint().notNull(),
	month: smallint().notNull(),
	status: text().default('open').notNull(),
	closedAt: timestamp("closed_at", { withTimezone: true, mode: 'string' }),
	closedBy: text("closed_by"),
}, () => [
	check("chk_fp_status", sql`status = ANY (ARRAY['open', 'closed'])`),
]);

export const fixedAssets = pgTable("fixed_assets", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "fixed_assets_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	name: text().notNull(),
	acquiredOn: date("acquired_on").notNull(),
	cost: numeric({ precision: 18, scale: 2 }).notNull(),
	salvageValue: numeric("salvage_value", { precision: 18, scale: 2 }).default('0').notNull(),
	usefulLifeMonths: integer("useful_life_months").notNull(),
	assetAccountId: bigint("asset_account_id", { mode: "number" }),
	sourceTransactionId: bigint("source_transaction_id", { mode: "number" }),
	disposedOn: date("disposed_on"),
	note: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
});

// 匯入過的銀行對帳單明細（migrations/0049，src/db/bank-import.ts）：一行一列，line_hash 去重。
export const bankStatementLines = pgTable("bank_statement_lines", {
	id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity({ name: "bank_statement_lines_id_seq", startWith: 1, increment: 1, minValue: 1, cache: 1 }),
	organizationId: text("organization_id").notNull(),
	bankAccountId: bigint("bank_account_id", { mode: "number" }).notNull(),
	lineHash: text("line_hash").notNull(),
	txnAt: timestamp("txn_at", { withTimezone: true, mode: 'string' }).notNull(),
	currency: char({ length: 3 }).notNull(),
	withdrawal: numeric({ precision: 18, scale: 2 }),
	deposit: numeric({ precision: 18, scale: 2 }),
	balance: numeric({ precision: 18, scale: 2 }),
	bankRef: text("bank_ref"),
	remarks: text(),
	isCorrection: boolean("is_correction").default(false).notNull(),
	// matched | created | correction_pair | skipped
	status: text().notNull(),
	note: text(),
	transactionId: bigint("transaction_id", { mode: "number" }),
	importedByUserId: text("imported_by_user_id"),
	importedAt: timestamp("imported_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
}, (table) => [
	unique("uq_bank_statement_line").on(table.organizationId, table.lineHash),
	index("idx_bsl_transaction").on(table.organizationId, table.transactionId).where(sql`transaction_id IS NOT NULL`),
	foreignKey({
			columns: [table.bankAccountId],
			foreignColumns: [bankAccounts.id],
			name: "bank_statement_lines_bank_account_id_fkey"
		}),
	foreignKey({
			columns: [table.transactionId],
			foreignColumns: [transactions.id],
			name: "bank_statement_lines_transaction_id_fkey"
		}).onDelete("set null"),
	check("chk_bsl_status", sql`status = ANY (ARRAY['matched', 'created', 'correction_pair', 'skipped'])`),
]);
