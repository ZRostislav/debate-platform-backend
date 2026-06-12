const express = require("express");
const router = express.Router();
const db = require("../db");

// ── Утилита: полное состояние сессии для broadcast ───────────────────────────
async function buildSessionState(sessionId) {
  const [[session]] = await db.query("SELECT * FROM sessions WHERE id = ?", [
    sessionId,
  ]);
  if (!session) return null;

  const [teams] = await db.query("SELECT * FROM teams WHERE session_id = ?", [
    sessionId,
  ]);

  // Активный poll (если есть)
  const [[activePoll]] = await db.query(
    `SELECT lp.*,
       COALESCE(SUM(lpv.vote = 'yes'), 0) AS yes_votes,
       COALESCE(SUM(lpv.vote = 'no'),  0) AS no_votes
     FROM leader_polls lp
     LEFT JOIN leader_poll_votes lpv ON lpv.poll_id = lp.id
     WHERE lp.session_id = ? AND lp.status = 'active'
     GROUP BY lp.id
     LIMIT 1`,
    [sessionId],
  );

  // Подсчёт голосов за команды
  const [voteCounts] = await db.query(
    "SELECT side, COUNT(*) AS cnt FROM votes WHERE session_id = ? GROUP BY side",
    [sessionId],
  );
  const left = voteCounts.find((r) => r.side === "left")?.cnt ?? 0;
  const right = voteCounts.find((r) => r.side === "right")?.cnt ?? 0;

  return {
    session,
    teams,
    votes: { left, right },
    activePoll: activePoll || null,
  };
}

// ── GET /api/sessions ────────────────────────────────────────────────────────
router.get("/", async (req, res) => {
  try {
    const [rows] = await db.query(
      "SELECT * FROM sessions ORDER BY created_at DESC",
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/sessions/active ─────────────────────────────────────────────────
router.get("/active", async (req, res) => {
  try {
    const [[session]] = await db.query(
      "SELECT * FROM sessions WHERE is_active = 1 LIMIT 1",
    );
    if (!session) return res.status(404).json({ error: "No active session" });
    const state = await buildSessionState(session.id);
    res.json(state);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/sessions/:id ────────────────────────────────────────────────────
router.get("/:id", async (req, res) => {
  try {
    const state = await buildSessionState(req.params.id);
    if (!state) return res.status(404).json({ error: "Session not found" });
    res.json(state);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/sessions ───────────────────────────────────────────────────────
router.post("/", async (req, res) => {
  try {
    const { topic, leftName, rightName } = req.body;
    if (!topic) return res.status(400).json({ error: "topic is required" });

    // Деактивируем все существующие сессии
    await db.query("UPDATE sessions SET is_active = 0");

    const [result] = await db.query(
      "INSERT INTO sessions (topic, is_active) VALUES (?, 1)",
      [topic],
    );
    const sessionId = result.insertId;

    await db.query(
      `INSERT INTO teams (session_id, side, name, color, leader_name)
       VALUES
         (?, 'left',  ?, '#185FA5', ''),
         (?, 'right', ?, '#993C1D', '')`,
      [
        sessionId,
        leftName || "Команда «За»",
        sessionId,
        rightName || "Команда «Против»",
      ],
    );

    const state = await buildSessionState(sessionId);
    req.app.get("io").emit("session_updated", state);
    res.status(201).json(state);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /api/sessions/:id — обновить тему ────────────────────────────────────
router.put("/:id", async (req, res) => {
  try {
    const { topic } = req.body;
    if (!topic) return res.status(400).json({ error: "topic is required" });

    await db.query("UPDATE sessions SET topic = ? WHERE id = ?", [
      topic,
      req.params.id,
    ]);

    const state = await buildSessionState(req.params.id);
    req.app
      .get("io")
      .to(`session_${req.params.id}`)
      .emit("session_updated", state);
    res.json(state);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── PUT /api/sessions/:id/activate ──────────────────────────────────────────
router.put("/:id/activate", async (req, res) => {
  try {
    await db.query("UPDATE sessions SET is_active = 0");
    await db.query("UPDATE sessions SET is_active = 1 WHERE id = ?", [
      req.params.id,
    ]);

    const state = await buildSessionState(req.params.id);
    req.app.get("io").emit("session_updated", state);
    res.json(state);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /api/sessions/:id ─────────────────────────────────────────────────
// Удаляем все связанные данные вручную (на случай если нет ON DELETE CASCADE)
router.delete("/:id", async (req, res) => {
  try {
    const sid = req.params.id;

    // Удаляем голоса в поллах этой сессии
    await db.query(
      `DELETE lpv FROM leader_poll_votes lpv
       INNER JOIN leader_polls lp ON lp.id = lpv.poll_id
       WHERE lp.session_id = ?`,
      [sid],
    );
    await db.query("DELETE FROM leader_polls WHERE session_id = ?", [sid]);
    await db.query("DELETE FROM votes WHERE session_id = ?", [sid]);
    await db.query("DELETE FROM teams WHERE session_id = ?", [sid]);
    await db.query("DELETE FROM sessions WHERE id = ?", [sid]);

    req.app.get("io").emit("session_deleted", { id: Number(sid) });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
module.exports.buildSessionState = buildSessionState;
