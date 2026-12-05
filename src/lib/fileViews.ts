import { isDelimitedFile } from "./csv";

/**
 * Files that open as something other than their text.
 *
 * A .csv is a table, a .md is a document, a .json or .xml is a tree, an .html
 * is a page; the text is what a program reads, not what a person opens the
 * file to see. The other side is one click away, per file, so a person editing
 * a README switches once and stays there until they open another file.
 */
export type RenderedView = "table" | "markdown" | "json" | "xml" | "page";

/** XML by another name: the build and package files a developer opens most. */
const XML_EXTENSIONS = /\.(xml|xsd|xsl|xslt|csproj|vbproj|fsproj|props|targets|nuspec|pom|plist|svg)$/i;

export function renderedViewOf(path: string): RenderedView | null {
  if (isDelimitedFile(path)) return "table";
  if (/\.(md|markdown)$/i.test(path)) return "markdown";
  if (/\.json$/i.test(path)) return "json";
  if (XML_EXTENSIONS.test(path)) return "xml";
  if (/\.html?$/i.test(path)) return "page";
  return null;
}

/**
 * Files that have no text side at all - a PDF, a Word document, a spreadsheet -
 * and open in a view of their own, read-only. A legacy binary `.doc` is not
 * among them: no library reads it faithfully, so it goes to the system like
 * any other file the editor cannot show.
 */
export type DocumentKind = "pdf" | "word" | "sheet";

export function documentKindOf(path: string): DocumentKind | null {
  if (/\.pdf$/i.test(path)) return "pdf";
  if (/\.docx$/i.test(path)) return "word";
  if (/\.(xlsx|xlsm|xls|ods)$/i.test(path)) return "sheet";
  return null;
}

/**
 * Whether the file opens on its rendered side. A web page opens on its code:
 * it is opened to be edited far more often than to be looked at, and running
 * its scripts is something to ask for rather than something opening a file
 * does.
 */
export function opensRendered(view: RenderedView): boolean {
  return view !== "page";
}
