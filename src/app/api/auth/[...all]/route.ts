import { auth } from "@/lib/auth";
import { softenOffSiteRedirect } from "@/lib/auth-redirect";
import { trustedOrigins } from "@/lib/base-url";
import { toNextJsHandler } from "better-auth/next-js";

const handlers = toNextJsHandler(auth.handler);

export const { GET } = handlers;

/**
 * POST 的回應若是 302 出站（MCP client 的 redirect_uri、IdP），改成 meta refresh /
 * `{ redirect, url }`，讓 CSP `form-action 'self'` 與 fetch 的 CORS 都不會擋在半路。
 * 原因與完整的導頁鏈見 src/lib/auth-redirect.ts。
 */
export async function POST(request: Request): Promise<Response> {
  const response = await handlers.POST(request);
  const own = new Set([new URL(request.url).origin, ...trustedOrigins()]);
  return softenOffSiteRedirect(request, response, own);
}
