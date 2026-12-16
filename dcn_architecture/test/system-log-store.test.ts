// Checks the Lambda that saves the broker's system.logs records on AWS (lib/system-log-store.ts).
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { SystemLogStore } from '../lib/system-log-store';

const BROKER_ARN = 'arn:aws:mq:eu-north-1:111111111111:broker:dcn-g4-rabbitmq-3:b-1';
const stack = new cdk.Stack(new cdk.App(), 'TestLogStore', { env: { account: '111111111111', region: 'eu-north-1' } });
const vpc = new ec2.Vpc(stack, 'Vpc', {
  natGateways: 0,
  subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
});
new SystemLogStore(stack, 'SystemLogStore', {
  brokerArn: BROKER_ARN,
  code: lambda.Code.fromInline('exports.handler = async () => {}'),
  vpc,
  securityGroup: new ec2.SecurityGroup(stack, 'Sg', { vpc }),
  environment: { DB_HOST: 'db.example', SSM_DB_PASSWORD: '/dcn/g4/db-password' },
  ssmParameterArns: ['arn:aws:ssm:eu-north-1:111111111111:parameter/dcn/g4/db-password'],
});
const template = Template.fromStack(stack);

test('the broker calls it with the system.logs queue, logging in as g4-platform from Secrets Manager', () => {
  template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
    EventSourceArn: BROKER_ARN,
    Queues: ['g4.users.system-logs'],
    SourceAccessConfigurations: [
      { Type: 'BASIC_AUTH', URI: { Ref: Match.stringLikeRegexp('MqLogin') } },
      { Type: 'VIRTUAL_HOST', URI: '/' },
    ],
  });
  template.hasResourceProperties('AWS::SecretsManager::Secret', {
    Name: 'dcn/g4/mq-g4-platform',
    SecretString: Match.serializedJson({ username: 'g4-platform', password: 'set-by-broker-setup' }),
  });
});

test('runs in the VPC, to reach the database', () => {
  template.hasResourceProperties('AWS::Lambda::Function', {
    VpcConfig: Match.objectLike({ SecurityGroupIds: Match.anyValue() }),
    Environment: { Variables: { DB_HOST: 'db.example', SSM_DB_PASSWORD: '/dcn/g4/db-password' } },
  });
});

test('may describe that broker, read the login and its SSM parameters, and nothing else', () => {
  const statements = Object.values(template.findResources('AWS::IAM::Policy'))
    .flatMap((p) => p.Properties.PolicyDocument.Statement);
  expect(statements).toEqual(expect.arrayContaining([
    expect.objectContaining({ Action: 'ssm:GetParameters', Resource: 'arn:aws:ssm:eu-north-1:111111111111:parameter/dcn/g4/db-password' }),
    expect.objectContaining({ Action: 'mq:DescribeBroker', Resource: BROKER_ARN }),
    expect.objectContaining({ Action: ['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'] }),
  ]));
  expect(statements).toHaveLength(3);
});

test('the mapping waits for the function and its permissions', () => {
  const [mapping] = Object.values(template.findResources('AWS::Lambda::EventSourceMapping'));
  expect(mapping.DependsOn).toEqual(expect.arrayContaining([expect.stringMatching(/ServiceRoleDefaultPolicy/)]));
});
