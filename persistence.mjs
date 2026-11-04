import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const userColumns = "id, email, display_name, role, active, created_at";

export class PersistenceError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

export class Persistence {
  constructor(pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ...(process.env.DATABASE_SSL === "true"
      ? {
          ssl: {
            rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== "false",
          },
        }
      : {}),
    max: 10,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
  })) {
    this.pool = pool;
  }

  async initialize() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS app_users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'requester', 'approver', 'storekeeper')),
        password_hash TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT TRUE,
        zoho_refresh_token TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS app_sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
        expires_at TIMESTAMPTZ NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS app_sessions_expiry_idx ON app_sessions(expires_at);
      CREATE TABLE IF NOT EXISTS inventory_issues (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        location_id TEXT NOT NULL,
        issue_date DATE NOT NULL,
        reason TEXT NOT NULL,
        reference_number TEXT NOT NULL DEFAULT '',
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        status TEXT NOT NULL CHECK (status IN ('pending_approval', 'approved', 'rejected', 'posting', 'posting_failed', 'issued')),
        created_by TEXT NOT NULL REFERENCES app_users(id),
        approved_by TEXT REFERENCES app_users(id),
        rejected_by TEXT REFERENCES app_users(id),
        issued_by TEXT REFERENCES app_users(id),
        external_adjustment_id TEXT,
        rejection_reason TEXT,
        posting_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS inventory_issues_status_date_idx ON inventory_issues(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS inventory_issues_creator_date_idx ON inventory_issues(created_by, created_at DESC);
      CREATE TABLE IF NOT EXISTS inventory_issue_lines (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES inventory_issues(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL,
        item_name TEXT NOT NULL,
        quantity NUMERIC NOT NULL CHECK (quantity > 0),
        adjustment_account_id TEXT NOT NULL,
        adjustment_account_name TEXT NOT NULL DEFAULT '',
        batches JSONB NOT NULL DEFAULT '[]'::jsonb,
        serial_numbers JSONB NOT NULL DEFAULT '[]'::jsonb,
        storage_id TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS inventory_issue_lines_item_idx ON inventory_issue_lines(item_id);
      CREATE TABLE IF NOT EXISTS inventory_issue_events (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES inventory_issues(id) ON DELETE CASCADE,
        actor_id TEXT NOT NULL REFERENCES app_users(id),
        action TEXT NOT NULL,
        details JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS inventory_issue_events_issue_idx ON inventory_issue_events(issue_id, created_at);
      CREATE TABLE IF NOT EXISTS inventory_issue_attachments (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL REFERENCES inventory_issues(id) ON DELETE CASCADE,
        uploader_id TEXT NOT NULL REFERENCES app_users(id),
        original_name TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
        content BYTEA NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS inventory_issue_attachments_issue_idx ON inventory_issue_attachments(issue_id);
    `);
    await this.pool.query("DELETE FROM app_sessions WHERE expires_at <= NOW()");
  }

  async userCount() {
    const { rows } = await this.pool.query("SELECT COUNT(*)::int AS count FROM app_users");
    return rows[0].count;
  }

  async createUser({ email, displayName, role, passwordHash }) {
    const id = randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO app_users (id, email, display_name, role, password_hash)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING ${userColumns}`,
      [id, email, displayName, role, passwordHash],
    );
    return rows[0];
  }

  async getUserByEmail(email) {
    const { rows } = await this.pool.query(
      "SELECT id, email, display_name, role, active, password_hash, zoho_refresh_token FROM app_users WHERE email = $1",
      [email],
    );
    return rows[0] || null;
  }

  async getUserById(id) {
    const { rows } = await this.pool.query(
      `SELECT ${userColumns}, zoho_refresh_token FROM app_users WHERE id = $1`,
      [id],
    );
    return rows[0] || null;
  }

  async listUsers() {
    const { rows } = await this.pool.query(
      `SELECT ${userColumns} FROM app_users ORDER BY created_at`,
    );
    return rows;
  }

  async updateUser({ id, role, active, passwordHash }) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("LOCK TABLE app_users IN EXCLUSIVE MODE");
      const { rows } = await client.query(
        "SELECT role, active FROM app_users WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (!rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }
      if (rows[0].role === "admin" && rows[0].active && (!active || role !== "admin")) {
        const admins = await client.query(
          "SELECT COUNT(*)::int AS count FROM app_users WHERE role = 'admin' AND active = TRUE",
        );
        if (admins.rows[0].count <= 1) {
          throw new PersistenceError(409, "The last active admin cannot be disabled or demoted.");
        }
      }
      await client.query(
        `UPDATE app_users SET role = $2, active = $3,
         password_hash = COALESCE($4, password_hash), updated_at = NOW()
         WHERE id = $1`,
        [id, role, active, passwordHash || null],
      );
      if (passwordHash || !active || role !== rows[0].role) {
        await client.query("DELETE FROM app_sessions WHERE user_id = $1", [id]);
      }
      const updated = await client.query(
        `SELECT ${userColumns} FROM app_users WHERE id = $1`,
        [id],
      );
      await client.query("COMMIT");
      return updated.rows[0];
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async setPassword(userId, passwordHash) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE app_users SET password_hash = $2, updated_at = NOW() WHERE id = $1 AND active = TRUE",
        [userId, passwordHash],
      );
      await client.query("DELETE FROM app_sessions WHERE user_id = $1", [userId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async createSession(tokenHash, userId, expiresAt) {
    await this.pool.query(
      "INSERT INTO app_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
      [tokenHash, userId, expiresAt],
    );
  }

  async getSession(tokenHash) {
    const { rows } = await this.pool.query(
      `SELECT u.id, u.email, u.display_name, u.role, u.active, u.zoho_refresh_token
       FROM app_sessions s JOIN app_users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW() AND u.active = TRUE`,
      [tokenHash],
    );
    return rows[0] || null;
  }

  async deleteSession(tokenHash) {
    await this.pool.query("DELETE FROM app_sessions WHERE token_hash = $1", [tokenHash]);
  }

  async setZohoToken(userId, encryptedToken) {
    await this.pool.query(
      "UPDATE app_users SET zoho_refresh_token = $2, updated_at = NOW() WHERE id = $1",
      [userId, encryptedToken],
    );
  }

  async createIssue(issue, actorId, attachments) {
    const client = await this.pool.connect();
    const issueId = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO inventory_issues
         (id, organization_id, location_id, issue_date, reason, reference_number, metadata, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending_approval', $8)`,
        [
          issueId,
          issue.organizationId,
          issue.locationId,
          issue.date,
          issue.reason,
          issue.metadata.referenceNumber,
          JSON.stringify(issue.metadata),
          actorId,
        ],
      );
      for (const line of issue.lines) {
        await client.query(
          `INSERT INTO inventory_issue_lines
           (id, issue_id, item_id, item_name, quantity, adjustment_account_id,
            adjustment_account_name, batches, serial_numbers, storage_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            randomUUID(),
            issueId,
            line.itemId,
            line.itemName,
            line.quantity,
            line.adjustmentAccountId,
            line.adjustmentAccountName,
            JSON.stringify(line.batches),
            JSON.stringify(line.serialNumbers),
            line.storageId,
          ],
        );
      }
      for (const attachment of attachments) {
        await client.query(
          `INSERT INTO inventory_issue_attachments
           (id, issue_id, uploader_id, original_name, content_type, size_bytes, content)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            randomUUID(),
            issueId,
            actorId,
            attachment.name,
            attachment.contentType,
            attachment.content.length,
            attachment.content,
          ],
        );
      }
      await this.addEvent(client, issueId, actorId, "submitted", {
        lineCount: issue.lines.length,
        attachmentCount: attachments.length,
      });
      await client.query("COMMIT");
      return issueId;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listIssues({ userId, role, status, limit, offset }) {
    const values = [];
    const filters = [];
    if (role === "requester") {
      values.push(userId);
      filters.push(`i.created_by = $${values.length}`);
    }
    if (status) {
      values.push(status);
      filters.push(`i.status = $${values.length}`);
    }
    values.push(limit, offset);
    const { rows } = await this.pool.query(
      `SELECT i.id, i.created_by, i.organization_id, i.location_id, i.issue_date, i.reason,
              i.reference_number, i.metadata, i.status, i.external_adjustment_id,
              i.rejection_reason, i.posting_error, i.created_at, i.updated_at,
              requester.display_name AS requested_by,
              approver.display_name AS approved_by,
              issuer.display_name AS issued_by,
              COUNT(l.id)::int AS line_count,
              COALESCE(SUM(l.quantity), 0)::float AS total_quantity
       FROM inventory_issues i
       JOIN app_users requester ON requester.id = i.created_by
       LEFT JOIN app_users approver ON approver.id = i.approved_by
       LEFT JOIN app_users issuer ON issuer.id = i.issued_by
       LEFT JOIN inventory_issue_lines l ON l.issue_id = i.id
       ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
       GROUP BY i.id, requester.display_name, approver.display_name, issuer.display_name
       ORDER BY i.created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    return rows;
  }

  async getIssue(issueId, { userId, role }) {
    const values = [issueId];
    const scope = role === "requester" ? "AND i.created_by = $2" : "";
    if (scope) values.push(userId);
    const { rows } = await this.pool.query(
      `SELECT i.*, requester.display_name AS requested_by,
              approver.display_name AS approved_by,
              rejecter.display_name AS rejected_by,
              issuer.display_name AS issued_by
       FROM inventory_issues i
       JOIN app_users requester ON requester.id = i.created_by
       LEFT JOIN app_users approver ON approver.id = i.approved_by
       LEFT JOIN app_users rejecter ON rejecter.id = i.rejected_by
       LEFT JOIN app_users issuer ON issuer.id = i.issued_by
       WHERE i.id = $1 ${scope}`,
      values,
    );
    if (!rows[0]) return null;
    const [lines, events, attachments] = await Promise.all([
      this.pool.query(
        "SELECT id, item_id, item_name, quantity::float, adjustment_account_id, adjustment_account_name, batches, serial_numbers, storage_id FROM inventory_issue_lines WHERE issue_id = $1 ORDER BY id",
        [issueId],
      ),
      this.pool.query(
        `SELECT e.action, e.details, e.created_at, u.display_name AS actor
         FROM inventory_issue_events e JOIN app_users u ON u.id = e.actor_id
         WHERE e.issue_id = $1 ORDER BY e.created_at`,
        [issueId],
      ),
      this.pool.query(
        "SELECT id, original_name, content_type, size_bytes, created_at FROM inventory_issue_attachments WHERE issue_id = $1 ORDER BY created_at",
        [issueId],
      ),
    ]);
    return {
      ...rows[0],
      lines: lines.rows,
      events: events.rows,
      attachments: attachments.rows,
    };
  }

  async getAttachment(issueId, attachmentId, userId, role) {
    const { rows } = await this.pool.query(
      `SELECT a.original_name, a.content_type, a.content
       FROM inventory_issue_attachments a
       JOIN inventory_issues i ON i.id = a.issue_id
       WHERE a.id = $1 AND a.issue_id = $2
         AND ($4 <> 'requester' OR i.created_by = $3)`,
      [attachmentId, issueId, userId, role],
    );
    return rows[0] || null;
  }

  async transitionIssue(issueId, actor, action, details = {}) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        "SELECT id, status, created_by FROM inventory_issues WHERE id = $1 FOR UPDATE",
        [issueId],
      );
      const issue = rows[0];
      if (!issue) {
        await client.query("ROLLBACK");
        return { missing: true };
      }
      if (action === "approve" || action === "reject") {
        if (!["admin", "approver"].includes(actor.role)) {
          throw new PersistenceError(403, "Only an approver can approve or reject an issue.");
        }
        if (issue.status !== "pending_approval") {
          throw new PersistenceError(409, "Only issues awaiting approval can be reviewed.");
        }
        if (issue.created_by === actor.id) {
          throw new PersistenceError(403, "You cannot approve or reject your own issue.");
        }
        const nextStatus = action === "approve" ? "approved" : "rejected";
        await client.query(
          `UPDATE inventory_issues SET status = $2,
           approved_by = CASE WHEN $2 = 'approved' THEN $3 ELSE approved_by END,
           rejected_by = CASE WHEN $2 = 'rejected' THEN $3 ELSE rejected_by END,
           rejection_reason = CASE WHEN $2 = 'rejected' THEN $4 ELSE NULL END,
           updated_at = NOW() WHERE id = $1`,
          [issueId, nextStatus, actor.id, details.reason || ""],
        );
      } else if (action === "claim") {
        if (!["admin", "storekeeper"].includes(actor.role)) {
          throw new PersistenceError(403, "Only a storekeeper can issue approved stock.");
        }
        if (issue.status !== "approved") {
          throw new PersistenceError(409, "Only approved issues can be issued.");
        }
        await client.query(
          "UPDATE inventory_issues SET status = 'posting', issued_by = $2, updated_at = NOW() WHERE id = $1",
          [issueId, actor.id],
        );
      } else if (action === "issued") {
        if (!["admin", "storekeeper"].includes(actor.role)) {
          throw new PersistenceError(403, "Only a storekeeper can complete an issue.");
        }
        if (issue.status !== "posting") {
          throw new PersistenceError(409, "This issue is not being posted.");
        }
        await client.query(
          "UPDATE inventory_issues SET status = 'issued', external_adjustment_id = $2, updated_at = NOW() WHERE id = $1",
          [issueId, details.adjustmentId],
        );
      } else if (action === "posting_failed") {
        if (issue.status !== "posting") {
          throw new PersistenceError(409, "This issue is not being posted.");
        }
        await client.query(
          "UPDATE inventory_issues SET status = 'posting_failed', posting_error = $2, updated_at = NOW() WHERE id = $1",
          [issueId, details.error],
        );
      } else if (action === "release") {
        if (!["admin", "storekeeper"].includes(actor.role) || issue.status !== "posting") {
          throw new PersistenceError(409, "This issue cannot be returned to the approved queue.");
        }
        await client.query(
          "UPDATE inventory_issues SET status = 'approved', issued_by = NULL, updated_at = NOW() WHERE id = $1",
          [issueId],
        );
      } else if (action === "retry") {
        if (actor.role !== "admin") {
          throw new PersistenceError(403, "Only an admin can unlock an uncertain Zoho posting for retry.");
        }
        if (!["posting_failed", "posting"].includes(issue.status)) {
          throw new PersistenceError(409, "Only an uncertain Zoho posting can be unlocked.");
        }
        await client.query(
          "UPDATE inventory_issues SET status = 'approved', issued_by = NULL, posting_error = NULL, updated_at = NOW() WHERE id = $1",
          [issueId],
        );
      } else {
        throw new PersistenceError(400, "Unsupported issue transition.");
      }
      await this.addEvent(client, issueId, actor.id, action, details);
      await client.query("COMMIT");
      return { status: action === "approve" ? "approved" : action === "reject" ? "rejected" : action };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async report({ from, to }) {
    const values = [from, to];
    const filters = "i.issue_date >= $1::date AND i.issue_date <= $2::date AND i.status = 'issued'";
    const [summary, departments, projects, items, users, monthly] = await Promise.all([
      this.pool.query(
        `SELECT COUNT(DISTINCT i.id)::int AS issue_count,
                COUNT(l.id)::int AS line_count,
                COALESCE(SUM(l.quantity), 0)::float AS quantity_issued
         FROM inventory_issues i LEFT JOIN inventory_issue_lines l ON l.issue_id = i.id
         WHERE ${filters}`,
        values,
      ),
      this.pool.query(
        `SELECT COALESCE(NULLIF(i.metadata->>'department', ''), 'Unassigned') AS department,
                COUNT(DISTINCT i.id)::int AS issue_count, SUM(l.quantity)::float AS quantity
         FROM inventory_issues i JOIN inventory_issue_lines l ON l.issue_id = i.id
         WHERE ${filters} GROUP BY 1 ORDER BY quantity DESC LIMIT 100`,
        values,
      ),
      this.pool.query(
        `SELECT COALESCE(NULLIF(i.metadata->>'project', ''), 'Unassigned') AS project,
                COUNT(DISTINCT i.id)::int AS issue_count, SUM(l.quantity)::float AS quantity
         FROM inventory_issues i JOIN inventory_issue_lines l ON l.issue_id = i.id
         WHERE ${filters} GROUP BY 1 ORDER BY quantity DESC LIMIT 100`,
        values,
      ),
      this.pool.query(
        `SELECT l.item_id, l.item_name, SUM(l.quantity)::float AS quantity,
                COUNT(DISTINCT i.id)::int AS issue_count
         FROM inventory_issues i JOIN inventory_issue_lines l ON l.issue_id = i.id
         WHERE ${filters} GROUP BY l.item_id, l.item_name ORDER BY quantity DESC LIMIT 100`,
        values,
      ),
      this.pool.query(
        `SELECT u.display_name AS requester, COUNT(DISTINCT i.id)::int AS issue_count,
                SUM(l.quantity)::float AS quantity
         FROM inventory_issues i JOIN app_users u ON u.id = i.created_by
         JOIN inventory_issue_lines l ON l.issue_id = i.id
         WHERE ${filters} GROUP BY u.id, u.display_name ORDER BY quantity DESC LIMIT 100`,
        values,
      ),
      this.pool.query(
        `SELECT TO_CHAR(DATE_TRUNC('month', i.issue_date), 'YYYY-MM') AS month,
                COUNT(DISTINCT i.id)::int AS issue_count, SUM(l.quantity)::float AS quantity
         FROM inventory_issues i JOIN inventory_issue_lines l ON l.issue_id = i.id
         WHERE ${filters} GROUP BY 1 ORDER BY month`,
        values,
      ),
    ]);
    return {
      summary: summary.rows[0],
      byDepartment: departments.rows,
      byProject: projects.rows,
      byItem: items.rows,
      byRequester: users.rows,
      byMonth: monthly.rows,
    };
  }

  async close() {
    await this.pool.end();
  }

  async addEvent(client, issueId, actorId, action, details) {
    await client.query(
      "INSERT INTO inventory_issue_events (id, issue_id, actor_id, action, details) VALUES ($1, $2, $3, $4, $5)",
      [randomUUID(), issueId, actorId, action, JSON.stringify(details)],
    );
  }
}
