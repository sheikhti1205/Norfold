import { getSupabase } from "./supabaseClient";
import { ApiError } from "./session";

/**
 * The account's contact rules.
 *
 * Closed sets, stored on the account rather than on the device, because "who
 * may start a conversation with me" is a fact messaging admission has to read:
 *
 *   message_from  who may start a conversation
 *   connect_from  who may send a connection request
 *   show_contact  who may see the contact details on the profile
 *
 * `message_from` and `connect_from` gate the same event (a first message is the
 * connection request in this schema) and the panel writes both from one answer.
 * `show_contact` has no reader yet: no client path exposes email or phone, so it
 * is stored and round-tripped but nothing offers it as a control.
 *
 * The server owns the vocabulary. This module never invents a fourth value; it
 * narrows whatever comes back and falls back to the permissive default the
 * database itself uses when an account has never set a rule.
 */
export const CONTACT_RULE_VALUES = ["ANYONE", "CONNECTED", "NOBODY"] as const;
export type ContactRule = (typeof CONTACT_RULE_VALUES)[number];

export interface AccountContactRules {
  messageFrom: ContactRule;
  connectFrom: ContactRule;
  showContact: ContactRule;
}

export const DEFAULT_CONTACT_RULES: AccountContactRules = {
  messageFrom: "ANYONE",
  connectFrom: "ANYONE",
  showContact: "CONNECTED",
};

export const CONTACT_RULE_LABELS: Record<ContactRule, string> = {
  ANYONE: "Anyone",
  CONNECTED: "People I'm connected to",
  NOBODY: "Nobody",
};

function narrow(value: unknown, fallback: ContactRule): ContactRule {
  return typeof value === "string" && (CONTACT_RULE_VALUES as readonly string[]).includes(value)
    ? (value as ContactRule)
    : fallback;
}

function readRow(row: Record<string, unknown> | undefined): AccountContactRules {
  return {
    messageFrom: narrow(row?.message_from, DEFAULT_CONTACT_RULES.messageFrom),
    connectFrom: narrow(row?.connect_from, DEFAULT_CONTACT_RULES.connectFrom),
    showContact: narrow(row?.show_contact, DEFAULT_CONTACT_RULES.showContact),
  };
}

export async function fetchContactRules(): Promise<AccountContactRules> {
  const { data, error } = await getSupabase().rpc("norfold_get_contact_rules", {});
  if (error) throw new ApiError(error.message, 400, error.code);
  return readRow(((data ?? []) as Record<string, unknown>[])[0]);
}

export async function saveContactRules(next: AccountContactRules): Promise<AccountContactRules> {
  const { data, error } = await getSupabase().rpc("norfold_set_contact_rules", {
    p_message_from: next.messageFrom,
    p_connect_from: next.connectFrom,
    p_show_contact: next.showContact,
  });
  if (error) throw new ApiError(error.message, 400, error.code);
  return readRow(((data ?? []) as Record<string, unknown>[])[0]);
}

/** What the queue reports back: the row to show, and a problem to explain. */
export type ContactRuleResult = (
  next: AccountContactRules,
  problem: string | null,
) => void;

export interface ContactRuleWriter {
  /** Record the newest choice and make sure it is the last one written. */
  choose(next: AccountContactRules): void;
  /** Resolves when every queued write has finished. */
  idle(): Promise<void>;
}

/**
 * Serialise contact-rule writes so the server ends on the last thing chosen.
 *
 * Two clicks in a row used to fire two independent requests and apply whatever
 * came back first, so a slow `NOBODY` could land after a fast `ANYONE` and leave
 * the account more restricted than the person asked (or the screen more open
 * than the server). Rollback had the same defect: it restored the value from
 * when the *failed* request started, not the value the server confirmed.
 *
 * Here the writes form a chain, and a choice only keeps its identity while it is
 * the newest one:
 *   - a choice superseded before its turn is not sent at all;
 *   - a choice that was already in flight still finishes, but a stale success or
 *     failure is discarded instead of repainting a newer choice;
 *   - a current failure restores the last row the server confirmed, and says so.
 *
 * `confirmed` is the server's row and is only ever replaced by a read-back.
 */
export function createContactRuleWriter(
  initial: AccountContactRules,
  save: (next: AccountContactRules) => Promise<AccountContactRules>,
  report: ContactRuleResult,
): ContactRuleWriter {
  let confirmed = initial;
  let revision = 0;
  let chain: Promise<void> = Promise.resolve();

  return {
    choose(next) {
      revision += 1;
      const mine = revision;
      chain = chain.then(async () => {
        // A newer click arrived while this one waited: only the newest intent is
        // written, so the server never has two competing values to settle.
        if (mine !== revision) return;
        let saved: AccountContactRules;
        try {
          saved = await save(next);
        } catch {
          // A superseded failure must not undo the newer choice.
          if (mine !== revision) return;
          report(confirmed, "That rule was not saved. Try again.");
          return;
        }
        confirmed = saved;
        if (mine !== revision) return;
        const applied = saved.messageFrom === next.messageFrom
          && saved.connectFrom === next.connectFrom;
        // The read-back is the truth: if the server kept something else, the
        // screen shows that and the person is told, rather than a value that
        // did not stick.
        report(saved, applied ? null : "The server kept a different rule. Reload to see it.");
      });
    },
    idle: () => chain,
  };
}
