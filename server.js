require("dotenv").config();
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const path = require("path");
const db = require("./db");

const sessionRoutes = require("./routes/sessions");
const teamRoutes = require("./routes/teams");
const voteRoutes = require("./routes/votes");
const leaderPollRoutes = require("./routes/leader-polls");
const photoRoutes = require("./routes/photos");

const app = express();
const server = http.createServer(app);

// ── CORS ────────────────────────────────────────────────────────────────────
const allowedOriginsEnv = process.env.CORS_ORIGINS;

const corsOptions =
  !allowedOriginsEnv || allowedOriginsEnv.trim().toLowerCase() === "auto"
    ? {
        origin: (origin, callback) => callback(null, true),
        credentials: true,
        methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
        allowedHeaders: [
          "Origin",
          "X-Requested-With",
          "Content-Type",
          "Accept",
          "Authorization",
        ],
      }
    : {
        origin: allowedOriginsEnv.split(",").map((s) => s.trim()),
        credentials: true,
        methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"],
        allowedHeaders: [
          "Origin",
          "X-Requested-With",
          "Content-Type",
          "Accept",
          "Authorization",
        ],
      };

app.use(cors(corsOptions));
app.options("*", cors(corsOptions));
app.use(express.json());

// ── Статика: фото лидеров ────────────────────────────────────────────────────
app.use(
  "/uploads",
  express.static(path.join(__dirname, "uploads"), {
    maxAge: "7d",
    immutable: false,
  }),
);

// ── Socket.IO ────────────────────────────────────────────────────────────────
const io = new Server(server, {
  cors: { origin: true, credentials: true, methods: ["GET", "POST"] },
  pingInterval: 20000,
  pingTimeout: 10000,
  transports: ["websocket"],
});

// Делаем io доступным во всём приложении
app.set("io", io);

io.on("connection", (socket) => {
  console.log(`[WS] Connected: ${socket.id} via ${socket.conn.transport.name}`);

  socket.on("join_session", async (sessionId) => {
    // Покидаем все предыдущие session-комнаты
    for (const room of socket.rooms) {
      if (room !== socket.id && room.startsWith("session_")) socket.leave(room);
    }
    socket.join(`session_${sessionId}`);
    console.log(`[WS] ${socket.id} joined session_${sessionId}`);

    try {
      const { buildSessionState } = require("./routes/sessions");
      const state = await buildSessionState(sessionId);
      if (state) socket.emit("session_state", state);
    } catch (e) {
      console.error("[WS] join_session state fetch error:", e.message);
    }
  });

  socket.on("disconnect", (reason) => {
    console.log(`[WS] Disconnected: ${socket.id} — ${reason}`);
  });
});

// ── Восстановление таймеров для активных поллов после рестарта ──────────────
async function restoreActivePolls() {
  try {
    const { finishPoll } = require("./routes/leader-polls");
    const [polls] = await db.query(
      "SELECT id, ends_at FROM leader_polls WHERE status = 'active'",
    );
    for (const poll of polls) {
      const remaining = new Date(poll.ends_at).getTime() - Date.now();
      if (remaining <= 0) {
        // Время уже вышло — закрываем немедленно
        finishPoll(io, poll.id);
      } else {
        setTimeout(() => finishPoll(io, poll.id), remaining);
        console.log(
          `[POLL] Restored timer for poll #${poll.id}, ${Math.round(remaining / 1000)}s left`,
        );
      }
    }
  } catch (e) {
    console.error("[POLL] restoreActivePolls error:", e.message);
  }
}

// ── REST Routes ──────────────────────────────────────────────────────────────
app.use("/api/sessions", sessionRoutes);
app.use("/api/teams", teamRoutes);
app.use("/api/teams", photoRoutes);   // POST/DELETE /api/teams/:id/photo
app.use("/api/votes", voteRoutes);
app.use("/api/leader-polls", leaderPollRoutes);

app.get("/api/health", (req, res) => res.json({ ok: true }));

// ── Start ────────────────────────────────────────────────────────────────────
const os = require("os");
const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "0.0.0.0";

function getLocalIPs() {
  const nets = os.networkInterfaces();
  const results = [];
  for (const name of Object.keys(nets))
    for (const net of nets[name])
      if (net.family === "IPv4" && !net.internal) results.push(net.address);
  return results;
}

db.getConnection()
  .then((conn) => {
    conn.release();
    server.listen(PORT, HOST, () => {
      const ips = getLocalIPs();
      console.log(`[INFO] Server running on http://${HOST}:${PORT}`);
      if (ips.length) console.log(`[INFO] LAN: ${ips.join(", ")}`);
      restoreActivePolls();
    });
  })
  .catch((err) => {
    console.error("[DB] Cannot connect:", err.message);
    process.exit(1);
  });
