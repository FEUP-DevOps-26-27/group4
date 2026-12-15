# Gestão de segredos locais: plano de implementação

> **Superseded on 2026-12-15:** the secrets are now variables in `dcn_architecture/.env`, not files in `.secrets/`. See the root README.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Nenhuma password, chave de serviço ou credencial de admin fica escrita no repositório. Cada máquina gera os seus próprios segredos aleatórios num diretório ignorado pelo git, e os contentores recebem-nos como ficheiros (Docker Compose `secrets:`), não como variáveis de ambiente.

**Architecture:** Um script Node (`init-secrets.mjs`) cria `dcn_architecture/.secrets/<nome>` com valores aleatórios, sem nunca reescrever um que já exista. O Compose declara cada ficheiro em `secrets:` (fonte `file:`), e cada serviço lê `/run/secrets/<nome>` pelos mecanismos `*_FILE` que já suporta (Postgres, Grafana, Prometheus) ou por um helper novo (`readSecret` no Users service). O broker deixa de ter `definitions.json` no git: um contentor `broker-init` gera-o a cada arranque a partir dos segredos, num volume que o RabbitMQ lê. O lado AWS (SSM SecureString, parâmetros `noEcho`, OIDC no deploy) já está bem e não muda.

**Tech Stack:** Docker Compose v2 (testado com v5.6.1), Node 22 (`node:test`, `node:crypto`), Jest (Users service), RabbitMQ 3.13, Postgres 16, Grafana 13, Prometheus 3.

**Spec:** a linha "Failing: secrets (plaintext local passwords and an incomplete `.env.example`)" do documento `rubric-verdict.md` (tabela 2, Implementation) e o inventário abaixo.

## Decisão por tomar antes de começar

O documento sugere a variante A. Este plano está escrito para a variante B. As Tasks 1, 3 e 5 servem às duas; muda sobretudo a Task 2 (de onde vêm os valores) e a Task 4 (como chegam aos contentores).

| | A: `${VAR}` + `.env` (o que o documento pede) | B: ficheiros gerados + Compose `secrets:` (este plano) |
|---|---|---|
| Onde ficam os valores | `.env` (ignorado), copiado de um `.env.example` completo com os nomes e valores vazios | `dcn_architecture/.secrets/*`, gerados por `init-secrets.mjs` |
| Arranque de um clone novo | `cp .env.example .env`, preencher, `docker compose up` | `node …/init-secrets.mjs`, `docker compose up` (precisa de Node no anfitrião) |
| Falha se faltar um valor | Sim, logo no `config`, com `${VAR:?mensagem}` | **Não sozinho** (testado: o Compose arranca e o contentor falha ao ler). Precisa do serviço `secrets-check` da Task 4 |
| Visível em `docker inspect` | Sim (variáveis de ambiente) | Não |
| Prometheus e broker | Precisam na mesma de ficheiro / gerador: o Prometheus só aceita a chave por ficheiro ou literal, e o `definitions.json` não interpola variáveis | Igual |

Custos comuns às duas, a combinar com os outros grupos: deixa de ser "Needs Docker only" com um único comando (hoje o documento dá ✅ a isso); o `README.md` da raiz (linhas 19–21, 48–49) publica `local-<user>-password` e `local-dev-service-key` como contrato para os outros grupos, que deixa de valer; e `local-broker/` deixa de ser autónomo (precisa dos segredos de `dcn_architecture/`), o que complica o compose integrado.

## Inventário (verificado em `origin/main` 746f29a)

| Onde | Segredo em texto simples |
|---|---|
| `dcn_architecture/compose.yaml:23-24,36` | `DB_PASSWORD`, `SERVICE_KEY`, `POSTGRES_PASSWORD` |
| `dcn_architecture/compose.yaml:160-161` | Grafana `admin` / `admin` (confirmado: `admin:admin` entra) |
| `dcn_architecture/local-broker/definitions.json` | admin do broker + 5 passwords de grupo (`local-<user>-password`) |
| `dcn_architecture/scripts/broker-setup.mjs:6,95-96` | as mesmas passwords, no gerador do ficheiro acima |
| `dcn_architecture/observability/prometheus/prometheus.yml:28` | `X-Service-Key` |
| `dcn_architecture/scripts/test/broker-backpressure.mjs:15,22` | admin do broker por omissão (é o teste do padrão de resiliência 2) |
| `README.md:19-21,48-49,198`, `dcn_architecture/README.md:38-42`, `local-broker/README.md:17,23-27` | as mesmas, documentadas |
| `dcn_architecture/.env.example` | incompleto, e com `AWS_REGION='na-west-1'` (região que não existe) |
| raiz do repo | **não tem `.gitignore`**: um `.env` criado na raiz seria commitável |
| Prometheus `9090` e Grafana `3001` | publicados em `0.0.0.0`, ao contrário dos outros serviços (`127.0.0.1`) |

Fora de âmbito, de propósito: as contas demo de `frontend/src/lib/mock.ts` (só existem no modo mock, dentro do browser) e as chaves de teste em `users-service/test/` (fixtures).

## Global Constraints

- Nomes dos ficheiros em `dcn_architecture/.secrets/`, exatamente: `db_password`, `service_key`, `grafana_admin_password`, `mq_admin_password`, `mq_g1-reviews`, `mq_g2-events`, `mq_g3-ticketing`, `mq_g3-billing`, `mq_g5-places`.
- Valor gerado: `randomBytes(24).toString('base64url')` (32 caracteres, sem `\n` final). Modo `0o644`: os contentores correm como utilizadores não-root (Grafana 472, Prometheus `nobody`, RabbitMQ `rabbitmq`) e em Linux o bind mount mantém as permissões do anfitrião.
- `init-secrets.mjs` nunca reescreve um ficheiro que já existe e não está vazio, e nunca imprime valores, só nomes.
- O caminho AWS (`env.SSM_DB_PASSWORD` definido → `fromSsm()`) não muda de comportamento.
- `docker compose up` tem de funcionar tanto a partir da raiz como de `dcn_architecture/`.
- A password da base de dados e a do admin do broker passam a ser diferentes (hoje são ambas `local-dev-password`).

## Review Focus

1. **Volume `db-data` antigo:** o Postgres só lê `POSTGRES_PASSWORD_FILE` quando inicializa um volume vazio. Quem já tem dados fica com a password antiga e o Users service falha com `password authentication failed`. É preciso `docker compose down -v` uma vez; a Task 5 põe isto no README e a Task 4 verifica-o.
2. **Ficheiro editado à mão com `\n` ou `\r\n` final (Windows):** `readSecret` e o gerador de definições cortam espaços no fim; o teste da Task 1 cobre `"abc\r\n"`.
3. **`.secrets/` em falta:** testado com Compose v5.6.1: com `secrets: s: file: ./.secrets/s` e o ficheiro em falta, `docker compose config --quiet` sai com 0 e `up` arranca o contentor, que só depois falha a ler `/run/secrets/s`. Por isso a Task 4 acrescenta um serviço `secrets-check` de que os outros dependem, com uma mensagem que diz para correr `init-secrets`.
4. **Arrancar a partir de `dcn_architecture/` em vez da raiz:** os caminhos `file:` são relativos ao ficheiro compose, por isso os dois funcionam. A Task 4 verifica os dois.
5. **Correr `init-secrets` duas vezes:** a segunda execução não pode mudar nenhum valor (senão a base de dados deixa de aceitar a password). O teste da Task 2 cobre isto.

---

### Task 1: `readSecret` no Users service

**Files:**
- Modify: `dcn_architecture/users-service/src/lib.js` (`fromLocalEnv`, `module.exports`)
- Test: `dcn_architecture/users-service/test/lib.test.js`

**Interfaces:**
- Produces: `readSecret(name: string, source = process.env): string | undefined`, exportada em `module.exports`. Se `source[name + '_FILE']` existir, devolve o conteúdo desse ficheiro com `trimEnd()`; senão devolve `source[name]`. `fromLocalEnv()` passa a usar `readSecret('DB_PASSWORD')` e `readSecret('SERVICE_KEY')`, e a mensagem de erro diz `Missing ${n} or ${n}_FILE`.

- [ ] **Step 1: Escrever os testes que falham** (novo `describe('readSecret', …)` em `lib.test.js`, com ficheiros em `os.tmpdir()`)

```js
test('reads NAME_FILE and strips a trailing newline', () => {
  const f = path.join(os.tmpdir(), `secret-${process.pid}`);
  fs.writeFileSync(f, 'abc\r\n');
  expect(readSecret('DB_PASSWORD', { DB_PASSWORD_FILE: f })).toBe('abc');
});
test('NAME_FILE wins over NAME', () => { /* ambos definidos → valor do ficheiro */ });
test('falls back to NAME', () => expect(readSecret('X', { X: 'v' })).toBe('v'));
test('missing both is undefined', () => expect(readSecret('X', {})).toBeUndefined());
test('NAME_FILE pointing at a missing file throws, naming the file', () => {
  expect(() => readSecret('X', { X_FILE: '/nope/x' })).toThrow('/nope/x');
});
```

- [ ] **Step 2:** `cd dcn_architecture/users-service && npx jest test/lib.test.js -t readSecret` → FAIL (`readSecret is not a function`).
- [ ] **Step 3:** Implementar `readSecret` e usá-lo em `fromLocalEnv` como descrito em Interfaces.
- [ ] **Step 4:** `npm run test:coverage` → PASS, cobertura ≥ 50%.
- [ ] **Step 5:** Commit `feat(users): read DB_PASSWORD and SERVICE_KEY from *_FILE`.

### Task 2: Gerador de segredos e ficheiros ignorados

**Files:**
- Create: `dcn_architecture/scripts/init-secrets.mjs`
- Create: `dcn_architecture/scripts/test/init-secrets.test.mjs`
- Create: `.gitignore` (raiz): `.env`, `.secrets/`
- Modify: `dcn_architecture/.gitignore`: acrescentar `.secrets/`
- Modify: `dcn_architecture/.env.example`

**Interfaces:**
- Produces: CLI `node dcn_architecture/scripts/init-secrets.mjs [--dir <path>]`. `--dir` por omissão é `dcn_architecture/.secrets` (resolvido a partir de `import.meta.url`, para funcionar de qualquer pasta). Para cada nome das Global Constraints: mantém o ficheiro se existir e não estiver vazio, senão cria-o. Imprime uma linha por nome (`created <nome>` / `kept <nome>`). Exporta `SECRET_NAMES` (array, pela ordem das Global Constraints) para a Task 3.

- [ ] **Step 1: Testes que falham** (`node:test`, cada um com `--dir` num `fs.mkdtempSync`, correndo o script com `execFileSync(process.execPath, [script, '--dir', d])`)
  - `creates all 9 files, 32 chars each, no trailing newline, matching /^[A-Za-z0-9_-]{32}$/`
  - `second run keeps every value` (ler tudo, correr outra vez, comparar)
  - `refills an empty file but keeps the others`
  - `never prints a secret value` (stdout não contém nenhum dos valores)
  - em Linux/macOS apenas: `files are mode 0o644`
- [ ] **Step 2:** `node --test dcn_architecture/scripts/test/init-secrets.test.mjs` → FAIL (script não existe).
- [ ] **Step 3:** Implementar o script; `.gitignore` da raiz e de `dcn_architecture`.
- [ ] **Step 4:** Reescrever `.env.example` com **todas** as variáveis que os ficheiros compose leem, todas opcionais e comentadas com o valor por omissão: `DB_HOST_PORT=55432`, `USERS_DIRECT_PORT=8082`, `ADMINER_PORT=8081`, `ALLOWED_ORIGINS`, `SIGNUP_LIMIT_PER_IP=20`, `G1_URL`, `G2_URL`, `G3_TICKETING_URL`, `G3_BILLING_URL`, `G5_URL`, `UPSTREAM_TIMEOUT_MS=3000`, `CB_FAILURE_THRESHOLD=3`, `CB_COOLDOWN_MS=15000`; e, para o CDK, `AWS_ACCOUNT` e `AWS_REGION=eu-north-1`. Uma linha a dizer que os segredos não vão aqui, vão para `.secrets/` (gerados pelo script). Se `UPSTREAM_TIMEOUT_MS`/`CB_*` ainda não passarem do compose para o gateway, acrescentá-los a `gateway.environment` com `${VAR:-default}`.
- [ ] **Step 5:** Testes → PASS. `git status` depois de correr o script sem `--dir` não mostra `.secrets/`.
- [ ] **Step 6:** Commit `feat: generate local secrets into an ignored .secrets folder`.

### Task 3: Definições do broker geradas no arranque

**Files:**
- Modify: `dcn_architecture/scripts/broker-setup.mjs` (modo `--export-definitions`, linhas 1-21 e 94-127)
- Modify: `dcn_architecture/local-broker/compose.yaml`, `dcn_architecture/local-broker/rabbitmq.conf`
- Modify: `dcn_architecture/scripts/test/broker-backpressure.mjs`: sem `BROKER_ADMIN_PASSWORD`, lê `dcn_architecture/.secrets/mq_admin_password`; tirar o default literal
- Delete: `dcn_architecture/local-broker/definitions.json`
- Create: `dcn_architecture/scripts/test/fixtures/broker-definitions.expected.json`: o `definitions.json` atual **sem os campos `password`** (senão volta a pôr as 6 passwords no git e o passo de regressão da Task 5 falha)
- Test: `dcn_architecture/scripts/test/broker-definitions.test.mjs`

**Interfaces:**
- Consumes: os nomes de ficheiro da Task 2 (`mq_admin_password`, `mq_<user>`).
- Produces: `node broker-setup.mjs --export-definitions <out> --secrets-dir <dir>`. Lê a password do admin de `<dir>/mq_admin_password` e a de cada grupo de `<dir>/mq_<user>` (com `trimEnd()`). Se faltar um ficheiro, sai com código ≠ 0 e uma mensagem com o caminho. Escreve `<out>` com modo `0o644`. Remove `LOCAL_ADMIN_PASSWORD` e `localPassword`. O modo `PASSWORD_STORE=local` (configurar um broker já a correr) passa a ler as mesmas pastas, com `--secrets-dir` obrigatório nesse modo.

- [ ] **Step 1: Testes que falham** (pasta temporária com os 6 ficheiros `mq_*`, correr o script como subprocesso)
  - `users[].password equal the files' contents, admin first with tag administrator`
  - `limits, permissions, exchanges and policies are unchanged` (o resultado, sem os campos `password`, é igual a `fixtures/broker-definitions.expected.json`)
  - `missing mq_g5-places exits non-zero and names the file`
- [ ] **Step 2:** `node --test dcn_architecture/scripts/test/broker-definitions.test.mjs` → FAIL.
- [ ] **Step 3:** Implementar. Em `local-broker/compose.yaml`: serviço `broker-init` (`image: node:22-alpine`, `command: node /app/broker-setup.mjs --export-definitions /out/definitions.json --secrets-dir /run/secrets`, monta `../scripts/broker-setup.mjs:/app/broker-setup.mjs:ro` e o volume `broker-defs:/out`, recebe os 6 segredos `mq_*`); `broker` monta `broker-defs:/etc/rabbitmq/defs:ro` e `depends_on: broker-init: condition: service_completed_successfully`. Em `rabbitmq.conf`: `load_definitions = /etc/rabbitmq/defs/definitions.json`. Bloco `secrets:` de topo neste ficheiro, com `file: ../.secrets/<nome>`.
- [ ] **Step 4:** Testes → PASS. Depois, com o broker a correr: `curl -u dcn_admin:$(cat dcn_architecture/.secrets/mq_admin_password) http://localhost:15672/api/whoami` → 200; com `local-dev-password` → 401.
- [ ] **Step 5:** Commit `feat(broker): build local definitions from generated secrets`.

### Task 4: Ligar os segredos no Compose

**Files:**
- Modify: `dcn_architecture/compose.yaml`
- Modify: `dcn_architecture/observability/prometheus/prometheus.yml`

**Interfaces:**
- Consumes: `readSecret` (Task 1), os ficheiros da Task 2.

- [ ] **Step 1:** Remover `x-local-secrets` e `POSTGRES_PASSWORD`. Bloco `secrets:` de topo com `db_password`, `service_key`, `grafana_admin_password` (`file: ./.secrets/<nome>`). Por serviço:
  - `db`: `POSTGRES_PASSWORD_FILE: /run/secrets/db_password`
  - `users` e `users-direct`: `DB_PASSWORD_FILE` e `SERVICE_KEY_FILE` em `/run/secrets/…`
  - `grafana`: `GF_SECURITY_ADMIN_PASSWORD__FILE: /run/secrets/grafana_admin_password`
  - `prometheus`: recebe `service_key`; em `prometheus.yml`, `X-Service-Key: files: ['/run/secrets/service_key']`
  - portas `9090` e `3001` passam a `127.0.0.1:…`, como as outras.
  - novo serviço `secrets-check` (`image: alpine:3`, recebe os 3 segredos deste ficheiro): `for f in /run/secrets/*; do [ -f "$f" ] && [ -s "$f" ] || { echo "Missing $f: run node dcn_architecture/scripts/init-secrets.mjs"; exit 1; }; done`. `db`, `users`, `users-direct`, `grafana` e `prometheus` têm `depends_on: secrets-check: condition: service_completed_successfully`. O `broker-init` da Task 3 faz o mesmo papel para os segredos `mq_*` (já sai com erro se faltar um).
- [ ] **Step 2: Verificar a falha rápida.** Com `.secrets` renomeado: `docker compose up -d` (na raiz) termina com `secrets-check` e `broker-init` em erro, os logs dizem `Missing … run node dcn_architecture/scripts/init-secrets.mjs`, e `db`/`broker` não arrancam. Repor.
- [ ] **Step 3: Verificar o arranque limpo**, a partir da raiz: `node dcn_architecture/scripts/init-secrets.mjs`, `docker compose down -v`, `docker compose up -d --build`. Esperado:
  - `docker compose ps`: todos `running`, `broker-init` `exited (0)`;
  - Prometheus `/api/v1/targets`: os 3 jobs `up`;
  - `GET http://localhost:8082/users?email=x@y.z` com `X-Service-Key: <service_key>` → 404, com `local-dev-service-key` → 401;
  - Grafana `/api/user` com `admin:admin` → 401, com a password gerada → 200;
  - `docker inspect dcn-g4-users-1 --format '{{.Config.Env}}'` não contém nenhum valor de `.secrets/`;
  - `git grep -nE 'local-dev-(password|service-key)|local-g[0-9][a-z-]*-password' -- dcn_architecture/*.yaml dcn_architecture/observability dcn_architecture/local-broker dcn_architecture/scripts` → nada.
- [ ] **Step 4:** Repetir `docker compose up -d` a partir de `dcn_architecture/` → mesmo resultado.
- [ ] **Step 5: Volume antigo (Review Focus 1).** Com um `db-data` criado pela versão anterior, os logs de `users` mostram `password authentication failed`. Confirmar que `docker compose down -v` resolve.
- [ ] **Step 6:** Commit `feat(compose): pass local secrets as files, bind Prometheus and Grafana to localhost`.

### Task 5: CI, proteção contra regressões e documentação

**Files:**
- Modify: `.github/workflows/ci.yml` (job `docker-build`, e um job `node-scripts`)
- Modify: `README.md`, `dcn_architecture/README.md`, `dcn_architecture/local-broker/README.md`, `dcn_architecture/RESILIENCE_OBSERVABILITY.md`, `dcn_architecture/scripts/broker-setup.sh` (comentários)

- [ ] **Step 1:** Em `docker-build`, antes do `config --quiet`: `node scripts/init-secrets.mjs`. Novo passo, no mesmo job: falhar se `git grep -nE 'local-dev-(password|service-key)|local-g[0-9][a-z-]*-password'` encontrar alguma coisa fora de `docs/` e de `.gitleaksignore`. Novo job `node-scripts`: `node --test dcn_architecture/scripts/test/*.test.mjs`.
- [ ] **Step 2:** READMEs: tirar todos os literais. Primeiro passo do arranque: `node dcn_architecture/scripts/init-secrets.mjs`. Onde hoje está uma password, passa a estar o ficheiro (por exemplo, "password: conteúdo de `dcn_architecture/.secrets/db_password`", com o comando PowerShell `Get-Content dcn_architecture\.secrets\db_password` e o bash `cat …`). Nota de migração: quem já tinha dados corre `docker compose down -v` uma vez. Para os outros grupos: cada um lê a sua `mq_<user>` local; as do AWS continuam no SSM (`/dcn/g4/mq-users/<user>`).
- [ ] **Step 3:** Manter `.gitleaksignore` (as impressões digitais referem-se a commits antigos, que continuam no histórico).
- [ ] **Step 4:** Abrir PR, confirmar que o CI passa e que o passo de regressão falha num commit de teste com `local-dev-password` num `.yaml` (fica como o "failed-gate run" que o documento pede).
- [ ] **Step 5:** Commit `docs: explain local secrets; ci: guard against plaintext defaults`.

## Para o relatório (alternativas consideradas)

- **Variáveis em `.env` com `${VAR:?}`** em vez de ficheiros: mais simples, mas os valores ficam visíveis em `docker inspect` e no ambiente de todos os processos do contentor. Ficheiros `secrets:` evitam as duas coisas e são o que Postgres, Grafana e Prometheus já suportam.
- **AWS Secrets Manager** em vez de SSM SecureString: tem rotação automática, mas custa 0,40 USD por segredo por mês. O SSM Standard é gratuito, o que conta para o objetivo de ficar no free tier.
- **Melhoria futura no AWS (não neste plano):** `DbPassword` e `MqPassword` entram como parâmetros CloudFormation `noEcho`. Para a RDS, `MasterUserPassword` aceita uma referência dinâmica `{{resolve:ssm-secure:/dcn/g4/db-password}}`, o que tiraria a password da linha de comando do deploy. Exige um `cdk deploy`, por isso fica separado.
