import { randomUUID } from "node:crypto";
import { Pool } from "pg";

const userColumns = "id, email, display_name, role, active, created_at";
const defaultSectionAccess = {
  requester: {
    stockCount: false,
    inventoryIssue: true,
    issueHistory: true,
    approvals: false,
    reports: false,
  },
  approver: {
    stockCount: false,
    inventoryIssue: false,
    issueHistory: true,
    approvals: true,
    reports: true,
  },
  storekeeper: {
    stockCount: true,
    inventoryIssue: true,
    issueHistory: true,
    approvals: true,
    reports: true,
  },
};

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
        assigned_approver_id TEXT REFERENCES app_users(id),
        approved_by TEXT REFERENCES app_users(id),
        rejected_by TEXT REFERENCES app_users(id),
        issued_by TEXT REFERENCES app_users(id),
        external_adjustment_id TEXT,
        rejection_reason TEXT,
        posting_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE inventory_issues
        ADD COLUMN IF NOT EXISTS assigned_approver_id TEXT REFERENCES app_users(id);
      CREATE INDEX IF NOT EXISTS inventory_issues_assigned_approver_idx
        ON inventory_issues(assigned_approver_id, status, created_at DESC);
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
      CREATE TABLE IF NOT EXISTS app_role_section_access (
        role TEXT PRIMARY KEY CHECK (role IN ('requester', 'approver', 'storekeeper')),
        settings JSONB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS approval_routing_rules (
        id TEXT PRIMARY KEY,
        match_type TEXT NOT NULL CHECK (match_type IN ('department', 'cost_center')),
        match_value TEXT NOT NULL,
        approver_id TEXT NOT NULL REFERENCES app_users(id),
        updated_by TEXT NOT NULL REFERENCES app_users(id),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS approval_routing_rules_match_idx
        ON approval_routing_rules(match_type, lower(match_value));
      CREATE TABLE IF NOT EXISTS inventory_count_jobs (
        id TEXT PRIMARY KEY,
        created_by TEXT NOT NULL REFERENCES app_users(id),
        client_request_id TEXT NOT NULL,
        payload JSONB NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued', 'verifying', 'posting', 'completed', 'failed', 'uncertain')),
        stage TEXT NOT NULL,
        progress_current INTEGER NOT NULL DEFAULT 0,
        progress_total INTEGER NOT NULL DEFAULT 0,
        result JSONB,
        error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (created_by, client_request_id)
      );
      CREATE INDEX IF NOT EXISTS inventory_count_jobs_queue_idx
        ON inventory_count_jobs(status, created_at);
    `);
    await this.pool.query(`
      UPDATE inventory_count_jobs
      SET status = 'queued', stage = 'Resuming stock verification', updated_at = NOW()
      WHERE status = 'verifying';
      UPDATE inventory_count_jobs
      SET status = 'uncertain',
          stage = 'Check Zoho before retrying',
          error = 'The server restarted while Zoho was creating the adjustment. Check Zoho before retrying to avoid a duplicate.',
          updated_at = NOW()
      WHERE status = 'posting';
      UPDATE inventory_issues
      SET status = 'posting_failed',
          issued_by = NULL,
          posting_error = 'The server restarted while Zoho was creating this stock issue. Check Zoho before retrying to avoid a duplicate.',
          updated_at = NOW()
      WHERE status = 'posting';
    `);
    for (const [role, settings] of Object.entries(defaultSectionAccess)) {
      await this.pool.query(
        `INSERT INTO app_role_section_access (role, settings) VALUES ($1, $2)
         ON CONFLICT (role) DO NOTHING`,
        [role, JSON.stringify(settings)],
      );
    }
    await this.pool.query("DELETE FROM app_sessions WHERE expires_at <= NOW()");
  }

  async createCountJob({ userId, clientRequestId, payload }) {
    const id = randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO inventory_count_jobs
       (id, created_by, client_request_id, payload, status, stage, progress_total)
       VALUES ($1, $2, $3, $4, 'queued', 'Waiting to verify live stock', $5)
       ON CONFLICT (created_by, client_request_id) DO NOTHING
       RETURNING id, created_by, status, stage, progress_current, progress_total,
                 result, error, created_at, updated_at, payload`,
      [id, userId, clientRequestId, JSON.stringify(payload), payload.counted.length],
    );
    if (rows[0]) return rows[0];

    const existing = await this.pool.query(
      `SELECT id, created_by, status, stage, progress_current, progress_total,
              result, error, created_at, updated_at, payload,
              payload = $3::jsonb AS same_payload
       FROM inventory_count_jobs
       WHERE created_by = $1 AND client_request_id = $2`,
      [userId, clientRequestId, JSON.stringify(payload)],
    );
    if (!existing.rows[0]) {
      throw new Error("Could not retrieve the existing stock count job.");
    }
    if (!existing.rows[0].same_payload) {
      throw new PersistenceError(
        409,
        "A different count is already associated with this submission. Check its status before starting another count.",
      );
    }
    return existing.rows[0];
  }

  async claimNextCountJob() {
    const { rows } = await this.pool.query(`
      WITH next_job AS (
        SELECT id
        FROM inventory_count_jobs
        WHERE status = 'queued'
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE inventory_count_jobs AS jobs
      SET status = 'verifying', stage = 'Verifying live stock',
          progress_current = 0, updated_at = NOW()
      FROM next_job
      WHERE jobs.id = next_job.id
      RETURNING jobs.id, jobs.created_by, jobs.payload, jobs.progress_total
    `);
    return rows[0] || null;
  }

  async incrementCountJobProgress(id) {
    await this.pool.query(
      `UPDATE inventory_count_jobs
       SET progress_current = LEAST(progress_current + 1, progress_total),
           updated_at = NOW()
       WHERE id = $1 AND status = 'verifying'`,
      [id],
    );
  }

  async setCountJobStage(id, status, stage) {
    await this.pool.query(
      "UPDATE inventory_count_jobs SET status = $2, stage = $3, updated_at = NOW() WHERE id = $1",
      [id, status, stage],
    );
  }

  async completeCountJob(id, result) {
    await this.pool.query(
      `UPDATE inventory_count_jobs
       SET status = 'completed', stage = 'Count complete', result = $2,
           progress_current = progress_total, updated_at = NOW()
       WHERE id = $1`,
      [id, JSON.stringify(result)],
    );
  }

  async failCountJob(id, status, message) {
    await this.pool.query(
      "UPDATE inventory_count_jobs SET status = $2, stage = $3, error = $4, updated_at = NOW() WHERE id = $1",
      [
        id,
        status,
        status === "uncertain" ? "Check Zoho before retrying" : "Count failed",
        message,
      ],
    );
  }

  async getCountJob(id) {
    const { rows } = await this.pool.query(
      `SELECT id, created_by, status, stage, progress_current, progress_total,
              result, error, created_at, updated_at
       FROM inventory_count_jobs WHERE id = $1`,
      [id],
    );
    return rows[0] || null;
  }

  async getCountJobByRequestId(userId, clientRequestId) {
    const { rows } = await this.pool.query(
      `SELECT id, created_by, status, stage, progress_current, progress_total,
              result, error, created_at, updated_at
       FROM inventory_count_jobs
       WHERE created_by = $1 AND client_request_id = $2`,
      [userId, clientRequestId],
    );
    return rows[0] || null;
  }

  async getRoleSectionAccess(role) {
    if (role === "admin") {
      return Object.fromEntries(
        Object.keys(defaultSectionAccess.requester).map((section) => [section, true]),
      );
    }
    const { rows } = await this.pool.query(
      "SELECT settings FROM app_role_section_access WHERE role = $1",
      [role],
    );
    return { ...defaultSectionAccess[role], ...(rows[0]?.settings || {}) };
  }

  async saveRoleSectionAccess(settingsByRole) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const [role, settings] of Object.entries(settingsByRole)) {
        await client.query(
          `INSERT INTO app_role_section_access (role, settings) VALUES ($1, $2)
           ON CONFLICT (role) DO UPDATE SET settings = EXCLUDED.settings`,
          [role, JSON.stringify(settings)],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listApprovalRoutingRules() {
    const { rows } = await this.pool.query(
      `SELECT r.id, r.match_type, r.match_value, r.approver_id,
              u.display_name AS approver_name, u.email AS approver_email,
              u.role AS approver_role, u.active AS approver_active
       FROM approval_routing_rules r
       JOIN app_users u ON u.id = r.approver_id
       ORDER BY r.match_type, lower(r.match_value)`,
    );
    return rows;
  }

  async saveApprovalRoutingRule({ id, matchType, matchValue, approverId, updatedBy }) {
    const ruleId = id || randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO approval_routing_rules (id, match_type, match_value, approver_id, updated_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (match_type, lower(match_value))
       DO UPDATE SET approver_id = EXCLUDED.approver_id, updated_by = EXCLUDED.updated_by,
                     updated_at = NOW()
       RETURNING id, match_type, match_value, approver_id`,
      [ruleId, matchType, matchValue, approverId, updatedBy],
    );
    return rows[0];
  }

  async deleteApprovalRoutingRule(id) {
    const { rowCount } = await this.pool.query(
      "DELETE FROM approval_routing_rules WHERE id = $1",
      [id],
    );
    return rowCount > 0;
  }

  async resolveIssueApprover(metadata, requesterId) {
    const values = [requesterId];
    const conditions = [];
    if (metadata.costCenter) {
      values.push(metadata.costCenter.trim().toLocaleLowerCase());
      conditions.push(`(r.match_type = 'cost_center' AND lower(trim(r.match_value)) = $${values.length})`);
    }
    if (metadata.department) {
      values.push(metadata.department.trim().toLocaleLowerCase());
      conditions.push(`(r.match_type = 'department' AND lower(trim(r.match_value)) = $${values.length})`);
    }
    if (!conditions.length) return null;
    const { rows } = await this.pool.query(
      `SELECT r.approver_id
       FROM approval_routing_rules r
       JOIN app_users u ON u.id = r.approver_id
       WHERE u.active = TRUE AND u.role = 'approver' AND u.id <> $1
         AND (${conditions.join(" OR ")})
       ORDER BY CASE r.match_type WHEN 'cost_center' THEN 0 ELSE 1 END
       LIMIT 1`,
      values,
    );
    return rows[0]?.approver_id || null;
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

  async createIssue(issue, actorId, attachments, assignedApproverId = null) {
    const client = await this.pool.connect();
    const issueId = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO inventory_issues
         (id, organization_id, location_id, issue_date, reason, reference_number, metadata,
          status, created_by, assigned_approver_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending_approval', $8, $9)`,
        [
          issueId,
          issue.organizationId,
          issue.locationId,
          issue.date,
          issue.reason,
          issue.metadata.referenceNumber,
          JSON.stringify(issue.metadata),
          actorId,
          assignedApproverId,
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
        assignedApproverId,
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
              i.rejection_reason, i.posting_error, i.assigned_approver_id,
              i.created_at, i.updated_at,
              requester.display_name AS requested_by,
              approver.display_name AS approved_by,
              assigned_approver.display_name AS assigned_approver,
              issuer.display_name AS issued_by,
              CASE
                WHEN i.status = 'pending_approval' THEN COALESCE(assigned_approver.display_name, 'Approver queue')
                WHEN i.status = 'approved' THEN 'Storekeeper queue'
                WHEN i.status = 'posting' THEN COALESCE(issuer.display_name, 'Storekeeper queue')
                WHEN i.status = 'posting_failed' THEN 'Admin review queue'
                WHEN i.status = 'issued' THEN COALESCE(issuer.display_name, 'Completed')
                ELSE 'Completed'
              END AS current_owner,
              COUNT(l.id)::int AS line_count,
              COALESCE(SUM(l.quantity), 0)::float AS total_quantity
       FROM inventory_issues i
       JOIN app_users requester ON requester.id = i.created_by
       LEFT JOIN app_users approver ON approver.id = i.approved_by
       LEFT JOIN app_users assigned_approver ON assigned_approver.id = i.assigned_approver_id
       LEFT JOIN app_users issuer ON issuer.id = i.issued_by
       LEFT JOIN inventory_issue_lines l ON l.issue_id = i.id
       ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
       GROUP BY i.id, requester.display_name, approver.display_name,
                assigned_approver.display_name, issuer.display_name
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
             assigned_approver.display_name AS assigned_approver,
             rejecter.display_name AS rejected_by,
             issuer.display_name AS issued_by,
             CASE
               WHEN i.status = 'pending_approval' THEN COALESCE(assigned_approver.display_name, 'Approver queue')
               WHEN i.status = 'approved' THEN 'Storekeeper queue'
               WHEN i.status = 'posting' THEN COALESCE(issuer.display_name, 'Storekeeper queue')
               WHEN i.status = 'posting_failed' THEN 'Admin review queue'
               WHEN i.status = 'issued' THEN COALESCE(issuer.display_name, 'Completed')
               ELSE 'Completed'
             END AS current_owner
      FROM inventory_issues i
      JOIN app_users requester ON requester.id = i.created_by
      LEFT JOIN app_users approver ON approver.id = i.approved_by
      LEFT JOIN app_users assigned_approver ON assigned_approver.id = i.assigned_approver_id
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
        "SELECT id, status, created_by, assigned_approver_id FROM inventory_issues WHERE id = $1 FOR UPDATE",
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
        if (
          actor.role === "approver" &&
          issue.assigned_approver_id &&
          issue.assigned_approver_id !== actor.id
        ) {
          throw new PersistenceError(403, "This request is assigned to another approver.");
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
