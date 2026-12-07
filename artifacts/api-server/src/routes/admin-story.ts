import { Router, type IRouter } from "express";
import { logger } from "../lib/logger";
import { sendToAdmin } from "../lib/telegram-bot";
import {
  deleteStoryDraft,
  generateDailyStory,
  getStoryDraft,
  publishStoryDraft,
  todayKey,
} from "../lib/story-generator";

const router: IRouter = Router();

const ADMIN_TOKEN = process.env["ADMIN_TOKEN"] ?? "";

function authorized(req: { headers: Record<string, unknown> }): boolean {
  if (!ADMIN_TOKEN) return false;
  return req.headers["x-admin-token"] === ADMIN_TOKEN;
}

router.use("/admin/story", (req, res, next) => {
  if (!authorized(req)) {
    res.status(403).json({ error: "forbidden" });
    return;
  }
  next();
});

router.get("/admin/story/draft", (req, res) => {
  const date = typeof req.query["date"] === "string" ? req.query["date"] : todayKey();
  const draft = getStoryDraft(date);
  res.json({ draft });
});

router.post("/admin/story/generate", async (_req, res) => {
  try {
    const draft = await generateDailyStory();
    if (!draft) {
      res.status(404).json({ generated: false, reason: "no_suitable_material" });
      return;
    }
    await sendToAdmin(
      `🗞 <b>Черновик истории (выйдет в 10:00)</b>\n\n` +
        `<b>${draft.title}</b>\n\n${draft.text}\n\n` +
        `Источники: ${draft.sources.join(", ")}\n` +
        `Отменить: POST /api/admin/story/discard`
    );
    res.json({ generated: true, draft });
  } catch (err) {
    logger.error({ err }, "Admin story generate failed");
    res.status(500).json({ generated: false, error: "internal" });
  }
});

router.post("/admin/story/publish", async (_req, res) => {
  const draft = getStoryDraft(todayKey());
  if (!draft) {
    res.status(404).json({ published: false, reason: "no_draft" });
    return;
  }
  const ok = await publishStoryDraft(draft);
  if (!ok) {
    res.status(502).json({ published: false, reason: "telegram_failed" });
    return;
  }
  res.json({ published: true, title: draft.title });
});

router.post("/admin/story/discard", (_req, res) => {
  const removed = deleteStoryDraft(todayKey());
  res.json({ discarded: removed });
});

export default router;
