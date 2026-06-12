const express = require("express");
const router = express.Router();
const db = require("../db");
const { buildSessionState } = require("./sessions");

const POLL_DURATION_SEC = 60; // 1 минута

function getIp(req) {
  return (
    req.headers["x-forwarded-for"] ||
    req.socket.remoteAddress ||
    "unknown"
  )
    .split(",")[0]
    .trim();
}

// ── Завершить poll ────────────────────────────────────────────────────────────
// io передаётся явно — не через req (который к моменту срабатывания таймера уже закрыт)
async function finishPoll(io, pollId) {
  const [[poll]] = await db.query(
    `SELECT lp.*,
       COALESCE(SUM(lpv.vote = 'yes'), 0) AS yes_votes,
       COALESCE(SUM(lpv.vote = 'no'),  0) AS no_votes
     FROM leader_polls lp
     LEFT JOIN leader_poll_votes lpv ON lpv.poll_id = lp.id
     WHERE lp.id = ?
     GROUP BY lp.id`,
    [pollId],
  );
  if (!poll || poll.status === "finished") return;

  await db.query("UPDATE leader_polls SET status = 'finished' WHERE id = ?", [
    pollId,
  ]);

  const approved = Number(poll.yes_votes) > Number(poll.no_votes);

  if (approved) {
    await db.query("UPDATE teams SET leader_name = ? WHERE id = ?", [
      poll.proposed_name,
      poll.team_id,
    ]);
  }

  const state = await buildSessionState(poll.session_id);

  const result = {
    poll_id: poll.id,
    session_id: poll.session_id,
    team_id: poll.team_id,
    proposed_name: poll.proposed_name,
    yes_votes: Number(poll.yes_votes),
    no_votes: Number(poll.no_votes),
    approved,
  };

  io.to(`session_${poll.session_id}`).emit("session_updated", state);
  io.to(`session_${poll.session_id}`).emit("poll_finished", result);

  console.log(`[POLL] #${pollId} finished — approved: ${approved}`);
}

// ── POST /api/leader-polls — запустить голосование за лидера ─────────────────
router.post("/", async (req, res) => {
  const { session_id, team_id, proposed_name } = req.body;
  const ip = getIp(req);
  // Захватываем io из app — до любого async, чтобы не потерять при таймауте
  const io = req.app.get("io");

  if (!proposed_name?.trim()) {
    return res.status(400).json({ error: "proposed_name is required" });
  }

  // Инициатор должен был проголосовать за эту команду
  const [[vote]] = await db.query(
    `SELECT v.id FROM votes v
     JOIN teams t ON t.session_id = v.session_id AND t.side = v.side
     WHERE v.session_id = ? AND v.voter_ip = ? AND t.id = ?`,
    [session_id, ip, team_id],
  );
  if (!vote) {
    return res.status(403).json({ error: "vote_for_team_first" });
  }

  // Только один активный poll на сессию
  const [[existing]] = await db.query(
    "SELECT id FROM leader_polls WHERE session_id = ? AND status = 'active'",
    [session_id],
  );
  if (existing) {
    return res.status(409).json({ error: "poll_already_active" });
  }

  const endsAt = new Date(Date.now() + POLL_DURATION_SEC * 1000);
  const [r] = await db.query(
    "INSERT INTO leader_polls (session_id, team_id, proposed_name, started_by_ip, ends_at) VALUES (?, ?, ?, ?, ?)",
    [session_id, team_id, proposed_name.trim(), ip, endsAt],
  );
  const pollId = r.insertId;

  // Таймер: io захвачен в замыкании, req здесь не нужен
  setTimeout(() => finishPoll(io, pollId), POLL_DURATION_SEC * 1000);

  const state = await buildSessionState(session_id);
  io.to(`session_${session_id}`).emit("session_updated", state);

  res.status(201).json({ ok: true, poll_id: pollId, ends_at: endsAt });
});

// ── POST /api/leader-polls/:id/vote — проголосовать да/нет (можно менять) ────
router.post("/:id/vote", async (req, res) => {
  const { vote } = req.body; // 'yes' | 'no'
  const ip = getIp(req);
  const pollId = req.params.id;

  if (!["yes", "no"].includes(vote)) {
    return res.status(400).json({ error: "vote must be yes or no" });
  }

  const [[poll]] = await db.query(
    "SELECT * FROM leader_polls WHERE id = ? AND status = 'active'",
    [pollId],
  );
  if (!poll) {
    return res.status(404).json({ error: "poll_not_found_or_finished" });
  }

  // Голосовать может только тот, кто поддержал эту команду
  const [[teamVote]] = await db.query(
    `SELECT v.id FROM votes v
     JOIN teams t ON t.session_id = v.session_id AND t.side = v.side
     WHERE v.session_id = ? AND v.voter_ip = ? AND t.id = ?`,
    [poll.session_id, ip, poll.team_id],
  );
  if (!teamVote) {
    return res.status(403).json({ error: "not_your_team" });
  }

  // INSERT или UPDATE (можно менять голос)
  await db.query(
    `INSERT INTO leader_poll_votes (poll_id, voter_ip, vote)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE vote = VALUES(vote)`,
    [pollId, ip, vote],
  );

  res.json({ ok: true, voted: vote });

  // Broadcast обновлённых счётчиков
  buildSessionState(poll.session_id).then((state) => {
    req.app
      .get("io")
      .to(`session_${poll.session_id}`)
      .emit("session_updated", state);
  });
});

// ── DELETE /api/leader-polls/:id — досрочно завершить (только для админа) ────
router.delete("/:id", async (req, res) => {
  try {
    const io = req.app.get("io");
    await finishPoll(io, req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

module.exports = router;
module.exports.finishPoll = finishPoll;
