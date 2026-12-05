import { useMemo, useState } from "react";
import { read, utils, type WorkBook, type WorkSheet } from "xlsx";
import { useT } from "../../i18n";
import { tableOf } from "../../lib/csv";
import { DataTable } from "../DataTable";
import { DocumentNote } from "./DocumentView";

type Opened = { book: WorkBook } | { error: string };

function openWorkbook(bytes: ArrayBuffer): Opened {
  try {
    return { book: read(bytes, { type: "array", cellDates: true }) };
  } catch (error) {
    return { error: String(error) };
  }
}

/** A sheet's cells as the text the spreadsheet shows for them - dates, currencies and percentages formatted. */
function recordsOf(book: WorkBook, sheetName: string): string[][] {
  const sheet = book.Sheets[sheetName] as WorkSheet | undefined;
  if (sheet === undefined) return [];
  // `raw: false` gives every cell as its formatted text, `defval` fills the gaps.
  return utils.sheet_to_json<string[]>(sheet, { header: 1, raw: false, defval: "", blankrows: false });
}

/**
 * A spreadsheet - .xlsx, .xls, .ods - read with SheetJS and shown sheet by
 * sheet in the same table a CSV file opens in, with the sheets as tabs along
 * the bottom the way a spreadsheet program has them.
 */
export default function SheetView({ bytes }: { bytes: ArrayBuffer }) {
  const t = useT();
  const opened = useMemo(() => openWorkbook(bytes), [bytes]);
  const [sheetIndex, setSheetIndex] = useState(0);
  const names = "book" in opened ? opened.book.SheetNames : [];
  // `at` answers undefined for a workbook with no sheet at all.
  const sheetName = names.at(Math.min(sheetIndex, names.length - 1));
  const table = useMemo(
    () => tableOf("book" in opened && sheetName !== undefined ? recordsOf(opened.book, sheetName) : []),
    [opened, sheetName],
  );

  if ("error" in opened) return <DocumentNote>{t("document.failed", { reason: opened.error })}</DocumentNote>;

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">
        <DataTable table={table} />
      </div>
      {names.length > 1 && (
        <div className="flex shrink-0 gap-0.5 overflow-x-auto border-t border-line bg-panel px-2 text-[12px]">
          {names.map((name, index) => (
            <button
              key={name}
              onClick={() => {
                setSheetIndex(index);
              }}
              className={`shrink-0 border-t-2 px-3 py-1 ${
                name === sheetName
                  ? "border-accent bg-bg text-fg"
                  : "border-transparent text-muted hover:text-fg"
              }`}
            >
              {name}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
