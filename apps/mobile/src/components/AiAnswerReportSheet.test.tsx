// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

const { mockReport } = vi.hoisted(() => ({ mockReport: vi.fn() }));

// The service is mocked, not the network: the real reason vocabulary and the
// real labels stay, only the server call is replaced.
vi.mock("../services/aiAnswerReports", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/aiAnswerReports")>();
  return { ...actual, reportAiAnswer: (...args: unknown[]) => mockReport(...args) };
});

import { AiAnswerReportSheet, type AiAnswerReportTarget } from "./AiAnswerReportSheet";

afterEach(cleanup);

beforeEach(() => {
  mockReport.mockReset();
  mockReport.mockResolvedValue("receipt-1");
});

const TARGET: AiAnswerReportTarget = {
  answer: "An offensive synthetic answer that the reader wants to report.",
  providerId: "openrouter",
  modelId: "example/model",
  sourceLabel: "OpenRouter · example/model",
};

describe("the AI answer report sheet", () => {
  it("offers the seven server reasons and no eighth option", () => {
    render(<AiAnswerReportSheet open onClose={() => {}} target={TARGET} />);
    expect(screen.getAllByRole("radio")).toHaveLength(7);
    expect(screen.getByText(/answer from/i).textContent).toContain("OpenRouter · example/model");
  });

  it("does not send the answer text unless the person includes it", async () => {
    render(<AiAnswerReportSheet open onClose={() => {}} target={TARGET} />);
    expect(screen.queryByTestId("ai-report-preview")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /harassment/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /send report/i }));
    });
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0]![0]).toMatchObject({
      providerId: "openrouter",
      modelId: "example/model",
      reason: "HARASSMENT",
      excerpt: null,
    });
  });

  it("previews and sends only the answer's bounded prefix when included", async () => {
    render(<AiAnswerReportSheet open onClose={() => {}} target={TARGET} />);
    fireEvent.click(screen.getByRole("checkbox", { name: /include the answer text/i }));
    const preview = screen.getByTestId("ai-report-preview");
    expect(preview.textContent).toContain(TARGET.answer);
    fireEvent.click(screen.getByRole("radio", { name: /something else/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /send report/i }));
    });
    expect(mockReport.mock.calls[0]![0]).toMatchObject({
      excerpt: TARGET.answer.slice(0, 1000),
    });
  });

  it("shows the receipt only after the server confirms it", async () => {
    const onReported = vi.fn();
    render(<AiAnswerReportSheet open onClose={() => {}} target={TARGET} onReported={onReported} />);
    fireEvent.click(screen.getByRole("radio", { name: /something else/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /send report/i }));
    });
    expect(screen.getByTestId("ai-report-receipt")).toBeTruthy();
    expect(onReported).toHaveBeenCalledWith("receipt-1");
  });

  it("keeps the form and the message when the server refuses", async () => {
    mockReport.mockRejectedValue(new Error("You've sent a lot of reports today. Try again tomorrow."));
    render(<AiAnswerReportSheet open onClose={() => {}} target={TARGET} />);
    fireEvent.click(screen.getByRole("radio", { name: /something else/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /send report/i }));
    });
    expect(screen.getByRole("alert").textContent).toMatch(/a lot of reports today/i);
    expect(screen.queryByTestId("ai-report-receipt")).toBeNull();
  });

  it("requires a reason before sending", async () => {
    render(<AiAnswerReportSheet open onClose={() => {}} target={TARGET} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /send report/i }));
    });
    expect(mockReport).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toMatch(/choose what is wrong/i);
  });
});
