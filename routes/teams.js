const express = require("express");
const router = express.Router();
const db = require("../db");
const { buildSessionState } = require("./sessions");

// ── PUT /api/teams/:id — обновить команду (название, цвет, имя лидера) ───────
router.put("/:id", async (req, res) => {
  try {
    const { name, color, leader_name } = req.body;

    await db.query(
      "UPDATE teams SET name = ?, color = ?, leader_name = ? WHERE id = ?",
      [name, color, leader_name ?? "", req.params.id],
    );

    const [[team]] = await db.query(
      "SELECT session_id FROM teams WHERE id = ?",
      [req.params.id],
    );
    if (!team) return res.status(404).json({ error: "Team not found" });

    const state = await buildSessionState(team.session_id);
    res.json(state);
    req.app
      .get("io")
      .to(`session_${team.session_id}`)
      .emit("session_updated", state);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Маршруты для фото подключаются отдельно (/api/teams/:id/photo) ───────────
// см. routes/photos.js

module.exports = router;
