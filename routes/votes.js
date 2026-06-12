const express = require("express");
const router = express.Router();
const db = require("../db");
const { buildSessionState } = require("./sessions");

function getIp(req) {
  return (
    req.headers["x-forwarded-for"] ||
    req.socket.remoteAddress ||
    "unknown"
  )
    .split(",")[0]
    .trim();
}

// ── POST /api/votes/team — голос за команду (можно переголосовать) ────────────
router.post("/team", async (req, res) => {
  const { session_id, side } = req.body;
  const ip = getIp(req);

  if (!["left", "right"].includes(side)) {
    return res.status(400).json({ error: "side must be left or right" });
  }

  try {
    // Блокируем голосование пока идёт активный poll в этой сессии
    const [[activePoll]] = await db.query(
      "SELECT id FROM leader_polls WHERE session_id = ? AND status = 'active' LIMIT 1",
      [session_id],
    );
    if (activePoll) {
      return res
        .status(423)
        .json({
          error: "poll_in_progress",
          message: "Идёт голосование за лидера — подождите окончания",
        });
    }

    // Проверяем: голосовал ли уже этот IP за другую сторону?
    const [[existing]] = await db.query(
      "SELECT id, side FROM votes WHERE session_id = ? AND voter_ip = ?",
      [session_id, ip],
    );

    if (existing) {
      if (existing.side === side) {
        // Повторный голос за ту же сторону — ничего не делаем
        return res.json({ ok: true, voted: side, changed: false });
      }
      // Переголосование: меняем сторону
      await db.query(
        "UPDATE votes SET side = ? WHERE session_id = ? AND voter_ip = ?",
        [side, session_id, ip],
      );
    } else {
      // Первый голос
      await db.query(
        "INSERT INTO votes (session_id, side, voter_ip) VALUES (?, ?, ?)",
        [session_id, side, ip],
      );
    }

    res.json({ ok: true, voted: side, changed: existing ? true : false });

    buildSessionState(session_id).then((state) => {
      req.app
        .get("io")
        .to(`session_${session_id}`)
        .emit("session_updated", state);
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/votes/my?session_id=X — текущий голос этого IP ─────────────────
router.get("/my", async (req, res) => {
  const { session_id } = req.query;
  const ip = getIp(req);

  if (!session_id)
    return res.status(400).json({ error: "session_id required" });

  try {
    const [[vote]] = await db.query(
      "SELECT side FROM votes WHERE session_id = ? AND voter_ip = ?",
      [session_id, ip],
    );
    res.json({ voted: vote?.side || null });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /api/votes/:session_id — сбросить все голоса и poll'ы (только админ) ─
router.delete("/:session_id", async (req, res) => {
  try {
    const sessionId = req.params.session_id;

    await db.query(
      `DELETE lpv FROM leader_poll_votes lpv
       INNER JOIN leader_polls lp ON lp.id = lpv.poll_id
       WHERE lp.session_id = ?`,
      [sessionId],
    );
    await db.query("DELETE FROM leader_polls WHERE session_id = ?", [
      sessionId,
    ]);
    await db.query("DELETE FROM votes WHERE session_id = ?", [sessionId]);

    const state = await buildSessionState(sessionId);
    const io = req.app.get("io");
    io.to(`session_${sessionId}`).emit("session_updated", state);
    io.to(`session_${sessionId}`).emit("votes_reset", Number(sessionId));

    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
