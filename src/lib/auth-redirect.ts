/**
 * 把「回應 POST 的 302、而且會離開本站」改成不靠 HTTP redirect 的導頁。
 *
 * 為什麼需要：better-auth 的 mcp plugin 掛了一個對**每一支** endpoint 都生效的 after
 * hook（better-auth plugins/mcp/index.mjs 的 hooks.after，matcher 永遠回 true）：只要
 * 瀏覽器帶著 `oidc_login_prompt` cookie（未登入時打 /api/auth/mcp/authorize 會種下），
 * 而這次回應又種了 session cookie，它就直接呼叫 authorize，`throw ctx.redirect()` 把
 * 這次回應換成 302 → MCP client 的 redirect_uri（claude.ai、chatgpt.com、cursor.com、
 * http://localhost:18787…）。密碼登入 POST /api/auth/sign-in/email 正好命中。
 *
 * 一個 POST 被 302 帶出站，會在兩個地方壞掉：
 *
 * 1. 原生表單送出（Sec-Fetch-Mode: navigate）：Chrome 會把 CSP `form-action` 套用到
 *    表單送出後的**每一跳** redirect，不只第一跳。實際看過的 Cursor 鏈是
 *    POST → 302 www.cursor.com/agents/mcp/oauth/callback → 308 cursor.com/… →
 *    http://localhost:18787/callback，每一跳都要在 form-action 裡，白名單永遠補不完。
 *    （IdP 用 form_post 打回來的 SSO callback 也是這種，只是那時吃的是 IdP 頁面的 CSP。）
 * 2. fetch（better-auth client 的 signIn.email）：fetch 自動跟著 302 跨站，對方沒回 CORS
 *    header 就是 `Failed to fetch`；更糟的是請求其實已經帶著 code 打到 client 的
 *    callback，畫面卻顯示登入失敗。
 *
 * 解法（與 pathorsAI/linerelay#16、pathorsAI/coldmail#94 相同）：這種回應一律改回 200，
 * - 導頁（navigate）→ 一頁只有 `<meta http-equiv="refresh">` 與手動連結的 HTML。meta
 *   refresh 是一次全新的導航，不屬於表單送出，form-action 管不到，可以維持 `'self'`。
 * - fetch → `{ redirect: true, url }` JSON。better-auth client 內建的 redirectPlugin
 *   看到這個形狀就 `window.location.href = url`，同樣是全新的 top-level 導航。
 *
 * Set-Cookie 等其他 header 原樣保留（session cookie、清掉 oidc_login_prompt 都在上面）。
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 只有這些 scheme 會被改寫成導頁。DCR 收任何 redirect_uri，若把 `javascript:` 之類接成
 * 本站 origin 的 meta refresh／`<a href>`／`location.href`，就是一個 XSS 入口。
 * 其他 scheme 回 400，不帶 Location、不回顯網址。
 */
export const NAVIGATION_PROTOCOLS: ReadonlySet<string> = new Set([
  "https:",
  "http:",
  "cursor:",
  "vscode:",
  "vscode-insiders:",
  "windsurf:",
]);

/** 我們自己的 MCP authorize：同源，但它下一跳一定是 client 的 redirect_uri。 */
const MCP_AUTHORIZE_PATH = "/api/auth/mcp/authorize";

/** 這些 header 描述的是被換掉的 302 本身，不能留在新的 200 上。 */
const DROPPED_HEADERS = ["location", "content-type", "content-length", "content-encoding"];

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * 目的地會不會離開本站（直接離開，或先到我們的 MCP authorize 再離開）。
 * `ownOrigins` 是本站的 origin（request 本身的 origin + BETTER_AUTH_URL / TRUSTED_ORIGINS）。
 */
export function leavesSite(target: URL, ownOrigins: ReadonlySet<string>): boolean {
  // cursor:// 這類自訂 scheme 的 origin 是 "null"，一律算離站。
  if (!ownOrigins.has(target.origin)) return true;
  return target.pathname === MCP_AUTHORIZE_PATH;
}

/** 原生導頁（表單送出）還是 fetch。沒有 Sec-Fetch-Mode 的舊瀏覽器看 Accept。 */
export function isNavigation(request: Request): boolean {
  const mode = request.headers.get("sec-fetch-mode");
  if (mode) return mode === "navigate";
  return (request.headers.get("accept") ?? "").includes("text/html");
}

/** 200 + meta refresh 的 HTML。URL 一定要先 escape：它來自 client 註冊的 redirect_uri。 */
export function metaRefreshHtml(url: string): string {
  const safe = escapeHtml(url);
  return [
    "<!doctype html>",
    '<html lang="zh-Hant">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="robots" content="noindex">',
    `<meta http-equiv="refresh" content="0;url=${safe}">`,
    "<title>Redirecting…</title>",
    "</head>",
    "<body>",
    `<p>正在返回應用程式… <a href="${safe}">若沒有自動跳轉，請按這裡</a>（Continue）。</p>`,
    "</body>",
    "</html>",
  ].join("\n");
}

function copyHeaders(from: Headers): Headers {
  const headers = new Headers();
  from.forEach((value, key) => {
    if (DROPPED_HEADERS.includes(key.toLowerCase())) return;
    // forEach 會把多個 Set-Cookie 合成一個，要另外逐一取出。
    if (key.toLowerCase() === "set-cookie") return;
    headers.set(key, value);
  });
  for (const cookie of from.getSetCookie()) headers.append("set-cookie", cookie);
  headers.set("cache-control", "no-store");
  return headers;
}

/**
 * 只處理「回應 POST 的 3xx，而且目的地會離開本站」。其他回應原樣回傳。
 */
export function softenOffSiteRedirect(
  request: Request,
  response: Response,
  ownOrigins: ReadonlySet<string>,
): Response {
  if (request.method !== "POST" || !REDIRECT_STATUSES.has(response.status)) return response;
  const location = response.headers.get("location");
  if (!location) return response;

  let target: URL;
  try {
    target = new URL(location, request.url);
  } catch {
    return response;
  }
  if (!leavesSite(target, ownOrigins)) return response;

  const url = target.toString();
  const headers = copyHeaders(response.headers);

  if (!NAVIGATION_PROTOCOLS.has(target.protocol)) {
    headers.set("content-type", "application/json");
    return new Response(JSON.stringify({ message: "Unsupported OAuth redirect protocol" }), { status: 400, headers });
  }

  if (isNavigation(request)) {
    headers.set("content-type", "text/html; charset=utf-8");
    // URL 裡有 authorization code，別讓它跟著 Referer 流去別處。
    headers.set("referrer-policy", "no-referrer");
    return new Response(metaRefreshHtml(url), { status: 200, headers });
  }
  headers.set("content-type", "application/json");
  return new Response(JSON.stringify({ redirect: true, url }), { status: 200, headers });
}
