import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

export interface BudgetStackProps extends cdk.StackProps {
  usersFunctionName: string; // disabled by the kill switch
  apiId: string;             // throttled to 0 by the kill switch
}

/**
 * Kill switch only. The budgets themselves are created by scripts/budgets.sh:
 * CloudFormation offers AWS::Budgets::Budget only in us-east-1, which the org SCP blocks.
 * The budgets publish to the topic exported here as KillTopicArn.
 */
export class BudgetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: BudgetStackProps) {
    super(scope, id, props);

    // ---- Kill switch: runs when ACTUAL spend reaches 100% of the limit ----
    const killTopic = new sns.Topic(this, 'BudgetKillTopic');
    killTopic.addToResourcePolicy(new iam.PolicyStatement({
      principals: [new iam.ServicePrincipal('budgets.amazonaws.com')],
      actions: ['sns:Publish'],
      resources: [killTopic.topicArn],
      conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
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

    new cdk.CfnOutput(this, 'KillTopicArn', { value: killTopic.topicArn });
  }
}
