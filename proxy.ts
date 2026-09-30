import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * 公開デプロイ用の Basic 認証。
 * DASHBOARD_BASIC_AUTH_USER / DASHBOARD_BASIC_AUTH_PASSWORD の両方が設定されたときだけ有効（ローカルは未設定で素通り）。
 */
export function proxy(request: NextRequest) {
  const user = process.env.DASHBOARD_BASIC_AUTH_USER?.trim();
  const password = process.env.DASHBOARD_BASIC_AUTH_PASSWORD?.trim();
  if (!user || !password) return NextResponse.next();

  const header = request.headers.get("authorization") ?? "";
  if (header.startsWith("Basic ")) {
    try {
      const decoded = atob(header.slice("Basic ".length));
      const sep = decoded.indexOf(":");
      if (sep >= 0 && decoded.slice(0, sep) === user && decoded.slice(sep + 1) === password) {
        return NextResponse.next();
      }
    } catch {
      // 不正な Base64 は未認証扱い
    }
  }

  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="crypto-paper-trade", charset="UTF-8"' },
  });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
