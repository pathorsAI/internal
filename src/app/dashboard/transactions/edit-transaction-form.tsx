"use client";

import { useActionState, useState } from "react";
import { toast } from "sonner";
import { Paperclip } from "lucide-react";
import { useTranslations } from "next-intl";
import { externalSingleLegSide, type SingleLegSide } from "@/lib/external-transfer";
import { updateTransaction, deleteTransactionDocument, type ActionState } from "@/db/mutations";
import type { TxnDocument, AuditMeta as AuditMetaData } from "@/db/queries";
import { AuditMeta } from "@/components/audit-meta";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, SelectField, TextField } from "@/components/form-field";
import { StatusTag } from "@/components/ds/status-dot";
import { DeleteButton } from "@/components/delete-button";
import { useRowDialogClose } from "@/components/row-dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CurrencySelect } from "@/components/currency-select";
import {
  AccountSelectField,
  LockedCurrencyField,
  TransferCurrencyWarning,
  accountCurrency,
} from "./account-currency-fields";
import { submitAction } from "@/lib/form-action";
import { DatePicker } from "@/components/date-picker";
import { CategoryCombobox } from "./category-combobox";
import { AdvancePayerField } from "./advance-payer-field";
import { PartyCombobox } from "@/components/party-combobox";
import { ContractCombobox, type ContractOption } from "./contract-combobox";
import { AllocatePaymentButton } from "@/components/payment-allocation-sheet";

const initial: ActionState = { ok: false };

/** Select 的 value 是字串；沒綁帳戶時用空字串代表「未選」。 */
function idStr(id: number | null): string {
  return id == null ? "" : String(id);
}
const DOC_KIND_KEYS = ["e_invoice", "paper_invoice", "receipt", "other"] as const;
const TYPE_KEYS = ["expense", "income", "advance", "reimbursement", "transfer"] as const;

function docLabelKey(docType: string, invoiceKind: string | null) {
  if (docType === "invoice") return invoiceKind === "paper" ? "invoicePaper" : "invoiceElectronic";
  if (docType === "receipt") return "receipt";
  if (docType === "contract") return "contract";
  return "other";
}

type Account = { id: number; name: string; currency: string };
type Txn = {
  id: number;
  type: string;
  txnDate: string;
  createdAt: string;
  updatedAt: string;
  description: string | null;
  amount: string;
  currency: string;
  categoryId: number | null;
  book: string;
  billedToCompanyTaxId: boolean;
  partyName: string | null;
  settleName: string | null;
  /** 代墊人是公司時的交易對象 id（settleName 是它的名稱）；員工代墊為 null。 */
  settlePartyId?: number | null;
  fromAccountId: number | null;
  toAccountId: number | null;
  /** 外部同步來源（wise…）；手動輸入為 null。 */
  externalSource?: string | null;
  /** 外部同步的單腳換匯的顯示字串（「換匯 USD → THB」）；其他交易為 null。 */
  conversionText?: string | null;
  projectId: number | null;
  contractId: number | null;
  /** 銀行自己的備註原文與交易參考號（對帳單匯入、Wise 同步、AI 從截圖讀的）。 */
  bankMemo?: string | null;
  bankRef?: string | null;
};

export function EditTransactionForm({
  txn,
  categories,
  parties,
  employees,
  accounts,
  projects,
  contracts,
  docs = [],
  audit,
  footer,
}: Readonly<{
  txn: Txn;
  categories: { id: number; name: string }[];
  parties: { id: number; name: string }[];
  employees: { id: number; name: string }[];
  accounts: Account[];
  projects: { id: number; name: string }[];
  contracts: ContractOption[];
  docs?: TxnDocument[];
  audit?: AuditMetaData;
  footer?: React.ReactNode;
}>) {
  const t = useTranslations("transactions");
  const [billed, setBilled] = useState(txn.billedToCompanyTaxId);
  const close = useRowDialogClose();
  // 幣別跟著帳戶走，所以帳戶選單必須受控（見 ./account-currency-fields）。
  const [accountId, setAccountId] = useState(
    idStr(txn.type === "income" ? txn.toAccountId : txn.fromAccountId),
  );
  const [fromAccountId, setFromAccountId] = useState(idStr(txn.fromAccountId));
  const [toAccountId, setToAccountId] = useState(idStr(txn.toAccountId));

  // 成功/失敗處理放在 action 內（跑在 transition 裡），不用 useEffect ——
  // 既避免 effect 內 setState 的串聯 render，也讓每次送出都必定各吐一次 toast
  // （舊寫法依賴 [state] 變化，連續兩次同樣的錯誤不會再跳）。
  const [, action, pending] = useActionState(
    async (prev: ActionState, formData: FormData) => {
      const res = await updateTransaction(prev, formData);
      if (res.ok) {
        toast.success(t("toast.updated"));
        close();
      } else if (res.error) {
        toast.error(res.error);
      }
      return res;
    },
    initial,
  );

  const isTransfer = txn.type === "transfer";
  // 外部同步的單腳轉帳（Wise 換匯）：只有原本那一腳的帳戶可選，另一腳固定空白。
  const singleLeg = externalSingleLegSide({
    type: txn.type,
    externalSource: txn.externalSource ?? null,
    fromAccountId: txn.fromAccountId,
    toAccountId: txn.toAccountId,
  });
  const isIncome = txn.type === "income";
  const isAdvance = txn.type === "advance";
  const fromCurrency = accountCurrency(accounts, fromAccountId);
  const toCurrency = accountCurrency(accounts, toAccountId);
  // 代墊沒有帳戶（是員工先墊的），所以只有它還能自由選幣別。
  let lockedCurrency = isTransfer ? fromCurrency : accountCurrency(accounts, accountId);
  if (singleLeg === "to") lockedCurrency = toCurrency;
  const defaultCategoryName = categories.find((c) => c.id === txn.categoryId)?.name ?? "";
  const typeLabel: Record<string, string> = Object.fromEntries(
    TYPE_KEYS.map((k) => [k, t(`type.${k}`)]),
  );

  // 帳戶區塊三種版型：單腳換匯 / 一般轉帳 / 收入支出代墊。
  let accountFields: React.ReactNode;
  if (singleLeg) {
    accountFields = (
      <SingleLegAccountField
        side={singleLeg}
        accounts={accounts}
        value={singleLeg === "from" ? fromAccountId : toAccountId}
        onChange={singleLeg === "from" ? setFromAccountId : setToAccountId}
        conversionText={txn.conversionText ?? null}
      />
    );
  } else if (isTransfer) {
    accountFields = (
      <TransferAccountFields
        accounts={accounts}
        fromAccountId={fromAccountId}
        toAccountId={toAccountId}
        onFromChange={setFromAccountId}
        onToChange={setToAccountId}
        fromCurrency={fromCurrency}
        toCurrency={toCurrency}
      />
    );
  } else {
    accountFields = (
      <PartyAccountFields
        txn={txn}
        isIncome={isIncome}
        isAdvance={isAdvance}
        parties={parties}
        employees={employees}
        categories={categories}
        defaultCategoryName={defaultCategoryName}
        accounts={accounts}
        accountId={accountId}
        onAccountChange={setAccountId}
        projects={projects}
        contracts={contracts}
      />
    );
  }

  return (
    <>
      <AttachedDocs docs={docs} />

      <form onSubmit={submitAction(action)} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="id" value={txn.id} />
        <input type="hidden" name="type" value={txn.type} />

        <div className="flex items-center gap-2 text-sm text-muted-foreground sm:col-span-2">
          {t("form.typeLabel")}
          <StatusTag>{typeLabel[txn.type] ?? txn.type}</StatusTag>
          <span className="text-xs">{t("form.typeLocked")}</span>
        </div>

        <Field label={t("form.date")} required>
          <DatePicker name="txnDate" defaultValue={txn.txnDate} />
        </Field>
        <TextField
          name="amount"
          label={t("form.amount")}
          required
          type="number"
          step="0.01"
          defaultValue={txn.amount}
        />
        {isAdvance ? (
          <Field label={t("form.currency")}>
            <CurrencySelect defaultValue={txn.currency} />
          </Field>
        ) : (
          <LockedCurrencyField currency={lockedCurrency} original={txn.currency} />
        )}

        {accountFields}

        <TextField
          name="description"
          label={t("form.description")}
          wide
          defaultValue={txn.description ?? ""}
        />
        <div className="grid gap-1.5 sm:col-span-2">
          <TextField
            name="bankMemo"
            label={t("form.bankMemo")}
            wide
            defaultValue={txn.bankMemo ?? ""}
          />
          <p className="text-xs text-muted-foreground">{t("form.bankMemoHint")}</p>
        </div>
        <TextField name="bankRef" label={t("form.bankRef")} defaultValue={txn.bankRef ?? ""} />

        {isTransfer ? null : (
          <ReportingFields book={txn.book} billed={billed} onBilledChange={setBilled} />
        )}

        <div className="sm:col-span-2">
          <AuditMeta
            meta={audit}
            fallbackCreatedAt={txn.createdAt}
            fallbackUpdatedAt={txn.updatedAt}
          />
        </div>

        <div className="sticky bottom-0 z-10 -mx-4 mt-2 flex flex-col-reverse gap-2 border-t bg-background px-4 py-3 sm:col-span-2 sm:flex-row sm:items-center sm:justify-end">
          {footer ? <div className="sm:mr-auto">{footer}</div> : null}
          <Button type="button" variant="outline" onClick={close}>
            {t("form.cancel")}
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? t("form.saving") : t("form.saveChanges")}
          </Button>
        </div>
      </form>
    </>
  );
}

/** 從聊天收進來的憑證要標出是誰從哪個 app 傳的。 */
const CHANNEL_NAME: Record<"line" | "whatsapp", string> = { line: "LINE", whatsapp: "WhatsApp" };

function AttachedDocs({ docs }: Readonly<{ docs: TxnDocument[] }>) {
  const t = useTranslations("transactions");
  if (docs.length === 0) return null;
  return (
    <div className="mb-4 space-y-2">
      <div className="text-sm font-medium">{t("form.attachedDocs")}</div>
      <ul className="divide-y rounded-md border">
        {docs.map((d) => (
          <li key={d.id} className="flex items-center gap-2 px-3 py-2 text-sm">
            <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="rounded-sm bg-muted px-1.5 py-0.5 text-xs">
              {t(`form.docLabel.${docLabelKey(d.docType, d.invoiceKind)}`)}
            </span>
            {d.invoiceKind === "paper" ? (
              <StatusTag tone="warning">{t("form.needsNotifyAccountant")}</StatusTag>
            ) : null}
            <a
              href={`/api/documents/${d.id}`}
              target="_blank"
              rel="noreferrer"
              className="truncate text-primary hover:underline"
            >
              {d.fileName ?? t("form.viewFile")}
            </a>
            {d.source === "line" || d.source === "whatsapp" ? (
              <span className="shrink-0 text-xs text-muted-foreground">
                {d.uploadedByName
                  ? t("form.uploadedVia", { name: d.uploadedByName, channel: CHANNEL_NAME[d.source] })
                  : t("form.uploadedViaAnon", { channel: CHANNEL_NAME[d.source] })}
              </span>
            ) : null}
            <span className="ml-auto">
              <DeleteButton action={deleteTransactionDocument} id={d.id} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 外部同步的單腳轉帳（Wise 換匯）：只有原本那一腳的帳戶可選，另一腳固定空白。 */
function SingleLegAccountField({
  side,
  accounts,
  value,
  onChange,
  conversionText,
}: Readonly<{
  side: SingleLegSide;
  accounts: Account[];
  value: string;
  onChange: (v: string) => void;
  conversionText: string | null;
}>) {
  const t = useTranslations("transactions");
  return (
    <>
      <AccountSelectField
        name={side === "from" ? "fromAccountId" : "toAccountId"}
        label={side === "from" ? t("form.fromAccount") : t("form.toAccount")}
        accounts={accounts}
        value={value}
        onChange={onChange}
      />
      <p className="self-end text-xs text-muted-foreground sm:pb-2">
        {conversionText ? `${conversionText} · ` : null}
        {t("table.conversionLegHint")}
      </p>
    </>
  );
}

function TransferAccountFields({
  accounts,
  fromAccountId,
  toAccountId,
  onFromChange,
  onToChange,
  fromCurrency,
  toCurrency,
}: Readonly<{
  accounts: Account[];
  fromAccountId: string;
  toAccountId: string;
  onFromChange: (v: string) => void;
  onToChange: (v: string) => void;
  fromCurrency: ReturnType<typeof accountCurrency>;
  toCurrency: ReturnType<typeof accountCurrency>;
}>) {
  const t = useTranslations("transactions");
  return (
    <>
      <AccountSelectField
        name="fromAccountId"
        label={t("form.fromAccount")}
        accounts={accounts}
        value={fromAccountId}
        onChange={onFromChange}
      />
      <AccountSelectField
        name="toAccountId"
        label={t("form.toAccount")}
        accounts={accounts}
        value={toAccountId}
        onChange={onToChange}
      />
      <TransferCurrencyWarning from={fromCurrency} to={toCurrency} />
    </>
  );
}

/** 收入 / 支出 / 代墊：對象、（代墊的）墊款人、分類、帳戶、專案、合約。 */
function PartyAccountFields({
  txn,
  isIncome,
  isAdvance,
  parties,
  employees,
  categories,
  defaultCategoryName,
  accounts,
  accountId,
  onAccountChange,
  projects,
  contracts,
}: Readonly<{
  txn: Txn;
  isIncome: boolean;
  isAdvance: boolean;
  parties: { id: number; name: string }[];
  employees: { id: number; name: string }[];
  categories: { id: number; name: string }[];
  defaultCategoryName: string;
  accounts: Account[];
  accountId: string;
  onAccountChange: (v: string) => void;
  projects: { id: number; name: string }[];
  contracts: ContractOption[];
}>) {
  const t = useTranslations("transactions");
  return (
    <>
      <Field label={isIncome ? t("form.client") : t("form.vendor")} required wide>
        <PartyCombobox
          parties={parties}
          name="partyName"
          defaultName={txn.partyName ?? ""}
          placeholder={isIncome ? t("form.clientPlaceholder") : t("form.vendorPlaceholder")}
        />
      </Field>
      {isAdvance && (
        <AdvancePayerField
          employees={employees}
          parties={parties}
          defaultKind={txn.settlePartyId == null ? "employee" : "party"}
          defaultName={txn.settleName ?? ""}
        />
      )}
      <Field label={t("form.category")} required>
        <CategoryCombobox categories={categories} defaultName={defaultCategoryName} />
      </Field>
      {isAdvance ? null : (
        <AccountSelectField
          name="accountId"
          label={isIncome ? t("form.receivingAccount") : t("form.payingAccount")}
          accounts={accounts}
          value={accountId}
          onChange={onAccountChange}
        />
      )}
      <SelectField
        name="projectId"
        label={t("form.project")}
        wide
        placeholder={t("form.projectPlaceholder")}
        defaultValue={txn.projectId == null ? undefined : String(txn.projectId)}
      >
        {projects.map((p) => (
          <SelectItem key={p.id} value={String(p.id)}>
            {p.name}
          </SelectItem>
        ))}
      </SelectField>
      <Field label={t("form.contract")} wide>
        <ContractCombobox contracts={contracts} defaultId={txn.contractId} />
      </Field>
      {isIncome ? (
        <div className="flex flex-col gap-2 rounded-md border px-3 py-2.5 sm:col-span-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-xs text-muted-foreground">{t("form.allocationHint")}</span>
          <AllocatePaymentButton transactionId={txn.id} />
        </div>
      ) : null}
    </>
  );
}

/** 報稅 / 統編勾選與憑證欄位（轉帳沒有這些）。 */
function ReportingFields({
  book,
  billed,
  onBilledChange,
}: Readonly<{ book: string; billed: boolean; onBilledChange: (v: boolean) => void }>) {
  const t = useTranslations("transactions");
  return (
    <div className="space-y-3 sm:col-span-2">
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="reported"
          defaultChecked={book !== "internal"}
          className="size-4"
        />
        <span>{t("form.reported")}</span>
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          name="billedToCompanyTaxId"
          checked={billed}
          onChange={(e) => onBilledChange(e.target.checked)}
          className="size-4 accent-primary"
        />
        <span>{t("form.billedToCompanyTaxId")}</span>
      </label>
      <VoucherFields billed={billed} />
    </div>
  );
}

function VoucherFields({ billed }: Readonly<{ billed: boolean }>) {
  const t = useTranslations("transactions");
  const kindKeys = billed ? (["e_invoice", "paper_invoice"] as const) : DOC_KIND_KEYS;
  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        <Paperclip className="size-4 text-muted-foreground" />
        {t("form.editVoucher.title")}
        {billed ? "" : t("form.voucher.optional")}
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        {/* 標籤的必填星號跟著 billed 走，但 Select 本身一直沒有 required，維持原樣。 */}
        <Field label={t("form.voucher.kind")} required={billed}>
          <Select key={billed ? "billed" : "free"} name="docKind" defaultValue="e_invoice">
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {kindKeys.map((v) => (
                <SelectItem key={v} value={v}>
                  {t(`form.docKind.${v}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field label={t("form.voucher.attachment")} htmlFor="edit-attachment">
          <Input
            id="edit-attachment"
            name="attachment"
            type="file"
            accept="image/*,application/pdf"
            className="cursor-pointer file:mr-2 file:cursor-pointer file:rounded file:border-0 file:bg-muted file:px-2 file:py-0.5 file:text-xs"
          />
        </Field>
      </div>
    </div>
  );
}
