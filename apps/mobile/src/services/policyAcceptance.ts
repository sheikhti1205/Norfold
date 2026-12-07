import { ApiError } from "./session";
import { getSupabase } from "./supabaseClient";

/**
 * The Terms / Community Guidelines revision this build asks the user to accept.
 *
 * The server decides: `public.norfold_policy_version()` returns the revision
 * that gates publication, and the status RPC reports it. This constant is the
 * label shown in the gate screen and the value a stale build is compared
 * against in tests; it never overrides the server. Bump both together when the
 * documents are revised.
 */
export const POLICY_VERSION = "2026-12-07";

export interface PolicyStatus {
  /** The revision the server currently requires. */
  requiredVersion: string;
  /** The revision this account accepted, or null when it never did. */
  acceptedVersion: string | null;
  acceptedAt: string | null;
}

interface PolicyStatusRow {
  required_version?: string | null;
  accepted_version?: string | null;
  accepted_at?: string | null;
}

function policyErrorStatus(code: string | undefined): number {
  if (code === "42501") return 403;
  if (code === "28000") return 401;
  return 400;
}

export function mapPolicyStatus(row: PolicyStatusRow | undefined): PolicyStatus {
  return {
    requiredVersion: row?.required_version ?? POLICY_VERSION,
    acceptedVersion: row?.accepted_version ?? null,
    acceptedAt: row?.accepted_at ?? null,
  };
}

/** True when the stored acceptance names the revision the server requires. */
export function isPolicyAccepted(status: PolicyStatus): boolean {
  return status.acceptedVersion !== null && status.acceptedVersion === status.requiredVersion;
}

async function readPolicyStatus(rpc: "norfold_policy_status_client" | "norfold_accept_client_policies"): Promise<PolicyStatus> {
  const { data, error } = await getSupabase().rpc(rpc, {});
  if (error) throw new ApiError(error.message, policyErrorStatus(error.code));
  return mapPolicyStatus(((data ?? []) as PolicyStatusRow[])[0]);
}

/** The account's stored acceptance and the revision the server requires. */
export async function fetchPolicyStatus(): Promise<PolicyStatus> {
  return readPolicyStatus("norfold_policy_status_client");
}

/** Record acceptance of the server's current revision and read it back. */
export async function acceptPolicies(): Promise<PolicyStatus> {
  return readPolicyStatus("norfold_accept_client_policies");
}

let cached: { userId: string; status: PolicyStatus } | null = null;
let inflight: { userId: string; promise: Promise<PolicyStatus> } | null = null;

/** Test seam: forget the per-account cache. */
export function resetPolicyStatusCache(): void {
  cached = null;
  inflight = null;
}

/**
 * One status read per signed-in account, shared by every guard instance on the
 * screen. A failed read is not cached, so a later mount retries instead of
 * pinning the failure for the session.
 */
export async function loadPolicyStatus(userId: string, options: { force?: boolean } = {}): Promise<PolicyStatus> {
  if (!options.force && cached?.userId === userId) return cached.status;
  if (!options.force && inflight?.userId === userId) return inflight.promise;
  const promise = fetchPolicyStatus().then((status) => {
    cached = { userId, status };
    return status;
  }).finally(() => {
    if (inflight?.promise === promise) inflight = null;
  });
  inflight = { userId, promise };
  return promise;
}

/** Accept and publish the new status to the shared cache. */
export async function acceptCurrentPolicies(userId: string): Promise<PolicyStatus> {
  const status = await acceptPolicies();
  cached = { userId, status };
  return status;
}
