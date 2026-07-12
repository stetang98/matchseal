import { describe, expect, it } from "vitest";

import {
  assertContainedRulePath,
  parseRuleCard,
  retrieveRuleCards,
  type RuleCard,
} from "../src/index.js";

function card(id: string, title: string, tags: string[], content: string): RuleCard {
  return {
    id,
    title,
    tags,
    sourceUrl: `https://www.theifab.com/laws/latest/${id}/`,
    lastReviewed: "2026-07-12",
    content,
    educationalNotice: "Educational summary; non-authoritative. Consult the competition rules and match officials.",
  };
}

describe("rule-card parsing", () => {
  it("parses structured YAML frontmatter", () => {
    const parsed = parseRuleCard(`---\nid: discipline-caution\ntitle: Caution\ntags: [discipline, caution]\nsourceUrl: https://www.theifab.com/laws/latest/fouls-and-misconduct/\nlastReviewed: 2026-07-12\n---\nEducational summary; non-authoritative. A caution may apply for unsporting behaviour.`);
    expect(parsed).toMatchObject({ id: "discipline-caution", tags: ["discipline", "caution"] });
  });

  it("rejects malformed frontmatter and unbounded content", () => {
    expect(() => parseRuleCard("---\nid: [broken\n---\ntext")).toThrowError(
      expect.objectContaining({ code: "QVAC_RULE_CARD_INVALID" }),
    );
    expect(() => parseRuleCard(`---\nid: valid-id\ntitle: Valid\ntags: [test]\nsourceUrl: https://example.test/rule\nlastReviewed: 2026-07-12\n---\nEducational summary; non-authoritative. ${"x".repeat(5_000)}`)).toThrowError(
      expect.objectContaining({ code: "QVAC_RULE_CARD_INVALID" }),
    );
  });

  it("blocks traversal and paths outside the bundled rules directory", () => {
    expect(() => assertContainedRulePath("/app/rules", "/app/rules/../secret.txt")).toThrowError(
      expect.objectContaining({ code: "QVAC_RULE_PATH_INVALID" }),
    );
    expect(() => assertContainedRulePath("/app/rules", "/app/rules/en/card.md")).not.toThrow();
  });
});

describe("deterministic lexical retrieval", () => {
  const cards = [
    card("b-card", "Late tackle", ["tackle", "discipline"], "A late tackle may be misconduct."),
    card("a-card", "Late tackle", ["tackle", "discipline"], "A late tackle may be misconduct."),
    card("procedure-restart", "Restart procedure", ["restart"], "Play restarts only on the referee signal."),
  ];

  it("normalizes terms, ranks by weighted lexical score, and breaks ties by stable ID", () => {
    const results = retrieveRuleCards("LATE, tackle!", cards, { limit: 3 });
    expect(results.map((result) => result.id)).toEqual(["a-card", "b-card"]);
    expect(results[0]).toMatchObject({
      capability: "local-rule-search",
      citation: "https://www.theifab.com/laws/latest/a-card/",
    });
    expect(results[0]?.excerpt.length).toBeLessThanOrEqual(320);
  });

  it("returns no results when there is no lexical overlap", () => {
    expect(retrieveRuleCards("weather forecast", cards)).toEqual([]);
  });

  it("rejects an unbounded query before tokenizing or reading cards", () => {
    let cardReads = 0;
    const unreadableCard = {
      ...cards[0]!,
      get title() {
        cardReads += 1;
        return "Late tackle";
      },
    };
    expect(() => retrieveRuleCards("x".repeat(4_001), [unreadableCard])).toThrowError(
      expect.objectContaining({ code: "QVAC_INPUT_INVALID" }),
    );
    expect(cardReads).toBe(0);
  });

  it("never labels lexical retrieval as QVAC RAG or embeddings", () => {
    const serialized = JSON.stringify(retrieveRuleCards("restart", cards));
    expect(serialized).toContain("local-rule-search");
    expect(serialized).not.toContain("qvac-rag");
    expect(serialized).not.toContain("embedding");
  });
});
