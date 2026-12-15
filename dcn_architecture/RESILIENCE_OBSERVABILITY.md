# Resilience and observability (local demo)

This guide describes what is **implemented in this repository**, how to start it, and how to demonstrate it. 

## 1. Start the complete local stack

Prerequisites: Docker Desktop and Node.js 22+.

From the repository root:

```bash
node dcn_architecture/scripts/init-secrets.mjs   # once: local passwords in dcn_architecture/.secrets/
docker compose up --build -d
docker compose ps
```

This starts the API gateway, Users Service, PostgreSQL, RabbitMQ, Prometheus, Grafana, Loki, Promtail and Adminer.


## 2. Resilience patterns

The resilience demonstrations below run in the **local Docker Compose stack**. They are implemented in the local gateway and local RabbitMQ configuration; they are **not features of the deployed AWS API Gateway**.

### Pattern 1 — upstream timeout and circuit breaker

**Failure protected against:** a dependency that becomes slow or unavailable. The timeout bounds how long the gateway waits for an upstream; the circuit breaker stops repeatedly forwarding requests to a dependency that continues to fail.

**Implementation:** `local-gateway/server.js`.

- `UPSTREAM_TIMEOUT_MS` defaults to **3,000 ms**. If the upstream has not responded in time, the gateway terminates the upstream request and returns `504 Gateway Timeout` (provided the response has not already started).
- A separate in-memory circuit breaker is maintained per upstream.
- After **3 consecutive counted failures** (`CB_FAILURE_THRESHOLD`, default `3`), the breaker transitions from `CLOSED` to `OPEN`.
- While `OPEN`, requests fail immediately with `503` and `X-Circuit-Breaker: OPEN`.
- After **15 seconds** (`CB_COOLDOWN_MS`, default `15000`), one request is admitted as a `HALF_OPEN` probe. A successful probe closes/resets the breaker; a failed probe opens it again.
- Upstream `5xx` responses, connection errors and timeouts count as failures. Ordinary `4xx` responses do not.

**Demo (PowerShell, Users upstream):**

1. Start the stack and confirm `docker compose ps` shows `users` and `gateway` running. First make a successful login with a valid test account to establish the healthy `200` response.
2. Pause the Users container so requests cannot complete:
   ```powershell
   docker compose pause users
   ```
3. Send login requests through the gateway. Each request should time out after approximately three seconds and return `504`:
   ```bash
   
     curl.exe -i -X POST http://localhost:8080/users/login -H "Content-Type: application/json" -d "{\"email\":\"nobody@example.test\",\"password\":\"not-a-real-password\"}"
   
   ```
4. Send 2 more login request. Once the failure threshold has been reached, it should fail fast with `503` and `X-Circuit-Breaker: OPEN`.
5. Resume Users:
   ```powershell
   docker compose unpause users
   ```
6. Wait after the breaker opened, then send another request. It is the `HALF_OPEN` probe. With Users healthy, the breaker should close and subsequent requests should be forwarded normally. Use a valid account if you want to demonstrate a successful `200` login rather than merely a healthy upstream response.


### Pattern 2 — RabbitMQ backpressure and bulkhead isolation

**Failure protected against:** a consumer queue receiving messages faster than it can process them. Without a queue limit, backlog can grow and consume broker resources; without isolation, congestion in one group's queue can affect unrelated groups.

**Implementation:** the local RabbitMQ policies and topology from `scripts/broker-setup.mjs` (loaded into the local broker by its `broker-init` container), exercised by `scripts/test/broker-backpressure.mjs`. The script temporarily changes the `dcn-g1-reviews` policy to a configurable queue limit with `overflow=reject-publish`, publishes test messages to a G1 queue and a G3 queue, verifies the G1 limit and G3 delivery, and then deletes its temporary queues and restores the original policy.

**Demo:** run this from the repository root while the local broker is running:

```bash
node dcn_architecture/scripts/test/broker-backpressure.mjs --limit 5
```

Expected result:
- The G1 demo queue (`g1.demo.backpressure`) holds no more than **5** messages; the extra publishes are rejected by RabbitMQ (`reject-publish`).
- The G3 demo queue (`g3.ticketing.demo`) accepts and delivers all **7** messages (the limit plus two), unaffected by the G1 queue limit.
- The script prints individual checks and finishes with `RESULT: OK` when they pass.

The script uses the local RabbitMQ Management API at `http://localhost:15672` and the local admin credentials by default. It temporarily modifies the `dcn-g1-reviews` policy, creates two disposable demo queues, and cleans them up/restores the policy in its cleanup step. 


## 3. Metrics — Prometheus and Grafana

### Metrics exposed

Both the Users Service and local gateway expose `GET /metrics` in Prometheus text format. They collect:
- `http_requests_total`: total requests, labelled by method, route and status code;
- `http_errors_total`: responses with status `4xx` or `5xx`;
- `http_request_duration_seconds`: request latency histogram, used to calculate p95;
- Node.js process/runtime metrics from `prom-client`.

The Users Service uses the `service="users"` default label. The gateway uses `service="gateway"`. Route labels use route patterns (or `unmatched`) rather than arbitrary request paths, avoiding unbounded label cardinality.

Prometheus configuration is committed at `observability/prometheus/prometheus.yml`. It scrapes:
- `users:3000/metrics`;
- `gateway:8080/metrics`;
- `users-direct:3000/metrics` with the local `X-Service-Key` header, because that endpoint emulates the protected AWS Function URL.

`users` and `users-direct` are two local entry points to the same Users Service code/database, not two independent business microservices.

### Dashboards

Grafana provisions the committed dashboards automatically:
- **Users Service Metrics** (`observability/grafana/dashboards/users-service.json`): request rate, error rate and p95 latency grouped by service.
- **DCN Overview** (`observability/grafana/dashboards/dcn-overview.json`): request rate, error rate and p95 latency grouped by scrape job.

Open `http://localhost:3001`, sign in with `admin` and the password in `dcn_architecture/.secrets/grafana_admin_password`, and open **Dashboards**. The dashboards refresh every five seconds.

### Demo: make the panels move

1. Open Grafana and the Users Service Metrics dashboard.
2. Generate successful traffic:
   ```bash
   curl.exe -i http://localhost:8080/.well-known/jwks.json
   ```
3. Generate an error response:
   ```bash
   curl.exe -i -X POST http://localhost:8080/users/login -H "Content-Type: application/json" -d "{\"email\":\"nobody@example.test\",\"password\":\"not-a-real-password\"}"
   ```
   With the Users Service running, this should produce an authentication failure (`401`) and increment the error counter.

4. For raw metrics, open `http://localhost:9090/targets` and confirm the configured scrape targets are **UP**.


## 4. Logs and request tracing — Loki

**Operator question answered:** “Which component handled this request, and where did it fail?”

The gateway creates or validates an `X-Correlation-ID`, forwards it to the Users Service, and returns it to the caller. The gateway and Users Service write one JSON log line per request to stdout with the correlation ID, HTTP method/path, status and duration. The gateway also records upstream/error context. Promtail discovers containers belonging to this Compose project and ships their stdout to Loki.

Configuration:
- `observability/promtail/promtail-config.yml`: Docker discovery, JSON parsing and labels;
- `observability/loki/loki-config.yml`: local single-node Loki filesystem storage;
- Grafana Loki datasource: `observability/grafana/provisioning/datasources/loki.yml`.

### Demo: trace a request

1. Send a request with a known correlation ID:
   ```bash
   curl.exe -i http://localhost:8080/.well-known/jwks.json -H "X-Correlation-ID: demo-trace-001"
   ```
2. Open Grafana → **Explore** → select **Loki**.
3. Run:
   ```logql
   {service=~"gateway|users.*"} |= "demo-trace-001"
   ```
4. Show the gateway and Users Service log lines sharing demo-trace-001 ("level": "info", "status": 200, and "durationMs").
5. Repeat with a failing login request using a new correlation ID:
   ```bash
   curl.exe -i -X POST http://localhost:8080/users/login -H "Content-Type: application/json" -H "X-Correlation-ID: demo-trace-002" -d "{\"email\":\"nobody@example.test\",\"password\":\"not-a-real-password\"}"
   ```
6. In Grafana → Explore → Loki, run:
   ```logql
   {service=~"gateway|users.*"} |= "demo-trace-002"
   ```
7. Expand both the gateway and users log lines sharing demo-trace-002 to show the warning/error status ("level": "warn", "status": 401) and "durationMs" across both services.

**NOTE:** To search all requests it can just be used:
 ```logql
   {service=~"gateway|users.*"}
   ```


## 5. Repository pointers

| Concern | Files |
|---|---|
| Timeout and circuit breaker | `dcn_architecture/local-gateway/server.js` |
| Users request metrics and structured logs | `dcn_architecture/users-service/src/metrics.js` |
| Gateway metrics and structured logs | `dcn_architecture/local-gateway/server.js` |
| Prometheus scrape targets | `dcn_architecture/observability/prometheus/prometheus.yml` |
| Grafana dashboards | `dcn_architecture/observability/grafana/dashboards/` |
| Loki and Promtail | `dcn_architecture/observability/loki/`, `dcn_architecture/observability/promtail/` |
| Local stack | `dcn_architecture/compose.yaml`, `dcn_architecture/local-broker/compose.yaml` |
| Broker exchange/permissions | `dcn_architecture/scripts/broker-setup.mjs` (local: `dcn_architecture/local-broker/compose.yaml`) |
