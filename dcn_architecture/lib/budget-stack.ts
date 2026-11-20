import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

export interface BudgetStackProps extends cdk.StackProps {
  email: string;
  limitUsd: number;          // monthly ceiling for the whole account (free tier => ~1 USD)
  usersFunctionName: string; // disabled by the kill switch
  apiId: string;             // throttled to 0 by the kill switch
}

export class BudgetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: BudgetStackProps) {
    super(scope, id, props);

    // ---- Kill switch: runs when ACTUAL spend reaches 100% of the limit ----
    const killTopic = new sns.Topic(this, 'BudgetKillTopic');
    killTopic.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [killTopic.topicArn],
    }));

    const killFn = new lambda.Function(this, 'KillSwitch', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: { FN: props.usersFunctionName, API_ID: props.apiId },
      code: lambda.Code.fromInline(`
const { LambdaClient, PutFunctionConcurrencyCommand } = require('@aws-sdk/client-lambda');
const { ApiGatewayV2Client, UpdateStageCommand } = require('@aws-sdk/client-apigatewayv2');
exports.handler = async () => {
  await new LambdaClient({}).send(new PutFunctionConcurrencyCommand({
    FunctionName: process.env.FN, ReservedConcurrentExecutions: 0 }));
  await new ApiGatewayV2Client({}).send(new UpdateStageCommand({
    ApiId: process.env.API_ID, StageName: '$default',
    DefaultRouteSettings: { ThrottlingRateLimit: 0, ThrottlingBurstLimit: 0 } }));
};`),
    });
    killFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['lambda:PutFunctionConcurrency'],
      resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${props.usersFunctionName}`],
    }));
    killFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['apigateway:PATCH'],
      resources: [`arn:${this.partition}:apigateway:${this.region}::/apis/${props.apiId}/stages/$default`],
    }));
    killTopic.addSubscription(new subs.LambdaSubscription(killFn));

    // ---- Budgets ----
    const notifications = (withKill: boolean) =>
      ([['ACTUAL', 50], ['ACTUAL', 80], ['ACTUAL', 100], ['FORECASTED', 100]] as const).map(([type, pct]) => ({
        notification: {
          notificationType: type,
          comparisonOperator: 'GREATER_THAN',
          threshold: pct,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [
          { subscriptionType: 'EMAIL', address: props.email },
          ...(withKill && type === 'ACTUAL' && pct === 100
            ? [{ subscriptionType: 'SNS', address: killTopic.topicArn }] : []),
        ],
      }));

    const budget = (id: string, name: string, limit: number, withKill: boolean, service?: string) =>
      new budgets.CfnBudget(this, id, {
        budget: {
          budgetName: name,
          budgetType: 'COST',
          timeUnit: 'MONTHLY',
          budgetLimit: { amount: limit, unit: 'USD' },
          // Credits would hide spending that free tier does not cover.
          costTypes: { includeCredit: true },
          ...(service ? { costFilters: { Service: [service] } } : {}),
        },
        notificationsWithSubscribers: notifications(withKill),
      });

    // Free-tier usage is billed at 0, so any real cost means the free tier was exceeded.
    budget('TotalBudget', 'dcn-g4-total-monthly', props.limitUsd, true);
    budget('RdsBudget', 'dcn-g4-aurora', props.limitUsd, false, 'Amazon Relational Database Service');
    budget('MqBudget', 'dcn-g4-amazon-mq', props.limitUsd, false, 'Amazon MQ');
    budget('LambdaBudget', 'dcn-g4-lambda', props.limitUsd, false, 'AWS Lambda');
    budget('ApiGwBudget', 'dcn-g4-apigateway', props.limitUsd, false, 'Amazon API Gateway');
  }
}