import { Download } from "lucide-react";
import { buttonClass } from "./ui";

/** "Export CSV" for a table. Plain link: works without JavaScript and respects the session cookie. */
export function ExportLink({ table, params }: { table: string; params?: Record<string, string | undefined> }) {
  const q = new URLSearchParams({ format: "csv" });
  for (const [k, v] of Object.entries(params ?? {})) if (v) q.set(k, v);
  return (
    <a href={`/api/export/${table}?${q}`} className={buttonClass("secondary", "sm")} download>
      <Download size={14} aria-hidden="true" /> Export CSV
    </a>
  );
}
