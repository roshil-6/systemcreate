const { Pool } = require('pg');
const { normalizeDialCode } = require('../utils/dialCode');

// Initialize PostgreSQL connection pool
// Production-ready configuration
// --- CONNECTION STRING SANITIZATION ---
let connectionString = process.env.DATABASE_URL;
if (connectionString && !connectionString.includes('sslmode=')) {
  // Railway/Neon often requires explicit sslmode in the string for some driver versions
  connectionString += (connectionString.includes('?') ? '&' : '?') + 'sslmode=no-verify';
}

// Log target host for diagnostics (sanitized - no password)
try {
  if (connectionString) {
    const dbUrl = new URL(connectionString.replace('postgres://', 'http://').replace('postgresql://', 'http://'));
    console.log(`📡 Database Target: ${dbUrl.hostname}:${dbUrl.port || '5432'} (Database: ${dbUrl.pathname.substring(1).split('?')[0]})`);
  } else {
    console.error('❌ DATABASE_URL is not set in environment variables!');
  }
} catch (e) {
  console.log('📡 Database URL is set but could not be parsed for display');
}

// Construct connection config with "Ultra-Stability" settings
const poolConfig = {
  connectionString: connectionString,
  application_name: 'CRM_Server_Render',
  max: process.env.NODE_ENV === 'production' ? 5 : 20, // 5 connections handles concurrent users without overloading Render free tier
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000, // Faster failure leads to faster retries

  // Minimal keepalives (Some proxies reset on too many heartbeats)
  keepalives: true,
  keepalives_count: 3,
  keepalives_idle: 60,
  keepalives_interval: 20,

  // SSL Protocol Hardening
  ssl: {
    rejectUnauthorized: false,
    minVersion: 'TLSv1.2' // Enforce modern TLS for Railway proxies
  },

  // Global query safety
  statement_timeout: 45000,
  query_timeout: 45000,
};

const pool = new Pool(poolConfig);

// Test connection
pool.on('connect', () => {
  // Silent in production to avoid log noise
});

pool.on('error', (err) => {
  // Silencing pool errors unless they are critical, as they trigger retries
  if (process.env.NODE_ENV !== 'production') {
    console.error('❌ PostgreSQL pool error:', err.message);
  }
});

// Helper to execute queries with ultra-resilient retry logic
async function query(text, params, options = {}) {
  const maxRetries = options.retries !== undefined ? options.retries : 10;
  const silent = options.silent !== undefined ? options.silent : false;
  let lastError;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const start = Date.now();
    try {
      const res = await pool.query(text, params);
      const duration = Date.now() - start;

      if (process.env.NODE_ENV === 'development' && !silent) {
        console.log('Executed query', { text: text.substring(0, 50) + '...', duration, rows: res.rowCount, attempt });
      }
      return res;
    } catch (error) {
      lastError = error;

      // Identify transient network/connection errors
      const isTransient = error.message.includes('ECONNRESET') ||
        error.message.includes('timeout') ||
        error.message.includes('terminating connection') ||
        error.message.includes('Connection terminated') ||
        error.message.includes('Handshake');

      if (isTransient && attempt < maxRetries) {
        const backoffDelay = Math.min(1000 * Math.pow(1.5, attempt - 1), 5000);
        // Only log retries if NOT silent and after second attempt
        if (!silent && attempt > 1) {
          console.warn(`⚠️ DB Attempt ${attempt}/${maxRetries} failed: ${error.message}. Retrying...`);
        }
        await new Promise(resolve => setTimeout(resolve, backoffDelay));
        continue;
      }

      if (!silent) {
        console.error('Final DB Error:', {
          error: error.message,
          attempt
        });
      }
      throw error;
    }
  }
}

// Helper to get next ID using sequences (PostgreSQL native)
async function getNextId(sequenceName) {
  const result = await query(`SELECT nextval('${sequenceName}')`);
  return parseInt(result.rows[0].nextval, 10);
}

// Database API (same interface as before for backward compatibility)
const database = {
  // Users
  getUsers: async (filter = {}, options = {}) => {
    let queryText = 'SELECT * FROM users WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (filter.id) {
      queryText += ` AND id = $${paramIndex++}`;
      params.push(filter.id);
    }
    if (filter.email) {
      queryText += ` AND email ILIKE $${paramIndex++}`;
      params.push(filter.email);
    }
    if (filter.name) {
      queryText += ` AND name ILIKE $${paramIndex++}`;
      params.push(filter.name);
    }
    if (filter.role) {
      queryText += ` AND role = $${paramIndex++}`;
      params.push(filter.role);
    }
    if (filter.team) {
      queryText += ` AND team = $${paramIndex++}`;
      params.push(filter.team);
    }
    if (filter.managed_by !== undefined) {
      queryText += ` AND managed_by = $${paramIndex++}`;
      params.push(filter.managed_by);
    }
    if (filter.dob) {
      queryText += ` AND dob = $${paramIndex++}`;
      params.push(filter.dob);
    }

    const result = await query(queryText, params, options);
    return result.rows;
  },

  getTeamMembers: async (team) => {
    const result = await query('SELECT * FROM users WHERE team = $1', [team]);
    return result.rows;
  },

  createUser: async (userData, options = {}) => {
    const now = new Date().toISOString();

    // Use RETURNING * so the DB auto-generates the ID (SERIAL / BIGSERIAL)
    const result = await query(`
      INSERT INTO users (name, email, password, role, team, managed_by, created_at, updated_at, phone_number, office_number, dob)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `, [
      userData.name,
      userData.email,
      userData.password,
      userData.role,
      userData.team || null,
      userData.managed_by || null,
      userData.created_at || now,
      userData.updated_at || now,
      userData.phone_number || null,
      userData.office_number || null,
      userData.dob || null
    ], options);

    return result.rows[0];
  },

  updateUser: async (id, updates) => {
    const updatesList = [];
    const params = [];
    let paramIndex = 1;

    if (updates.name !== undefined) {
      updatesList.push(`name = $${paramIndex++}`);
      params.push(updates.name);
    }
    if (updates.email !== undefined) {
      updatesList.push(`email = $${paramIndex++}`);
      params.push(updates.email);
    }
    if (updates.password !== undefined) {
      updatesList.push(`password = $${paramIndex++}`);
      params.push(updates.password);
    }
    if (updates.role !== undefined) {
      updatesList.push(`role = $${paramIndex++}`);
      params.push(updates.role);
    }
    if (updates.team !== undefined) {
      updatesList.push(`team = $${paramIndex++}`);
      params.push(updates.team);
    }
    if (updates.managed_by !== undefined) {
      updatesList.push(`managed_by = $${paramIndex++}`);
      params.push(updates.managed_by);
    }
    if (updates.phone_number !== undefined) {
      updatesList.push(`phone_number = $${paramIndex++}`);
      params.push(updates.phone_number);
    }
    if (updates.office_number !== undefined) {
      updatesList.push(`office_number = $${paramIndex++}`);
      params.push(updates.office_number);
    }
    if (updates.dob !== undefined) {
      updatesList.push(`dob = $${paramIndex++}`);
      params.push(updates.dob);
    }
    if (updates.profile_photo !== undefined) {
      updatesList.push(`profile_photo = $${paramIndex++}`);
      params.push(updates.profile_photo);
    }
    if (updates.assignable_for_leads !== undefined) {
      updatesList.push(`assignable_for_leads = $${paramIndex++}`);
      params.push(!!updates.assignable_for_leads);
    }

    updatesList.push(`updated_at = $${paramIndex++}`);
    params.push(new Date().toISOString());
    params.push(id);

    await query(`UPDATE users SET ${updatesList.join(', ')} WHERE id = $${paramIndex}`, params);
    const users = await database.getUsers({ id });
    return users[0];
  },

  deleteUser: async (id) => {
    const result = await query('DELETE FROM users WHERE id = $1', [id]);
    return result.rowCount > 0;
  },

  // Leads
  getLeads: async (filter = {}) => {
    // Explicit column list — intentionally excludes excel_row_data (large JSON blob)
    // excel_row_data is only fetched on demand via GET /:id/excel-details
    const SELECT_COLS = `
      id, name, phone_country_code, phone_number, whatsapp_country_code, whatsapp_number,
      secondary_phone_number, email, age, occupation, qualification, year_of_experience,
      country, target_country, residing_country, program, status, priority, source,
      comment, follow_up_date, follow_up_status, ielts_score,
      assigned_staff_id, created_by, created_at, updated_at,
      deleted_at, deleted_by,
      (excel_row_data IS NOT NULL) AS has_excel_data
    `;

    let whereConditions = `1=1 AND deleted_at IS NULL`;
    const params = [];
    let paramIndex = 1;

    if (filter.id !== undefined) {
      whereConditions += ` AND id = $${paramIndex++}`;
      params.push(Number(filter.id));
    }
    if (filter.assigned_staff_ids && Array.isArray(filter.assigned_staff_ids)) {
      if (filter.include_unassigned) {
        whereConditions += ` AND (assigned_staff_id = ANY($${paramIndex++}) OR assigned_staff_id IS NULL)`;
      } else {
        whereConditions += ` AND assigned_staff_id = ANY($${paramIndex++})`;
      }
      params.push(filter.assigned_staff_ids);
    } else if (filter.assigned_staff_id !== undefined && filter.assigned_staff_id !== null) {
      if (filter.include_unassigned) {
        whereConditions += ` AND (assigned_staff_id = $${paramIndex++} OR assigned_staff_id IS NULL)`;
      } else {
        whereConditions += ` AND assigned_staff_id = $${paramIndex++}`;
      }
      params.push(Number(filter.assigned_staff_id));
    }
    if (filter.status) {
      // Support grouped status filters (from HR dashboard etc.) - map to multiple statuses
      const statusGroups = {
        'Contacted': ['Contacted', 'Responded', 'Not Available', 'Not Attended', 'Not Responding'],
        'Follow-up': ['Follow-up 1', 'Follow-up 2', 'Follow-up 3', 'Follow-up', 'Follow Up'],
        'Wrong Number': ['Wrong Number', 'Invalid Number', 'Wrong Contact'],
        'Closed': ['Closed', 'Closed / Rejected', 'Lost', 'Rejected'],
        'Assigned': ['Assigned', 'Prospect', 'Pending Lead'],
        'Converted': ['Registration Completed', 'Converted', 'Won'],
        'New': ['New', 'Unassigned'],
        'Manual Lead': ['Manual Lead', 'Direct Lead'],
      };
      const statusList = statusGroups[filter.status] || [filter.status];
      if (statusList.length === 1) {
        whereConditions += ` AND status = $${paramIndex++}`;
        params.push(statusList[0]);
      } else {
        whereConditions += ` AND status = ANY($${paramIndex++}::text[])`;
        params.push(statusList);
      }
    }
    if (filter.excludeStatus) {
      // Support both single string and array of statuses to exclude
      if (Array.isArray(filter.excludeStatus)) {
        whereConditions += ` AND status != ALL($${paramIndex++}::text[])`;
        params.push(filter.excludeStatus);
      } else {
        whereConditions += ` AND status != $${paramIndex++}`;
        params.push(filter.excludeStatus);
      }
    }
    if (filter.search) {
      whereConditions += ` AND (name ILIKE $${paramIndex} OR phone_number ILIKE $${paramIndex} OR email ILIKE $${paramIndex} OR whatsapp_number ILIKE $${paramIndex} OR secondary_phone_number ILIKE $${paramIndex})`;
      params.push(`%${filter.search}%`);
      paramIndex += 1;
    }
    if (filter.name_starts) {
      const ns = String(filter.name_starts).trim();
      if (/^[A-Za-z]$/.test(ns)) {
        whereConditions += ` AND UPPER(SUBSTRING(TRIM(name) FROM 1 FOR 1)) = $${paramIndex++}`;
        params.push(ns.toUpperCase());
      } else if (ns === '0') {
        whereConditions += ` AND SUBSTRING(TRIM(name) FROM 1 FOR 1) ~ '^[0-9]$'`;
      } else if (ns === '#') {
        whereConditions += ` AND LENGTH(TRIM(COALESCE(name, ''))) > 0 AND SUBSTRING(TRIM(name) FROM 1 FOR 1) !~ '^[A-Za-z0-9]$'`;
      }
    }
    if (filter.phone) {
      whereConditions += ` AND (phone_number ILIKE $${paramIndex} OR whatsapp_number ILIKE $${paramIndex} OR secondary_phone_number ILIKE $${paramIndex})`;
      params.push(`%${filter.phone}%`);
      paramIndex += 1;
    }
    if (filter.priority) {
      whereConditions += ` AND LOWER(TRIM(priority)) = LOWER(TRIM($${paramIndex++}))`;
      params.push(String(filter.priority).trim());
    }
    if (filter.created_on) {
      whereConditions += ` AND created_at::date = $${paramIndex++}`;
      params.push(filter.created_on);
    } else if (filter.created_month) {
      const m = String(filter.created_month).trim();
      if (/^\d{4}-\d{2}$/.test(m)) {
        whereConditions += ` AND created_at >= $${paramIndex}::date AND created_at < ($${paramIndex}::date + INTERVAL '1 month')`;
        params.push(`${m}-01`);
        paramIndex += 1;
      } else {
        if (filter.created_from) {
          whereConditions += ` AND created_at::date >= $${paramIndex++}`;
          params.push(filter.created_from);
        }
        if (filter.created_to) {
          whereConditions += ` AND created_at::date <= $${paramIndex++}`;
          params.push(filter.created_to);
        }
      }
    } else {
      if (filter.created_from) {
        whereConditions += ` AND created_at::date >= $${paramIndex++}`;
        params.push(filter.created_from);
      }
      if (filter.created_to) {
        whereConditions += ` AND created_at::date <= $${paramIndex++}`;
        params.push(filter.created_to);
      }
    }
    if (filter.updated_from) {
      whereConditions += ` AND updated_at::date >= $${paramIndex++}`;
      params.push(filter.updated_from);
    }
    if (filter.updated_to) {
      whereConditions += ` AND updated_at::date <= $${paramIndex++}`;
      params.push(filter.updated_to);
    }
    if (filter.follow_up_date) {
      const today = new Date().toISOString().split('T')[0];
      const targetDate = filter.follow_up_date === 'today' ? today : filter.follow_up_date;
      whereConditions += ` AND follow_up_date::date = $${paramIndex++}`;
      params.push(targetDate);
    }
    if (filter.follow_up_overdue === true) {
      const today = new Date().toISOString().split('T')[0];
      whereConditions += ` AND follow_up_date::date < $${paramIndex++} AND follow_up_date IS NOT NULL`;
      params.push(today);
    }
    if (filter.created_today === true) {
      const today = new Date().toISOString().split('T')[0];
      whereConditions += ` AND created_at::date = $${paramIndex++}`;
      params.push(today);
    }
    if (filter.lead_source_type === 'bulk_import') {
      whereConditions += ` AND (excel_row_data IS NOT NULL OR (source IS NOT NULL AND source ILIKE '%Bulk Import%'))`;
    } else if (filter.lead_source_type === 'manual') {
      whereConditions += ` AND excel_row_data IS NULL AND (source IS NULL OR source = '' OR source ILIKE '%manual%')`;
    } else if (filter.lead_source_type === 'direct') {
      // Non-bulk manual leads (aligned with staff Performance "Direct" counts).
      whereConditions += ` AND excel_row_data IS NULL AND (source IS NULL OR TRIM(source) NOT ILIKE '%bulk import%')`;
    }

    // New vs Follow Up Views filtering using optimized EXISTS
    if (filter.viewType === 'new') {
      whereConditions += ` AND (status = 'New' OR status = 'Unassigned' OR status = 'Manual Lead' OR status = 'Direct Lead')
                           AND NOT EXISTS (SELECT 1 FROM comments WHERE lead_id = leads.id)
                           AND (comment IS NULL OR comment = '')`;
    } else if (filter.viewType === 'follow_up') {
      whereConditions += ` AND (EXISTS (SELECT 1 FROM comments WHERE lead_id = leads.id) 
                           OR (comment IS NOT NULL AND comment != ''))`;
    }

    // Sort: created_desc (newest first), created_asc (oldest first), updated_desc (latest updated)
    const sortBy = filter.sort || 'created_desc';
    let orderClause = 'ORDER BY updated_at DESC, id DESC';
    if (sortBy === 'created_desc') orderClause = 'ORDER BY created_at DESC, id DESC';
    else if (sortBy === 'created_asc') orderClause = 'ORDER BY created_at ASC, id ASC';
    else if (sortBy === 'updated_desc') orderClause = 'ORDER BY updated_at DESC, id DESC';
    else if (sortBy === 'updated_asc') orderClause = 'ORDER BY updated_at ASC, id ASC';
    else if (sortBy === 'name_asc') orderClause = 'ORDER BY LOWER(TRIM(name)) ASC, id ASC';
    else if (sortBy === 'name_desc') orderClause = 'ORDER BY LOWER(TRIM(name)) DESC, id DESC';
    let queryText = `SELECT ${SELECT_COLS} FROM leads WHERE ${whereConditions} ${orderClause}`;

    // Pagination: default 50 per page to keep the initial load smooth and responsive
    const limit = filter.limit !== undefined ? Number(filter.limit) : 50;
    const offset = filter.offset !== undefined ? Number(filter.offset) : 0;

    // Ensure we don't apply pagination when searching for a specific id
    if (filter.id === undefined && limit > 0) {
      queryText += ` LIMIT $${paramIndex++} OFFSET $${paramIndex++}`;
      params.push(limit, offset);
    }

    // Parallelize the queries to avoid sequential database network round-trip delays on Vercel
    // We slice the parameters for the count query if limit/offset were added
    const countParams = filter.id === undefined && limit > 0 ? params.slice(0, -2) : params;

    const [countResult, result] = await Promise.all([
      query(`SELECT COUNT(*) FROM leads WHERE ${whereConditions}`, countParams),
      query(queryText, params)
    ]);

    const fullCount = parseInt(countResult.rows[0].count);

    // Add full_count to each row for backwards compatibility with existing API routes
    result.rows.forEach(row => row.full_count = fullCount);

    if (result.rows.length > 0 || params.length > 0) {
      console.log(`🔍 [getLeads] Query: ${queryText.substring(0, 100)}... | Params: ${JSON.stringify(params)} | Results: ${result.rows.length}`);
    }
    return result.rows;
  },

  getLeadEmails: async () => {
    const result = await query('SELECT LOWER(email) as email FROM leads WHERE email IS NOT NULL AND deleted_at IS NULL');
    return result.rows;
  },

  createLead: async (leadData) => {
    const id = await getNextId('leads_id_seq');
    const now = new Date().toISOString();

    await query(`
      INSERT INTO leads (
        id, name, phone_number, phone_country_code, whatsapp_number, whatsapp_country_code,
        email, age, occupation, qualification, year_of_experience, country, target_country, residing_country, program,
        status, priority, comment, follow_up_date, follow_up_status,
        assigned_staff_id, source, ielts_score, created_by, created_at, updated_at, secondary_phone_number
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27)
    `, [
      id,
      leadData.name,
      leadData.phone_number,
      normalizeDialCode(leadData.phone_country_code),
      leadData.whatsapp_number || null,
      normalizeDialCode(leadData.whatsapp_country_code),
      leadData.email || null,
      leadData.age || null,
      leadData.occupation || null,
      leadData.qualification || null,
      leadData.year_of_experience || null,
      leadData.country || null,
      leadData.target_country || null,
      leadData.residing_country || null,
      leadData.program || null,
      leadData.status || 'New',
      leadData.priority || null,
      leadData.comment || null,
      leadData.follow_up_date || null,
      leadData.follow_up_status || 'Pending',
      leadData.assigned_staff_id || null,
      leadData.source || null,
      leadData.ielts_score || null,
      leadData.created_by || null,
      leadData.created_at || now,
      leadData.updated_at || now,
      leadData.secondary_phone_number || null
    ]);

    const leads = await database.getLeads({ id });
    return leads[0];
  },

  updateLead: async (id, updates) => {
    const updatesList = [];
    const params = [];
    let paramIndex = 1;

    const allowedFields = [
      'name', 'phone_number', 'phone_country_code', 'whatsapp_number', 'whatsapp_country_code', 'secondary_phone_number',
      'email', 'age', 'occupation', 'qualification', 'year_of_experience', 'country', 'target_country', 'residing_country', 'program',
      'status', 'priority', 'comment', 'follow_up_date', 'follow_up_status',
      'assigned_staff_id', 'source', 'ielts_score'
    ];

    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        updatesList.push(`${field} = $${paramIndex++}`);
        params.push(updates[field]);
      }
    }

    if (updatesList.length === 0) {
      const leads = await database.getLeads({ id });
      return leads[0];
    }

    updatesList.push(`updated_at = $${paramIndex++}`);
    params.push(new Date().toISOString());
    params.push(Number(id));

    await query(`UPDATE leads SET ${updatesList.join(', ')} WHERE id = $${paramIndex}`, params);
    const leads = await database.getLeads({ id });
    return leads[0];
  },

  deleteLead: async (id) => {
    // Legacy hard delete — prefer softDeleteLead for normal flows
    const result = await query('DELETE FROM leads WHERE id = $1', [Number(id)]);
    return result.rowCount > 0;
  },

  // Soft-delete: move to trash (recoverable)
  softDeleteLead: async (id, deletedByUserId) => {
    const result = await query(
      'UPDATE leads SET deleted_at = NOW(), deleted_by = $2 WHERE id = $1 AND deleted_at IS NULL',
      [Number(id), deletedByUserId || null]
    );
    return result.rowCount > 0;
  },

  // Restore a soft-deleted lead back to the main list
  restoreLead: async (id) => {
    const result = await query(
      'UPDATE leads SET deleted_at = NULL, deleted_by = NULL WHERE id = $1',
      [Number(id)]
    );
    return result.rowCount > 0;
  },

  // Hard-delete a lead that is already in the trash
  hardDeleteLead: async (id) => {
    const result = await query('DELETE FROM leads WHERE id = $1', [Number(id)]);
    return result.rowCount > 0;
  },

  // Fetch trashed leads — latest deleted first
  getTrashedLeads: async () => {
    // Exclude large excel_row_data blob for performance
    const SELECT_COLS = `
      l.id, l.name, l.phone_country_code, l.phone_number, l.whatsapp_country_code, l.whatsapp_number,
      l.secondary_phone_number, l.email, l.age, l.occupation, l.qualification, l.year_of_experience,
      l.country, l.target_country, l.residing_country, l.program, l.status, l.priority, l.source,
      l.comment, l.follow_up_date, l.follow_up_status, l.ielts_score,
      l.assigned_staff_id, l.created_by, l.created_at, l.updated_at,
      l.deleted_at, l.deleted_by,
      (l.excel_row_data IS NOT NULL) AS has_excel_data,
      u.name AS deleted_by_name
    `;
    const result = await query(`
      SELECT ${SELECT_COLS}
        FROM leads l
        LEFT JOIN users u ON u.id = l.deleted_by
       WHERE l.deleted_at IS NOT NULL
       ORDER BY l.deleted_at DESC
    `);
    return result.rows;
  },

  // Comments
  getComments: async (leadId) => {
    if (leadId === null || leadId === undefined) {
      const result = await query('SELECT * FROM comments ORDER BY created_at ASC');
      return result.rows;
    }
    const result = await query('SELECT * FROM comments WHERE lead_id = $1 ORDER BY created_at ASC', [leadId]);
    return result.rows;
  },

  createComment: async (commentData) => {
    const id = await getNextId('comments_id_seq');
    const now = new Date().toISOString();

    await query(`
      INSERT INTO comments (id, lead_id, client_id, user_id, comment, created_at)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [
      id,
      commentData.lead_id || null,
      commentData.client_id || null,
      commentData.user_id,
      commentData.comment,
      commentData.created_at || now
    ]);

    const result = await query('SELECT * FROM comments WHERE id = $1', [id]);
    return result.rows[0];
  },

  // Attendance
  getAttendance: async (filter = {}) => {
    let queryText = 'SELECT * FROM attendance WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (filter.user_id) {
      queryText += ` AND user_id = $${paramIndex++}`;
      params.push(filter.user_id);
    }
    if (filter.date) {
      queryText += ` AND date = $${paramIndex++}`;
      params.push(filter.date);
    }
    if (filter.startDate) {
      queryText += ` AND date >= $${paramIndex++}`;
      params.push(filter.startDate);
    }
    if (filter.endDate) {
      queryText += ` AND date <= $${paramIndex++}`;
      params.push(filter.endDate);
    }

    queryText += ' ORDER BY date DESC';

    const result = await query(queryText, params);
    return result.rows;
  },

  createAttendance: async (attendanceData) => {
    const id = await getNextId('attendance_id_seq');
    const now = new Date().toISOString();

    await query(`
      INSERT INTO attendance (id, user_id, date, check_in, check_out, created_at)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [
      id,
      attendanceData.user_id,
      attendanceData.date,
      attendanceData.check_in || null,
      attendanceData.check_out || null,
      attendanceData.created_at || now
    ]);

    const result = await query('SELECT * FROM attendance WHERE id = $1', [id]);
    return result.rows[0];
  },

  updateAttendance: async (id, updates) => {
    const updatesList = [];
    const params = [];
    let paramIndex = 1;

    if (updates.check_in !== undefined) {
      updatesList.push(`check_in = $${paramIndex++}`);
      params.push(updates.check_in);
    }
    if (updates.check_out !== undefined) {
      updatesList.push(`check_out = $${paramIndex++}`);
      params.push(updates.check_out);
    }
    if (updates.date !== undefined) {
      updatesList.push(`date = $${paramIndex++}`);
      params.push(updates.date);
    }

    if (updatesList.length === 0) {
      const result = await query('SELECT * FROM attendance WHERE id = $1', [id]);
      return result.rows[0];
    }

    params.push(id);
    await query(`UPDATE attendance SET ${updatesList.join(', ')} WHERE id = $${paramIndex}`, params);
    const result = await query('SELECT * FROM attendance WHERE id = $1', [id]);
    return result.rows[0];
  },

  // Helper to get user name
  getUserName: async (userId) => {
    const result = await query('SELECT name FROM users WHERE id = $1', [userId]);
    return result.rows[0]?.name || null;
  },

  // Activity Logs
  getActivityLogs: async (filter = {}) => {
    let queryText = 'SELECT * FROM activity_logs WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (filter.user_id) {
      queryText += ` AND user_id = $${paramIndex++}`;
      params.push(filter.user_id);
    }
    if (filter.type) {
      queryText += ` AND type = $${paramIndex++}`;
      params.push(filter.type);
    }

    queryText += ' ORDER BY timestamp DESC';

    const result = await query(queryText, params);
    return result.rows;
  },

  createActivityLog: async (logData) => {
    await query(`
      INSERT INTO activity_logs (type, user_id, target_user_id, details, timestamp)
      VALUES ($1, $2, $3, $4, $5)
    `, [
      logData.type,
      logData.user_id || null,
      logData.target_user_id || null,
      logData.details || null,
      logData.timestamp || new Date().toISOString()
    ]);
  },

  // Login Logs
  getLoginLogs: async (filter = {}, options = {}) => {
    let queryText = 'SELECT * FROM login_logs WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (filter.email) {
      queryText += ` AND email = $${paramIndex++}`;
      params.push(filter.email);
    }
    if (filter.success !== undefined) {
      queryText += ` AND success = $${paramIndex++}`;
      params.push(filter.success);
    }
    if (filter.user_id) {
      queryText += ` AND user_id = $${paramIndex++}`;
      params.push(filter.user_id);
    }

    queryText += ' ORDER BY timestamp DESC';

    const result = await query(queryText, params, options);
    return result.rows.map(row => ({
      ...row,
      success: row.success === true || row.success === 1
    }));
  },

  createLoginLog: async (logData, options = {}) => {
    await query(`
      INSERT INTO login_logs (email, success, reason, user_id, timestamp, ip_address)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [
      logData.email,
      logData.success,
      logData.reason,
      logData.user_id || null,
      logData.timestamp || new Date().toISOString(),
      logData.ip_address || null
    ], options);
  },

  // Notifications
  getNotifications: async (filter = {}) => {
    let queryText = 'SELECT * FROM notifications WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (filter.id !== undefined) {
      queryText += ` AND id = $${paramIndex++}`;
      params.push(Number(filter.id));
    }
    if (filter.user_id !== undefined && filter.user_id !== null) {
      queryText += ` AND user_id = $${paramIndex++}`;
      params.push(Number(filter.user_id));
    }
    if (filter.read !== undefined) {
      queryText += ` AND read = $${paramIndex++}`;
      params.push(filter.read);
    }

    queryText += ' ORDER BY created_at DESC';

    const result = await query(queryText, params);
    return result.rows.map(row => ({
      ...row,
      read: row.read === true || row.read === 1
    }));
  },

  // Single-query feed for the notification bell: joins lead names in SQL
  // (previously one getLeads() per notification = thousands of queries per poll).
  getNotificationFeed: async (userId, limit = 100) => {
    const result = await query(
      `SELECT n.*, l.name AS lead_name
         FROM notifications n
         LEFT JOIN leads l ON l.id = n.lead_id AND l.deleted_at IS NULL
        WHERE n.user_id = $1
        ORDER BY n.created_at DESC
        LIMIT $2`,
      [Number(userId), Number(limit)]
    );
    return result.rows.map(row => ({
      ...row,
      lead_name: row.lead_name || undefined,
      read: row.read === true || row.read === 1
    }));
  },

  countUnreadNotifications: async (userId) => {
    const result = await query(
      'SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1 AND read = false',
      [Number(userId)]
    );
    return result.rows[0].count;
  },

  createNotification: async (notificationData) => {
    const id = await getNextId('notifications_id_seq');
    const now = new Date().toISOString();

    await query(`
      INSERT INTO notifications (id, user_id, lead_id, client_id, type, message, read, created_by, created_at, read_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    `, [
      id,
      notificationData.user_id,
      notificationData.lead_id || null,
      notificationData.client_id || null,
      notificationData.type,
      notificationData.message,
      false, // read = false
      notificationData.created_by || null,
      notificationData.created_at || now,
      null
    ]);

    const notifications = await database.getNotifications({ id });
    return notifications[0];
  },

  markNotificationAsRead: async (id) => {
    await query('UPDATE notifications SET read = $1, read_at = $2 WHERE id = $3', [
      true,
      new Date().toISOString(),
      id
    ]);
    const notifications = await database.getNotifications({ id });
    return notifications[0];
  },

  markAllNotificationsAsRead: async (userId) => {
    await query('UPDATE notifications SET read = $1, read_at = $2 WHERE user_id = $3 AND read = $4', [
      true,
      new Date().toISOString(),
      userId,
      false
    ]);
    return await database.getNotifications({ user_id: userId });
  },

  // Email Templates
  getEmailTemplates: async (filter = {}) => {
    let queryText = 'SELECT * FROM email_templates WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (filter.id) {
      queryText += ` AND id = $${paramIndex++}`;
      params.push(filter.id);
    }
    if (filter.type) {
      queryText += ` AND type = $${paramIndex++}`;
      params.push(filter.type);
    }
    if (filter.active !== undefined) {
      queryText += ` AND active = $${paramIndex++}`;
      params.push(filter.active);
    }

    const result = await query(queryText, params);
    return result.rows.map(row => ({
      ...row,
      active: row.active === true || row.active === 1
    }));
  },

  createEmailTemplate: async (templateData) => {
    const id = await getNextId('email_templates_id_seq');
    const now = new Date().toISOString();

    await query(`
      INSERT INTO email_templates (id, name, type, subject, body, active, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
      id,
      templateData.name,
      templateData.type,
      templateData.subject,
      templateData.body,
      templateData.active !== false,
      templateData.created_at || now,
      templateData.updated_at || now
    ]);

    const templates = await database.getEmailTemplates({ id });
    return templates[0];
  },

  updateEmailTemplate: async (id, updates) => {
    const updatesList = [];
    const params = [];
    let paramIndex = 1;

    if (updates.name !== undefined) {
      updatesList.push(`name = $${paramIndex++}`);
      params.push(updates.name);
    }
    if (updates.type !== undefined) {
      updatesList.push(`type = $${paramIndex++}`);
      params.push(updates.type);
    }
    if (updates.subject !== undefined) {
      updatesList.push(`subject = $${paramIndex++}`);
      params.push(updates.subject);
    }
    if (updates.body !== undefined) {
      updatesList.push(`body = $${paramIndex++}`);
      params.push(updates.body);
    }
    if (updates.active !== undefined) {
      updatesList.push(`active = $${paramIndex++}`);
      params.push(updates.active);
    }

    updatesList.push(`updated_at = $${paramIndex++}`);
    params.push(new Date().toISOString());
    params.push(id);

    await query(`UPDATE email_templates SET ${updatesList.join(', ')} WHERE id = $${paramIndex}`, params);
    const templates = await database.getEmailTemplates({ id });
    return templates[0];
  },

  deleteEmailTemplate: async (id) => {
    const result = await query('DELETE FROM email_templates WHERE id = $1', [id]);
    return result.rowCount > 0;
  },

  // Email Logs
  getEmailLogs: async (filter = {}) => {
    let queryText = 'SELECT * FROM email_logs WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (filter.lead_id) {
      queryText += ` AND lead_id = $${paramIndex++}`;
      params.push(filter.lead_id);
    }
    if (filter.template_id) {
      queryText += ` AND template_id = $${paramIndex++}`;
      params.push(filter.template_id);
    }
    if (filter.success !== undefined) {
      queryText += ` AND success = $${paramIndex++}`;
      params.push(filter.success);
    }

    queryText += ' ORDER BY sent_at DESC';

    const result = await query(queryText, params);
    return result.rows.map(row => ({
      ...row,
      success: row.success === true || row.success === 1
    }));
  },

  createEmailLog: async (logData) => {
    const id = await getNextId('email_logs_id_seq');
    const now = new Date().toISOString();

    await query(`
      INSERT INTO email_logs (id, lead_id, template_id, recipient_email, subject, success, error, sent_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `, [
      id,
      logData.lead_id || null,
      logData.template_id || null,
      logData.recipient_email,
      logData.subject,
      logData.success || false,
      logData.error || null,
      logData.sent_at || now
    ]);

    const result = await query('SELECT * FROM email_logs WHERE id = $1', [id]);
    return result.rows[0];
  },

  // Staff Documents
  getStaffDocuments: async (userId) => {
    const result = await query('SELECT * FROM staff_documents WHERE user_id = $1 ORDER BY slot_number ASC', [userId]);
    return result.rows;
  },

  saveStaffDocument: async (docData) => {
    // Upsert logic: If slot exists for user, update it; otherwise insert
    // We used UNIQUE(user_id, slot_number) so we can use ON CONFLICT
    const now = new Date().toISOString();

    // Check if exists first to handle file replacement (cleanup old file handled by route usually, but DB update here)
    // Actually ON CONFLICT DO UPDATE is best
    const queryText = `
      INSERT INTO staff_documents (user_id, slot_number, file_path, file_name, uploaded_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (user_id, slot_number) 
      DO UPDATE SET 
        file_path = EXCLUDED.file_path,
        file_name = EXCLUDED.file_name,
        uploaded_by = EXCLUDED.uploaded_by,
        updated_at = EXCLUDED.updated_at
      RETURNING *;
    `;

    const result = await query(queryText, [
      docData.user_id,
      docData.slot_number,
      docData.file_path,
      docData.file_name,
      docData.uploaded_by,
      now,
      now
    ]);
    return result.rows[0];
  },

  deleteStaffDocument: async (id) => {
    const result = await query('DELETE FROM staff_documents WHERE id = $1 RETURNING *', [id]);
    return result.rows[0]; // Return deleted row so we can delete file from fs if needed
  },

  getStaffDocumentById: async (id) => {
    const result = await query('SELECT * FROM staff_documents WHERE id = $1', [id]);
    return result.rows[0];
  },

  // Clients
  getClients: async (filter = {}) => {
    let queryText = 'SELECT * FROM clients WHERE 1=1';
    const params = [];
    let paramIndex = 1;

    if (filter.id !== undefined) {
      queryText += ` AND id = $${paramIndex++}`;
      params.push(Number(filter.id));
    }
    if (filter.assigned_staff_id !== undefined && filter.assigned_staff_id !== null) {
      queryText += ` AND assigned_staff_id = $${paramIndex++}`;
      params.push(Number(filter.assigned_staff_id));
    }
    if (filter.processing_staff_id !== undefined && filter.processing_staff_id !== null) {
      queryText += ` AND processing_staff_id = $${paramIndex++}`;
      params.push(Number(filter.processing_staff_id));
    }
    if (filter.fee_status) {
      queryText += ` AND fee_status = $${paramIndex++}`;
      params.push(filter.fee_status);
    }
    if (filter.search) {
      queryText += ` AND (name LIKE $${paramIndex} OR phone_number LIKE $${paramIndex + 1} OR email LIKE $${paramIndex + 2})`;
      const searchTerm = `%${filter.search}%`;
      params.push(searchTerm, searchTerm, searchTerm);
      paramIndex += 3;
    }

    queryText += ' ORDER BY updated_at DESC, created_at DESC';

    const result = await query(queryText, params);
    return result.rows;
  },

  createClient: async (clientData) => {
    const id = await getNextId('clients_id_seq');
    const now = new Date().toISOString();

    // Build dynamic INSERT query with only provided fields
    const fields = [];
    const values = [];
    const params = [];
    let paramIndex = 1;

    // Required fields
    fields.push('id', 'name', 'phone_number', 'created_at', 'updated_at');
    values.push(`$${paramIndex++}`, `$${paramIndex++}`, `$${paramIndex++}`, `$${paramIndex++}`, `$${paramIndex++}`);
    params.push(id, clientData.name, clientData.phone_number, now, now);

    // Optional fields
    const optionalFields = {
      phone_country_code: normalizeDialCode(clientData.phone_country_code),
      whatsapp_number: clientData.whatsapp_number,
      whatsapp_country_code: normalizeDialCode(clientData.whatsapp_country_code),
      secondary_phone_number: clientData.secondary_phone_number,
      email: clientData.email,
      age: clientData.age,
      occupation: clientData.occupation,
      qualification: clientData.qualification,
      year_of_experience: clientData.year_of_experience,
      country: clientData.country,
      target_country: clientData.target_country || clientData.country,
      residing_country: clientData.residing_country,
      program: clientData.program,
      assessment_authority: clientData.assessment_authority,
      occupation_mapped: clientData.occupation_mapped,
      registration_fee_paid: clientData.registration_fee_paid === true || clientData.registration_fee_paid === 'Yes',
      fee_status: clientData.fee_status,
      amount_paid: clientData.amount_paid || 0,
      payment_due_date: clientData.payment_due_date,
      processing_status: clientData.processing_status,
      processing_staff_id: clientData.processing_staff_id,
      assigned_staff_id: clientData.assigned_staff_id,
      lead_id: clientData.lead_id,
      created_by: clientData.created_by,
    };

    for (const [field, value] of Object.entries(optionalFields)) {
      if (value !== undefined && value !== null) {
        fields.push(field);
        values.push(`$${paramIndex++}`);
        params.push(value);
      }
    }

    await query(`
      INSERT INTO clients (${fields.join(', ')})
      VALUES (${values.join(', ')})
    `, params);

    const clients = await database.getClients({ id });
    return clients[0];
  },

  updateClient: async (id, updates) => {
    const updatesList = [];
    const params = [];
    let paramIndex = 1;

    const allowedFields = [
      'name', 'phone_number', 'phone_country_code', 'whatsapp_number', 'whatsapp_country_code', 'secondary_phone_number',
      'email', 'age', 'occupation', 'qualification', 'year_of_experience', 'country', 'target_country', 'residing_country', 'program',
      'assessment_authority', 'occupation_mapped', 'registration_fee_paid',
      'fee_status', 'amount_paid', 'payment_due_date', 'processing_status',
      'processing_staff_id', 'assigned_staff_id', 'completed_actions', 'lead_id'
    ];

    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        if (field === 'processing_staff_id' || field === 'assigned_staff_id') {
          updatesList.push(`${field} = $${paramIndex++}`);
          params.push(updates[field] !== null ? Number(updates[field]) : null);
        } else if (field === 'completed_actions') {
          // Handle array field - convert to PostgreSQL array format
          updatesList.push(`${field} = $${paramIndex++}`);
          const actionsArray = Array.isArray(updates[field]) ? updates[field] : [];
          params.push(actionsArray);
        } else {
          updatesList.push(`${field} = $${paramIndex++}`);
          params.push(updates[field]);
        }
      }
    }

    if (updatesList.length === 0) {
      const clients = await database.getClients({ id });
      return clients[0];
    }

    updatesList.push(`updated_at = $${paramIndex++}`);
    params.push(new Date().toISOString());
    params.push(Number(id));

    await query(`UPDATE clients SET ${updatesList.join(', ')} WHERE id = $${paramIndex}`, params);
    const clients = await database.getClients({ id });
    return clients[0];
  },

  deleteClient: async (id) => {
    const result = await query('DELETE FROM clients WHERE id = $1', [Number(id)]);
    return result.rowCount > 0;
  },

  // Expose pool for advanced queries
  pool,

  // Expose query function for advanced usage
  query,

  // Backward compatibility stubs (no-op for PostgreSQL)
  save: () => {
    // PostgreSQL auto-saves, no action needed
  },

  loadDatabase: () => {
    // PostgreSQL is always loaded, no action needed
  },

  getDatabase: () => pool,

  // Fast lookup: only phone_number + email for duplicate checking during bulk import
  getLeadPhones: async () => {
    // Include: raw phone/whatsapp/secondary digits, AND (country_code + local) for manually entered leads
    // where local is stored without country prefix. Bulk imports often carry full international digits only
    // in one column — last-10 matching in bulk-import also aligns with findDuplicateLead().
    const result = await query(`
      SELECT DISTINCT regexp_replace(COALESCE(phone_number, ''), '\\D', '', 'g') AS phone_number
      FROM leads
      WHERE deleted_at IS NULL AND length(regexp_replace(COALESCE(phone_number, ''), '\\D', '', 'g')) >= 7
      UNION
      SELECT DISTINCT
        regexp_replace(COALESCE(phone_country_code, ''), '\\D', '', 'g')
        || regexp_replace(COALESCE(phone_number, ''), '\\D', '', 'g') AS phone_number
      FROM leads
      WHERE deleted_at IS NULL
        AND length(regexp_replace(COALESCE(phone_country_code, ''), '\\D', '', 'g')) >= 1
        AND length(regexp_replace(COALESCE(phone_number, ''), '\\D', '', 'g')) BETWEEN 7 AND 11
        AND length(
          regexp_replace(COALESCE(phone_country_code, ''), '\\D', '', 'g')
          || regexp_replace(COALESCE(phone_number, ''), '\\D', '', 'g')
        ) >= 7
      UNION
      SELECT DISTINCT regexp_replace(COALESCE(whatsapp_number, ''), '\\D', '', 'g') AS phone_number
      FROM leads
      WHERE deleted_at IS NULL AND length(regexp_replace(COALESCE(whatsapp_number, ''), '\\D', '', 'g')) >= 7
      UNION
      SELECT DISTINCT
        regexp_replace(COALESCE(whatsapp_country_code, ''), '\\D', '', 'g')
        || regexp_replace(COALESCE(whatsapp_number, ''), '\\D', '', 'g') AS phone_number
      FROM leads
      WHERE deleted_at IS NULL
        AND length(regexp_replace(COALESCE(whatsapp_country_code, ''), '\\D', '', 'g')) >= 1
        AND length(regexp_replace(COALESCE(whatsapp_number, ''), '\\D', '', 'g')) BETWEEN 7 AND 11
        AND length(
          regexp_replace(COALESCE(whatsapp_country_code, ''), '\\D', '', 'g')
          || regexp_replace(COALESCE(whatsapp_number, ''), '\\D', '', 'g')
        ) >= 7
      UNION
      SELECT DISTINCT regexp_replace(COALESCE(secondary_phone_number, ''), '\\D', '', 'g') AS phone_number
      FROM leads
      WHERE deleted_at IS NULL AND length(regexp_replace(COALESCE(secondary_phone_number, ''), '\\D', '', 'g')) >= 7
    `);
    return result.rows;
  },

  ensureSchema: async () => {
    await query(`
      ALTER TABLE users ADD COLUMN IF NOT EXISTS assignable_for_leads BOOLEAN DEFAULT FALSE;
    `);

    // Processing team activity log. Non-fatal so a failure here cannot stop the whole CRM starting.
    try {
      await query(`
        CREATE TABLE IF NOT EXISTS processing_activity_log (
          id SERIAL PRIMARY KEY,
          client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
          stage TEXT NOT NULL,
          contact_type TEXT,
          note TEXT,
          created_by INTEGER,
          created_by_name TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ,
          updated_by_name TEXT
        )
      `);
      await query(`
        CREATE INDEX IF NOT EXISTS idx_processing_log_client
          ON processing_activity_log(client_id, id DESC)
      `);
    } catch (err) {
      console.error('⚠️ Could not create processing_activity_log:', err.message);
    }

    // -----------------------------------------------------------------------
    // PERFORMANCE: Create all missing indexes.
    // Using CONCURRENTLY so existing queries aren't blocked during index build.
    // IF NOT EXISTS prevents re-creation on subsequent restarts.
    // -----------------------------------------------------------------------
    const indexStatements = [
      // leads table — most critical, touched by every page load
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_deleted_at
         ON leads(deleted_at)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_assigned_deleted
         ON leads(assigned_staff_id, deleted_at)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_status_deleted
         ON leads(status, deleted_at)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_created_at
         ON leads(created_at DESC)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_updated_at
         ON leads(updated_at DESC)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_follow_up_date
         ON leads(follow_up_date) WHERE deleted_at IS NULL`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_leads_email_lower
         ON leads(LOWER(TRIM(email))) WHERE deleted_at IS NULL`,
      // Composite for the viewType='new'/'follow_up' EXISTS subquery on comments
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_comments_lead_id
         ON comments(lead_id)`,
      // Notifications — used in lead access checks and dashboard assignedByMe
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_lead_id
         ON notifications(lead_id)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_user_id
         ON notifications(user_id)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_user_created
         ON notifications(user_id, created_at DESC)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_type_lead
         ON notifications(type, lead_id) WHERE type = 'lead_assigned'`,
      // Clients — used in dashboard and staff detail views
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_clients_assigned_staff_id
         ON clients(assigned_staff_id)`,
      `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_clients_processing_staff_id
         ON clients(processing_staff_id)`,
    ];

    for (const stmt of indexStatements) {
      try {
        // CONCURRENTLY cannot run inside a transaction — use pool directly
        await pool.query(stmt);
      } catch (err) {
        // Non-fatal: index may already exist or DB may not support CONCURRENTLY
        if (!err.message.includes('already exists')) {
          console.warn(`⚠️ Index creation skipped: ${err.message.substring(0, 100)}`);
        }
      }
    }
    console.log('✅ Database indexes verified/created.');
  },

  // Cleanup
  getLeadsMetrics: async (filter = {}) => {
    let whereClause = 'WHERE 1=1 AND deleted_at IS NULL';
    const params = [];
    let paramIndex = 1;

    if (filter.assigned_staff_ids && Array.isArray(filter.assigned_staff_ids)) {
      if (filter.include_unassigned) {
        whereClause += ` AND (assigned_staff_id = ANY($${paramIndex++}) OR assigned_staff_id IS NULL)`;
      } else {
        whereClause += ` AND assigned_staff_id = ANY($${paramIndex++})`;
      }
      params.push(filter.assigned_staff_ids);
    } else if (filter.assigned_staff_id !== undefined && filter.assigned_staff_id !== null) {
      if (filter.include_unassigned) {
        whereClause += ` AND (assigned_staff_id = $${paramIndex++} OR assigned_staff_id IS NULL)`;
      } else {
        whereClause += ` AND assigned_staff_id = $${paramIndex++}`;
      }
      params.push(Number(filter.assigned_staff_id));
    }

    // Status counts
    const statusResult = await query(`
      SELECT status, COUNT(*) as count 
      FROM leads 
      ${whereClause} 
      GROUP BY status
    `, params);

    // Follow-up metrics - include all follow-up statuses (Follow-up, Follow-up 1, 2, 3)
    const today = new Date().toISOString().split('T')[0];
    const followUpResult = await query(`
      SELECT 
        COUNT(*) FILTER (WHERE follow_up_date::date = $${paramIndex} AND status NOT IN ('Pending Lead', 'Closed', 'Closed / Rejected', 'Registration Completed')) as today_followups,
        COUNT(*) FILTER (WHERE follow_up_date::date < $${paramIndex} AND status NOT IN ('Pending Lead', 'Closed', 'Closed / Rejected', 'Registration Completed')) as due_followups
      FROM leads
      ${whereClause}
    `, [...params, today]);

    const metrics = {
      leadsByStatus: {},
      todayFollowups: parseInt(followUpResult.rows[0]?.today_followups || 0),
      dueFollowups: parseInt(followUpResult.rows[0]?.due_followups || 0),
      totalLeads: 0
    };

    statusResult.rows.forEach(row => {
      metrics.leadsByStatus[row.status] = parseInt(row.count);
      metrics.totalLeads += parseInt(row.count);
    });

    return metrics;
  },

  getStaffPerformance: async (accessibleIds = null) => {
    // -----------------------------------------------------------------------
    // PERFORMANCE FIX: Previously used 7 correlated subqueries per staff member
    // (O(N×7) DB calls). Now uses a single aggregated JOIN query — O(1).
    // -----------------------------------------------------------------------
    const params = [];
    let staffWhere = `(u.role != 'ADMIN' OR u.assignable_for_leads = TRUE OR u.email IN ('sneha@toniosenora.com', 'kripa@toniosenora.com', 'sreelakshmi@toniosenora.com')) AND u.email LIKE '%@toniosenora.com'`;

    if (accessibleIds) {
      params.push(accessibleIds);
      staffWhere += ` AND u.id = ANY($${params.length})`;
    }

    const result = await query(`
      SELECT
        u.id, u.name, u.email,
        -- All lead counts in one pass using FILTER — avoids correlated subqueries
        COUNT(l.id) FILTER (
          WHERE l.deleted_at IS NULL
        ) AS total_leads,
        COUNT(l.id) FILTER (
          WHERE l.deleted_at IS NULL AND l.status = 'New'
        ) AS new_leads,
        COUNT(l.id) FILTER (
          WHERE l.deleted_at IS NULL AND l.status = 'Follow-up'
        ) AS followup_leads,
        COUNT(l.id) FILTER (
          WHERE l.deleted_at IS NULL AND l.status = 'Prospect'
        ) AS prospect_leads,
        COUNT(l.id) FILTER (
          WHERE l.deleted_at IS NULL AND l.status = 'Pending Lead'
        ) AS pending_leads,
        COUNT(l.id) FILTER (
          WHERE l.deleted_at IS NULL
            AND l.excel_row_data IS NULL
            AND (l.source IS NULL OR TRIM(l.source) NOT ILIKE '%bulk import%')
        ) AS direct_leads,
        COUNT(l.id) FILTER (
          WHERE l.deleted_at IS NULL
            AND l.follow_up_date IS NOT NULL
            AND l.follow_up_date::date < CURRENT_DATE
            AND l.status NOT IN ('Pending Lead','Closed','Closed / Rejected','Registration Completed','Wrong Number','Not Interested','Not Eligible','Not Attending','Converted')
            AND COALESCE(NULLIF(TRIM(LOWER(l.follow_up_status)),''),'pending') NOT IN ('completed','skipped')
        ) AS unattended_leads,
        -- Clients in processing via a lateral subquery (one pass per user, not N subqueries)
        COALESCE(cp.clients_in_processing, 0) AS clients_in_processing
      FROM users u
      LEFT JOIN leads l ON l.assigned_staff_id = u.id
      LEFT JOIN LATERAL (
        SELECT COUNT(*) AS clients_in_processing
        FROM clients c
        WHERE c.assigned_staff_id = u.id AND c.processing_staff_id IS NOT NULL
      ) cp ON TRUE
      WHERE ${staffWhere}
      GROUP BY u.id, u.name, u.email, cp.clients_in_processing
      ORDER BY total_leads DESC, u.name ASC
    `, params);

    return result.rows.map(row => ({
      ...row,
      total_leads: parseInt(row.total_leads || 0),
      new_leads: parseInt(row.new_leads || 0),
      followup_leads: parseInt(row.followup_leads || 0),
      prospect_leads: parseInt(row.prospect_leads || 0),
      pending_leads: parseInt(row.pending_leads || 0),
      direct_leads: parseInt(row.direct_leads || 0),
      clients_in_processing: parseInt(row.clients_in_processing || 0),
      unattended_leads: parseInt(row.unattended_leads || 0)
    }));
  },

  end: async () => {
    await pool.end();
  },
  pool: pool // Expose the raw connection pool for transaction support
};

module.exports = database;
