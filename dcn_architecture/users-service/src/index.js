const serverless = require('serverless-http');
const app = require('./app');
const { db, audit, transaction, ROLES, normalizeRoles } = require('./lib');

const handleHttp = serverless(app);

/**
 * Admin bootstrap and break-glass access. Reachable only by invoking the Lambda directly, which needs
 * the lambda:InvokeFunction IAM permission on this function: it is not reachable over HTTP.
 * Used by scripts/make-admin.sh. Payload:
 *   { "task": "grantRole", "email": "me@mail.com", "add": ["admin"] }          add roles
 *   { "task": "grantRole", "email": "me@mail.com", "remove": ["venue-manager"] } remove roles
 *   { "task": "grantRole", "email": "me@mail.com", "roles": ["admin"] }        set exactly (client is kept)
 *   add "enable": true to also reactivate a suspended account.
 */
async function grantRole(event) {
  const list = (v) => v === undefined || (Array.isArray(v) && v.every((r) => ROLES.includes(r)));
  if (typeof event.email !== 'string' || !event.email) return { error: 'email is required' };
  if (!list(event.roles) || !list(event.add) || !list(event.remove)) {
    return { error: `roles, add and remove must be lists of: ${ROLES.join(', ')}` };
  }
  if (event.roles === undefined && event.add === undefined && event.remove === undefined && !event.enable) {
    return { error: 'nothing to do: give roles, add, remove or enable' };
  }
  const pool = await db();
  return transaction(pool, async (c) => {
    const { rows: [user] } = await c.query('SELECT * FROM users WHERE lower(email) = lower($1) FOR UPDATE', [event.email]);
    if (!user) return { error: 'user not found' };
    let roles = event.roles ?? user.roles;
    if (event.add) roles = [...roles, ...event.add];
    if (event.remove) roles = roles.filter((r) => !event.remove.includes(r));
    roles = normalizeRoles(roles);
    const disabled = event.enable ? false : user.disabled;
    const { rows: [updated] } = await c.query(
      'UPDATE users SET roles = $2, disabled = $3, updated_at = now() WHERE user_id = $1 RETURNING *',
      [user.user_id, roles, disabled],
    );
    await audit(c, {
      action: 'system.roles_granted', target: updated,
      details: { before: user.roles, after: roles, ...(user.disabled !== disabled && { reenabled: true }), via: 'lambda invoke (IAM)' },
    });
    return { user_id: updated.user_id, email: updated.email, before: user.roles, roles, disabled };
  });
}

exports.handler = async (event, context) => {
  if (event && event.task === 'grantRole') return grantRole(event);
  return handleHttp(event, context);
};
