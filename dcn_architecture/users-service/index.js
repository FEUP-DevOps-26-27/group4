// Placeholder. Replace with your bundled Express app: exports.handler = serverless(app)
exports.handler = async () => ({
  statusCode: 501,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ error: 'Users service not deployed yet' }),
});


