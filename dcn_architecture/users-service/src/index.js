const serverless = require('serverless-http');
const app = require('./app');
const { db } = require('./lib');

const handleHttp = serverless(app);

exports.handler = async (event, context) => {
  // Admin bootstrap, only reachable with lambda:InvokeFunction IAM permission (not over HTTP):
  // aws lambda invoke --function-name <fn> --cli-binary-format raw-in-base64-out \
  //   --payload '{"task":"grantRole","email":"me@mail.com","roles":["admin"]}' out.json
  if (event && event.task === 'grantRole') {
    const pool = await db();
    const { rows } = await pool.query(
      'UPDATE users SET roles = $2, updated_at = now() WHERE lower(email) = lower($1) RETURNING user_id, email, roles',
      [event.email, event.roles],
    );
    return rows[0] || { error: 'user not found' };
  }
  return handleHttp(event, context);
};