import { readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseDocument } from "yaml";
import { z } from "zod";

import { QvacError } from "./errors.js";
import { assertBoundedLocalInput } from "./input.js";

const MAX_RULE_CONTENT_CHARACTERS = 4_000;
const MAX_RULE_FILE_BYTES = 8_000;
const MAX_EXCERPT_CHARACTERS = 320;

const RuleFrontmatterSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
    title: z.string().min(1).max(120),
    tags: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(40)).min(1).max(12),
    sourceUrl: z.string().url().startsWith("https://").max(500),
    lastReviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  .strict();

export interface RuleCard extends z.infer<typeof RuleFrontmatterSchema> {
  content: string;
  educationalNotice: string;
}

export interface RuleSearchResult {
  id: string;
  title: string;
  excerpt: string;
  citation: string;
  score: number;
  capability: "local-rule-search";
}

export function assertContainedRulePath(root: string, candidate: string): void {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (
    resolvedCandidate === resolvedRoot ||
    !resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`) ||
    path.extname(resolvedCandidate) !== ".md"
  ) {
    throw new QvacError("QVAC_RULE_PATH_INVALID", "Rule path is outside the bundled rules directory.");
  }
}

export function parseRuleCard(source: string): RuleCard {
  try {
    if (Buffer.byteLength(source, "utf8") > MAX_RULE_FILE_BYTES || !source.startsWith("---\n")) {
      throw new Error("invalid bounds");
    }
    const closing = source.indexOf("\n---\n", 4);
    if (closing < 0) throw new Error("missing frontmatter terminator");
    const document = parseDocument(source.slice(4, closing), { uniqueKeys: true });
    if (document.errors.length > 0) throw new Error("malformed frontmatter");
    const frontmatter = RuleFrontmatterSchema.parse(document.toJS());
    const content = source.slice(closing + 5).trim();
    if (
      content.length === 0 ||
      content.length > MAX_RULE_CONTENT_CHARACTERS ||
      !/educational|non-authoritative/i.test(content)
    ) {
      throw new Error("invalid educational content");
    }
    return {
      ...frontmatter,
      content,
      educationalNotice:
        "Educational summary; non-authoritative. Consult the competition rules and match officials.",
    };
  } catch {
    throw new QvacError("QVAC_RULE_CARD_INVALID", "Bundled rule card is malformed or outside bounds.");
  }
}

function normalizedTokens(value: string): string[] {
  return Array.from(
    new Set(
      value
        .normalize("NFKC")
        .toLocaleLowerCase("en-US")
        .match(/[a-z0-9]+/g) ?? [],
    ),
  );
}

function excerptFor(card: RuleCard, terms: ReadonlySet<string>): string {
  const sentences = card.content.split(/(?<=[.!?])\s+/u);
  const relevant = sentences.find((sentence) => normalizedTokens(sentence).some((token) => terms.has(token)));
  return (relevant ?? card.content).slice(0, MAX_EXCERPT_CHARACTERS);
}

export function retrieveRuleCards(
  query: string,
  cards: readonly RuleCard[],
  options: { limit?: number } = {},
): RuleSearchResult[] {
  assertBoundedLocalInput(query);
  const queryTokens = new Set(normalizedTokens(query));
  if (queryTokens.size === 0) return [];
  const limit = Math.max(0, Math.min(options.limit ?? 4, 8));
  return cards
    .map((card) => {
      const title = new Set(normalizedTokens(card.title));
      const tags = new Set(card.tags.flatMap(normalizedTokens));
      const content = new Set(normalizedTokens(card.content));
      let score = 0;
      for (const token of queryTokens) {
        if (title.has(token)) score += 5;
        if (tags.has(token)) score += 3;
        if (content.has(token)) score += 1;
      }
      return { card, score };
    })
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || left.card.id.localeCompare(right.card.id, "en"))
    .slice(0, limit)
    .map(({ card, score }) => ({
      id: card.id,
      title: card.title,
      excerpt: excerptFor(card, queryTokens),
      citation: card.sourceUrl,
      score,
      capability: "local-rule-search" as const,
    }));
}

const BUNDLED_RULES_ROOT = fileURLToPath(new URL("../rules", import.meta.url));

export function loadBundledRuleCards(): RuleCard[] {
  try {
    const root = realpathSync(BUNDLED_RULES_ROOT);
    const languageDirectory = realpathSync(path.join(root, "en"));
    assertContainedRulePath(root, path.join(languageDirectory, "containment-check.md"));
    return readdirSync(languageDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .sort((left, right) => left.name.localeCompare(right.name, "en"))
      .map((entry) => {
        const candidate = path.join(languageDirectory, entry.name);
        assertContainedRulePath(root, candidate);
        const realCandidate = realpathSync(candidate);
        assertContainedRulePath(root, realCandidate);
        return parseRuleCard(readFileSync(realCandidate, "utf8"));
      });
  } catch (error) {
    if (error instanceof QvacError) throw error;
    throw new QvacError("QVAC_RULES_FAILED", "Bundled local rule cards are unavailable.");
  }
}
