#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DcnStack } from '../lib/dcn-stack';
import { BudgetStack } from '../lib/budget-stack';
import 'dotenv/config'

const app = new cdk.App();
const email = app.node.tryGetContext('budgetEmail') as string;
if (!email || email.includes('example.com')) throw new Error('Set "budgetEmail" in cdk.json (or -c budgetEmail=you@mail.com)');

const env = { account: process.env.AWS_ACCOUNT, region: process.env.AWS_REGION };

const dcn = new DcnStack(app, 'DcnStack', { env, alertEmail: email });
// Cross-stack references (function name, API id) already make DcnBudgetStack depend on DcnStack.
// Kill switch only; the budgets are created by scripts/budgets.sh (see lib/budget-stack.ts).
new BudgetStack(app, 'DcnBudgetStack', {
  env,
  usersFunctionName: dcn.usersFn.functionName,
  apiId: dcn.httpApi.apiId,
});
