"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Mail } from "lucide-react";
import { authClient, signIn } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { GlowButton } from "@/components/ds/glow-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useHydrated } from "@/hooks/use-hydrated";
import { AuthShell } from "@/components/auth/auth-shell";
import { formText } from "@/components/auth/form-text";
import { afterSsoLookup, type AfterSsoLookupNote, type SsoLookupResult } from "./sso-lookup";
import { authPageHref, postSignInTarget, resolveRedirectTarget } from "./redirect-target";
import { loginNotice } from "./login-notice";

function GoogleIcon() {
  return (
    <svg className="size-4" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.76h3.56c2.08-1.92 3.28-4.74 3.28-8.09Z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.56-2.76c-.98.66-2.23 1.06-3.72 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23Z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.1a6.6 6.6 0 0 1 0-4.2V7.06H2.18a11 11 0 0 0 0 9.88l3.66-2.84Z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1A11 11 0 0 0 2.18 7.06l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38Z"
      />
    </svg>
  );
}

/**
 * Identifier-first：卡片先只問 email。email 的網域有註冊 SSO provider 就直接導去
 * IdP；其他結果一律換到密碼那一步（見 afterSsoLookup）。分支只看網域，不看帳號
 * 存不存在，所以這個表單不能拿來探測帳號。
 */
function SignInMethods() {
  const t = useTranslations("auth.login");
  const params = useSearchParams();
  // ⚠️ 三種登入方式共用同一個 redirectTo。MCP 的 authorize query 只要有一條路徑
  // 沒接上，ChatGPT / Claude / Codex 的 OAuth 流程就會在登入後斷在這裡。
  // 解析規則（含 ?redirect= 的 open redirect 防護）在 redirect-target.ts，
  // 註冊、忘記密碼頁用的是同一份。
  const redirectTo = resolveRedirectTarget(params);
  const notice = loginNotice(params);
  const [step, setStep] = useState<"email" | "password">("email");
  const [note, setNote] = useState<AfterSsoLookupNote>(null);
  const [email, setEmail] = useState("");
  const [pending, setPending] = useState(false);
  const hydrated = useHydrated();

  async function onGoogle() {
    setPending(true);
    const { error } = await signIn.social({
      provider: "google",
      callbackURL: redirectTo,
      // OAuth callback 出錯時導回這一頁（連同原本的 MCP query），而不是 better-auth
      // 內建的 /api/auth/error 頁。主要是為了 SSO 網域的人第一次用 Google 登入：
      // databaseHooks.user.create 擋下時，這裡會收到 ?error=SSO_REQUIRED，上方
      // 顯示「請改用公司 SSO」，人就留在可以接著輸入 email 的地方。
      // 只對 Google 設：SSO 那條 callback 自己用 `?` 硬接錯誤參數（@better-auth/sso
      // 的 handleOIDCCallback），帶 query 的 errorCallbackURL 會被它接壞。
      errorCallbackURL: authPageHref("/login", params),
    });
    if (error) {
      setPending(false);
      toast.error(error.message || t("toast.failed"));
    }
    // On success the browser is redirected to Google, so no need to reset.
  }

  async function onEmail(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const address = formText(new FormData(e.currentTarget), "email").trim();
    setEmail(address);
    setPending(true);
    // better-fetch 只把 HTTP 錯誤包成 { error }；網路錯誤會直接丟例外。
    const result: SsoLookupResult = await authClient.signIn
      .sso({ email: address, callbackURL: redirectTo })
      .then(({ error }) => (error ? { status: error.status } : null))
      .catch(() => ({}));
    const next = afterSsoLookup(result);
    if (next.step === "redirecting") return; // better-auth 的 client 正在導去 IdP，不必重設 pending。
    setPending(false);
    setNote(next.note);
    setStep("password");
  }

  async function onPassword(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setPending(true);
    // ⚠️ 不能傳 callbackURL。better-auth 的 email 登入是走 fetch，帶 callbackURL
    // 時伺服器會回 302，fetch 自動跟著 redirect 一路走；當 callbackURL 是 MCP 的
    // /api/auth/mcp/authorize（ChatGPT / Claude / Codex 的授權入口）時，它下一跳
    // 會 302 到 claude.ai/api/mcp/auth_callback（跨網域），fetch 撞 CORS 直接
    // Failed to fetch，按鈕永遠卡在 submitting、OAuth 斷掉。Google / SSO 沒這問題
    // 是因為它們走整頁跳轉。所以這裡只用 email 登入「建立 session」，成功後由我們
    // 自己做整頁導頁——top-level navigation 跟著 302 到 claude.ai 不受 CORS 限制。
    const { data, error } = await signIn.email({ email, password: formText(form, "password") });
    if (error) {
      setPending(false);
      // 401 一律講「email 或密碼不正確」，不區分哪一個錯 —— 分開講就成了帳號探測。
      toast.error(
        error.status === 401 ? t("toast.badCredentials") : error.message || t("toast.failed"),
      );
      return;
    }
    // session 已建立，整頁導去下一站。
    // 被 MCP OAuth 帶進來時，better-auth mcp plugin 的 after hook 會在這次登入的回應裡
    // 直接發好 code，伺服器把那個 302 改成 { redirect: true, url }（src/lib/auth-redirect.ts），
    // better-auth client 已經導去 client 的 redirect_uri 了——這裡別再蓋成 redirectTo，
    // 否則會多發一次 code、把第一張晾在那裡。其他情況照舊導去 redirectTo
    // （可能是 MCP authorize，它會再 302 去 claude.ai，top-level 導航不受 CORS／form-action 影響）。
    globalThis.location.href = postSignInTarget(data, redirectTo);
  }

  if (step === "password") {
    return (
      <form method="post" onSubmit={onPassword} className="space-y-4">
        <div className="flex items-center gap-2.5 rounded-md border bg-muted/40 px-3 py-2.5 text-sm">
          <Mail className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{email}</span>
          <input type="hidden" name="email" value={email} />
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0"
            onClick={() => setStep("email")}
            disabled={pending}
          >
            {t("password.change")}
          </Button>
        </div>
        {note && <p className="text-sm text-muted-foreground">{t(`password.${note}`)}</p>}
        {/* 兩個連結都會出現，不管這個 email 有沒有帳號——依帳號存在與否切換畫面
            就成了帳號探測。原本的 query（MCP 的 OAuth 參數或 redirect）一起帶過去，
            在那邊完成註冊／重設後才回得到原本的流程。
            （「忘記密碼」在密碼欄的標籤列右邊，「建立帳號」在送出鈕下面。） */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="password">{t("password.label")}</Label>
            <Link
              href={authPageHref("/forgot-password", params, { email })}
              className="text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              {t("password.forgot")}
            </Link>
          </div>
          <Input
            className="h-11"
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            autoFocus
          />
        </div>
        <GlowButton type="submit" className="h-11 w-full" disabled={pending || !hydrated}>
          {pending ? t("password.submitting") : t("password.submit")}
        </GlowButton>
        <p className="text-center text-sm">
          <Link
            href={authPageHref("/signup", params, { email })}
            className="text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          >
            {t("password.signup")}
          </Link>
        </p>
      </form>
    );
  }

  return (
    <div className="space-y-5">
      {notice && (
        <p
          role={notice === "passwordUpdated" ? "status" : "alert"}
          className={
            notice === "passwordUpdated"
              ? "rounded-lg border bg-muted/40 px-3 py-2.5 text-sm"
              : "rounded-lg border border-destructive/50 bg-destructive/5 px-3 py-2.5 text-sm text-destructive"
          }
        >
          {t(`notice.${notice}`)}
        </p>
      )}
      <form method="post" onSubmit={onEmail} className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="email">{t("email.label")}</Label>
          <Input
            className="h-11"
            id="email"
            name="email"
            type="email"
            autoComplete="username"
            required
            defaultValue={email}
            placeholder={t("email.placeholder")}
          />
        </div>
        <GlowButton type="submit" className="h-11 w-full" disabled={pending || !hydrated}>
          {pending ? t("email.checking") : t("email.continue")}
        </GlowButton>
      </form>

      <div className="flex items-center gap-3">
        <span className="h-px flex-1 bg-border" />
        <span className="text-xs tracking-wide text-muted-foreground uppercase">{t("or")}</span>
        <span className="h-px flex-1 bg-border" />
      </div>

      <Button
        type="button"
        variant="outline"
        className="h-11 w-full"
        onClick={onGoogle}
        disabled={pending}
      >
        <GoogleIcon />
        {t("signInWithGoogle")}
      </Button>
    </div>
  );
}

export default function LoginPage() {
  const t = useTranslations("auth.login");
  return (
    <AuthShell title={t("title")}>
      <Suspense fallback={null}>
        <SignInMethods />
      </Suspense>
    </AuthShell>
  );
}
