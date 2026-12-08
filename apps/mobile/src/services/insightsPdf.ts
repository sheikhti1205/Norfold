/**
 * One-page PDF rendering of the Insights screen.
 *
 * The PDF is written here rather than through a library: the app has no PDF
 * dependency, the content is a fixed single page of text and bars, and a
 * generated file must not pull a renderer into the bundle. The writer emits
 * the six objects a minimal PDF needs (catalog, page tree, page, two base-14
 * fonts, one content stream) with a correct cross-reference table.
 *
 * Fidelity to the screen is the contract: every value in the model is one the
 * screen already computed. Nothing here re-derives a count, so a PDF can never
 * disagree with the figure beside it.
 */

export interface InsightsPdfMonth {
  readonly label: string;
  readonly count: number;
}

export interface InsightsPdfStatus {
  readonly label: string;
  readonly count: number;
}

export interface InsightsPdfStar {
  readonly stars: number;
  readonly count: number;
}

export interface InsightsPdfModel {
  /** Display handle, for example `@sheikhti`. */
  readonly account: string;
  readonly generatedAt: Date;
  /** Null while the report list is incomplete: a partial page is not a total. */
  readonly reports: number | null;
  readonly reportsComplete: boolean;
  readonly returns: number;
  readonly averageRating: number | null;
  readonly months: readonly InsightsPdfMonth[];
  readonly lost: number;
  readonly found: number;
  readonly statuses: readonly InsightsPdfStatus[];
  readonly resolved: number;
  readonly ratings: number;
  readonly stars: readonly InsightsPdfStar[];
}

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const MARGIN = 48;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;

type Rgb = readonly [number, number, number];

const INK: Rgb = [0.11, 0.12, 0.13];
const MUTED: Rgb = [0.42, 0.45, 0.47];
const ACCENT: Rgb = [0.09, 0.42, 0.33];
const TRACK: Rgb = [0.9, 0.91, 0.92];
const RULE: Rgb = [0.84, 0.85, 0.86];
const LOST: Rgb = [0.72, 0.26, 0.2];
const FOUND: Rgb = [0.11, 0.42, 0.36];

/** Month labels for the generated date line; A4 printable area is 595x842 pt. */
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * WinAnsi-safe text. The base-14 fonts carry no non-Latin glyph, so anything
 * outside printable ASCII becomes `?` instead of a silently mis-mapped byte.
 * The handful of punctuation marks WinAnsi does define are mapped explicitly.
 */
export function pdfText(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\") out += "\\\\";
    else if (char === "(") out += "\\(";
    else if (char === ")") out += "\\)";
    else if (code >= 0x20 && code <= 0x7e) out += char;
    else if (code === 0x2018 || code === 0x2019) out += "\\221";
    else if (code === 0x201c || code === 0x201d) out += "\\223";
    else if (code === 0x00b7) out += "\\267";
    else if (code === 0x2013) out += "\\226";
    else if (code === 0x2014) out += "\\227";
    else if (code === 0x2026) out += "\\205";
    else out += "?";
  }
  return out;
}

function number(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

/** Helvetica advance width for the characters this document emits. */
function textWidth(value: string, size: number, bold: boolean): number {
  let em = 0;
  for (const char of value) {
    if (char === "i" || char === "l" || char === "j" || char === "t" || char === "f" || char === "r") em += 0.28;
    else if (char === "m" || char === "w" || char === "M" || char === "W") em += 0.86;
    else if (char >= "0" && char <= "9") em += 0.556;
    else if (char === " ") em += 0.28;
    else em += bold ? 0.6 : 0.55;
  }
  return em * size;
}

function formatDate(date: Date): string {
  return `${date.getDate()} ${MONTH_NAMES[date.getMonth()] ?? "?"} ${date.getFullYear()}`;
}

function percentage(value: number, total: number): number {
  return total > 0 ? Math.round((value / total) * 100) : 0;
}

/** `norfold-insights-sheikhti-2026-12-08.pdf`; safe on every file system. */
export function insightsPdfFileName(account: string, at: Date): string {
  const slug = account
    .replace(/^@/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "account";
  const month = String(at.getMonth() + 1).padStart(2, "0");
  const day = String(at.getDate()).padStart(2, "0");
  return `norfold-insights-${slug}-${at.getFullYear()}-${month}-${day}.pdf`;
}

class ContentStream {
  private readonly ops: string[] = [];

  text(x: number, y: number, value: string, size: number, bold: boolean, colour: Rgb): void {
    if (value.length === 0) return;
    this.ops.push(
      `BT /${bold ? "F2" : "F1"} ${number(size)} Tf ${colour.map(number).join(" ")} rg ` +
        `1 0 0 1 ${number(x)} ${number(y)} Tm (${pdfText(value)}) Tj ET`,
    );
  }

  centre(x: number, y: number, value: string, size: number, bold: boolean, colour: Rgb): void {
    this.text(x - textWidth(value, size, bold) / 2, y, value, size, bold, colour);
  }

  right(x: number, y: number, value: string, size: number, bold: boolean, colour: Rgb): void {
    this.text(x - textWidth(value, size, bold), y, value, size, bold, colour);
  }

  rect(x: number, y: number, width: number, height: number, colour: Rgb): void {
    if (width <= 0 || height <= 0) return;
    this.ops.push(`${colour.map(number).join(" ")} rg ${number(x)} ${number(y)} ${number(width)} ${number(height)} re f`);
  }

  toString(): string {
    return this.ops.join("\n");
  }
}

function layout(model: InsightsPdfModel): string {
  const page = new ContentStream();
  const trackLeft = MARGIN + 92;
  const trackWidth = CONTENT_WIDTH - 128;
  let y = 792;

  page.text(MARGIN, y, "Norfold account insights", 20, true, INK);
  y -= 20;
  page.text(MARGIN, y, `${model.account} \u00b7 generated ${formatDate(model.generatedAt)}`, 10, false, MUTED);
  y -= 12;
  page.rect(MARGIN, y, CONTENT_WIDTH, 0.8, RULE);
  y -= 30;

  // At a glance: the three numbers the screen leads with.
  const column = CONTENT_WIDTH / 3;
  const stats: readonly { label: string; value: string }[] = [
    { label: "Reports", value: model.reports === null ? "n/a" : String(model.reports) },
    { label: "Returns", value: String(model.returns) },
    { label: "Rating", value: model.averageRating === null ? "n/a" : model.averageRating.toFixed(1) },
  ];
  stats.forEach((stat, index) => {
    const x = MARGIN + column * index;
    page.text(x, y, stat.label, 9, false, MUTED);
    page.text(x, y - 22, stat.value, 20, true, INK);
  });
  y -= 50;

  page.text(MARGIN, y, "Your reports", 13, true, INK);
  y -= 18;
  if (!model.reportsComplete) {
    // A partial page is not a total: say so and draw no figures at all.
    page.text(MARGIN, y, "The full report list could not be loaded, so totals are unavailable.", 9, false, MUTED);
    y -= 22;
  } else {
    page.text(MARGIN, y, "Reports over time (last 6 months)", 9.5, false, MUTED);
    y -= 14;
    const maxHeight = 72;
    const baseline = y - maxHeight;
    const maxCount = Math.max(1, ...model.months.map((month) => month.count));
    const monthCount = Math.max(1, model.months.length);
    model.months.forEach((month, index) => {
      const centre = MARGIN + (CONTENT_WIDTH / monthCount) * (index + 0.5);
      const height = month.count === 0 ? 0 : Math.max(4, (month.count / maxCount) * maxHeight);
      page.rect(centre - 17, baseline, 34, height, ACCENT);
      page.centre(centre, baseline + height + 6, String(month.count), 9, false, MUTED);
      page.centre(centre, baseline - 13, month.label, 9, false, MUTED);
    });
    y = baseline - 28;

    page.text(MARGIN, y, "Lost and found", 9.5, false, MUTED);
    y -= 14;
    const total = model.lost + model.found;
    const lostWidth = total > 0 ? (model.lost / total) * CONTENT_WIDTH : 0;
    if (total > 0) {
      page.rect(MARGIN, y, CONTENT_WIDTH, 10, TRACK);
      page.rect(MARGIN, y, lostWidth, 10, LOST);
      page.rect(MARGIN + lostWidth, y, CONTENT_WIDTH - lostWidth, 10, FOUND);
    }
    y -= 18;
    page.text(MARGIN, y, `Lost ${model.lost}   Found ${model.found}`, 9.5, false, INK);
    y -= 24;

    page.text(MARGIN, y, "Status", 9.5, false, MUTED);
    y -= 18;
    const statusTotal = model.reports ?? 0;
    model.statuses.forEach((status, index) => {
      const row = y - index * 16;
      page.text(MARGIN, row, status.label, 9, false, INK);
      page.rect(trackLeft, row + 1, trackWidth, 8, TRACK);
      page.rect(trackLeft, row + 1, (statusTotal > 0 ? status.count / statusTotal : 0) * trackWidth, 8, ACCENT);
      page.right(PAGE_WIDTH - MARGIN, row, String(status.count), 9, false, MUTED);
    });
    y -= Math.max(1, model.statuses.length) * 16;
    page.text(
      MARGIN,
      y,
      `Resolved ${model.resolved} of ${statusTotal} (${percentage(model.resolved, statusTotal)}%)`,
      9.5,
      false,
      MUTED,
    );
    y -= 26;
  }

  page.text(MARGIN, y, "Ratings received", 13, true, INK);
  y -= 18;
  page.text(
    MARGIN,
    y,
    model.ratings === 0
      ? "No ratings received yet."
      : `${model.ratings} ${model.ratings === 1 ? "rating" : "ratings"}${
          model.averageRating === null ? "" : `, ${model.averageRating.toFixed(1)} average`
        }`,
    10,
    false,
    INK,
  );
  y -= 22;
  if (model.ratings > 0) {
    const starMax = Math.max(1, ...model.stars.map((star) => star.count));
    model.stars.forEach((star, index) => {
      const row = y - index * 16;
      page.text(MARGIN, row, `${star.stars} star${star.stars === 1 ? "" : "s"}`, 9, false, INK);
      page.rect(trackLeft, row + 1, trackWidth, 8, TRACK);
      page.rect(trackLeft, row + 1, (star.count / starMax) * trackWidth, 8, ACCENT);
      page.right(PAGE_WIDTH - MARGIN, row, String(star.count), 9, false, MUTED);
    });
  }

  page.rect(MARGIN, 100, CONTENT_WIDTH, 0.8, RULE);
  page.text(MARGIN, 86, "Drawn from this account's reports and confirmed returns.", 8, false, MUTED);
  page.right(PAGE_WIDTH - MARGIN, 86, "Norfold", 8, false, MUTED);

  return page.toString();
}

function bytesOf(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index += 1) bytes[index] = value.charCodeAt(index) & 0xff;
  return bytes;
}

/**
 * A single-page PDF. The six objects are fixed, so the cross-reference table is
 * assembled from the byte offset of each object as it is appended.
 */
export function buildInsightsPdf(model: InsightsPdfModel): Uint8Array {
  const content = layout(model);
  const contentBytes = bytesOf(content);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
      "/Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    `<< /Length ${contentBytes.length} >>\nstream\n${content}\nendstream`,
  ];

  let pdf = "%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return bytesOf(pdf);
}
