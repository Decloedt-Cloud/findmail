import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    agentUpgrade: "security",
    // Company CSV uploads are about 230 MB. The proxy otherwise keeps only the first 10 MB.
    proxyClientMaxBodySize: "300mb",
  },
  serverExternalPackages: ["bullmq", "ioredis", "bcryptjs"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
