const express = require("express");
const router = express.Router();
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const db = require("../db");
const { buildSessionState } = require("./sessions");

// ── Папка для хранения фото ──────────────────────────────────────────────────
const UPLOAD_DIR = path.join(__dirname, "../uploads/leaders");
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ── Multer: храним файл с именем team_{id}_{timestamp}.ext ──────────────────
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || ".jpg";
    cb(null, `team_${req.params.id}_${Date.now()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Только изображения: jpeg, png, webp, gif"));
  },
});

// ── POST /api/teams/:id/photo — загрузить / заменить фото лидера ─────────────
router.post("/:id/photo", upload.single("photo"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "Файл не передан" });

    const teamId = req.params.id;
    const [[team]] = await db.query(
      "SELECT session_id, photo_url FROM teams WHERE id = ?",
      [teamId],
    );
    if (!team) return res.status(404).json({ error: "Team not found" });

    // Удаляем старое фото если было
    if (team.photo_url) {
      const oldFile = path.join(__dirname, "../", team.photo_url);
      fs.unlink(oldFile, () => {}); // игнорируем ошибку если файл уже удалён
    }

    const photoUrl = `/uploads/leaders/${req.file.filename}`;
    await db.query("UPDATE teams SET photo_url = ? WHERE id = ?", [
      photoUrl,
      teamId,
    ]);

    const state = await buildSessionState(team.session_id);
    res.json({ ok: true, photo_url: photoUrl, state });
    req.app
      .get("io")
      .to(`session_${team.session_id}`)
      .emit("session_updated", state);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── DELETE /api/teams/:id/photo — удалить фото лидера ───────────────────────
router.delete("/:id/photo", async (req, res) => {
  try {
    const teamId = req.params.id;
    const [[team]] = await db.query(
      "SELECT session_id, photo_url FROM teams WHERE id = ?",
      [teamId],
    );
    if (!team) return res.status(404).json({ error: "Team not found" });
    if (!team.photo_url) return res.json({ ok: true }); // уже нет фото

    const filePath = path.join(__dirname, "../", team.photo_url);
    fs.unlink(filePath, () => {});

    await db.query("UPDATE teams SET photo_url = NULL WHERE id = ?", [teamId]);

    const state = await buildSessionState(team.session_id);
    res.json({ ok: true, state });
    req.app
      .get("io")
      .to(`session_${team.session_id}`)
      .emit("session_updated", state);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
