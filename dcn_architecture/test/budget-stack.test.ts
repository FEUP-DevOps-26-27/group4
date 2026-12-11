// Checks what fires the kill switch in the synthesized DcnBudgetStack template.
import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { BudgetStack } from '../lib/budget-stack';

function template(brokerName?: string) {
  const stack = new BudgetStack(new cdk.App(), 'TestBudget', {
    env: { account: '111111111111', region: 'eu-north-1' },
    alertEmail: 'alerts@test.invalid',
    usersFunctionName: 'users-fn',
    apiId: 'api123',
    dbInstanceId: 'users-db',
    dbInstanceArn: 'arn:aws:rds:eu-north-1:111111111111:db:users-db',
    brokerName,
    brokerMiBPer5Min: 100,
    apiRequestsPer5Min: 10000,
    websiteComment: 'DCN G4 frontend',
    websiteMiBPer5Min: 200,
    websiteRequestsPer5Min: 5000,
  });
  return Template.fromStack(stack);
}

// One period over the limit is enough: traffic that pauses now and then must not slip past.
const onePeriod = { Period: 300, Statistic: 'Sum', EvaluationPeriods: 1, DatapointsToAlarm: 1,
  ComparisonOperator: 'GreaterThanThreshold', TreatMissingData: 'notBreaching', AlarmActions: [{ Ref: Match.anyValue() }] };

test('broker traffic over 100 MiB in 5 minutes fires the kill switch', () => {
  template('dcn-g4-rabbitmq-2').hasResourceProperties('AWS::CloudWatch::Alarm', {
    ...onePeriod, Namespace: 'AWS/AmazonMQ', MetricName: 'NetworkOut', Threshold: 100 * 1024 * 1024,
    Dimensions: [{ Name: 'Broker', Value: 'dcn-g4-rabbitmq-2' }],
  });
});

test('more than 10000 API requests in 5 minutes fire the kill switch', () => {
  template().hasResourceProperties('AWS::CloudWatch::Alarm', {
    ...onePeriod, Namespace: 'AWS/ApiGateway', MetricName: 'Count', Threshold: 10000,
    Dimensions: [{ Name: 'ApiId', Value: 'api123' }],
  });
});

test('without a broker there is only the API alarm', () => {
  template().resourceCountIs('AWS::CloudWatch::Alarm', 1);
});

test('alarms and budgets may publish to the kill topic, which runs the kill switch Lambda', () => {
  const t = template('dcn-g4-rabbitmq-2');
  // CDK may write the two services as one statement or two, depending on feature flags.
  const [policy] = Object.values(t.findResources('AWS::SNS::TopicPolicy')) as any[];
  const publishers = policy.Properties.PolicyDocument.Statement
    .filter((s: any) => s.Action === 'sns:Publish')
    .flatMap((s: any) => [s.Principal.Service].flat());
  expect(publishers).toEqual(expect.arrayContaining(['budgets.amazonaws.com', 'cloudwatch.amazonaws.com']));
  t.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'lambda' });
  t.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email' });
});

test('the website watcher runs every 5 minutes with its limits and may publish to the kill topic', () => {
  const t = template();
  t.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(5 minutes)' });
  t.hasResourceProperties('AWS::Lambda::Function', {
    Handler: 'index.watchHandler',
    Environment: { Variables: Match.objectLike({
      WEBSITE_COMMENT: 'DCN G4 frontend', WEBSITE_MAX_BYTES: String(200 * 1024 * 1024), WEBSITE_MAX_REQUESTS: '5000',
    }) },
  });
  t.hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: Match.arrayWith([
    Match.objectLike({ Action: 'sns:Publish' }),
  ]) } });
});

test('the kill switch may disable the website', () => {
  template().hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: Match.arrayWith([
    Match.objectLike({ Action: ['cloudfront:GetDistributionConfig', 'cloudfront:UpdateDistribution'] }),
  ]) } });
});
