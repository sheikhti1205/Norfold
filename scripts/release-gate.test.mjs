// Guards on the numbered-release workflow's two load-bearing promises:
// a red Edge suite stops the run, and the signed build starts from the commit
// that run tested. The 10 December re-audit found both broken: `!cancelled()`
// let the gate proceed after a failed Edge job, and `prepare` could rebuild on
// a newer `main` that no Edge suite or gate had seen.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const text = readFileSync(".github/workflows/release.yml", "utf8").replace(/\r\n/g, "\n");

/** The `if:` condition of one top-level job, matched at its own indentation. */
function jobIf(job) {
  const start = text.indexOf(`\n  ${job}:\n`);
  assert.ok(start >= 0, `${job} job exists`);
  const match = /\n[ ]{4}if: (.+)\n/.exec(text.slice(start));
  assert.ok(match, `${job} has an if condition`);
  return match[1];
}

/** One job's whole block, up to the next top-level job. */
function jobBlock(job, nextJob) {
  const start = text.indexOf(`\n  ${job}:\n`);
  const end = text.indexOf(`\n  ${nextJob}:\n`);
  assert.ok(start >= 0 && end > start, `${job} precedes ${nextJob}`);
  return text.slice(start, end);
}

test("a failed or skipped Edge suite stops the release gate", () => {
  assert.match(jobBlock("gate", "prepare"), /needs: \[decide, edge-gate\]/);
  assert.match(jobIf("gate"), /needs\.edge-gate\.result == 'success'/);
  // The build consumes the gate only on success; keep that explicit too.
  assert.match(jobIf("build"), /needs\.gate\.result == 'success'/);
});

test("prepare starts from the commit this run tested, never a newer main", () => {
  const prepare = jobBlock("prepare", "build");
  assert.match(prepare, /TESTED_SHA: \$\{\{ needs\.decide\.outputs\.gate_ref \}\}/);
  assert.match(prepare, /if \[ "\$BASE_SHA" != "\$TESTED_SHA" \]; then/);
  // A resume verifies the pin it will publish, not whatever main is now.
  assert.match(prepare, /git checkout --detach "\$RELEASE_SHA"/);
  // Rebuilding on the moved tip is exactly what shipped an untested tree.
  assert.doesNotMatch(prepare, /git reset --hard "\$NEW_MAIN"/);
  assert.match(prepare, /git push origin HEAD:main/);
});

test("the gates and the build all use the one ref the decision resolved", () => {
  // B08: the gates checked out the event commit while `prepare` and `build`
  // resumed the saved pin, so a resumed release could gate one tree and build
  // another.
  const decide = jobBlock("decide", "edge-gate");
  assert.match(decide, /gate_ref: \$\{\{ steps\.gate_ref\.outputs\.ref \}\}/);
  // The selector itself is exercised as a function and against a real Git
  // fixture in `prepare-decision.test.mjs`; here the workflow must call that
  // same module rather than re-implement the choice inline.
  assert.match(decide, /node scripts\/release\/gate-ref\.mjs/);
  assert.doesNotMatch(decide, /pending\[?\.commit/);
  assert.match(
    jobBlock("edge-gate", "gate"),
    /release_ref: \$\{\{ needs\.decide\.outputs\.gate_ref \}\}/,
  );
  assert.match(
    jobBlock("gate", "prepare"),
    /ref: \$\{\{ needs\.decide\.outputs\.gate_ref \}\}/,
  );
  assert.match(
    jobBlock("build", "publish"),
    /ref: \$\{\{ needs\.prepare\.outputs\.release_sha \|\| needs\.decide\.outputs\.gate_ref \}\}/,
  );
  // A resume refuses when the record and this run's gate disagree, and that
  // decision lives in the tested module rather than inline shell.
  assert.match(
    jobBlock("prepare", "build"),
    /DECISION=\$\(node scripts\/release\/prepare-decision\.mjs\)/,
  );
  // The reusable Edge suite honours the ref it is given; push and PR runs use
  // their own commit.
  const edge = readFileSync(".github/workflows/edge-tests.yml", "utf8").replace(/\r\n/g, "\n");
  assert.match(edge, /ref: \$\{\{ inputs\.release_ref \|\| github\.sha \}\}/);
});

test("publish still requires the signed build and the prepared commit", () => {
  const condition = jobIf("publish");
  assert.match(condition, /needs\.build\.result == 'success'/);
  assert.match(condition, /needs\.prepare\.result == 'success'/);
});

/*
 * B07: matching the condition as text would still pass if it were changed to
 * `!cancelled()`, which lets a red or skipped Edge suite through. Evaluate the
 * expression instead, for every GitHub job result, against a controlled
 * context. This is the subset of the expression language these two conditions
 * use: `&&`, `||`, `!`, parentheses, `cancelled()`, and dotted reads compared
 * with `==`/`!=` to a quoted string.
 */
function tokenize(expression) {
  const tokens = [];
  let rest = expression.trim();
  while (rest.length > 0) {
    const space = /^\s+/.exec(rest);
    if (space) {
      rest = rest.slice(space[0].length);
      continue;
    }
    const operator = /^(&&|\|\||==|!=|!|\(|\))/.exec(rest);
    if (operator) {
      tokens.push({ type: "op", value: operator[0] });
      rest = rest.slice(operator[0].length);
      continue;
    }
    const string = /^'([^']*)'/.exec(rest);
    if (string) {
      tokens.push({ type: "string", value: string[1] });
      rest = rest.slice(string[0].length);
      continue;
    }
    const identifier = /^[A-Za-z_][A-Za-z0-9_.-]*/.exec(rest);
    if (identifier) {
      tokens.push({ type: "identifier", value: identifier[0] });
      rest = rest.slice(identifier[0].length);
      continue;
    }
    throw new Error(`unsupported token near: ${rest.slice(0, 20)}`);
  }
  return tokens;
}

function evaluateCondition(expression, context) {
  const tokens = tokenize(expression.replace(/^\$\{\{|\}\}$/g, "").trim());
  let index = 0;
  const peek = () => tokens[index];
  const eat = (value) => {
    const token = tokens[index];
    if (!token || token.value !== value) throw new Error(`expected ${value}, found ${token?.value ?? "end"}`);
    index += 1;
    return token;
  };

  const read = (path) => path.split(".").reduce((value, key) => value?.[key], context);

  function parsePrimary() {
    const token = peek();
    if (!token) throw new Error("unexpected end of condition");
    if (token.type === "op" && token.value === "(") {
      eat("(");
      const value = parseOr();
      eat(")");
      return value;
    }
    if (token.type === "op" && token.value === "!") {
      eat("!");
      return !parsePrimary();
    }
    if (token.type === "identifier" && token.value === "cancelled") {
      eat("cancelled");
      eat("(");
      eat(")");
      return Boolean(context.cancelled);
    }
    if (token.type === "identifier") {
      index += 1;
      const left = read(token.value);
      const operator = peek();
      if (operator?.type === "op" && (operator.value === "==" || operator.value === "!=")) {
        index += 1;
        const right = peek();
        if (right?.type !== "string") throw new Error("comparison needs a quoted literal");
        index += 1;
        return operator.value === "==" ? String(left) === right.value : String(left) !== right.value;
      }
      return Boolean(left);
    }
    throw new Error(`unsupported primary: ${token.value}`);
  }

  function parseAnd() {
    let value = parsePrimary();
    while (peek()?.type === "op" && peek().value === "&&") {
      eat("&&");
      const right = parsePrimary();
      value = value && right;
    }
    return value;
  }

  function parseOr() {
    let value = parseAnd();
    while (peek()?.type === "op" && peek().value === "||") {
      eat("||");
      const right = parseAnd();
      value = value || right;
    }
    return value;
  }

  const result = parseOr();
  assert.equal(index, tokens.length, "the whole condition was consumed");
  return result;
}

function releaseContext({ edge = "success", decide = "success", gate, prepare, version = "0.22.0", releaseRequired = "true", event = "push", mode = "publish", cancelled = false } = {}) {
  return {
    cancelled,
    github: { event_name: event },
    inputs: { mode },
    needs: {
      "edge-gate": { result: edge },
      decide: { result: decide, outputs: { version, release_required: releaseRequired } },
      gate: { result: gate },
      prepare: { result: prepare },
    },
  };
}

test("the gate refuses every Edge outcome except success", () => {
  const condition = jobIf("gate");
  for (const edge of ["failure", "skipped", "cancelled"]) {
    assert.equal(
      evaluateCondition(condition, releaseContext({ edge })),
      false,
      `an Edge suite that ended ${edge} must stop the gate`,
    );
  }
  assert.equal(evaluateCondition(condition, releaseContext({ edge: "success" })), true);
});

test("a cancelled run never gates or builds, whatever its dependencies said", () => {
  // GitHub treats a cancelled workflow as failed unless the condition opts out
  // with `!cancelled()`. Both conditions carry it; removing it would let a
  // cancelled run continue on dependencies that had already succeeded.
  for (const [job, condition] of [
    ["gate", jobIf("gate")],
    ["build", jobIf("build")],
  ]) {
    assert.equal(
      evaluateCondition(condition, releaseContext({ cancelled: true, gate: "success", prepare: "success" })),
      false,
      `${job} must not run on a cancelled workflow`,
    );
  }
  // `prepare` has no `!cancelled()` of its own. It relies on GitHub's implicit
  // success() check, which skips it once the workflow is cancelled, and on a
  // successful gate for the ordinary case.
  assert.match(jobIf("prepare"), /needs\.gate\.result == 'success'/);
});

test("the gate also refuses an unarmed or versionless decision", () => {
  const condition = jobIf("gate");
  assert.equal(evaluateCondition(condition, releaseContext({ decide: "failure" })), false);
  assert.equal(evaluateCondition(condition, releaseContext({ version: "" })), false);
  assert.equal(evaluateCondition(condition, releaseContext({ releaseRequired: "false" })), false);
  assert.equal(
    evaluateCondition(condition, releaseContext({ releaseRequired: "false", event: "workflow_dispatch", mode: "dry-run" })),
    true,
    "a dry run of an existing candidate still gates",
  );
  assert.equal(
    evaluateCondition(condition, releaseContext({ releaseRequired: "false", event: "workflow_dispatch", mode: "publish" })),
    false,
    "an unarmed publish dispatch stops before the gate",
  );
});

test("the build refuses a failed or skipped gate and a failed prepare", () => {
  const condition = jobIf("build");
  for (const gate of ["failure", "skipped", "cancelled"]) {
    assert.equal(
      evaluateCondition(condition, releaseContext({ gate, prepare: "success" })),
      false,
      `a gate that ended ${gate} must stop the build`,
    );
  }
  assert.equal(evaluateCondition(condition, releaseContext({ gate: "success", prepare: "failure" })), false);
  assert.equal(evaluateCondition(condition, releaseContext({ gate: "success", prepare: "cancelled" })), false);
  assert.equal(
    evaluateCondition(
      condition,
      releaseContext({
        gate: "success",
        prepare: "skipped",
        releaseRequired: "false",
        event: "workflow_dispatch",
        mode: "dry-run",
      }),
    ),
    true,
    "a dry run has no prepare job, and that is the context the workflow uses",
  );
});
