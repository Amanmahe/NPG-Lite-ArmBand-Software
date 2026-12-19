import type { NextConfig } from "next";

// Static export: `npm run build` writes plain files to ./out that any web
// server (or GitHub Pages / Netlify) can host. Web Bluetooth needs https:// or localhost.
const nextConfig: NextConfig = {
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || undefined,
  output: "export",
  images: { unoptimized: true },
  reactStrictMode: false, // engine objects are long-lived singletons; avoid double effects in dev
};
export default nextConfig;
