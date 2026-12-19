// Prefix for files in /public. Set NEXT_PUBLIC_BASE_PATH (and basePath in
// next.config.ts) only if you host the app under a sub-path, e.g. GitHub Pages
// project sites: NEXT_PUBLIC_BASE_PATH=/my-repo
export const BASE = process.env.NEXT_PUBLIC_BASE_PATH || "";
export const asset = (p: string) => `${BASE}/${p.replace(/^\//, "")}`;
