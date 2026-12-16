import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

export const SYSTEM_LOGS_QUEUE = 'g4.users.system-logs'; // declared by scripts/broker-setup.mjs
const MQ_USER = 'g4-platform'; // the only broker user that may read system.logs
// The event source mapping reads broker logins from Secrets Manager only (not SSM). The secret is created
// here with a placeholder password; scripts/broker-setup.mjs writes g4-platform's real one into it.
export const MQ_SECRET_NAME = 'dcn/g4/mq-g4-platform';

export interface SystemLogStoreProps {
  brokerArn: string;
  code: lambda.Code;                    // built from users-service/src/log-store.js
  vpc: ec2.IVpc;                        // the database's VPC
  securityGroup: ec2.ISecurityGroup;    // one the database accepts
  environment: Record<string, string>;  // database settings and SSM parameter names, as for the Users Lambda
  ssmParameterArns: string[];
}

/**
 * Stores the whole system's log records (the broker's system.logs exchange) in the activity log on AWS, as
 * the Users container does locally (users-service/src/log-consumer.js). A Lambda cannot hold a consumer, so
 * Lambda's event source mapping for Amazon MQ reads the queue and calls the function with batches.
 * The function runs in the VPC to reach the database: the mapping, not the function, connects to the broker.
 */
export class SystemLogStore extends Construct {
  public readonly fn: lambda.Function;

  constructor(scope: Construct, id: string, props: SystemLogStoreProps) {
    super(scope, id);

    const secret = new secretsmanager.Secret(this, 'MqLogin', {
      secretName: MQ_SECRET_NAME,
      description: `Broker login of ${MQ_USER} for the system.logs event source mapping; password set by scripts/broker-setup.mjs`,
      secretObjectValue: {
        username: cdk.SecretValue.unsafePlainText(MQ_USER),
        password: cdk.SecretValue.unsafePlainText('set-by-broker-setup'),
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // No reserved concurrency: the account allows 10 concurrent executions, all of which must stay unreserved.
    this.fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: props.code,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [props.securityGroup],
      logGroup: new logs.LogGroup(this, 'Logs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: props.environment,
    });
    this.fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameters'],
      resources: props.ssmParameterArns,
    }));
    // What the event source mapping needs, on the function's role (AWS docs, "Using Lambda with Amazon MQ").
    this.fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['mq:DescribeBroker'], resources: [props.brokerArn] }));
    secret.grantRead(this.fn);

    const mapping = new lambda.CfnEventSourceMapping(this, 'Queue', {
      functionName: this.fn.functionName,
      eventSourceArn: props.brokerArn,
      queues: [SYSTEM_LOGS_QUEUE],
      batchSize: 20,
      sourceAccessConfigurations: [
        { type: 'BASIC_AUTH', uri: secret.secretArn },
        { type: 'VIRTUAL_HOST', uri: '/' },
      ],
    });
    mapping.node.addDependency(this.fn); // the role's permissions must exist before the mapping is checked
  }
}
