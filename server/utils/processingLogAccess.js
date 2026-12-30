const db = require('../config/database');

// These two see and edit every client's processing log.
const MANAGER_EMAILS = ['kripa@toniosenora.com', 'rojishahead@toniosenora.com'];

// Processing team members (they can be given clients) whose CRM role is not PROCESSING.
// Sneha Rigin is recognised by the clients she is already processing. Rojisha oversees the team only.
const TEAM_EMAILS = ['kripa@toniosenora.com', 'assessment1@toniosenora.com'];

/**
 * 'all'  — Kripa and Rojisha: every client, every entry
 * 'own'  — processing team: only clients they are processing, and only entries they wrote
 * null   — everyone else, including other admins and HR
 * Team = TEAM_EMAILS, PROCESSING role, or anyone currently processing at least one client.
 */
async function getProcessingLogAccess(user) {
  const email = (user?.email || '').toLowerCase().trim();
  if (MANAGER_EMAILS.includes(email)) return 'all';
  if (TEAM_EMAILS.includes(email)) return 'own';
  if (String(user?.role || '').toUpperCase() === 'PROCESSING') return 'own';
  const result = await db.query('SELECT 1 FROM clients WHERE processing_staff_id = $1 LIMIT 1', [user.id]);
  return result.rows.length > 0 ? 'own' : null;
}

/** People a client can be assigned to in the processing log. */
async function getProcessingTeam() {
  const result = await db.query(
    `SELECT u.id, TRIM(u.name) AS name FROM users u
      WHERE LOWER(TRIM(u.email)) = ANY($1::text[])
         OR UPPER(u.role) = 'PROCESSING'
         OR EXISTS (SELECT 1 FROM clients c WHERE c.processing_staff_id = u.id)
      ORDER BY 2`,
    [TEAM_EMAILS]
  );
  return result.rows;
}

/** For login responses: a failure here must never stop someone signing in. */
async function getProcessingLogAccessSafe(user) {
  try {
    return await getProcessingLogAccess(user);
  } catch (error) {
    console.error('Processing log access check failed:', error.message);
    return null;
  }
}

module.exports = { getProcessingTeam, getProcessingLogAccess, getProcessingLogAccessSafe };
