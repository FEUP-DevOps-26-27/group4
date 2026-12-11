import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as path from 'path';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';

export interface BudgetStackProps extends cdk.StackProps {
  alertEmail: string;        // told when the kill switch fires
  usersFunctionName: string; // blocked by the kill switch
  apiId: string;             // throttled to 0 by the kill switch
  dbInstanceId: string;      // stopped by the kill switch
  dbInstanceArn: string;
  brokerName?: string;       // deleted by the kill switch; also watched by the traffic alarm
  brokerMiBPer5Min: number;   // broker outgoing data in 5 minutes that fires the kill switch
  apiRequestsPer5Min: number; // API requests in 5 minutes that fire the kill switch
  websiteComment: string;     // the website's CloudFront distribution, found by its comment
  websiteMiBPer5Min: number;  // website data served in 5 minutes that fires the kill switch
  websiteRequestsPer5Min: number;
}

/**
 * The kill switch, and what fires it:
 * - the cost budgets (created by scripts/budgets.sh: CloudFormation offers AWS::Budgets::Budget only in
 *   us-east-1, which the org SCP blocks), which publish to the topic exported here as KillTopicArn;
 * - alarms on the broker's outgoing traffic and on API requests, and a watcher on the website's traffic, the
 *   costs that can grow fast. Billing data arrives hours late; these react within about 5-10 minutes.
 * The kill switch deletes the broker, disables the website, stops the database and blocks the API and the
 * Users Lambda (lib/kill-switch/index.js). To bring things back: README.md, "Cost control".
 */
export class BudgetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: BudgetStackProps) {
    super(scope, id, props);

    const killTopic = new sns.Topic(this, 'BudgetKillTopic');
    for (const service of ['budgets.amazonaws.com', 'cloudwatch.amazonaws.com']) {
      killTopic.addToResourcePolicy(new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal(service)],
        actions: ['sns:Publish'],
        resources: [killTopic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }));
    }

    const killFn = new lambda.Function(this, 'KillSwitch', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(60),
      code: lambda.Code.fromAsset(path.join(__dirname, 'kill-switch')),
      environment: {
        FN: props.usersFunctionName,
        API_ID: props.apiId,
        DB_ID: props.dbInstanceId,
        BROKER_NAME: props.brokerName ?? '',
        WEBSITE_COMMENT: props.websiteComment,
      },
    });
    const anyDistribution = `arn:${this.partition}:cloudfront::${this.account}:distribution/*`;
    killFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cloudfront:ListDistributions'], resources: ['*'] }));
    killFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cloudfront:GetDistributionConfig', 'cloudfront:UpdateDistribution'],
      resources: [anyDistribution],
    }));
    killFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['lambda:PutFunctionConcurrency'],
      resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${props.usersFunctionName}`],
    }));
    killFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['apigateway:PATCH'],
      resources: [`arn:${this.partition}:apigateway:${this.region}::/apis/${props.apiId}/stages/$default`],
    }));
    killFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['rds:StopDBInstance'],
      resources: [props.dbInstanceArn],
    }));
    killFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['mq:ListBrokers'], resources: ['*'] }));
    if (props.brokerName) {
      killFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['mq:DeleteBroker'],
        resources: [`arn:${this.partition}:mq:${this.region}:${this.account}:broker:${props.brokerName}:*`],
      }));
    }
    killTopic.addSubscription(new subs.LambdaSubscription(killFn));
    // So you know it fired (confirm the subscription email once).
    killTopic.addSubscription(new subs.EmailSubscription(props.alertEmail));

    // Usage alarms: they react within minutes, while billing data arrives hours late. Each fires on a
    // single 5-minute period over its limit.
    const killAlarm = (id: string, description: string, metric: cw.Metric, threshold: number) =>
      new cw.Alarm(this, id, {
        alarmDescription: `${description} Fires the kill switch.`,
        metric,
        threshold,
        evaluationPeriods: 1,
        datapointsToAlarm: 1,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_THRESHOLD,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new cwActions.SnsAction(killTopic));

    if (props.brokerName) {
      // Outgoing data is billed per GB, e.g. a consumer requeueing in a loop.
      killAlarm('BrokerTrafficRunaway', `Broker sent more than ${props.brokerMiBPer5Min} MiB in 5 minutes.`,
        new cw.Metric({
          namespace: 'AWS/AmazonMQ', metricName: 'NetworkOut', statistic: 'Sum',
          dimensionsMap: { Broker: props.brokerName }, period: cdk.Duration.minutes(5),
        }),
        props.brokerMiBPer5Min * 1024 * 1024);
    }

    // The stage throttle applies to each route separately, so it does not cap the API as a whole.
    killAlarm('ApiRequestsRunaway', `API received more than ${props.apiRequestsPer5Min} requests in 5 minutes.`,
      new cw.Metric({
        namespace: 'AWS/ApiGateway', metricName: 'Count', statistic: 'Sum',
        dimensionsMap: { ApiId: props.apiId }, period: cdk.Duration.minutes(5),
      }),
      props.apiRequestsPer5Min);

    // The website (CloudFront) reports its traffic only in us-east-1, where the organization allows no alarms
    // or SNS topics. A small Lambda reads it from here every 5 minutes and fires the kill switch when a
    // 5-minute period goes over a limit.
    const watchFn = new lambda.Function(this, 'WebsiteWatcher', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.watchHandler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromAsset(path.join(__dirname, 'kill-switch')),
      environment: {
        WEBSITE_COMMENT: props.websiteComment,
        WEBSITE_MAX_BYTES: String(props.websiteMiBPer5Min * 1024 * 1024),
        WEBSITE_MAX_REQUESTS: String(props.websiteRequestsPer5Min),
        KILL_TOPIC_ARN: killTopic.topicArn,
      },
    });
    watchFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cloudfront:ListDistributions', 'cloudwatch:GetMetricData'], resources: ['*'],
    }));
    killTopic.grantPublish(watchFn);
    new events.Rule(this, 'WebsiteWatcherSchedule', {
      description: 'Checks the website traffic every 5 minutes (kill switch)',
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new targets.LambdaFunction(watchFn, { retryAttempts: 0 })], // the next run is 5 minutes later
    });

    new cdk.CfnOutput(this, 'KillTopicArn', { value: killTopic.topicArn });
  }
}
