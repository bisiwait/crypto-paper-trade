"use client";

import type { ReactNode } from "react";
import { SWRConfig } from "swr";

export function SWRProvider({ children }: { children: ReactNode }) {
  return (
    <SWRConfig
      value={{
        revalidateOnFocus: false,
        dedupingInterval: 5_000,
        shouldRetryOnError: true,
        errorRetryCount: 8,
        onErrorRetry(error, _key, _config, revalidate, { retryCount }) {
          if (retryCount >= 10) return;
          const msg = error instanceof Error ? error.message : String(error);
          const rateLimited =
            /510|"code"\s*:\s*510|too frequent|too many requests|429|rate limit|RATE_LIMIT|DDoS|frequent/i.test(
              msg
            );
          if (!rateLimited && retryCount >= 2) return;
          const delay = rateLimited
            ? Math.min(28_000, 1_000 * 2 ** retryCount + Math.random() * 600)
            : 1_500 * (retryCount + 1);
          setTimeout(() => {
            void revalidate({ retryCount });
          }, delay);
        },
      }}
    >
      {children}
    </SWRConfig>
  );
}
