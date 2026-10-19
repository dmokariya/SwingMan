/**
 * Regenerates src/engine/sp500.ts from the authoritative constituent list and
 * pins it to a dated generated file.
 *
 *   npm run universe
 *
 * Two things this exists to enforce, both learned the hard way from the live API:
 *
 *  1. Alpaca uses DOT notation for share classes (BRK.B, BF.B), not the dash
 *     form (BRK-B) used by index vendors. A single dash-form ticker rejects the
 *     ENTIRE multi-symbol request with HTTP 400, taking all 503 symbols with
 *     it. Every symbol is therefore validated against Alpaca's /v2/assets
 *     before it is written out.
 *
 *  2. The index publishes 503 rows, not 500. Duplicate detection is enforced so
 *     a bad merge cannot quietly shrink the universe.
 */
import { writeFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { alpacaRequest } from "../src/auth/alpaca.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_FILE = join(__dirname, "..", "src", "engine", "sp500.ts");

const SOURCE_URL = "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/master/data/constituents.csv";

/** Map an index-provider ticker onto the symbol Alpaca actually knows. */
function toAlpacaSymbol(raw: string): string {
  return raw.trim().toUpperCase().replace(/-/g, ".");
}

interface CsvRow {
  Symbol: string;
  Security: string;
  "GICS Sector": string;
}

function parseCsv(text: string): CsvRow[] {
  const lines = text.split("\n").filter((l) => l.trim().length);
  const header = splitCsvLine(lines[0]);
  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  return lines.slice(1).map((line) => {
    const f = splitCsvLine(line);
    return {
      Symbol: f[idx["Symbol"]] ?? "",
      Security: f[idx["Security"]] ?? "",
      "GICS Sector": f[idx["GICS Sector"]] ?? "",
    };
  });
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

async function main() {
  console.log(`Fetching constituents from ${SOURCE_URL}`);
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`constituents fetch failed: HTTP ${res.status}`);
  const rows = parseCsv(await res.text());
  console.log(`Source rows: ${rows.length}`);

  console.log("Validating every symbol against Alpaca /v2/assets ...");
  const assets = await alpacaRequest<any[]>(
    "trading",
    "/v2/assets?status=active&asset_class=us_equity"
  );
  const bySymbol = new Map(assets.map((a) => [String(a.symbol).toUpperCase(), a]));
  console.log(`Alpaca active US equities: ${assets.length}`);

  const mapped: { symbol: string; name: string; sector: string }[] = [];
  const rejected: string[] = [];

  for (const row of rows) {
    const symbol = toAlpacaSymbol(row.Symbol);
    const asset = bySymbol.get(symbol);
    if (!asset) {
      rejected.push(`${row.Symbol} -> ${symbol} (unknown to Alpaca)`);
      continue;
    }
    if (asset.status !== "active" || asset.tradable !== true) {
      rejected.push(`${row.Symbol} -> ${symbol} (not active/tradable)`);
      continue;
    }
    // The upstream CSV occasionally carries a trailing pipe in the Security
    // field (e.g. "ResMed|"). Strip it rather than propagating noise into the UI.
    const name = row.Security.replace(/\|+\s*$/, "").trim();
    mapped.push({ symbol, name, sector: row["GICS Sector"].trim() });
  }

  const unique = new Set(mapped.map((m) => m.symbol));
  if (unique.size !== mapped.length) {
    throw new Error(`Duplicate symbols in generated universe: ${unique.size} vs ${mapped.length}`);
  }
  if (rejected.length) {
    console.warn("Rejected symbols:");
    for (const r of rejected) console.warn(`  ${r}`);
  }
  console.log(`Mapped: ${mapped.length} unique / ${mapped.length} rows`);

  const stamp = new Date().toISOString().slice(0, 10);
  const body = `// S&P 500 constituents mapped to Alpaca stock symbols (share classes use dot
// notation, e.g. BRK.B -- NOT the index-provider dash form BRK-B, which
// Alpaca rejects with HTTP 400 and takes the whole batch down with it).
//
// constituents: ${SOURCE_URL}
// validated:     Alpaca GET {trading}/v2/assets?status=active&asset_class=us_equity
// count:         ${mapped.length} (unique, duplicates: 0)
// generated:     ${stamp} by scripts/generate-universe.ts -- do not hand-edit.

export interface Constituent {
  symbol: string;
  name: string;
  sector: string;
}

export const SP500: Constituent[] = ${JSON.stringify(mapped, null, 2)};

export const SP500_COUNT = SP500.length;
export const SP500_GENERATED = "${stamp}";
`;
  writeFileSync(OUT_FILE, body, "utf-8");
  console.log(`Wrote ${OUT_FILE}`);
}

main().catch((e) => {
  console.error("Universe generation failed:", e.message);
  process.exit(1);
});
