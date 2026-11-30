function getActiveBiennium(date = new Date()) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth(); // 11 = December

  if (year % 2 === 1) {
    return `${year}-${String((year + 1) % 100).padStart(2, "0")}`;
  }
  if (month === 11) {
    const nextOdd = year + 1;
    return `${nextOdd}-${String((nextOdd + 1) % 100).padStart(2, "0")}`;
  }
  const prevOdd = year - 1;
  return `${prevOdd}-${String(year % 100).padStart(2, "0")}`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const defaultBiennium = getActiveBiennium();

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS, DELETE",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
        },
      });
    }

    const headers = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" };

    async function signJWT(payload, secret) {
      const encoder = new TextEncoder();
      const header = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }))
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
      const encodedPayload = btoa(JSON.stringify(payload))
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
      const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${header}.${encodedPayload}`));
      const encodedSignature = btoa(String.fromCharCode(...new Uint8Array(signature)))
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
      return `${header}.${encodedPayload}.${encodedSignature}`;
    }

    async function verifyJWT(request, secret) {
      const authHeader = request.headers.get("Authorization");
      if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
      const token = authHeader.split(" ")[1];
      try {
        const parts = token.split(".");
        if (parts.length !== 3) return null;
        const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
        if (payload.exp && Date.now() > payload.exp) return null;
        const validSignature = await signJWT(payload, secret);
        return token === validSignature ? payload.email : null;
      } catch (e) {
        return null;
      }
    }

    if (path === "/register" && request.method === "POST") {
      try {
        const { email, password, name, chamber, committees } = await request.json();
        const committeesJson = JSON.stringify(committees || []);

        const encoder = new TextEncoder();
        const passwordKey = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
        const hashBuffer = await crypto.subtle.deriveBits(
          { name: "PBKDF2", salt: encoder.encode(email), iterations: 100000, hash: "SHA-256" },
          passwordKey,
          256
        );
        const passwordHash = btoa(String.fromCharCode(...new Uint8Array(hashBuffer)));

        await env.DB.prepare("INSERT INTO users (email, password_hash, name, chamber, committees) VALUES (?, ?, ?, ?, ?)")
          .bind(email, passwordHash, name || null, chamber || null, committeesJson)
          .run();

        // Automatically seed active biennium for newly registered users
        await env.DB.prepare("INSERT OR IGNORE INTO bienniums (user_email, name, is_active) VALUES (?, ?, 1)")
          .bind(email, defaultBiennium)
          .run();

        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Error: Email might exist.", { status: 400, headers });
      }
    }

    if (path === "/login" && request.method === "POST") {
      try {
        const { email, password } = await request.json();
        const encoder = new TextEncoder();
        const passwordKey = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
        const hashBuffer = await crypto.subtle.deriveBits(
          { name: "PBKDF2", salt: encoder.encode(email), iterations: 100000, hash: "SHA-256" },
          passwordKey,
          256
        );
        const passwordHash = btoa(String.fromCharCode(...new Uint8Array(hashBuffer)));
        const result = await env.DB.prepare("SELECT * FROM users WHERE email = ? AND password_hash = ?")
          .bind(email, passwordHash)
          .first();
        if (result) {
          const token = await signJWT({ email: email, exp: Date.now() + 86400000 }, env.JWT_SECRET || "fallback_secret");
          return new Response(JSON.stringify({ success: true, token: token, email: email }), { headers });
        } else {
          return new Response("Invalid credentials.", { status: 401, headers });
        }
      } catch (e) {
        return new Response("Login error.", { status: 500, headers });
      }
    }

    const userEmail = await verifyJWT(request, env.JWT_SECRET || "fallback_secret");
    if (!userEmail && request.method !== "OPTIONS") return new Response("Unauthorized", { status: 401, headers });

    if (path === "/me" && request.method === "GET") {
      try {
        const user = await env.DB.prepare("SELECT email, name, chamber, committees FROM users WHERE email = ?")
          .bind(userEmail)
          .first();
        if (!user) return new Response("User not found", { status: 404, headers });
        user.committees = JSON.parse(user.committees || "[]");
        return new Response(JSON.stringify(user), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/update-profile" && request.method === "POST") {
      try {
        const { name, chamber, committees } = await request.json();
        const committeesJson = JSON.stringify(committees || []);

        await env.DB.prepare("UPDATE users SET name = ?, chamber = ?, committees = ? WHERE email = ?")
          .bind(name, chamber, committeesJson, userEmail)
          .run();

        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/preferences" && request.method === "GET") {
      try {
        const prefs = await env.DB.prepare("SELECT cd_mode, cd_date, meeting_filter FROM user_preferences WHERE user_email = ?")
          .bind(userEmail)
          .first();
        return new Response(
          JSON.stringify(prefs || { cd_mode: "sinedie", cd_date: "2027-04-25", meeting_filter: "all" }),
          { headers }
        );
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/preferences" && request.method === "POST") {
      try {
        const data = await request.json();
        await env.DB.prepare(`
          INSERT INTO user_preferences (user_email, cd_mode, cd_date, meeting_filter) 
          VALUES (?, ?, ?, ?) 
          ON CONFLICT(user_email) DO UPDATE SET 
            cd_mode = excluded.cd_mode, 
            cd_date = excluded.cd_date, 
            meeting_filter = excluded.meeting_filter
        `)
          .bind(userEmail, data.cd_mode, data.cd_date, data.meeting_filter || "all")
          .run();
        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/bienniums" && request.method === "GET") {
      try {
        let { results } = await env.DB.prepare("SELECT * FROM bienniums WHERE user_email = ? ORDER BY name DESC")
          .bind(userEmail)
          .all();
        if (results.length === 0) {
          await env.DB.prepare("INSERT INTO bienniums (user_email, name, is_active) VALUES (?, ?, 1)")
            .bind(userEmail, defaultBiennium)
            .run();
          results = [{ id: 1, user_email: userEmail, name: defaultBiennium, is_active: 1 }];
        }
        return new Response(JSON.stringify(results), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/bienniums" && request.method === "POST") {
      try {
        const { name } = await request.json();
        await env.DB.prepare("INSERT INTO bienniums (user_email, name, is_active) VALUES (?, ?, 1)")
          .bind(userEmail, name)
          .run();
        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: "Biennium may already exist." }), { status: 400, headers });
      }
    }

    if (path === "/archive-biennium" && request.method === "POST") {
      try {
        const { name, is_active } = await request.json();
        await env.DB.prepare("UPDATE bienniums SET is_active = ? WHERE name = ? AND user_email = ?")
          .bind(is_active, name, userEmail)
          .run();
        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/fetch-bill") {
      const bill = url.searchParams.get("bill");
      const biennium = url.searchParams.get("biennium") || defaultBiennium;
      if (!bill) return new Response("Missing bill", { status: 400, headers });

      const fetchWSL = async (op, body) => {
        const res = await fetch("https://wslwebservices.leg.wa.gov/LegislationService.asmx", {
          method: "POST",
          headers: {
            "Content-Type": "text/xml; charset=utf-8",
            SOAPAction: `http://WSLWebServices.leg.wa.gov/${op}`,
          },
          body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${body}</soap:Body></soap:Envelope>`,
        });
        return (await res.text()).replace(/<\?xml.*?\?>/i, "");
      };

      const calls = [
        {
          op: "GetLegislation",
          body: `<GetLegislation xmlns="http://WSLWebServices.leg.wa.gov/"><biennium>${biennium}</biennium><billNumber>${bill}</billNumber></GetLegislation>`,
        },
        {
          op: "GetSponsors",
          body: `<GetSponsors xmlns="http://WSLWebServices.leg.wa.gov/"><biennium>${biennium}</biennium><billId>${bill}</billId></GetSponsors>`,
        },
        {
          op: "GetCurrentStatus",
          body: `<GetCurrentStatus xmlns="http://WSLWebServices.leg.wa.gov/"><biennium>${biennium}</biennium><billNumber>${bill}</billNumber></GetCurrentStatus>`,
        },
      ];
      const results = await Promise.all(calls.map((c) => fetchWSL(c.op, c.body)));
      return new Response(`<?xml version="1.0" encoding="UTF-8"?><Root>${results.join("")}</Root>`, {
        headers: { "Content-Type": "application/xml", "Access-Control-Allow-Origin": "*" },
      });
    }

    if (path === "/save-bill" && request.method === "POST") {
      try {
        const data = await request.json();
        const targetBiennium = data.biennium || defaultBiennium;

        const existingBill = await env.DB.prepare(
          "SELECT id, is_deleted FROM workspace WHERE user_email = ? AND bill_number = ? AND biennium = ?"
        )
          .bind(userEmail, data.billNumber, targetBiennium)
          .first();

        if (existingBill) {
          if (existingBill.is_deleted === 1) {
            await env.DB.prepare(`
              UPDATE workspace 
              SET is_deleted = 0, short_desc = ?, status = ?, sponsor = ?, companion = ?, committee = ?, tracking_status = ?, type = ?
              WHERE id = ?
            `)
              .bind(
                data.shortDesc,
                data.status,
                data.sponsor,
                data.companion,
                data.committee || "Unknown",
                data.tracking_status || "Introduced",
                data.type || "live",
                existingBill.id
              )
              .run();

            return new Response(JSON.stringify({ success: true, message: "Restored and updated" }), { headers });
          } else {
            return new Response(JSON.stringify({ message: "Already tracking this bill in this biennium" }), { status: 409, headers });
          }
        }

        await env.DB.prepare(`
          INSERT INTO workspace (user_email, bill_number, short_desc, status, sponsor, companion, committee, tracking_status, type, biennium) 
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
          .bind(
            userEmail,
            data.billNumber,
            data.shortDesc,
            data.status,
            data.sponsor,
            data.companion,
            data.committee || "Unknown",
            data.tracking_status || "Introduced",
            data.type || "live",
            targetBiennium
          )
          .run();

        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/update-bill" && request.method === "POST") {
      try {
        const data = await request.json();

        await env.DB.prepare(`
          UPDATE workspace SET 
            bill_number = ?, status = ?, tracking_status = ?, type = ?, short_desc = ?, sponsor = ?, companion = ?, committee = ?, 
            live_notes = ?, task_progress = ?, custom_tasks = ?, hearing_date = ?, exec_date = ?, amendments = ? 
          WHERE id = ? AND user_email = ?
        `)
          .bind(
            data.bill_number,
            data.status,
            data.tracking_status,
            data.type,
            data.short_desc,
            data.sponsor,
            data.companion,
            data.committee,
            data.live_notes,
            data.task_progress,
            data.custom_tasks,
            data.hearing_date,
            data.exec_date,
            data.amendments,
            data.id,
            userEmail
          )
          .run();

        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/delete-bill" && request.method === "DELETE") {
      try {
        const data = await request.json();
        await env.DB.prepare("UPDATE workspace SET is_deleted = 1 WHERE id = ? AND user_email = ?")
          .bind(data.id, userEmail)
          .run();
        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/my-workspace" && request.method === "GET") {
      try {
        const biennium = url.searchParams.get("biennium") || defaultBiennium;
        const { results } = await env.DB.prepare(
          "SELECT * FROM workspace WHERE user_email = ? AND is_deleted = 0 AND biennium = ? ORDER BY added_on DESC"
        )
          .bind(userEmail, biennium)
          .all();

        return new Response(JSON.stringify(results), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/templates" && request.method === "GET") {
      try {
        const { results } = await env.DB.prepare("SELECT * FROM user_templates WHERE user_email = ?")
          .bind(userEmail)
          .all();
        return new Response(JSON.stringify(results), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/save-template" && request.method === "POST") {
      try {
        const data = await request.json();
        await env.DB.prepare(`
          INSERT INTO user_templates (user_email, committee, stage, tasks) 
          VALUES (?, ?, ?, ?) 
          ON CONFLICT(user_email, committee, stage) DO UPDATE SET tasks = excluded.tasks
        `)
          .bind(userEmail, data.committee, data.stage, JSON.stringify(data.tasks))
          .run();
        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/trash" && request.method === "GET") {
      try {
        const { results } = await env.DB.prepare(
          "SELECT * FROM workspace WHERE user_email = ? AND is_deleted = 1 ORDER BY added_on DESC"
        )
          .bind(userEmail)
          .all();
        return new Response(JSON.stringify(results), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/restore-bill" && request.method === "POST") {
      try {
        const data = await request.json();
        await env.DB.prepare("UPDATE workspace SET is_deleted = 0 WHERE id = ? AND user_email = ?")
          .bind(data.id, userEmail)
          .run();
        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/empty-trash" && request.method === "DELETE") {
      try {
        await env.DB.prepare("DELETE FROM workspace WHERE user_email = ? AND is_deleted = 1")
          .bind(userEmail)
          .run();
        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    // --- TODO ENDPOINTS ---
    if (path === "/todos" && request.method === "GET") {
      try {
        const { results } = await env.DB.prepare(
          "SELECT * FROM todos WHERE user_email = ? ORDER BY completed ASC, order_index ASC, id DESC"
        )
          .bind(userEmail)
          .all();
        return new Response(JSON.stringify(results), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/todos" && request.method === "POST") {
      try {
        const payload = await request.json();
        const { action, id, text, dueDate, createdAt, completed, subtasks, taskIds } = payload;

        if (action === "add") {
          await env.DB.prepare(
            "INSERT INTO todos (id, user_email, text, due_date, created_at, completed, subtasks, order_index) VALUES (?, ?, ?, ?, ?, 0, '[]', 0)"
          )
            .bind(id, userEmail, text, dueDate || null, createdAt)
            .run();
        } else if (action === "toggle") {
          await env.DB.prepare("UPDATE todos SET completed = ? WHERE id = ? AND user_email = ?")
            .bind(completed ? 1 : 0, id, userEmail)
            .run();
        } else if (action === "delete") {
          await env.DB.prepare("DELETE FROM todos WHERE id = ? AND user_email = ?")
            .bind(id, userEmail)
            .run();
        } else if (action === "update_subtasks") {
          await env.DB.prepare("UPDATE todos SET subtasks = ? WHERE id = ? AND user_email = ?")
            .bind(JSON.stringify(subtasks || []), id, userEmail)
            .run();
        } else if (action === "reorder") {
          for (let i = 0; i < taskIds.length; i++) {
            await env.DB.prepare("UPDATE todos SET order_index = ? WHERE id = ? AND user_email = ?")
              .bind(i, taskIds[i], userEmail)
              .run();
          }
        }

        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    // --- OVERTIME ENDPOINTS ---
    if (path === "/overtime" && request.method === "GET") {
      try {
        const sessionYear = url.searchParams.get("session_year");

        let query = "SELECT * FROM overtime_logs WHERE user_email = ?";
        let params = [userEmail];

        if (sessionYear) {
          const prevYear = parseInt(sessionYear, 10) - 1;
          query += " AND work_date >= ? AND work_date <= ?";
          params.push(`${prevYear}-10-01`, `${sessionYear}-09-30`);
        }

        query += " ORDER BY work_date DESC, created_at DESC";

        const { results } = await env.DB.prepare(query).bind(...params).all();

        return new Response(JSON.stringify(results), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    if (path === "/overtime" && request.method === "POST") {
      try {
        const payload = await request.json();
        const { action, id, work_date, hours, description, created_at } = payload;

        if (action === "add") {
          await env.DB.prepare(
            "INSERT INTO overtime_logs (id, user_email, work_date, hours, description, created_at) VALUES (?, ?, ?, ?, ?, ?)"
          )
            .bind(id, userEmail, work_date, parseFloat(hours), description, created_at)
            .run();
        } else if (action === "delete") {
          await env.DB.prepare("DELETE FROM overtime_logs WHERE id = ? AND user_email = ?")
            .bind(id, userEmail)
            .run();
        }

        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response("Database error", { status: 500, headers });
      }
    }

    // --- SAVED QUERIES ENDPOINTS ---
    if (path === "/saved-queries" && request.method === "GET") {
      try {
        const { results } = await env.DB.prepare(
          "SELECT query_text FROM saved_queries WHERE user_email = ? ORDER BY id DESC"
        )
          .bind(userEmail)
          .all();
        return new Response(JSON.stringify(results.map((r) => r.query_text)), { headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers });
      }
    }

    if (path === "/saved-queries" && request.method === "POST") {
      try {
        const payload = await request.json();
        const { action, query } = payload;

        if (action === "save" && query) {
          await env.DB.prepare("INSERT OR IGNORE INTO saved_queries (user_email, query_text) VALUES (?, ?)")
            .bind(userEmail, query)
            .run();
        } else if (action === "clear") {
          await env.DB.prepare("DELETE FROM saved_queries WHERE user_email = ?")
            .bind(userEmail)
            .run();
        }

        return new Response(JSON.stringify({ success: true }), { headers });
      } catch (e) {
        return new Response(JSON.stringify({ error: e.message }), { status: 500, headers });
      }
    }

    return new Response("Not Found", { status: 404, headers });
  },

  async scheduled(event, env, ctx) {
    try {
      const activeBienniums = await env.DB.prepare("SELECT DISTINCT name FROM bienniums WHERE is_active = 1").all();
      const activeSessionNames = activeBienniums.results.map((b) => b.name);

      if (activeSessionNames.length === 0) return;

      const { results: bills } = await env.DB.prepare(
        "SELECT id, bill_number, biennium, status, task_progress FROM workspace WHERE is_deleted = 0 AND type = 'live'"
      ).all();

      for (const bill of bills) {
        if (!activeSessionNames.includes(bill.biennium)) continue;

        try {
          const res = await fetch("https://wslwebservices.leg.wa.gov/LegislationService.asmx", {
            method: "POST",
            headers: {
              "Content-Type": "text/xml; charset=utf-8",
              SOAPAction: "http://WSLWebServices.leg.wa.gov/GetCurrentStatus",
            },
            body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><GetCurrentStatus xmlns="http://WSLWebServices.leg.wa.gov/"><biennium>${bill.biennium}</biennium><billNumber>${bill.bill_number}</billNumber></GetCurrentStatus></soap:Body></soap:Envelope>`,
          });

          const xmlText = await res.text();
          const statusMatch = xmlText.match(/<HistoryLine>(.*?)<\/HistoryLine>/i);
          const freshStatus = statusMatch ? statusMatch[1].trim() : bill.status;

          if (freshStatus !== bill.status) {
            let tp = {};
            try {
              tp = JSON.parse(bill.task_progress || "{}");
            } catch (e) {}
            tp._sys_alert = `Status changed to: ${freshStatus}`;
            tp._sys_alert_unread = true;

            await env.DB.prepare("UPDATE workspace SET status = ?, task_progress = ? WHERE id = ?")
              .bind(freshStatus, JSON.stringify(tp), bill.id)
              .run();
          }
        } catch (apiError) {
          console.error(`Cron refresh failed for bill ${bill.bill_number}:`, apiError);
        }
      }
    } catch (dbError) {
      console.error("Cron execution failed:", dbError);
    }
  },
};
