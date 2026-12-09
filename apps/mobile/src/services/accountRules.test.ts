// @vitest-environment jsdom
/**
 * NF-FRESH-010 — contact-rule writes keep the last intent.
 *
 * The queue is exercised with deferred saves so the test decides the order
 * responses arrive in: reversed, superseded, failed, and read-back mismatch.
 * Nothing here touches the network; `save` is a fake.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createContactRuleWriter,
  type AccountContactRules,
  type ContactRule,
} from "./accountRules";

const ROW: AccountContactRules = {
  messageFrom: "ANYONE",
  connectFrom: "ANYONE",
  showContact: "CONNECTED",
};

function row(rule: ContactRule, showContact: ContactRule = "CONNECTED"): AccountContactRules {
  return { messageFrom: rule, connectFrom: rule, showContact };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("createContactRuleWriter", () => {
  /** Let the queue's microtasks run without waiting on a pending save. */
  const flush = async () => {
    for (let step = 0; step < 4; step += 1) await Promise.resolve();
  };

  it("writes the newer choice after a slow older one and reports only the newest", async () => {
    const first = deferred<AccountContactRules>();
    const second = deferred<AccountContactRules>();
    const saves: AccountContactRules[] = [];
    const save = vi.fn((next: AccountContactRules) => {
      saves.push(next);
      return saves.length === 1 ? first.promise : second.promise;
    });
    const results: Array<[AccountContactRules, string | null]> = [];
    const writer = createContactRuleWriter(ROW, save, (next, problem) => {
      results.push([next, problem]);
    });

    writer.choose(row("NOBODY"));
    await flush();
    expect(saves).toHaveLength(1);
    expect(saves[0]?.messageFrom).toBe("NOBODY");

    // The second choice waits for the first: one write is in flight at a time.
    writer.choose(row("ANYONE"));
    await flush();
    expect(saves).toHaveLength(1);

    // The first answers late. Its value is no longer the intent, so it reports
    // nothing and the queued choice is written next.
    first.resolve(row("NOBODY"));
    await flush();
    expect(saves).toHaveLength(2);
    expect(saves[1]?.messageFrom).toBe("ANYONE");

    second.resolve(row("ANYONE"));
    await writer.idle();

    // Only the newest answer reports, so the screen cannot be repainted by the
    // older one.
    expect(results).toEqual([[row("ANYONE"), null]]);
  });

  it("does not send a choice that was superseded before its turn", async () => {
    const saves: AccountContactRules[] = [];
    const save = vi.fn(async (next: AccountContactRules) => {
      saves.push(next);
      return next;
    });
    const writer = createContactRuleWriter(ROW, save, () => {});

    writer.choose(row("NOBODY"));
    writer.choose(row("CONNECTED"));
    writer.choose(row("ANYONE"));
    await writer.idle();

    // All three were queued in one turn, so two were already superseded when
    // their turn came and only the newest reached the server.
    expect(saves.map((entry) => entry.messageFrom)).toEqual(["ANYONE"]);
  });

  it("forgets a superseded failure instead of rolling it over a newer choice", async () => {
    const failing = deferred<AccountContactRules>();
    const later = deferred<AccountContactRules>();
    let calls = 0;
    const save = vi.fn(() => {
      calls += 1;
      return calls === 1 ? failing.promise : later.promise;
    });
    const results: Array<[AccountContactRules, string | null]> = [];
    const writer = createContactRuleWriter(ROW, save, (next, problem) => {
      results.push([next, problem]);
    });

    writer.choose(row("NOBODY"));
    await flush();
    writer.choose(row("ANYONE"));
    await flush();

    failing.reject(new Error("write failed"));
    await flush();

    // The failure belongs to NOBODY, which ANYONE already replaced: no rollback
    // and no error message.
    expect(results).toEqual([]);

    later.resolve(row("ANYONE"));
    await writer.idle();
    expect(results).toEqual([[row("ANYONE"), null]]);
  });

  it("restores the server's last confirmed row when the current choice fails", async () => {
    const first = deferred<AccountContactRules>();
    const failing = deferred<AccountContactRules>();
    let calls = 0;
    const save = vi.fn(() => {
      calls += 1;
      return calls === 1 ? first.promise : failing.promise;
    });
    const results: Array<[AccountContactRules, string | null]> = [];
    const writer = createContactRuleWriter(ROW, save, (next, problem) => {
      results.push([next, problem]);
    });

    writer.choose(row("NOBODY"));
    first.resolve(row("NOBODY"));
    await writer.idle();

    writer.choose(row("ANYONE"));
    failing.reject(new Error("write failed"));
    await writer.idle();

    // Not the optimistic ANYONE the screen showed, and not the pre-click value:
    // the row the server confirmed.
    expect(results[results.length - 1]?.[0]).toEqual(row("NOBODY"));
    expect(results[results.length - 1]?.[1]).toMatch(/not saved/i);
  });

  it("shows the server's read-back when it kept a different rule", async () => {
    const save = vi.fn(async () => row("CONNECTED"));
    const results: Array<[AccountContactRules, string | null]> = [];
    const writer = createContactRuleWriter(ROW, save, (next, problem) => {
      results.push([next, problem]);
    });

    writer.choose(row("NOBODY"));
    await writer.idle();

    expect(results).toEqual([[row("CONNECTED"), expect.stringMatching(/kept a different rule/i)]]);
  });

  it("sends the whole confirmed row, so an untouched rule is preserved", async () => {
    const stored = row("ANYONE", "NOBODY");
    const save = vi.fn(async (next: AccountContactRules) => next);
    const writer = createContactRuleWriter(stored, save, () => {});

    writer.choose({ ...stored, messageFrom: "CONNECTED", connectFrom: "CONNECTED" });
    await writer.idle();

    expect(save).toHaveBeenCalledWith({
      messageFrom: "CONNECTED",
      connectFrom: "CONNECTED",
      showContact: "NOBODY",
    });
  });
});
