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

export interface DcnStackProps extends cdk.StackProps {
  alertEmail: string;
}

const SSM_PREFIX = '/dcn/g4'; // SecureString params created by scripts/bootstrap.sh
const JWT_AUDIENCE = 'dcn-event-platform';

export class DcnStack extends cdk.Stack {
  public readonly usersFn: lambda.Function;
  public readonly httpApi: apigw.HttpApi;

  constructor(scope: Construct, id: string, props: DcnStackProps) {
    super(scope, id, props);

    const ctx = (k: string, d: string) => (this.node.tryGetContext(k) as string) ?? d;

    // ---- Deploy-time secrets (never in source; passed with --parameters) ----
    const dbPassword = new cdk.CfnParameter(this, 'DbPassword', { type: 'String', noEcho: true, minLength: 16 });
    const mqPassword = new cdk.CfnParameter(this, 'MqPassword', { type: 'String', noEcho: true, minLength: 16 });

    // ---- Network (no NAT gateway: it is not free) ----
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
    });
    // Lets the VPC-attached Lambda read SSM Parameter Store (single AZ to limit cost).
    vpc.addInterfaceEndpoint('SsmEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.SSM,
      subnets: { subnets: [vpc.isolatedSubnets[0]] },
    });

    const fnSg = new ec2.SecurityGroup(this, 'UsersFnSg', { vpc });
    const dbSg = new ec2.SecurityGroup(this, 'DbSg', { vpc });
    dbSg.addIngressRule(fnSg, ec2.Port.tcp(5432), 'Users Lambda to Aurora');

    // ---- Users database: Aurora PostgreSQL Serverless v2 (scales to 0 ACU = auto-pause) ----
    const db = new rds.DatabaseCluster(this, 'UsersDb', {
      engine: rds.DatabaseClusterEngine.auroraPostgres({ version: rds.AuroraPostgresEngineVersion.VER_16_6 }),
      credentials: rds.Credentials.fromPassword('dcn_admin', cdk.SecretValue.cfnParameter(dbPassword)),
      defaultDatabaseName: 'users',
      writer: rds.ClusterInstance.serverlessV2('Writer'),
      serverlessV2MinCapacity: 0,
      serverlessV2MaxCapacity: 1,
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [dbSg],
      storageEncrypted: true,
      backup: { retention: cdk.Duration.days(1) },
      deletionProtection: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // academic project
    });

    // ---- API Gateway (HTTP API) ----
    this.httpApi = new apigw.HttpApi(this, 'Gateway', { apiName: 'dcn-gateway' });
    const api = this.httpApi;
    const defaultStage = api.defaultStage!.node.defaultChild as apigw.CfnStage;
    defaultStage.defaultRouteSettings = { throttlingRateLimit: 20, throttlingBurstLimit: 40 }; // cost guard

    // ---- Users microservice (Express wrapped with serverless-http) ----
    this.usersFn = new lambda.Function(this, 'UsersFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset('users-service'), // put your bundled Express app here
      memorySize: 512,
      timeout: cdk.Duration.seconds(30), // covers Aurora resume from pause
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [fnSg],
      logGroup: new logs.LogGroup(this, 'UsersLogs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: {
        DB_HOST: db.clusterEndpoint.hostname,
        DB_PORT: '5432',
        DB_NAME: 'users',
        DB_USER: 'dcn_admin',
        SSM_DB_PASSWORD: `${SSM_PREFIX}/db-password`,
        SSM_JWT_PRIVATE_KEY: `${SSM_PREFIX}/jwt-private-key`,
        SSM_SERVICE_KEY: `${SSM_PREFIX}/service-key`,
        JWT_ISSUER: api.apiEndpoint, // must equal the authorizer issuer below
        JWT_AUDIENCE,
        JWT_EXPIRES_IN: '1h',
      },
    });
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

    // Public routes: strip any client-supplied identity headers.
    const strip = () => new apigw.ParameterMapping()
      .removeHeader('X-User-Id').removeHeader('X-User-Roles').removeHeader('X-Service-Name');
    // Protected routes: overwrite identity headers from token claims; Gateway never sets X-Service-Name.
    const trusted = () => new apigw.ParameterMapping()
      .overwriteHeader('X-User-Id', apigw.MappingValue.contextVariable('authorizer.claims.sub'))
      .overwriteHeader('X-User-Roles', apigw.MappingValue.contextVariable('authorizer.claims.roles')) // comma-separated string claim
      .removeHeader('X-Service-Name');

    const route = (method: apigw.HttpMethod, path: string, integration: apigw.HttpRouteIntegration, secured: boolean) =>
      api.addRoutes({ path, methods: [method], integration, authorizer: secured ? authorizer : undefined });

    // Users (G4)
    const usersPublic = new integ.HttpLambdaIntegration('UsersPublic', this.usersFn, { parameterMapping: strip() });
    const usersSecured = new integ.HttpLambdaIntegration('UsersSecured', this.usersFn, { parameterMapping: trusted() });
    route(apigw.HttpMethod.POST, '/users/register', usersPublic, false);
    route(apigw.HttpMethod.POST, '/users/login', usersPublic, false);
    route(apigw.HttpMethod.GET, '/users', usersPublic, false); // ?email= lookup, protected by X-Service-Key in the app
    route(apigw.HttpMethod.GET, '/.well-known/openid-configuration', usersPublic, false);
    route(apigw.HttpMethod.GET, '/.well-known/jwks.json', usersPublic, false);
    route(apigw.HttpMethod.ANY, '/users/{proxy+}', usersSecured, true);

    // Downstream domains (other groups' base URLs come from cdk.json context)
    const g1 = ctx('g1Url', 'https://g1.example.com');
    const g2 = ctx('g2Url', 'https://g2.example.com');
    const g3Ticketing = ctx('g3TicketingUrl', 'https://g3-ticketing.example.com');
    const g3Billing = ctx('g3BillingUrl', 'https://g3-billing.example.com');
    const g5 = ctx('g5Url', 'https://g5.example.com');

    const protectedPrefixes: Array<[string, string[]]> = [
      [g2, ['events', 'promoters', 'me']],
      [g1, ['reviews']],
      [g5, ['venues']],
      [g3Ticketing, ['reservations', 'tickets', 'ticketing']],
      [g3Billing, ['payments', 'invoices', 'venue-charges']],
    ];
    for (const [base, prefixes] of protectedPrefixes) {
      for (const p of prefixes) {
        route(apigw.HttpMethod.ANY, `/${p}`,
          new integ.HttpUrlIntegration(`${p}-root`, `${base}/${p}`, { parameterMapping: trusted() }), true);
        route(apigw.HttpMethod.ANY, `/${p}/{proxy+}`,
          new integ.HttpUrlIntegration(`${p}-proxy`, `${base}/${p}/{proxy}`, { parameterMapping: trusted() }), true);
      }
    }
    // Public catalogue search (most specific route wins over ANY /events)
    route(apigw.HttpMethod.GET, '/events',
      new integ.HttpUrlIntegration('events-public', `${g2}/events`, { parameterMapping: strip() }), false);
    // /bookings/* and /internal/* are intentionally not routed (API Gateway returns 404).

    // ---- Message broker: RabbitMQ on Amazon MQ (single node, free-tier size) ----
    const broker = new mq.CfnBroker(this, 'Broker', {
      brokerName: 'dcn-g4-rabbitmq',
      engineType: 'RABBITMQ',
      engineVersion: '3.13',
      hostInstanceType: 'mq.t3.micro',
      deploymentMode: 'SINGLE_INSTANCE',
      publiclyAccessible: true, // other groups' services connect over AMQPS; no SG support on public brokers
      autoMinorVersionUpgrade: true,
      users: [{ username: 'dcn_admin', password: mqPassword.valueAsString }],
    });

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
    new cdk.CfnOutput(this, 'DbEndpoint', { value: db.clusterEndpoint.hostname });
    new cdk.CfnOutput(this, 'BrokerAmqpEndpoint', { value: cdk.Fn.select(0, broker.attrAmqpEndpoints) });
  }
}