// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static geometry contract for the two feed links measured under the 48px
 * floor at 390 and 320: the author identity link (`120.5 x 28`) and the post
 * title link (`272.3 x 21.6`).
 *
 * jsdom has no layout engine, so these assertions pin the declared mechanism
 * rather than a box: each link is its own 48px-tall in-flow element, not a
 * `::after` hit-area expander, which is what keeps it from reaching the status
 * chip, the identity row above or the description below. Rendered heights,
 * five-point probes and the per-width screenshots remain a deployed-browser
 * acceptance item.
 *
 * Two later contracts share the file because they are the same anatomy:
 *  - the identity row uses ONE cross-axis (baseline) and the timestamp lands on
 *    the NAME's baseline. The 48px link is taller than its 14px text, so the
 *    link exposes the name's baseline through its 48px name line box; the
 *    verified mark keeps its centred badge (owner report 2026-11-18).
 *  - the single-column and masonry titles share one 1.4 lead and a 6px heading
 *    gap, scoped to the feed card so the report detail's own title is untouched.
 *  - the masonry author line owns its row, so the three 48px controls cannot
 *    squeeze the name and push the timestamp onto a second line.
 * Measured in the owner's Chrome on the deployed 352.3px masonry card: before
 * the change the identity line was 148.3px and the timestamp wrapped to its own
 * line 34.0px below the name (rect bottoms). With the identity line on its own
 * row the rect bottoms are 0.5px apart, the descender difference between the
 * 14px name and the 12px time, so the baselines agree.
 */
type CssRule = { selector: string; body: string };

const anatomyCss = readFileSync(new URL("./PostAnatomy.css", import.meta.url), "utf8");
const identityCss = readFileSync(new URL("./UserIdentityTrigger.css", import.meta.url), "utf8");
const profileCss = readFileSync(new URL("../screens/Profile.css", import.meta.url), "utf8");
const indexCss = readFileSync(new URL("../index.css", import.meta.url), "utf8");
const anatomySource = readFileSync(new URL("./PostAnatomy.tsx", import.meta.url), "utf8");
const cardContentSource = readFileSync(new URL("./PostCardContent.tsx", import.meta.url), "utf8");
const detailSource = readFileSync(new URL("../screens/PostDetail.tsx", import.meta.url), "utf8");

/** Comments removed; every brace-free body is paired with its selector list. */
function cssRules(css: string): CssRule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  const rules: CssRule[] = [];
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    rules.push({
      selector: (match[1] ?? "").replace(/\s+/g, " ").trim(),
      body: match[2] ?? "",
    });
  }
  return rules;
}

const anatomyRules = cssRules(anatomyCss);
const identityRules = cssRules(identityCss);
const profileRules = cssRules(profileCss);
const indexRules = cssRules(indexCss);

function bodyOf(rules: CssRule[], selector: string) {
  return rules.find(rule => rule.selector === selector)?.body ?? "";
}

/** A declared value for `property` in one rule body, or undefined. */
function declaration(body: string, property: string) {
  return new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+);`).exec(body)?.[1]?.trim();
}

describe("feed link targets", () => {
  it("gives the post identity link a 48px row whose baseline is the name's", () => {
    const identityLink = bodyOf(anatomyRules, ".fb-post-identity .fb-identity-link");
    expect(identityLink).toMatch(/min-height:\s*48px/);
    // Centring the link's items would synthesise its baseline from the 48px box
    // (or the avatar's bottom), which is what pushed the timestamp off the name.
    expect(declaration(identityLink, "align-items")).toBe("baseline");
    // The shared owner stays a plain inline row: comment rows and the chat
    // header keep their own layout and another surface owns their geometry.
    const shared = bodyOf(identityRules, ".fb-identity-link");
    expect(shared).not.toMatch(/min-height/);
    expect(shared).not.toMatch(/height:\s*48px/);
  });

  it("gives the title link a 48px box that stretches the heading it wraps", () => {
    const titleLink = bodyOf(anatomyRules, ".fb-post-title-link");
    expect(titleLink).toMatch(/min-height:\s*48px/);
    expect(titleLink).toContain("display: flex;");
    expect(titleLink).toContain("align-items: center;");
    // The heading takes the link's width, so line breaks and the two-line clamp
    // are identical to the old block link; only the vertical box grows.
    const titleChild = bodyOf(anatomyRules, ".fb-post-title-link > *");
    expect(titleChild).toMatch(/flex:\s*1 1 auto;/);
    expect(titleChild).toMatch(/min-width:\s*0;/);
  });

  it("uses no pseudo-element expander that could reach a neighbouring control", () => {
    for (const rule of anatomyRules) {
      if (!/\.fb-(?:post-title-link|identity-link)\b/.test(rule.selector)) continue;
      expect(rule.selector).not.toContain("::after");
      expect(rule.selector).not.toContain("::before");
      expect(rule.body).not.toMatch(/(?:^|;)\s*position:\s*absolute/);
    }
  });

  it("keeps the owning containers from clipping or fixing the taller rows", () => {
    for (const selector of [
      ".fb-post-content",
      ".fb-post-identity",
      ".fb-post-identity-line",
      ".fb-post-heading",
      ".fb-post-title-row",
      ".fb-post-title-main",
    ]) {
      const body = bodyOf(anatomyRules, selector);
      expect(body, selector).not.toMatch(/overflow:\s*hidden/);
      expect(body, selector).not.toMatch(/(?:^|;)\s*(?:max-)?height:\s*\d+px/);
    }
  });

  it("keeps every density on the same base rule, never a shorter override", () => {
    // `.fb-post-home-feed`, `.fb-post-compact` and `.fb-post-masonry` all use
    // the base link rules. Any later density selector that shrinks one of them
    // below 48px would silently exempt that card from the floor.
    for (const rule of anatomyRules) {
      if (!/\.fb-(?:post-title-link|identity-link)\b/.test(rule.selector)) continue;
      const minHeight = /min-height:\s*([\d.]+)px/.exec(rule.body)?.[1];
      if (minHeight !== undefined) {
        expect(Number(minHeight), rule.selector).toBeGreaterThanOrEqual(48);
      }
      expect(rule.body, rule.selector).not.toMatch(/(?:^|;)\s*height:\s*(?:[0-3]?\d(?:\.\d+)?)px/);
    }
  });
});

describe("feed identity baseline", () => {
  it("puts the identity row and its line on one baseline axis", () => {
    // The two rules that used to disagree: the row centred, the line baselined.
    expect(declaration(bodyOf(anatomyRules, ".fb-post-identity"), "align-items")).toBe("baseline");
    expect(declaration(bodyOf(anatomyRules, ".fb-post-identity-line"), "align-items")).toBe("baseline");
    // The 48px meta and overflow controls opt out of the baseline so their own
    // bottom edge cannot become the row's baseline and shift the name line.
    expect(declaration(bodyOf(anatomyRules, ".fb-post-meta"), "align-self")).toBe("center");
    expect(declaration(bodyOf(anatomyRules, ".fb-post-overflow"), "align-self")).toBe("center");
  });

  it("lands the timestamp on the name's baseline, not the badge's bottom edge", () => {
    // Baseline alignment only reaches the name if the name's own line box is
    // the 48px row: extra leading is split above/below, so the glyphs stay
    // centred while the link's baseline becomes the name's.
    expect(declaration(bodyOf(anatomyRules, ".fb-post-identity .fb-identity-name"), "line-height")).toBe("48px");
    // The link participates in the badge's baseline. Without this the badge
    // synthesises its baseline from its 48px border box and the time drops.
    expect(declaration(bodyOf(anatomyRules, ".fb-post-name-badge .fb-identity-link"), "align-self")).toBe("baseline");
    // The verified mark must still be centred with the name (owner ruling), so
    // the badge keeps `align-items:center`; only the link opts into baseline.
    expect(declaration(bodyOf(anatomyRules, ".fb-post-name-badge"), "align-items")).toBe("center");
    // The avatar is centred in the name's line box, never baseline-aligned.
    expect(declaration(
      bodyOf(anatomyRules, '.fb-post-identity .fb-identity-link > [data-testid="user-avatar"]'),
      "align-self",
    )).toBe("center");
    expect(declaration(bodyOf(anatomyRules, ".fb-post-time"), "align-self")).toBe("baseline");
  });

  it("keeps the masonry author line on its own row so the controls cannot push the timestamp off", () => {
    // A masonry column runs from about 260px (two columns just above the width
    // threshold) to about 382px, and the deployed desktop grid renders 352.3px.
    // There the author row also carries two 48px meta controls and the 48px
    // overflow button, so the identity line got 148.3px and the timestamp
    // wrapped to its own line 34.0px below the name (rect bottoms). With the
    // line at the row's full width (304.3px on that card) the controls wrap
    // underneath: row 98px, name and timestamp on one baseline (rect bottoms
    // 0.5px apart, the descender difference between the 14px name and the
    // 12px time).
    expect(declaration(bodyOf(anatomyRules, ".fb-post-masonry .fb-post-identity-line"), "flex")).toBe("0 0 100%");
    // The row must wrap, or the controls would be clipped beside the 100% line.
    expect(declaration(bodyOf(anatomyRules, ".fb-post-masonry .fb-post-identity"), "flex-wrap")).toBe("wrap");
  });
});

describe("feed headline rhythm", () => {
  it("gives the single-column and masonry titles one lead and a 6px heading gap", () => {
    expect(declaration(bodyOf(anatomyRules, ".fb-post-content .fb-feed-title"), "line-height")).toBe("1.4");
    expect(declaration(bodyOf(anatomyRules, ".fb-post-content .fb-masonry-title"), "line-height")).toBe("1.4");
    expect(declaration(bodyOf(anatomyRules, ".fb-post-content .fb-post-heading"), "gap")).toBe(".375rem");
    // The unscoped title type stays in index.css: the override exists only
    // inside a feed card, so it cannot reach the report detail.
    expect(bodyOf(anatomyRules, ".fb-post-heading")).toContain("gap: .25rem;");
    expect(bodyOf(indexRules, ".fb-masonry-title")).toContain("line-height: 1.25;");
  });

  it("uses a 21px masonry line box / pitch that still fits the 48px link", () => {
    const masonryBase = bodyOf(indexRules, ".fb-masonry-title");
    expect(masonryBase).toMatch(/font-size:\s*0\.9375rem/);
    // 0.9375rem = 15px at the default 16px root; the override above is 1.4.
    const lineBox = 0.9375 * 16 * 1.4;
    expect(lineBox).toBeCloseTo(21, 5); // one row pitch
    expect(lineBox * 2).toBeLessThan(48); // the 2-line clamp still fits
    // The single-column title is 1.125rem at the same lead.
    const feedBase = bodyOf(indexRules, ".fb-feed-title");
    expect(feedBase).toMatch(/font-size:\s*1\.125rem/);
    expect(1.125 * 16 * 1.4).toBeCloseTo(25.2, 5);
  });

  it("leaves the report detail's own title type outside the feed rhythm", () => {
    // PostStatusTitle appends the caller's class; the feed card is the only
    // caller that supplies a feed title class.
    expect(anatomySource).toContain("className={`break-words ${titleClassName}`}");
    expect(cardContentSource).toContain('"fb-feed-title line-clamp-2"');
    expect(cardContentSource).toContain('"fb-masonry-title line-clamp-2"');
    // The detail passes its own 2xl type and never a feed title class, and its
    // title block is rendered under `.fb-rv-title`, not `.fb-post-content`.
    expect(detailSource).toContain('titleClassName="text-2xl font-semibold leading-tight tracking-tight"');
    expect(detailSource).not.toContain("fb-feed-title");
    expect(detailSource).not.toContain("fb-masonry-title");
  });
});

describe("profile expanders still supply the 48px hit area", () => {
  it("keeps the portrait and name edit expanders at an 8px outset", () => {
    expect(bodyOf(profileRules, ".fb-profile-portrait-edit::after")).toMatch(/inset:\s*-8px/);
    expect(bodyOf(profileRules, ".fb-profile-name-edit::after")).toMatch(/inset:\s*-8px/);
  });

  it("keeps the 28px action chip expanded to 48px tall", () => {
    expect(bodyOf(profileRules, ".fb-profile-chip--action::after")).toMatch(/inset:\s*-10px 0/);
  });
});
