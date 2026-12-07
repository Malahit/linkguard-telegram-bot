/**
 * story-generator.ts
 *
 * План А: ежедневная история из свежих материалов каналов-источников.
 * 1) берём неиспользованные посты источников за последние N часов;
 * 2) LLM пишет одну историю по одному материалу (строго по фактам);
 * 3) если материал не тянет на историю — берём следующий;
 * 4) черновик сохраняется в файл/память, публикуется в 10:00 МСК,
 *    если не отменён; факт публикации и использованные материалы — в БД.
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

const LOOKBACK_HOURS = Number(process.env["SOURCE_LOOKBACK_HOURS"] ?? 72);
const MAX_ITEMS = Number(process.env["SOURCE_MAX_ITEMS"] ?? 20);
const MAX_ATTEMPTS = Number(process.env["STORY_MAX_ATTEMPTS"] ?? 4);
const AI_MODEL = process.env["OPENAI_MODEL"] ?? "sonar";
const MAX_ITEM_CHARS = 1500;

const DRAFTS_DIR = process.env["STORY_DRAFTS_DIR"] ?? "/app/drafts";

export interface StoryDraft {
  date: string;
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

const SYSTEM_PROMPT = `Ты — редактор Telegram-канала «Без страха в сети» о цифровой безопасности. Аудитория: подростки 12–18 и их родители.

Задача: по одному материалу написать ОДНУ историю о том, как мошенники пытались обмануть обычного человека или обманули его.

Жёсткие правила:
- Используй ТОЛЬКО факты из материала. Не выдумывай имена, суммы, города, детали. Если чего-то нет — не пиши.
- Если в материале нет конкретного человека или конкретного случая (только общая новость, статистика или совет) — верни {"suitable": false}.
- Пиши простым языком, короткими предложениями, без канцелярита, без жаргона.
- Если в материале есть конкретный человек (имя, возраст, город) — пиши историю про него.
- Если конкретного человека нет, но есть схема — напиши разбор схемы с конкретным примером из материала и чёткой инструкцией.
- Объём: 180–250 слов.
- Структура: 1) крючок с конкретикой в первой строке (без общих слов); 2) кто, где, когда; 3) как началось; 4) что произошло; 5) чем закончилось; 6) 2–3 вывода.
- Пиши абзацами. Не используй списки и длинные тире как маркеры.
- Не стыди жертву. Не пугай ради страха. Без штампов («мошенники не дремлют», «будьте бдительны»).
- Без Markdown, без ссылок, без упоминания СМИ и источников.
- Не повторяй темы из списка недавних публикаций.

Ответ строго в JSON:
{"suitable": true, "title": "короткий заголовок с эмодзи 😱", "text": "текст поста"}
или
{"suitable": false}`;

function sanitize(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/[<>]/g, "")
    .replace(/\r/g, "")
    .trim();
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
  recentTitles: string[]
): Promise<{ title: string; text: string } | null> {
  const client = getClient();
  if (!client) return null;

  const material = item.text.slice(0, MAX_ITEM_CHARS);
  const userPrompt = `Материал из телеграм-канала «${item.sourceTitle ?? item.sourceSlug}»:

${material}

Недавние заголовки канала (не повторяй эти темы):
${recentTitles.length ? recentTitles.map((t) => `— ${t}`).join("\n") : "— пока нет"}`;

  const response = await client.chat.completions.create({
    model: AI_MODEL,
    max_tokens: 900,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userPrompt },
    ],
  });

  const raw = response.choices[0]?.message?.content?.trim() ?? "";
  const parsed = extractJson(raw);
  if (!parsed || parsed.suitable !== true) return null;

  const title = sanitize(parsed.title ?? "").slice(0, 120);
  const text = sanitize(parsed.text ?? "");
  if (title.length < 8 || text.length < 400 || text.length > 2600) {
    logger.warn({ titleLen: title.length, textLen: text.length }, "Story: bad draft size");
    return null;
  }
  return { title, text };
}

export async function generateDailyStory(): Promise<StoryDraft | null> {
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
    logger.warn("stories: no fresh source material — nothing to generate");
    return null;
  }

  const recent = await db
    .select({ title: channelPostsTable.title })
    .from(channelPostsTable)
    .orderBy(desc(channelPostsTable.publishedAt))
    .limit(40);
  const recentTitles = recent.map((r) => r.title);

  for (const item of items.slice(0, MAX_ATTEMPTS)) {
    try {
      const draft = await generateForItem(item, recentTitles);
      if (!draft) continue;

      const hash = contentHash(draft.title);
      const exists = await db
        .select({ id: channelPostsTable.id })
        .from(channelPostsTable)
        .where(eq(channelPostsTable.titleHash, hash))
        .limit(1);
      if (exists.length > 0) {
        logger.info({ title: draft.title }, "Story: duplicate title — skipped");
        continue;
      }

      const saved = saveStoryDraft({
        date: todayKey(),
        title: draft.title,
        text: draft.text,
        itemIds: [item.id],
        sources: [item.sourceSlug],
        createdAt: Date.now(),
      });
      logger.info({ title: draft.title, source: item.sourceSlug, text: draft.text }, "stories: draft generated");
      return saved;
    } catch (err) {
      logger.error({ err, itemId: item.id }, "Story: generation failed for item");
    }
  }

  logger.warn("stories: no suitable material found");
  return null;
}

// ─── Хранение черновика (файл + память, переживает рестарт) ──────────────────

const memoryDrafts = new Map<string, StoryDraft>();

export function todayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function draftPath(date: string): string {
  return path.join(DRAFTS_DIR, `${date}.json`);
}

export function saveStoryDraft(draft: StoryDraft): StoryDraft {
  memoryDrafts.set(draft.date, draft);
  try {
    fs.mkdirSync(DRAFTS_DIR, { recursive: true });
    fs.writeFileSync(draftPath(draft.date), JSON.stringify(draft), "utf-8");
  } catch (err) {
    logger.warn({ err }, "Story: cannot persist draft to disk");
  }
  return draft;
}

export function getStoryDraft(date = todayKey()): StoryDraft | null {
  const mem = memoryDrafts.get(date);
  if (mem) return mem;
  try {
    const raw = fs.readFileSync(draftPath(date), "utf-8");
    const parsed = JSON.parse(raw) as StoryDraft;
    memoryDrafts.set(date, parsed);
    return parsed;
  } catch {
    // fallthrough: ищем самый свежий черновик (переживает смену суток)
  }
  try {
    const files = fs
      .readdirSync(DRAFTS_DIR)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse();
    for (const file of files) {
      const candidate = file.replace(/\.json$/, "");
      if (candidate > date) continue;
      const parsed = JSON.parse(fs.readFileSync(path.join(DRAFTS_DIR, file), "utf-8")) as StoryDraft;
      memoryDrafts.set(parsed.date, parsed);
      return parsed;
    }
  } catch {
    // no drafts
  }
  return null;
}

export function deleteStoryDraft(date = todayKey()): boolean {
  const had = memoryDrafts.delete(date);
  try {
    fs.unlinkSync(draftPath(date));
    return true;
  } catch {
    return had;
  }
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

  const hash = contentHash(draft.title);
  await db
    .insert(channelPostsTable)
    .values({
      postType: "story",
      titleHash: hash,
      title: draft.title,
      text: draft.text,
    })
    .onConflictDoNothing();
  await markItemsUsed(draft.itemIds);
  deleteStoryDraft(draft.date);
  logger.info({ title: draft.title, sources: draft.sources }, "stories: published");
  return true;
}
