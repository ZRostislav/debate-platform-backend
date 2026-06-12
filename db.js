const mysql = require("mysql2/promise");

const pool = mysql.createPool({
  host: process.env.DB_HOST || "localhost",
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || "root",
  password: process.env.DB_PASSWORD || "",
  database: process.env.DB_NAME || "debate_platform",
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: "+00:00",
});

pool
  .getConnection()
  .then((conn) => {
    console.log("[DB] MySQL connected");
    conn.release();
  })
  .catch((err) => {
    console.error("[DB] Connection error:", err.message);
    process.exit(1);
  });

module.exports = pool;
