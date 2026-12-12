import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  POLICY_VERSION,
  acceptCurrentPolicies,
  acceptPolicies,
  fetchPolicyStatus,
  isPolicyAccepted,
  loadPolicyStatus,
  mapPolicyStatus,
  resetPolicyStatusCache,
} from "./policyAcceptance";

const { clientMock } = vi.hoisted(() => ({ clientMock: { rpc: vi.fn() } }));

vi.mock("./supabaseClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./supabaseClient")>();
  return { ...actual, getSupabase: () => clientMock };
});

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");

beforeEach(() => {
  clientMock.rpc.mockReset();
  resetPolicyStatusCache();
});

describe("mapPolicyStatus", () => {
  it("falls back to the build's label and no acceptance for an empty result", () => {
    expect(mapPolicyStatus(undefined)).toEqual({
      requiredVersion: POLICY_VERSION,
      acceptedVersion: null,
      acceptedAt: null,
    });
  });

  it("keeps the server's required revision, not the client's label", () => {
    expect(
      mapPolicyStatus({
        required_version: "2027-01-01",
        accepted_version: "2026-12-07",
        accepted_at: "2026-12-07T10:00:00Z",
      }),
    ).toEqual({
      requiredVersion: "2027-01-01",
      acceptedVersion: "2026-12-07",
      acceptedAt: "2026-12-07T10:00:00Z",
    });
  });
});

describe("isPolicyAccepted", () => {
  it("is true only when the stored revision is the required one", () => {
    expect(isPolicyAccepted({ requiredVersion: "a", acceptedVersion: "a", acceptedAt: "t" })).toBe(true);
    expect(isPolicyAccepted({ requiredVersion: "b", acceptedVersion: "a", acceptedAt: "t" })).toBe(false);
    expect(isPolicyAccepted({ requiredVersion: "a", acceptedVersion: null, acceptedAt: null })).toBe(false);
  });
});

describe("fetchPolicyStatus", () => {
  it("calls the status RPC and maps its single row", async () => {
    clientMock.rpc.mockResolvedValue({
      data: [{ required_version: "2026-12-07", accepted_version: null, accepted_at: null }],
      error: null,
    });
    expect(await fetchPolicyStatus()).toEqual({
      requiredVersion: "2026-12-07",
      acceptedVersion: null,
      acceptedAt: null,
    });
    expect(clientMock.rpc).toHaveBeenCalledWith("norfold_policy_status_client", {});
  });

  it("surfaces a backend refusal with its status", async () => {
    clientMock.rpc.mockResolvedValue({ data: null, error: { message: "Not authenticated", code: "28000" } });
    await expect(fetchPolicyStatus()).rejects.toMatchObject({ status: 401 });
  });
});

describe("acceptPolicies", () => {
  it("uses the acceptance RPC, never a version argument", async () => {
    clientMock.rpc.mockResolvedValue({
      data: [{ required_version: "2026-12-07", accepted_version: "2026-12-07", accepted_at: "2026-12-07T10:00:00Z" }],
      error: null,
    });
    expect((await acceptPolicies()).acceptedVersion).toBe("2026-12-07");
    expect(clientMock.rpc).toHaveBeenCalledWith("norfold_accept_client_policies", {});
  });
});

describe("loadPolicyStatus", () => {
  it("reads once per account and shares the answer", async () => {
    clientMock.rpc.mockResolvedValue({
      data: [{ required_version: "2026-12-07", accepted_version: null, accepted_at: null }],
      error: null,
    });
    const [a, b] = await Promise.all([loadPolicyStatus("u1"), loadPolicyStatus("u1")]);
    expect(a).toEqual(b);
    expect(clientMock.rpc).toHaveBeenCalledTimes(1);

    await loadPolicyStatus("u1");
    expect(clientMock.rpc).toHaveBeenCalledTimes(1);

    await loadPolicyStatus("u1", { force: true });
    expect(clientMock.rpc).toHaveBeenCalledTimes(2);

    await loadPolicyStatus("u2");
    expect(clientMock.rpc).toHaveBeenCalledTimes(3);
  });

  it("does not cache a failed read", async () => {
    clientMock.rpc.mockResolvedValueOnce({ data: null, error: { message: "offline", code: undefined } });
    await expect(loadPolicyStatus("u1")).rejects.toBeTruthy();

    clientMock.rpc.mockResolvedValueOnce({
      data: [{ required_version: "2026-12-07", accepted_version: "2026-12-07", accepted_at: "t" }],
      error: null,
    });
    expect((await loadPolicyStatus("u1")).acceptedVersion).toBe("2026-12-07");
  });

  it("publishes a fresh acceptance to the cache", async () => {
    clientMock.rpc.mockResolvedValueOnce({
      data: [{ required_version: "2026-12-07", accepted_version: "2026-12-07", accepted_at: "t" }],
      error: null,
    });
    expect((await acceptCurrentPolicies("u1")).acceptedVersion).toBe("2026-12-07");

    clientMock.rpc.mockResolvedValueOnce({ data: [], error: null });
    expect((await loadPolicyStatus("u1")).acceptedVersion).toBe("2026-12-07");
    expect(clientMock.rpc).toHaveBeenCalledTimes(1);
  });
});

describe("server/client revision parity", () => {
  it("labels the exact revision the newest migration's function requires", () => {
    // The revision lives in whichever migration last defines the function; a
    // later bump is a new forward migration, so the parity check follows the
    // directory instead of pinning one filename.
    const migrations = join(repoRoot, "supabase", "migrations");
    const defining = readdirSync(migrations)
      .filter((name) => /^\d+_.*\.sql$/.test(name))
      .sort()
      .reverse()
      .map((name) => readFileSync(join(migrations, name), "utf8").replace(/\r\n/g, "\n"))
      .find((text) => text.includes("create or replace function public.norfold_policy_version()"));
    expect(defining).toBeDefined();
    const body = defining!.slice(
      defining!.indexOf("create or replace function public.norfold_policy_version()"),
      defining!.indexOf("comment on function public.norfold_policy_version()"),
    );
    const version = body.match(/select '([^']+)'::text/)?.[1];
    expect(version).toBeDefined();
    expect(POLICY_VERSION).toBe(version);
  });
});
