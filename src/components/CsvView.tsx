import { useMemo } from "react";
import { useT } from "../i18n";
import type { TranslationKey } from "../i18n/en";
import { parseCsv, type Delimiter } from "../lib/csv";
import { DataTable } from "./DataTable";

const DELIMITER_LABELS: Record<Delimiter, TranslationKey> = {
  ",": "csv.comma",
  ";": "csv.semicolon",
  "\t": "csv.tab",
  "|": "csv.pipe",
};

/** A delimited file as the table it is, saying which delimiter it was read on. */
export function CsvView({ text }: { text: string }) {
  const t = useT();
  const table = useMemo(() => parseCsv(text), [text]);
  return <DataTable table={table} about={<span>{t(DELIMITER_LABELS[table.delimiter])}</span>} />;
}
