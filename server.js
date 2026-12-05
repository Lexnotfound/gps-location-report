
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_PATH = "/my-secret-panel-7x2q";

if (!ADMIN_PASSWORD || ADMIN_PASSWORD.length < 10) {
  console.error("Please set ADMIN_PASSWORD to at least 10 characters.");
  process.exit(1);
}

const publicDir = path.join(__dirname, "public");

// On Railway, set REPORTS_FILE=/data/reports.json
// Locally, reports are saved in the project's data folder.
const REPORTS_FILE =
  process.env.REPORTS_FILE ||
  path.join(__dirname, "data", "reports.json");

const sessions = new Map();
const clients = new Set();

function loadReports() {
  try {
    if (!fs.existsSync(REPORTS_FILE)) return [];

    const data = JSON.parse(fs.readFileSync(REPORTS_FILE, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.error("Could not load reports:", error);
    return [];
  }
}

const reports = loadReports();

function saveReports() {
  try {
    fs.mkdirSync(path.dirname(REPORTS_FILE), { recursive: true });

    const tempFile = REPORTS_FILE + ".tmp";

    fs.writeFileSync(
      tempFile,
      JSON.stringify(reports, null, 2),
      "utf8"
    );

    fs.renameSync(tempFile, REPORTS_FILE);

    return true;
  } catch (error) {
    console.error("Could not save reports:", error);
    return false;
  }
}

function sendJSON(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  });

  res.end(JSON.stringify(data));
}

function getCookies(req) {
  const cookies = {};

  (req.headers.cookie || "").split(";").forEach((part) => {
    const index = part.indexOf("=");

    if (index !== -1) {
      cookies[part.slice(0, index).trim()] =
        decodeURIComponent(part.slice(index + 1).trim());
    }
  });

  return cookies;
}

function isAdmin(req) {
  const sessionId = getCookies(req).admin_session;
  return Boolean(sessionId && sessions.has(sessionId));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    let finished = false;

    req.on("data", (chunk) => {
      if (finished) return;

      body += chunk;

      if (body.length > 10000) {
        finished = true;
        reject(new Error("Request too large"));
        req.destroy();
      }
    });

    req.on("end", () => {
      if (finished) return;

      finished = true;

      try {
        resolve(JSON.parse(body || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });

    req.on("error", (error) => {
      if (!finished) {
        finished = true;
        reject(error);
      }
    });
  });
}

function serveFile(res, filename) {
  const filePath = path.join(publicDir, filename);

  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(404);
      return res.end("File not found");
    }

    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    });

    res.end(content);
  });
}

function broadcast(eventName, data) {
  const message =
    "event: " + eventName + "\n" +
    "data: " + JSON.stringify(data) +
    "\n\n";

  for (const client of clients) {
    try {
      client.write(message);
    } catch (error) {
      clients.delete(client);
    }
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  // VISITOR PAGE
  if (req.method === "GET" && pathname === "/") {
    return serveFile(res, "index.html");
  }

  // ADMIN PAGE
  if (req.method === "GET" && pathname === ADMIN_PATH) {
    return serveFile(res, "admin.html");
  }

  // ADMIN LOGIN
  if (req.method === "POST" && pathname === "/api/admin/login") {
    try {
      const body = await readBody(req);

      if (body.password !== ADMIN_PASSWORD) {
        return sendJSON(res, 401, {
          error: "Incorrect password."
        });
      }

      const sessionId = crypto.randomBytes(32).toString("hex");

      sessions.set(sessionId, Date.now());

      const secure =
        process.env.NODE_ENV === "production" ? "; Secure" : "";

      res.setHeader(
        "Set-Cookie",
        `admin_session=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400${secure}`
      );

      return sendJSON(res, 200, {
        success: true
      });
    } catch {
      return sendJSON(res, 400, {
        error: "Invalid login request."
      });
    }
  }

  // ADMIN LOGOUT
  if (req.method === "POST" && pathname === "/api/admin/logout") {
    const sessionId = getCookies(req).admin_session;

    if (sessionId) {
      sessions.delete(sessionId);
    }

    res.setHeader(
      "Set-Cookie",
      "admin_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
    );

    return sendJSON(res, 200, {
      success: true
    });
  }

  // ADMIN: GET PREVIOUS REPORTS
  if (req.method === "GET" && pathname === "/api/admin/reports") {
    if (!isAdmin(req)) {
      return sendJSON(res, 401, {
        error: "Unauthorized"
      });
    }

    return sendJSON(res, 200, reports);
  }

  // ADMIN: DELETE ALL REPORTS
  if (req.method === "DELETE" && pathname === "/api/admin/reports") {
    if (!isAdmin(req)) {
      return sendJSON(res, 401, {
        error: "Unauthorized"
      });
    }

    reports.length = 0;

    if (!saveReports()) {
      return sendJSON(res, 500, {
        error: "Could not delete reports from storage."
      });
    }

    broadcast("clear", {
      success: true
    });

    return sendJSON(res, 200, {
      success: true,
      message: "All reports permanently cleared."
    });
  }

  // ADMIN: LIVE REPORTS
  if (req.method === "GET" && pathname === `${ADMIN_PATH}/events`) {
    if (!isAdmin(req)) {
      res.writeHead(401);
      return res.end("Unauthorized");
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    });

    res.write(": connected\n\n");

    clients.add(res);

    const heartbeat = setInterval(() => {
      if (!res.destroyed) {
        res.write(": heartbeat\n\n");
      }
    }, 25000);

    req.on("close", () => {
      clearInterval(heartbeat);
      clients.delete(res);
    });

    return;
  }

  // VISITOR: RECEIVE GPS REPORT
  if (req.method === "POST" && pathname === "/api/report") {
    try {
      const body = await readBody(req);
      const gps = body.gps;

      if (!gps) {
        return sendJSON(res, 400, {
          error: "No GPS coordinates were provided."
        });
      }

      const latitude = Number(gps.latitude);
      const longitude = Number(gps.longitude);
      const accuracy = Number(gps.accuracy);

      if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        !Number.isFinite(accuracy) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180 ||
        accuracy <= 0
      ) {
        return sendJSON(res, 400, {
          error: "Invalid GPS coordinates."
        });
      }

      const report = {
        id: crypto.randomUUID(),
        time: new Date().toISOString(),
        page: String(body.page || "/").slice(0, 500),
        gps: {
          latitude,
          longitude,
          accuracy: Math.round(accuracy)
        },
        userAgent: String(
          req.headers["user-agent"] || "Unavailable"
        ).slice(0, 500)
      };

      reports.unshift(report);

      if (reports.length > 100) {
        reports.pop();
      }

      if (!saveReports()) {
        reports.shift();

        return sendJSON(res, 500, {
          error: "Could not save the visitor report."
        });
      }

      broadcast("report", report);

      return sendJSON(res, 200, {
        success: true,
        message: "GPS report received."
      });

    } catch (error) {
      console.error("Report error:", error);

      return sendJSON(res, 400, {
        error: "Unable to process GPS report."
      });
    }
  }

  res.writeHead(404);
  res.end("404 Not Found");
});

server.listen(PORT, () => {
  console.log("Server running!");
  console.log("Reports loaded:", reports.length);
  console.log("Storage:", REPORTS_FILE);
  console.log(`Visitor: http://localhost:${PORT}/`);
  console.log(`Admin: http://localhost:${PORT}${ADMIN_PATH}`);
});
