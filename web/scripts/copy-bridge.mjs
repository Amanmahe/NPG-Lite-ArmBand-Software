// Copies the helper (../bridge) into public/bridge so the website can build
// the "Download helper" zip. Runs before `npm run dev` and `npm run build`.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(web, "..", "bridge");
const dst = join(web, "public", "bridge");
const files = ["bridge.py", "requirements.txt", "start_bridge.bat", "start_bridge.sh", "start_bridge.command"];

if (!existsSync(src)) {
  if (existsSync(join(dst, "bridge.py"))) {
    console.log("[copy-bridge] ../bridge not found; using the copy already in public/bridge");
    process.exit(0);
  }
  console.error("[copy-bridge] ../bridge not found and public/bridge is empty: the Download helper button would fail.");
  process.exit(1);
}
mkdirSync(dst, { recursive: true });
for (const f of files) copyFileSync(join(src, f), join(dst, f));
console.log(`[copy-bridge] copied ${files.length} helper files to public/bridge`);
