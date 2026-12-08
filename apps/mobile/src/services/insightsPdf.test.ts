// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildInsightsPdf, insightsPdfFileName, pdfText, type InsightsPdfModel } from "./insightsPdf";

const model: InsightsPdfModel = {
  account: "@sheikhti",
  generatedAt: new Date(2026, 11, 8),
  reports: 9,
  reportsComplete: true,
  returns: 2,
  averageRating: 4.5,
  months: [
    { label: "Jul", count: 1 },
    { label: "Aug", count: 2 },
    { label: "Sep", count: 2 },
    { label: "Oct", count: 1 },
    { label: "Nov", count: 1 },
    { label: "Dec", count: 2 },
  ],
  lost: 6,
  found: 3,
  statuses: [
    { label: "Open", count: 3 },
    { label: "Matched", count: 1 },
    { label: "Recovered", count: 3 },
    { label: "Closed", count: 2 },
  ],
  resolved: 5,
  ratings: 2,
  stars: [
    { stars: 5, count: 1 },
    { stars: 4, count: 1 },
    { stars: 3, count: 0 },
    { stars: 2, count: 0 },
    { stars: 1, count: 0 },
  ],
};

function decode(bytes: Uint8Array): string {
  return new TextDecoder("latin1").decode(bytes);
}

describe("insightsPdfFileName", () => {
  it("strips the handle marker and dates the file", () => {
    expect(insightsPdfFileName("@sheikhti", new Date(2026, 11, 8))).toBe("norfold-insights-sheikhti-2026-12-08.pdf");
  });

  it("keeps a hostile handle inside one safe file name", () => {
    expect(insightsPdfFileName("@../san/jida mahi", new Date(2026, 0, 2))).toBe(
      "norfold-insights-san-jida-mahi-2026-01-02.pdf",
    );
  });
});

describe("buildInsightsPdf", () => {
  it("writes a complete PDF whose startxref points at the table", () => {
    const pdf = decode(buildInsightsPdf(model));
    expect(pdf.startsWith("%PDF-1.4\n")).toBe(true);
    expect(pdf.endsWith("%%EOF\n")).toBe(true);
    expect(pdf).toContain("/Type /Catalog");
    expect(pdf).toContain("/Count 1");

    const match = /startxref\n(\d+)\n%%EOF\n$/.exec(pdf);
    expect(match).not.toBeNull();
    const offset = Number(match?.[1]);
    expect(pdf.slice(offset, offset + 4)).toBe("xref");
    expect(pdf.slice(offset)).toContain("trailer\n<< /Size 7 /Root 1 0 R >>");
  });

  it("declares the stream length it actually wrote", () => {
    const pdf = decode(buildInsightsPdf(model));
    const declared = /\/Length (\d+) >>\nstream\n/.exec(pdf)?.[1];
    const start = pdf.indexOf("stream\n") + "stream\n".length;
    const end = pdf.indexOf("\nendstream", start);
    expect(Number(declared)).toBe(end - start);
  });

  it("prints the numbers the screen showed", () => {
    const pdf = decode(buildInsightsPdf(model));
    expect(pdf).toContain("(Reports over time \\(last 6 months\\)) Tj");
    expect(pdf).toContain("(Resolved 5 of 9 \\(56%\\)) Tj");
    expect(pdf).toContain("(Lost 6   Found 3) Tj");
    expect(pdf).toContain("(2 ratings, 4.5 average) Tj");
    for (const month of ["1", "2"]) expect(pdf).toContain(`(${month}) Tj`);
  });

  it("says n/a rather than inventing a total it does not have", () => {
    const pdf = decode(buildInsightsPdf({ ...model, reports: null, reportsComplete: false }));
    expect(pdf).toContain("(n/a) Tj");
    expect(pdf).toContain("(The full report list could not be loaded, so totals are unavailable.) Tj");
  });

  it("escapes the characters a PDF string cannot carry raw", () => {
    expect(pdfText("a(b)c\\d")).toBe("a\\(b\\)c\\\\d");
    expect(pdfText("Caf\u00e9 \u2014 ok")).toBe("Caf? \\227 ok");
    const pdf = decode(buildInsightsPdf({ ...model, account: "@a(b)" }));
    expect(pdf).toContain("(@a\\(b\\) ");
  });

  it("does not divide by zero when there are no months", () => {
    const pdf = decode(buildInsightsPdf({ ...model, months: [] }));
    expect(pdf).not.toContain("NaN");
  });
});
