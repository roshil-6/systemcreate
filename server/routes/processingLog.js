const express = require('express');
const db = require('../config/database');
const { normalizeDialCode } = require('../utils/dialCode');
const { authenticate } = require('../middleware/auth');
const { getProcessingLogAccess, getProcessingTeam } = require('../utils/processingLogAccess');

const router = express.Router();

// Sets req.scopeId: null = sees everything (Kripa, Rojisha); a user id = only that person's
// own clients and own entries. Every query below must apply it.
router.use(authenticate, async (req, res, next) => {
  try {
    const access = await getProcessingLogAccess(req.user);
    if (!access) return res.status(403).json({ error: 'Only the processing team can access the activity log' });
    req.scopeId = access === 'all' ? null : req.user.id;
    next();
  } catch (error) {
    fail(res, 'access check', error);
  }
});

const CONTACT_TYPES = ['Talked to client', 'No answer', 'Message sent', 'Email sent', 'Documents received'];
const MAX_NOTE = 5000;
const MAX_STAGE = 100;

const DETAIL_FIELDS = [
  'name', 'phone_country_code', 'phone_number', 'whatsapp_country_code', 'whatsapp_number', 'email',
  'age', 'occupation', 'qualification', 'year_of_experience', 'target_country', 'residing_country',
  'program', 'assessment_authority', 'occupation_mapped',
];
const DETAIL_COLS = DETAIL_FIELDS.map((f) => `c.${f}`).join(', ');

const parseId = (value) => (/^\d{1,9}$/.test(String(value)) ? Number(value) : null);

const fail = (res, label, error) => {
  console.error(`Processing log: ${label} error:`, error);
  res.status(500).json({ error: 'Server error' });
};

/** Validates an update. Returns { error } or { entry }. */
function parseEntry(body) {
  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const stage = clean(body?.stage);
  const contact = clean(body?.contact_type);
  const note = clean(body?.note);
  if (!stage) return { error: 'Please enter the current stage' };
  if (stage.length > MAX_STAGE) return { error: `Stage must be ${MAX_STAGE} characters or less` };
  if (contact && !CONTACT_TYPES.includes(contact)) return { error: 'Invalid contact type' };
  if (note.length > MAX_NOTE) return { error: `Note must be ${MAX_NOTE} characters or less` };
  return { entry: { stage, contact_type: contact || null, note: note || null } };
}

/** The client if this user may work on it, otherwise undefined. */
async function findClient(clientId, scopeId) {
  const result = await db.query(
    `SELECT c.id, ${DETAIL_COLS}, c.created_at, c.processing_staff_id, TRIM(u.name) AS handled_by,
            COALESCE(
              (SELECT p.stage FROM processing_activity_log p WHERE p.client_id = c.id ORDER BY p.id DESC LIMIT 1),
              c.processing_status
            ) AS current_stage
       FROM clients c
       LEFT JOIN users u ON u.id = c.processing_staff_id
      WHERE c.id = $1 AND ($2::int IS NULL OR c.processing_staff_id = $2::int)`,
    [clientId, scopeId]
  );
  return result.rows[0];
}

// Clients with their current stage and the latest update this user is allowed to see
router.get('/clients', async (req, res) => {
  try {
    const result = await db.query(`
      SELECT c.id, c.name, c.phone_country_code, c.phone_number, c.email, c.target_country,
             TRIM(u.name) AS handled_by,
             COALESCE(s.stage, c.processing_status) AS current_stage,
             l.contact_type AS last_contact_type, l.note AS last_note,
             l.created_at AS last_update_at, l.created_by_name AS last_update_by
        FROM clients c
        LEFT JOIN users u ON u.id = c.processing_staff_id
        LEFT JOIN LATERAL (
          SELECT p.stage FROM processing_activity_log p WHERE p.client_id = c.id ORDER BY p.id DESC LIMIT 1
        ) s ON TRUE
        LEFT JOIN LATERAL (
          SELECT * FROM processing_activity_log p
           WHERE p.client_id = c.id AND ($1::int IS NULL OR p.created_by = $1::int)
           ORDER BY p.id DESC LIMIT 1
        ) l ON TRUE
       WHERE $1::int IS NULL OR c.processing_staff_id = $1::int
       ORDER BY l.created_at DESC NULLS LAST, c.created_at DESC, c.id DESC
    `, [req.scopeId]);
    res.json(result.rows);
  } catch (error) {
    fail(res, 'list clients', error);
  }
});

// One client: basic details + history this user is allowed to see (newest first)
router.get('/clients/:clientId', async (req, res) => {
  try {
    const clientId = parseId(req.params.clientId);
    if (!clientId) return res.status(400).json({ error: 'Invalid client' });
    const client = await findClient(clientId, req.scopeId);
    if (!client) return res.status(404).json({ error: 'Client not found' });
    const entries = await db.query(
      `SELECT * FROM processing_activity_log
        WHERE client_id = $1 AND ($2::int IS NULL OR created_by = $2::int)
        ORDER BY id DESC`,
      [clientId, req.scopeId]
    );
    res.json({ client, entries: entries.rows });
  } catch (error) {
    fail(res, 'get client', error);
  }
});

router.put('/clients/:clientId', async (req, res) => {
  try {
    const clientId = parseId(req.params.clientId);
    if (!clientId) return res.status(400).json({ error: 'Invalid client' });

    const updates = {};
    for (const field of DETAIL_FIELDS) {
      const value = req.body?.[field];
      if (value === undefined) continue;
      if (value !== null && typeof value !== 'string') return res.status(400).json({ error: `Invalid ${field}` });
      updates[field] = (value || '').trim() || null;
    }
    if (updates.name === null) return res.status(400).json({ error: 'Name is required' });
    if (updates.phone_number === null) return res.status(400).json({ error: 'Phone number is required' });
    for (const field of ['phone_country_code', 'whatsapp_country_code']) {
      if (updates[field]) updates[field] = normalizeDialCode(updates[field]);
    }

    if (!(await findClient(clientId, req.scopeId))) return res.status(404).json({ error: 'Client not found' });
    await db.updateClient(clientId, updates);
    res.json({ success: true });
  } catch (error) {
    fail(res, 'update client', error);
  }
});

const requireManager = (req, res, next) =>
  req.scopeId === null ? next() : res.status(403).json({ error: 'Only Kripa and Rojisha can assign clients' });

router.get('/team', requireManager, async (req, res) => {
  try {
    res.json(await getProcessingTeam());
  } catch (error) {
    fail(res, 'list team', error);
  }
});

// Give a client to another processing team member
router.put('/clients/:clientId/handler', requireManager, async (req, res) => {
  try {
    const clientId = parseId(req.params.clientId);
    const staffId = parseId(req.body?.staff_id);
    if (!clientId || !staffId) return res.status(400).json({ error: 'Invalid client or team member' });
    const member = (await getProcessingTeam()).find((m) => m.id === staffId);
    if (!member) return res.status(400).json({ error: 'That person is not in the processing team' });
    const client = await findClient(clientId, req.scopeId);
    if (!client) return res.status(404).json({ error: 'Client not found' });

    if (client.processing_staff_id !== staffId) {
      await db.updateClient(clientId, { processing_staff_id: staffId });
      if (staffId !== req.user.id) {
        try {
          await db.createNotification({
            user_id: staffId,
            client_id: clientId,
            type: 'client_assigned_processing',
            message: `Client "${client.name}" has been assigned to you for processing`,
            created_by: req.user.id,
          });
        } catch (error) {
          console.error('Processing log: assignment notification failed:', error.message);
        }
      }
    }
    res.json({ success: true, handled_by: member.name });
  } catch (error) {
    fail(res, 'assign client', error);
  }
});

router.post('/clients/:clientId/entries', async (req, res) => {
  try {
    const clientId = parseId(req.params.clientId);
    if (!clientId) return res.status(400).json({ error: 'Invalid client' });
    const { error, entry } = parseEntry(req.body);
    if (error) return res.status(400).json({ error });

    // INSERT ... SELECT so nothing is written if the client is missing or not theirs
    const result = await db.query(
      `INSERT INTO processing_activity_log (client_id, stage, contact_type, note, created_by, created_by_name)
       SELECT c.id, $2, $3, $4, $5, $6 FROM clients c
        WHERE c.id = $1 AND ($7::int IS NULL OR c.processing_staff_id = $7::int)
       RETURNING *`,
      [clientId, entry.stage, entry.contact_type, entry.note, req.user.id, req.user.name, req.scopeId]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Client not found' });
    res.status(201).json(result.rows[0]);
  } catch (error) {
    fail(res, 'add entry', error);
  }
});

// Kripa and Rojisha can correct any entry; others only their own, while the client is still theirs.
// The original author and time are kept.
router.put('/entries/:id', async (req, res) => {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid entry' });
    const { error, entry } = parseEntry(req.body);
    if (error) return res.status(400).json({ error });

    const result = await db.query(
      `UPDATE processing_activity_log
          SET stage = $2, contact_type = $3, note = $4, updated_at = now(), updated_by_name = $5
        WHERE id = $1
          AND ($6::int IS NULL OR (created_by = $6::int AND EXISTS (
            SELECT 1 FROM clients c WHERE c.id = client_id AND c.processing_staff_id = $6::int)))
        RETURNING *`,
      [id, entry.stage, entry.contact_type, entry.note, req.user.name, req.scopeId]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Entry not found' });
    res.json(result.rows[0]);
  } catch (error) {
    fail(res, 'edit entry', error);
  }
});

module.exports = router;
