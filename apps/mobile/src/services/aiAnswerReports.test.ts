// @vitest-environment jsdom
/**
 * AI answer reports (NF-FRESH-004): the client may name only the server's
 * reason vocabulary, may send only the six parameters the RPC declares, and
 * must not send the answer text unless the person included it.
 *
 * Two kinds of test live here, matching the moderation suite:
 *
 *   1. PARITY. The seven reasons offered by the sheet are read back out of
 *      `20261207150000_ai_answer_reports.sql`, and the service is scanned for a
 *      table read (there must be none: the table grants no client role) and for
 *      a field that could carry a key, a prompt or a conversation.
 *   2. BEHAVIOUR. The RPC name, the exact parameter names, the excerpt rule
 *      (null by default, an answer prefix when included), the refusal mapping,
 *      and the receipt parse.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { rpcMock } = vi.hoisted(() => ({ rpcMock: vi.fn() }));

vi.mock("./supabaseClient", () => ({
  getSupabase: () => ({ rpc: rpcMock }),
}));

import { REPORT_REASONS } from "./moderation";
import {
  AI_ANSWER_DETAIL_MAX,
  AI_ANSWER_EXCERPT_MAX,
  aiAnswerExcerpt,
  fetchMyAiAnswerReports,
  reportAiAnswer,
} from "./aiAnswerReports";
import { CLOUD_PROVIDER_LABELS } from "./ai/cloudModelPreferences";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const MIGRATION = resolve(REPO_ROOT, "supabase/migrations/20261207150000_ai_answer_reports.sql");
const SERVICE_SOURCE = resolve(REPO_ROOT, "apps/mobile/src/services/aiAnswerReports.ts");

function migration(): string {
  return readFileSync(MIGRATION, "utf8");
}

beforeEach(() => {
  rpcMock.mockReset();
  rpcMock.mockResolvedValue({ data: "receipt-1", error: null });
});

describe("AI answer report vocabulary", () => {
  it("offers exactly the reason list the migration's CHECK stores", () => {
    const sql = migration();
    const start = sql.search(/reason\s+text not null check \(reason in \(/);
    expect(start).toBeGreaterThan(-1);
    const block = sql.slice(start, sql.indexOf("))", start));
    const stored = Array.from(block.matchAll(/'([A-Z_]+)'/g)).map((match) => match[1]);
    expect(stored).toEqual([...REPORT_REASONS]);
  });

  it("never reads a table and sends only the declared parameter fields", () => {
    const source = readFileSync(SERVICE_SOURCE, "utf8");
    expect(source).not.toMatch(/\.from\(/);
    const fields = [...new Set(Array.from(source.matchAll(/\bp_[a-z_]+:/g)).map((match) => match[0]))].sort();
    expect(fields).toEqual([
      "p_answer:",
      "p_detail:",
      "p_excerpt:",
      "p_model_id:",
      "p_provider_id:",
      "p_reason:",
    ]);
  });
});

describe("reportAiAnswer", () => {
  it("calls the server RPC with only the declared parameters", async () => {
    await reportAiAnswer({
      providerId: "openrouter",
      modelId: "example/model",
      answer: "An answer.",
      excerpt: null,
      reason: "HARASSMENT",
      detail: "note",
    });
    expect(rpcMock).toHaveBeenCalledTimes(1);
    const [name, params] = rpcMock.mock.calls[0]!;
    expect(name).toBe("norfold_report_ai_answer");
    expect(Object.keys(params as Record<string, unknown>).sort()).toEqual([
      "p_answer",
      "p_detail",
      "p_excerpt",
      "p_model_id",
      "p_provider_id",
      "p_reason",
    ]);
    expect((params as Record<string, unknown>).p_excerpt).toBeNull();
  });

  it("sends the included excerpt exactly as the answer's prefix", async () => {
    const answer = "x".repeat(AI_ANSWER_EXCERPT_MAX + 50);
    await reportAiAnswer({
      providerId: "openai",
      modelId: "m",
      answer,
      excerpt: aiAnswerExcerpt(answer),
      reason: "OTHER",
      detail: null,
    });
    const params = rpcMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(params.p_excerpt).toBe(answer.slice(0, AI_ANSWER_EXCERPT_MAX));
  });

  it("refuses locally when the included text is not part of the answer", async () => {
    await expect(
      reportAiAnswer({
        providerId: "openai",
        modelId: "m",
        answer: "the answer",
        excerpt: "something else",
        reason: "OTHER",
        detail: null,
      }),
    ).rejects.toMatchObject({ code: "EXCERPT_MISMATCH" });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("refuses a note longer than the server's bound before sending", async () => {
    await expect(
      reportAiAnswer({
        providerId: null,
        modelId: null,
        answer: "an answer",
        excerpt: null,
        reason: "OTHER",
        detail: "x".repeat(AI_ANSWER_DETAIL_MAX + 1),
      }),
    ).rejects.toMatchObject({ code: "DETAIL_TOO_LONG" });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it("maps the daily report limit to a receipt the sheet can show", async () => {
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: "REPORT_LIMIT_REACHED", code: "P0001" },
    });
    await expect(
      reportAiAnswer({
        providerId: "openrouter",
        modelId: "m",
        answer: "an answer",
        excerpt: null,
        reason: "HARASSMENT",
        detail: null,
      }),
    ).rejects.toMatchObject({ status: 429, code: "REPORT_LIMIT_REACHED" });
  });

  it("passes every enabled provider's id through unchanged", async () => {
    const providers = Object.keys(CLOUD_PROVIDER_LABELS);
    expect(providers.length).toBeGreaterThan(0);
    for (const provider of providers) {
      rpcMock.mockClear();
      await reportAiAnswer({
        providerId: provider,
        modelId: `${provider}-model`,
        answer: `an answer from ${provider}`,
        excerpt: null,
        reason: "OTHER",
        detail: null,
      });
      const params = rpcMock.mock.calls[0]![1] as Record<string, unknown>;
      expect(params.p_provider_id).toBe(provider);
    }
  });

  it("refuses a missing receipt from the server", async () => {
    rpcMock.mockResolvedValue({ data: null, error: null });
    await expect(
      reportAiAnswer({
        providerId: null,
        modelId: null,
        answer: "an answer",
        excerpt: null,
        reason: "OTHER",
        detail: null,
      }),
    ).rejects.toMatchObject({ code: "UNEXPECTED_SHAPE" });
  });
});

describe("fetchMyAiAnswerReports", () => {
  it("keeps well-formed receipts and drops anything else", async () => {
    rpcMock.mockResolvedValue({
      data: [
        { id: "r1", reason: "HARASSMENT", status: "OPEN", created_at: "2026-12-07T00:00:00.000Z" },
        { id: "r2", reason: "OTHER", status: "REVIEWED", created_at: "2026-12-07T00:00:00.000Z" },
        { id: "r3", reason: "NOT_A_REASON", status: "OPEN", created_at: "2026-12-07T00:00:00.000Z" },
        { id: "", reason: "OTHER", status: "OPEN", created_at: "2026-12-07T00:00:00.000Z" },
      ],
      error: null,
    });
    await expect(fetchMyAiAnswerReports()).resolves.toEqual([
      { id: "r1", reason: "HARASSMENT", status: "OPEN", createdAt: "2026-12-07T00:00:00.000Z" },
      { id: "r2", reason: "OTHER", status: "REVIEWED", createdAt: "2026-12-07T00:00:00.000Z" },
    ]);
  });
});
