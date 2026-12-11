const client = require('prom-client');

const register = new client.Registry();
register.setDefaultLabels({ service: 'users' });
client.collectDefaultMetrics({ register });

const httpRequestsTotal = new client.Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests handled by the users service',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
});

const httpRequestErrorsTotal = new client.Counter({
  name: 'http_request_errors_total',
  help: 'Total number of failed HTTP requests (4xx and 5xx)',
  labelNames: ['method', 'route', 'status_code', 'error_class'],
  registers: [register],
});

const httpRequestDurationSeconds = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request latency in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [register],
});

function metricsMiddleware(req, res, next) {
  if (req.path === '/metrics' || req.path === '/users/metrics') return next();

  const start = process.hrtime.bigint();

  res.on('finish', () => {
    const durationSec = Number(process.hrtime.bigint() - start) / 1e9;
    const route = req.route ? req.route.path : 'unmatched';
    const statusCode = String(res.statusCode);
    const labels = { method: req.method, route, status_code: statusCode };

    httpRequestsTotal.inc(labels);
    httpRequestDurationSeconds.observe(labels, durationSec);

    if (res.statusCode >= 400) {
      httpRequestErrorsTotal.inc({
        ...labels,
        error_class: res.statusCode >= 500 ? '5xx' : '4xx',
      });
    }
  });

  return next();
}

async function metricsHandler(_req, res) {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
}

module.exports = { metricsMiddleware, metricsHandler };