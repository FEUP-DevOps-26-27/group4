import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { LambdaDestination } from 'aws-cdk-lib/aws-logs-destinations';

const MQ_USER = 'g4-platform'; // G4's broker user; scripts/broker-setup.sh creates it and its password in SSM
const PASSWORD_PARAMETER = `/dcn/g4/mq-users/${MQ_USER}`;

export interface LogForwarderProps {
  source: logs.ILogGroup;  // the Users Lambda's logs
  brokerEndpoint: string;  // amqps://<host>:5671
  code: lambda.Code;       // built from users-service/src/log-forwarder.js
}

/**
 * Sends the Users service's warnings and errors to the broker's system.logs exchange, which carries the logs
 * of the whole system (stored by the Users container: users-service/src/log-consumer.js). The Users Lambda cannot do it itself: its subnets have no internet access (a NAT gateway
 * is not free) and the broker is public. CloudWatch Logs passes the matching lines to this function instead,
 * which runs outside the VPC. See users-service/src/log-forwarder.js.
 */
export class LogForwarder extends Construct {
  constructor(scope: Construct, id: string, props: LogForwarderProps) {
    super(scope, id);

    // No reserved concurrency: the account allows 10 concurrent executions in total, and AWS requires all 10 to
    // stay unreserved.
    const fn = new lambda.Function(this, 'Fn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: props.code,
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      logGroup: new logs.LogGroup(this, 'Logs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      environment: { BROKER_ENDPOINT: props.brokerEndpoint, MQ_USER, SSM_MQ_PASSWORD: PASSWORD_PARAMETER },
    });
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [cdk.Stack.of(this).formatArn({
        service: 'ssm', resource: 'parameter', resourceName: PASSWORD_PARAMETER.slice(1),
      })],
    }));

    // A text search, not a JSON filter: the Lambda runtime writes a prefix before our JSON. It only narrows the
    // lines down; the function checks each record's level.
    props.source.addSubscriptionFilter('WarningsAndErrors', {
      destination: new LambdaDestination(fn),
      filterPattern: logs.FilterPattern.anyTerm('warn', 'error'),
    });
  }
}
