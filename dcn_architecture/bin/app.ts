#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DcnStack } from '../lib/dcn-stack';
import { BudgetStack } from '../lib/budget-stack';
import { FrontendStack } from '../lib/frontend-stack';
import * as fs from 'fs';
import * as path from 'path';
import 'dotenv/config'

const app = new cdk.App();
const email = app.node.tryGetContext('budgetEmail') as string;
if (!email || email.includes('example.com')) throw new Error('Set "budgetEmail" in cdk.json (or -c budgetEmail=you@mail.com)');

const env = { account: process.env.AWS_ACCOUNT, region: process.env.AWS_REGION };

const dcn = new DcnStack(app, 'DcnStack', { env, alertEmail: email });
// Cross-stack references (function name, API id) already make DcnBudgetStack depend on DcnStack.
// Kill switch and the broker traffic alarm; the budgets are created by scripts/budgets.sh (see lib/budget-stack.ts).
new BudgetStack(app, 'DcnBudgetStack', {
  env,
  alertEmail: email,
  usersFunctionName: dcn.usersFn.functionName,
  apiId: dcn.httpApi.apiId,
  dbInstanceId: dcn.usersDb.instanceIdentifier,
  dbInstanceArn: dcn.usersDb.instanceArn,
  brokerName: dcn.brokerName,
  brokerMiBPer5Min: Number(app.node.tryGetContext('killBrokerMiBPer5Min') ?? 100),
  apiRequestsPer5Min: Number(app.node.tryGetContext('killApiRequestsPer5Min') ?? 10000),
  websiteComment: FrontendStack.COMMENT,
  websiteMiBPer5Min: Number(app.node.tryGetContext('killWebsiteMiBPer5Min') ?? 200),
  websiteRequestsPer5Min: Number(app.node.tryGetContext('killWebsiteRequestsPer5Min') ?? 5000),
});

// Website (S3 + CloudFront). Only added when the frontend has been built, so backend-only runs
// (CI, ci.sh) work without it; a stack missing from the app is left alone by `cdk deploy --all`.
// Build and deploy it with: bash scripts/deploy-frontend.sh
const distPath = path.resolve(app.node.tryGetContext('frontendDist') ?? '../frontend/dist');
if (fs.existsSync(path.join(distPath, 'index.html'))) {
  new FrontendStack(app, 'DcnFrontendStack', { env, distPath });
}
