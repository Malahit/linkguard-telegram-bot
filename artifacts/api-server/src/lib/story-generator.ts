/**
 * story-generator.ts
 *
 * Ежедневный контент из свежих материалов каналов-источников:
 * - утро (10:00 МСК) — история/разбор конкретного случая (180–250 слов);
 * - вечер (18:30 МСК) — короткий практический пост по другому свежему материалу.
 * Материалы берутся из source_items (сбор из SOURCE_CHANNELS), дедуп по
 * заголовку и по теме (период охлаждения), запрет метафраз про «материал».
 */
import fs from "node:fs";
import path from "node:path";
import OpenAI from "openai";
import { and, desc, eq, gte, inArray, isNull } from "drizzle-orm";
import {
  db,
  channelPostsTable,
  sourceItemsTable,
  sourcesTable,
} from "@workspace/db";
import { logger } from "./logger";
import { contentHash } from "./content-utils";
import { sendToChannel } from "./telegram-bot";

const LOOKBACK_HOURS = Number(process.env["SOURCE_LOOKBACK_HOURS"] ?? 240);
const MAX_ITEMS = Number(process.env["SOURCE_MAX_ITEMS"] ?? 40);
const MAX_ATTEMPTS = Number(process.env["STORY_MAX_ATTEMPTS"] ?? 8);
const AI_MODEL = process.env["OPENAI_MODEL"] ?? "sonar";
const MAX_ITEM_CHARS = 1500;
const TOPIC_COOLDOWN_DAYS = Number(process.env["TOPIC_COOLDOWN_DAYS"] ?? 10);

const DRAFTS_DIR = process.env["STORY_DRAFTS_DIR"] ?? "/app/drafts";

export type DraftKind = "story" | "evening";

export interface StoryDraft {
  date: string;
  kind: DraftKind;
  title: string;
  text: string;
  itemIds: number[];
  sources: string[];
  createdAt: number;
}

let _openai: OpenAI | null = null;
function getClient(): OpenAI | null {
  if (!process.env["OPENAI_API_KEY"]) return null;
  if (!_openai) {
    _openai = new OpenAI({
      apiKey: process.env["OPENAI_API_KEY"],
      baseURL: process.env["OPENAI_BASE_URL"],
    });
  }
  return _openai;
}

const COMMON_RULES = `Жёсткие правила:
- Используй ТОЛЬКО факты из материала. Не выдумывай имена, суммы, города, даты, детали.
- НИКОГДА не упоминай сам материал, источник, канал, статью, СМИ. Запрещены фразы: «в материале», «в статье», «не указано», «не уточняется», «представим», «автор», «источник», «по данным».
- Не пиши о том, чего нет в материале. Если данных мало — просто не включай их.
- Простой язык, короткие предложения, без канцелярита, жаргона и штампов («мошенники не дремлют», «будьте бдительны»).
- Пиши абзацами. Не используй Markdown, ссылки, хэштеги и списки со звёздочками.
- Не стыди жертву. Не пугай ради страха.`;

const STORY_PROMPT = `Ты — редактор Telegram-канала «Без страха в сети» о цифровой безопасности. Аудитория: подростки 12–18 и их родители.

Задача: по одному материалу написать ОДНУ историю о том, как мошенники пытались обмануть обычного человека или обманули его.

${COMMON_RULES}
- Если в материале нет конкретного случая или человека (только общая новость, статистика, обзор или совет без примера) — верни {"suitable": false}.
- Если конкретный случай есть — пиши про него: кто, где, что произошло, чем закончилось.
- Объём: 180–250 слов.
- Структура: 1) крючок с конкретикой в первой строке; 2) кто, где, когда; 3) как началось; 4) что произошло; 5) чем закончилось; 6) 2–3 вывода.
- Не повторяй темы из списка недавних публикаций.

Ответ строго в JSON:
{"suitable": true, "title": "короткий заголовок с эмодзи 😱", "text": "текст поста"}
или
{"suitable": false}`;

const EVENING_PROMPT = `Ты — редактор Telegram-канала «Без страха в сети» о цифровой безопасности. Аудитория: подростки 12–18 и их родители.

Задача: по одному материалу написать короткий практический пост: что за схема или угроза и что делать.

${COMMON_RULES}
- Материал должен быть про мошенничество, обман или цифровую безопасность; иначе верни {"suitable": false}.
- Объём: 90–150 слов.
- Структура: 1) заголовок с эмодзи (🔍, 🚩, ✅ или 📌); 2) суть в 1–2 предложениях; 3) 2–3 конкретных признака или действия (можно коротким списком с •); 4) одна фраза-вывод.
- Не пересказывай материал целиком — только полезное действие.
- Не повторяй темы из списка недавних публикаций.

Ответ строго в JSON:
{"suitable": true, "title": "короткий заголовок", "text": "текст поста"}
или
{"suitable": false}`;

const META_BANNED: RegExp[] = [
  /в материале/i,
  /в статье/i,
  /в тексте/i,
  /не указан/i,
  /не уточня/i,
  /представим/i,
  /автор(?:ы)?\s+(?:материала|статьи|поста)/i,
  /как сообщает/i,
  /по данным (?:СМИ|материала|источника)/i,
  /в источнике/i,
  /судя по (?:материалу|тексту|статье)/i,
  /точный человек/i,
  /название канала/i,
];

/** Первичная тема поста — для периода охлаждения. */
const TOPIC_RULES: Array<[string, RegExp]> = [
  ["bank_call", /служб[аы] безопасности|сотрудник\w* банка|звонок «?из банка|безопасн\w* сч[её]т|спец(?:иалист|иалист) банка/i],
  ["courier", /курьер|из рук в руки|передать наличные|приезжает незнакомец/i],
  ["family_emergency", /попал[аи]? в (?:дтп|авари|беду)|мама, я|родственник попал|бабушка, я/i],
  ["gosuslugi", /госуслуг/i],
  ["sim", /сим-?карт|sim-?swap|перевыпуск сим/i],
  ["games", /roblox|робукс|роблокс|скин|steam|игров\w* аккаунт|игров\w* валют/i],
  ["rental", /аренд|съ[её]м\w* квартир|жиль[её]/i],
  ["jobs", /ваканс|подработ|работ[ау] с задани|заработ\w* в интернете/i],
  ["parcels", /посылк|служб\w* доставк/i],
  ["romance", /знакомств|романтич|отношени[йя] в сети/i],
  ["invest", /инвест|крипт|биткоин|ставк|брокер|пирамид/i],
  ["digital_arrest", /цифров\w* арест|видеосвяз|скайп/i],
  ["telegram_hack", /взлом\w* (?:аккаунт|telegram|телеграм)|аккаунт\w* взлом|взломан\w* аккаунт/i],
  ["drops", /дроппер|чужи\w* карт|принять перевод/i],
  ["marketplace", /авито|маркетплейс|объявлени|отзыв/i],
  ["phishing", /фишинг|поддельн\w* сайт|поддельн\w* страниц/i],
];

function primaryTopic(text: string): string | null {
  for (const [tag, re] of TOPIC_RULES) {
    if (re.test(text)) return tag;
  }
  return null;
}

function sanitize(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/[<>]/g, "")
    .replace(/\r/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+\n/g, "\n")
    .trim();
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function validateDraft(kind: DraftKind, title: string, text: string): string | null {
  if (title.length < 8) return "title_too_short";
  const words = wordCount(text);
  if (kind === "story" && (words < 120 || words > 280)) return `bad_words:${words}`;
  if (kind === "evening" && (words < 60 || words > 190)) return `bad_words:${words}`;
  for (const re of META_BANNED) {
    if (re.test(text) || re.test(title)) return `meta_phrase:${re.source}`;
  }
  if (/#[a-zа-я]/i.test(text)) return "hashtags";
  return null;
}

function extractJson(raw: string): { suitable?: boolean; title?: string; text?: string } | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as {
      suitable?: boolean;
      title?: string;
      text?: string;
    };
  } catch {
    return null;
  }
}

async function generateForItem(
  item: { id: number; text: string; sourceSlug: string; sourceTitle: string | null },
  recentTitles: string[],
  kind: DraftKind
): Promise<{ title: string; text: string } | null> {
  const client = getClient();
  if (!client) return null;

  const material = item.text.slice(0, MAX_ITEM_CHARS);
  const system = kind === "story" ? STORY_PROMPT : EVENING_PROMPT;
  const userPrompt = `Материал:

${material}

Недавние заголовки канала (не повторяй эти темы):
${recentTitles.length ? recentTitles.map((t) => `— ${t}`).join("\n") : "— пока нет"}`;

  const response = await client.chat.completions.create({
    model: AI_MODEL,
    max_tokens: 900,
    messages: [
      { role: "system", content: system },
      { role: "user", content: userPrompt },
    ],
  });

  const raw = response.choices[0]?.message?.content?.trim() ?? "";
  const parsed = extractJson(raw);
  if (!parsed || parsed.suitable !== true) return null;

  const title = sanitize(parsed.title ?? "").slice(0, 120);
  const text = sanitize(parsed.text ?? "");
  const invalid = validateDraft(kind, title, text);
  if (invalid) {
    logger.warn({ invalid, kind, title }, "stories: draft rejected by filter");
    return null;
  }
  return { title, text };
}

async function recentContext(): Promise<{ titles: string[]; topics: Set<string>; recentIds: number[] }> {
  const recent = await db
    .select({
      title: channelPostsTable.title,
      text: channelPostsTable.text,
      publishedAt: channelPostsTable.publishedAt,
    })
    .from(channelPostsTable)
    .orderBy(desc(channelPostsTable.publishedAt))
    .limit(40);

  const cutoff = Date.now() - TOPIC_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
  const topics = new Set<string>();
  for (const row of recent) {
    if (new Date(row.publishedAt).getTime() < cutoff) continue;
    const tag = primaryTopic(row.title + " " + row.text);
    if (tag) topics.add(tag);
  }
  return { titles: recent.map((r) => r.title), topics, recentIds: [] };
}

export async function generateDailyStory(): Promise<StoryDraft | null> {
  return generateDraft("story");
}

export async function generateDailyEvening(): Promise<StoryDraft | null> {
  return generateDraft("evening");
}

async function generateDraft(kind: DraftKind): Promise<StoryDraft | null> {
  if (!process.env["OPENAI_API_KEY"]) {
    logger.warn("stories: OPENAI_API_KEY is not set — generation skipped");
    return null;
  }

  const since = new Date(Date.now() - LOOKBACK_HOURS * 60 * 60 * 1000);
  const items = await db
    .select({
      id: sourceItemsTable.id,
      text: sourceItemsTable.text,
      sourceSlug: sourcesTable.slug,
      sourceTitle: sourcesTable.title,
    })
    .from(sourceItemsTable)
    .innerJoin(sourcesTable, eq(sourceItemsTable.sourceId, sourcesTable.id))
    .where(and(isNull(sourceItemsTable.usedAt), gte(sourceItemsTable.collectedAt, since)))
    .orderBy(desc(sourceItemsTable.collectedAt))
    .limit(MAX_ITEMS);

  if (items.length === 0) {
    logger.warn({ kind }, "stories: no fresh source material — nothing to generate");
    return null;
  }

  const ctx = await recentContext();
  // Черновик второго слота не должен использовать тот же материал/тему.
  const otherKind: DraftKind = kind === "story" ? "evening" : "story";
  const otherToday = getDraft(todayKey(), otherKind);
  const excludedIds = new Set<number>(otherToday?.itemIds ?? []);
  if (otherToday) {
    const t = primaryTopic(otherToday.title + " " + otherToday.text);
    if (t) ctx.topics.add(t);
  }

  let attempts = 0;
  for (const item of items) {
    if (excludedIds.has(item.id)) continue;
    if (attempts >= MAX_ATTEMPTS) break;
    attempts += 1;
    try {
      const draft = await generateForItem(item, ctx.titles, kind);
      if (!draft) continue;

      const topic = primaryTopic(draft.title + " " + draft.text);
      if (topic && ctx.topics.has(topic)) {
        logger.info({ topic, title: draft.title, kind }, "stories: topic cooldown — skipped");
        continue;
      }

      const hash = contentHash(draft.title);
      const exists = await db
        .select({ id: channelPostsTable.id })
        .from(channelPostsTable)
        .where(eq(channelPostsTable.titleHash, hash))
        .limit(1);
      if (exists.length > 0) {
        logger.info({ title: draft.title }, "stories: duplicate title — skipped");
        continue;
      }

      const saved = saveStoryDraft({
        date: todayKey(),
        kind,
        title: draft.title,
        text: draft.text,
        itemIds: [item.id],
        sources: [item.sourceSlug],
        createdAt: Date.now(),
      });
      logger.info({ title: draft.title, source: item.sourceSlug, kind, topic }, "stories: draft generated");
      return saved;
    } catch (err) {
      logger.error({ err, itemId: item.id, kind }, "stories: generation failed for item");
    }
  }

  logger.warn({ kind, attempts }, "stories: no suitable material found");
  return null;
}

// ─── Хранение черновиков (файл + память, переживает рестарт) ─────────────────

const memoryDrafts = new Map<string, StoryDraft>();

export function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function draftKey(date: string, kind: DraftKind): string {
  return `${date}:${kind}`;
}

function draftPath(date: string, kind: DraftKind): string {
  return path.join(DRAFTS_DIR, `${date}-${kind}.json`);
}

export function saveStoryDraft(draft: StoryDraft): StoryDraft {
  memoryDrafts.set(draftKey(draft.date, draft.kind), draft);
  try {
    fs.mkdirSync(DRAFTS_DIR, { recursive: true });
    fs.writeFileSync(draftPath(draft.date, draft.kind), JSON.stringify(draft), "utf-8");
  } catch (err) {
    logger.warn({ err }, "stories: cannot persist draft to disk");
  }
  return draft;
}

export function getDraft(date = todayKey(), kind: DraftKind = "story"): StoryDraft | null {
  const mem = memoryDrafts.get(draftKey(date, kind));
  if (mem) return mem;
  try {
    const raw = fs.readFileSync(draftPath(date, kind), "utf-8");
    const parsed = JSON.parse(raw) as StoryDraft;
    memoryDrafts.set(draftKey(date, kind), parsed);
    return parsed;
  } catch {
    // fallthrough: ищем самый свежий черновик этого типа
  }
  try {
    const suffix = `-${kind}.json`;
    const files = fs
      .readdirSync(DRAFTS_DIR)
      .filter((f) => f.endsWith(suffix))
      .sort()
      .reverse();
    for (const file of files) {
      const candidate = file.slice(0, -suffix.length);
      if (candidate > date) continue;
      const parsed = JSON.parse(fs.readFileSync(path.join(DRAFTS_DIR, file), "utf-8")) as StoryDraft;
      memoryDrafts.set(draftKey(parsed.date, kind), parsed);
      return parsed;
    }
  } catch {
    // no drafts
  }
  return null;
}

export function deleteDraft(date = todayKey(), kind: DraftKind = "story"): boolean {
  const had = memoryDrafts.delete(draftKey(date, kind));
  try {
    fs.unlinkSync(draftPath(date, kind));
    return true;
  } catch {
    return had;
  }
}

/** Совместимость со старым API. */
export function getStoryDraft(date = todayKey()): StoryDraft | null {
  return getDraft(date, "story");
}

export function deleteStoryDraft(date = todayKey()): boolean {
  return deleteDraft(date, "story");
}


/** Проверка сохранённого черновика перед публикацией: фильтры + тема на охлаждении. */
export async function isDraftAcceptable(draft: StoryDraft): Promise<boolean> {
  const invalid = validateDraft(draft.kind, draft.title, draft.text);
  if (invalid) {
    logger.info({ invalid, title: draft.title }, "stories: stored draft failed filter");
    return false;
  }
  const ctx = await recentContext();
  const topic = primaryTopic(draft.title + " " + draft.text);
  if (topic && ctx.topics.has(topic)) {
    logger.info({ topic, title: draft.title }, "stories: stored draft topic in cooldown");
    return false;
  }
  return true;
}

/** Отмечает материалы использованными после успешной публикации. */
export async function markItemsUsed(itemIds: number[]): Promise<void> {
  if (itemIds.length === 0) return;
  await db
    .update(sourceItemsTable)
    .set({ usedAt: new Date() })
    .where(inArray(sourceItemsTable.id, itemIds));
}

/** Публикует черновик в канал и фиксирует факт публикации. */
export async function publishStoryDraft(draft: StoryDraft): Promise<boolean> {
  const ok = await sendToChannel(draft.text);
  if (!ok) return false;

  const hash = contentHash(
    draft.kind === "story" ? draft.title : `evening:${draft.date}:${draft.title}`
  );
  await db
    .insert(channelPostsTable)
    .values({
      postType: draft.kind === "story" ? "story" : "evening",
      titleHash: hash,
      title: draft.title,
      text: draft.text,
    })
    .onConflictDoNothing();
  await markItemsUsed(draft.itemIds);
  deleteDraft(draft.date, draft.kind);
  logger.info({ title: draft.title, sources: draft.sources, kind: draft.kind }, "stories: published");
  return true;
}

