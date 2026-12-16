import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as mq from 'aws-cdk-lib/aws-amazonmq';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import { LogForwarder } from './log-forwarder';
import { SystemLogStore } from './system-log-store';

export interface DcnStackProps extends cdk.StackProps {
  alertEmail: string;
}

const SSM_PREFIX = '/dcn/g4'; // SecureString params created by scripts/bootstrap.sh
const JWT_AUDIENCE = 'dcn-event-platform';

export class DcnStack extends cdk.Stack {
  public readonly usersFn: lambda.Function;
  public readonly httpApi: apigw.HttpApi;
  public readonly usersDb: rds.DatabaseInstance; // stopped by the kill switch
  public readonly brokerName?: string;           // deleted by the kill switch (undefined when brokerEnabled is false)

  // Hardcode AZs so synth never calls ec2:DescribeAvailabilityZones (blocked by the org SCP).
  get availabilityZones(): string[] {
    return [`${this.region}a`, `${this.region}b`];
  }

  constructor(scope: Construct, id: string, props: DcnStackProps) {
    super(scope, id, props);

    const ctx = (k: string, d: string) => (this.node.tryGetContext(k) as string) ?? d;
    // List values: a JSON array in cdk.json, or a comma-separated string with -c on the command line.
    const ctxList = (k: string, d: string[]): string[] => {
      const v = this.node.tryGetContext(k) as unknown;
      if (v === undefined) return d;
      const list = Array.isArray(v) ? v.map(String) : String(v).split(',');
      return list.map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    };
    // Web addresses of our frontend (scheme + host + port, no path). Used for CORS on the gateway and
    // checked again by the Users service on register/login, so other websites cannot use our login.
    const frontendOrigins = ctxList('frontendOrigins', ['http://localhost:5173']);

    // ---- Deploy-time secrets (never in source; passed with --parameters) ----
    const dbPassword = new cdk.CfnParameter(this, 'DbPassword', { type: 'String', noEcho: true, minLength: 16 });
    const mqPassword = new cdk.CfnParameter(this, 'MqPassword', { type: 'String', noEcho: true, minLength: 16 });

    // ---- Network (no NAT gateway: it is not free) ----
    // Must match the stack's availabilityZones override above (the Vpc checks they are a subset).
    const vpc = new ec2.Vpc(this, 'Vpc', {
      availabilityZones: [`${this.region}a`, `${this.region}b`],
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
    });
    // Lets the VPC-attached Lambda read SSM Parameter Store (single AZ to limit cost).
    const ssmEndpoint = vpc.addInterfaceEndpoint('SsmEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.SSM,
      subnets: { subnets: [vpc.isolatedSubnets[0]] },
    });

    const fnSg = new ec2.SecurityGroup(this, 'UsersFnSg', { vpc });
    const dbSg = new ec2.SecurityGroup(this, 'DbSg', { vpc });
    dbSg.addIngressRule(fnSg, ec2.Port.tcp(5432), 'Users Lambda to Postgres');

    // ---- Users database: RDS PostgreSQL (Free Plan compatible, supports password auth) ----
    const db = new rds.DatabaseInstance(this, 'UsersDb', {
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.of('16', '16'),
      }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      credentials: rds.Credentials.fromPassword('dcn_admin', cdk.SecretValue.cfnParameter(dbPassword)),
      databaseName: 'users',
      allocatedStorage: 20,
      maxAllocatedStorage: 20,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSg],
      storageEncrypted: true,
      backupRetention: cdk.Duration.days(1),
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // academic project
    });
    this.usersDb = db;

    // ---- API Gateway (HTTP API) ----
    this.httpApi = new apigw.HttpApi(this, 'Gateway', {
      apiName: 'dcn-gateway',
      // Browsers on any other website are refused. Changing this updates the API in place (same URL).
      corsPreflight: {
        allowOrigins: frontendOrigins,
        allowMethods: [apigw.CorsHttpMethod.ANY],
        allowHeaders: ['authorization', 'content-type', 'idempotency-key'], // idempotency-key: G3 Billing payments
        maxAge: cdk.Duration.hours(1),
      },
    });
    const api = this.httpApi;
    const defaultStage = api.defaultStage!.node.defaultChild as apigw.CfnStage;
    defaultStage.defaultRouteSettings = { throttlingRateLimit: 20, throttlingBurstLimit: 40 }; // cost guard

    // ---- Users microservice (Express wrapped with serverless-http) ----
    const usersLogs = new logs.LogGroup(this, 'UsersLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.usersFn = new lambda.Function(this, 'UsersFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('users-service/dist'),
      memorySize: 512,
      timeout: cdk.Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [fnSg],
      logGroup: usersLogs,
      environment: {
        DB_HOST: db.instanceEndpoint.hostname,
        DB_PORT: '5432',
        DB_NAME: 'users',
        DB_USER: 'dcn_admin',
        SSM_DB_PASSWORD: `${SSM_PREFIX}/db-password`,
        SSM_JWT_PRIVATE_KEY: `${SSM_PREFIX}/jwt-private-key`,
        SSM_SERVICE_KEY: `${SSM_PREFIX}/service-key`,
        JWT_ISSUER: api.apiEndpoint, // must equal the authorizer issuer below
        JWT_AUDIENCE,
        JWT_EXPIRES_IN: '1h',
        ALLOWED_ORIGINS: frontendOrigins.join(','),
        SIGNUP_LIMIT_PER_IP: '5',
        SIGNUP_WINDOW_MINUTES: '60',
      },
    });
    this.usersFn.node.addDependency(ssmEndpoint);
    this.usersFn.addToRolePolicy(new cdk.aws_iam.PolicyStatement({
      actions: ['ssm:GetParameter', 'ssm:GetParameters'],
      resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: `${SSM_PREFIX.slice(1)}/*` })],
    }));
    // Direct service-to-service access (GET /users/{id}); bypasses the Gateway, guarded by X-Service-Key in the app.
    const fnUrl = this.usersFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    // ---- Gateway: authorizer, header sanitisation, routes ----
    const authorizer = new HttpJwtAuthorizer('JwtAuthorizer', api.apiEndpoint, {
      jwtAudience: [JWT_AUDIENCE],
      identitySource: ['$request.header.Authorization'],
    });

    // Public routes and other groups' routes: strip any client-supplied identity headers.
    const strip = () => new apigw.ParameterMapping()
      .removeHeader('X-User-Id').removeHeader('X-User-Roles').removeHeader('X-Service-Name');
    // Users service routes only: overwrite identity headers from token claims; Gateway never sets X-Service-Name.
    // The Users service can trust them because it can tell Gateway requests from Function URL ones.
    const trusted = () => new apigw.ParameterMapping()
      .overwriteHeader('X-User-Id', apigw.MappingValue.contextVariable('authorizer.claims.sub'))
      .overwriteHeader('X-User-Roles', apigw.MappingValue.contextVariable('authorizer.claims.roles')) // comma-separated string claim
      .removeHeader('X-Service-Name');

    const route = (method: apigw.HttpMethod | apigw.HttpMethod[], path: string, integration: apigw.HttpRouteIntegration, secured: boolean) =>
      api.addRoutes({ path, methods: ([] as apigw.HttpMethod[]).concat(method), integration, authorizer: secured ? authorizer : undefined });
    // Secured routes list their methods instead of ANY. Browsers send a CORS preflight (OPTIONS, no token)
    // before most API calls; an ANY route would catch it and the JWT authorizer would answer 401, which
    // the browser treats as "CORS refused". With no OPTIONS route matching, API Gateway answers the
    // preflight itself from corsPreflight above.
    const { GET, POST, PUT, PATCH, DELETE } = apigw.HttpMethod;
    const SECURED = [GET, POST, PUT, PATCH, DELETE];

    // Users (G4)
    const usersPublic = new integ.HttpLambdaIntegration('UsersPublic', this.usersFn, { parameterMapping: strip() });
    const usersSecured = new integ.HttpLambdaIntegration('UsersSecured', this.usersFn, { parameterMapping: trusted() });
    const registerRoutes = route(apigw.HttpMethod.POST, '/users/register', usersPublic, false);
    const loginRoutes = route(apigw.HttpMethod.POST, '/users/login', usersPublic, false);
    // Tighter limits than the stage default (20 req/s) on the two routes anyone can call without a token.
    // These are totals for all callers, not per user. Keep in sync with ROUTE_LIMITS in local-gateway/server.js.
    defaultStage.routeSettings = {
      'POST /users/register': { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 10 },
      'POST /users/login': { ThrottlingRateLimit: 5, ThrottlingBurstLimit: 15 },
    };
    // Raw CloudFormation JSON (PascalCase keys). Route settings may only name routes that already exist.
    api.defaultStage!.node.addDependency(...registerRoutes, ...loginRoutes);
    route(apigw.HttpMethod.GET, '/users', usersPublic, false); // ?email= lookup, protected by X-Service-Key in the app
    const openidRoutes = route(apigw.HttpMethod.GET, '/.well-known/openid-configuration', usersPublic, false);
    const jwksRoutes = route(apigw.HttpMethod.GET, '/.well-known/jwks.json', usersPublic, false);
    route(apigw.HttpMethod.GET, '/users/metrics', usersPublic, false);
    const usersProxyRoutes = route(SECURED, '/users/{proxy+}', usersSecured, true);
    // Admin tools (user directory, suspend accounts, activity log). The Users service also checks the
    // caller is a current admin in its database; only the methods it uses are routed.
    route([GET, PATCH], '/admin/{proxy+}', usersSecured, true);

    // Downstream domains (other groups' base URLs come from cdk.json context)
    const g1 = ctx('g1Url', 'https://g1.example.com');
    const g2 = ctx('g2Url', 'https://g2.example.com');
    const g3Ticketing = ctx('g3TicketingUrl', 'https://g3-ticketing.example.com');
    const g3Billing = ctx('g3BillingUrl', 'https://g3-billing.example.com');
    const g5 = ctx('g5Url', 'https://g5.example.com');

    const protectedPrefixes: Array<[string, string[]]> = [
      [g2, ['events', 'promoters', 'me']],
      [g1, ['reviews', 'ratings']],
      [g5, ['venues']],
      [g3Ticketing, ['reservations', 'tickets', 'ticketing']],
      [g3Billing, ['payments', 'invoices', 'venue-charges']],
    ];
    // Other groups get the token only (Authorization is forwarded unchanged), no X-User-* headers: their
    // services are on public URLs, so anyone could send those headers directly. They must verify the token
    // and read the user and roles from it.
    // The ids end in "-token" so CloudFormation creates new integrations instead of updating the old ones:
    // an update merges header mappings, which kept the old X-User-* overwrites next to the new removals.
    // Reads that need no token: the catalogue search (GET /events) and one event's details
    // (GET /events/{eventId}) from G2, and reviews and ratings (G1 answers GET without a token). There the
    // secured route leaves GET out and a public GET route takes it. The token, if the browser sends one,
    // still reaches the service (G2 shows a DRAFT to its owner only).
    // For events the public GET is the whole /events/{proxy+}: API Gateway refuses /events/{id} next to
    // /events/{proxy+} (two different variables on one level, 409 on deploy). So deeper GETs such as
    // GET /events/{id}/places pass the Gateway without a token check, and G2 checks the token itself
    // there (it verifies every token; those routes are owner-only). Writes keep the JWT authorizer.
    const publicReads: Record<string, { root?: boolean; proxy?: boolean }> = {
      events: { root: true, proxy: true },
      reviews: { root: true, proxy: true },
      ratings: { root: true, proxy: true },
    };
    const withoutGet = SECURED.filter((m) => m !== GET);
    for (const [base, prefixes] of protectedPrefixes) {
      for (const p of prefixes) {
        const open = publicReads[p] ?? {};
        route(open.root ? withoutGet : SECURED, `/${p}`,
          new integ.HttpUrlIntegration(`${p}-root-token`, `${base}/${p}`, { parameterMapping: strip() }), true);
        route(open.proxy ? withoutGet : SECURED, `/${p}/{proxy+}`,
          new integ.HttpUrlIntegration(`${p}-proxy-token`, `${base}/${p}/{proxy}`, { parameterMapping: strip() }), true);
        if (open.root) {
          route(GET, `/${p}`, new integ.HttpUrlIntegration(`${p}-public`, `${base}/${p}`, { parameterMapping: strip() }), false);
        }
        if (open.proxy) {
          route(GET, `/${p}/{proxy+}`,
            new integ.HttpUrlIntegration(`${p}-proxy-public`, `${base}/${p}/{proxy}`, { parameterMapping: strip() }), false);
        }
      }
    }
    // /bookings/* and /internal/* are intentionally not routed (API Gateway returns 404).


    // Wait for OIDC discovery/JWKS routes, default stage, and Lambda before validating JwtAuthorizer
    const jwtAuthConstruct = api.node.tryFindChild('JwtAuthorizer') ?? usersProxyRoutes[0].node.findChild('JwtAuthorizer');
    jwtAuthConstruct.node.addDependency(...openidRoutes, ...jwksRoutes, api.defaultStage!, this.usersFn);

    // ---- Message broker: RabbitMQ on Amazon MQ (single node) ----
    // Amazon MQ cannot be paused. "brokerEnabled": false in cdk.json deletes it to stop billing;
    // turning it back on creates a NEW broker with a NEW endpoint (re-share it with the groups).
    const brokerEnabled = String(this.node.tryGetContext('brokerEnabled') ?? 'true') !== 'false';
    // A new name makes CloudFormation create a fresh broker: rabbitmq-2 was deleted outside CloudFormation (2026-12-11).
    const brokerName = 'dcn-g4-rabbitmq-3';
    const broker = !brokerEnabled ? undefined : new mq.CfnBroker(this, 'Broker', {
      brokerName,
      engineType: 'RABBITMQ',
      engineVersion: '3.13',
      hostInstanceType: 'mq.m7g.medium',
      deploymentMode: 'SINGLE_INSTANCE',
      publiclyAccessible: true, // other groups' services connect over AMQPS; no SG support on public brokers
      autoMinorVersionUpgrade: true,
      users: [{ username: 'dcn_admin', password: mqPassword.valueAsString }],
    });

    this.brokerName = broker ? brokerName : undefined;

    // ---- Our warnings and errors, sent to the broker's system.logs (log store: G4's Users service) ----
    if (broker) {
      new LogForwarder(this, 'LogForwarder', {
        source: usersLogs,
        brokerEndpoint: cdk.Fn.select(0, broker.attrAmqpEndpoints),
        code: lambda.Code.fromAsset('users-service/dist-log-forwarder'),
      });

      // ---- Everyone's log records from system.logs, saved in the activity log (Activity page, System logs) ----
      // The same database settings and secrets as the Users Lambda: the code reads all three at start-up.
      const ssmNames = ['db-password', 'jwt-private-key', 'service-key'].map((n) => `${SSM_PREFIX}/${n}`);
      const logStore = new SystemLogStore(this, 'SystemLogStore', {
        brokerArn: broker.attrArn,
        code: lambda.Code.fromAsset('users-service/dist-log-store'),
        vpc,
        securityGroup: fnSg,
        environment: {
          DB_HOST: db.instanceEndpoint.hostname,
          DB_PORT: '5432',
          DB_NAME: 'users',
          DB_USER: 'dcn_admin',
          SSM_DB_PASSWORD: ssmNames[0],
          SSM_JWT_PRIVATE_KEY: ssmNames[1],
          SSM_SERVICE_KEY: ssmNames[2],
        },
        ssmParameterArns: ssmNames.map((n) => this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: n.slice(1) })),
      });
      logStore.fn.node.addDependency(ssmEndpoint);
    }

    // ---- Alarms (CloudWatch) ----
    const alertTopic = new sns.Topic(this, 'AlertTopic');
    alertTopic.addSubscription(new subs.EmailSubscription(props.alertEmail));
    const action = new cwActions.SnsAction(alertTopic);
    new cw.Alarm(this, 'UsersErrors', {
      metric: this.usersFn.metricErrors({ period: cdk.Duration.minutes(5) }),
      threshold: 1, evaluationPeriods: 1,
    }).addAlarmAction(action);
    new cw.Alarm(this, 'Api5xx', {
      metric: new cw.Metric({
        namespace: 'AWS/ApiGateway', metricName: '5xx', statistic: 'Sum',
        dimensionsMap: { ApiId: api.apiId }, period: cdk.Duration.minutes(5),
      }),
      threshold: 5, evaluationPeriods: 1,
    }).addAlarmAction(action);

    // ---- Outputs ----
    new cdk.CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new cdk.CfnOutput(this, 'UsersFunctionUrl', { value: fnUrl.url });
    new cdk.CfnOutput(this, 'DbEndpoint', { value: db.instanceEndpoint.hostname });
    if (broker) new cdk.CfnOutput(this, 'BrokerAmqpEndpoint', { value: cdk.Fn.select(0, broker.attrAmqpEndpoints) });
  }
}