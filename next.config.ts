import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* 長時間の市場 API は各 Route の maxDuration / ccxt timeout で緩和 */
};

export default nextConfig;
