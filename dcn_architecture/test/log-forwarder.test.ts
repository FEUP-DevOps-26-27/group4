// Checks the Lambda that forwards the Users service's warnings and errors to the broker (lib/log-forwarder.ts).
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { LogForwarder } from '../lib/log-forwarder';

const stack = new cdk.Stack(new cdk.App(), 'TestLogs', { env: { account: '111111111111', region: 'eu-north-1' } });
new LogForwarder(stack, 'LogForwarder', {
  source: new logs.LogGroup(stack, 'UsersLogs'),
  brokerEndpoint: 'amqps://b-1.mq.eu-north-1.on.aws:5671',
  code: lambda.Code.fromInline('exports.handler = async () => {}'),
});
const template = Template.fromStack(stack);

test('only lines that mention warn or error are sent to it', () => {
  template.resourceCountIs('AWS::Logs::SubscriptionFilter', 1);
  template.hasResourceProperties('AWS::Logs::SubscriptionFilter', {
    LogGroupName: { Ref: Match.stringLikeRegexp('^UsersLogs') },
    FilterPattern: '?"warn" ?"error"',
  });
});

test('runs outside the VPC, with the broker address and the name of the password parameter, not the password', () => {
  template.hasResourceProperties('AWS::Lambda::Function', {
    VpcConfig: Match.absent(),
    Environment: { Variables: {
      BROKER_ENDPOINT: 'amqps://b-1.mq.eu-north-1.on.aws:5671',
      MQ_USER: 'g4-platform',
      SSM_MQ_PASSWORD: '/dcn/g4/mq-users/g4-platform',
    } },
  });
});

test('may read that one parameter only', () => {
  template.hasResourceProperties('AWS::IAM::Policy', {
    PolicyDocument: { Statement: [{
      Action: 'ssm:GetParameter',
      Effect: 'Allow',
      Resource: { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':ssm:eu-north-1:111111111111:parameter/dcn/g4/mq-users/g4-platform']] },
    }] },
  });
});

test('does not read its own logs, which would loop, and keeps them for a week', () => {
  template.resourceCountIs('AWS::Logs::LogGroup', 2);
  template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 7 });
});
