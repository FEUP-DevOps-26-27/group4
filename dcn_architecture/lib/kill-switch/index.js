// Kill switch: shuts down everything that costs money or could run up a bill.
// Triggered through the kill topic by the cost budgets (scripts/budgets.sh) and by the broker traffic alarm
// (lib/budget-stack.ts). Each step is independent: one failing does not stop the others.
// How to bring things back afterwards: README.md, "Cost control".

/**
 * Runs every shutdown step. `call(service, command, input)` sends one AWS SDK command, e.g.
 * call('mq', 'DeleteBroker', { BrokerId }); tests pass a fake one.
 */
async function killAll(call, env, log = console.log) {
  const steps = [
    // Amazon MQ cannot be paused: deleting it is the only way to stop its traffic and its hourly price.
    ['delete the broker', async () => {
      if (!env.BROKER_NAME) return 'no broker configured';
      const { BrokerSummaries = [] } = await call('mq', 'ListBrokers', { MaxResults: 100 });
      const broker = BrokerSummaries.find((b) => b.BrokerName === env.BROKER_NAME);
      if (!broker) return 'already gone';
      if (broker.BrokerState === 'DELETION_IN_PROGRESS') return 'already being deleted';
      await call('mq', 'DeleteBroker', { BrokerId: broker.BrokerId });
      return 'deleting';
    }],
    ['block the API', async () => {
      await call('apigatewayv2', 'UpdateStage', {
        ApiId: env.API_ID, StageName: '$default',
        DefaultRouteSettings: { ThrottlingRateLimit: 0, ThrottlingBurstLimit: 0 },
      });
      return 'throttled to 0';
    }],
    ['block the Users Lambda', async () => {
      await call('lambda', 'PutFunctionConcurrency', { FunctionName: env.FN, ReservedConcurrentExecutions: 0 });
      return 'concurrency 0';
    }],
    ['stop the database', async () => {
      try {
        await call('rds', 'StopDBInstance', { DBInstanceIdentifier: env.DB_ID });
        return 'stopping (AWS starts it again by itself after 7 days)';
      } catch (e) {
        if (e.name === 'InvalidDBInstanceStateFault') return 'not running';
        throw e;
      }
    }],
  ];

  const failed = [];
  for (const [name, run] of steps) {
    try {
      log(`kill switch: ${name}: ${await run()}`);
    } catch (e) {
      failed.push(name);
      log(`kill switch: ${name}: FAILED ${e.name || ''} ${e.message}`);
    }
  }
  // Failing makes Lambda retry the whole run (twice); the steps that worked are safe to repeat.
  if (failed.length) throw new Error(`kill switch: failed to ${failed.join(', ')}`);
}

const CLIENT = { mq: 'MQClient', apigatewayv2: 'ApiGatewayV2Client', lambda: 'LambdaClient', rds: 'RDSClient' };
const clients = {};
async function sdkCall(service, command, input) {
  const mod = require(`@aws-sdk/client-${service}`); // included in the Lambda Node.js runtime
  clients[service] ??= new mod[CLIENT[service]]({});
  return clients[service].send(new mod[`${command}Command`](input));
}

exports.killAll = killAll;
exports.handler = async (event) => {
  console.log('kill switch triggered', JSON.stringify(event).slice(0, 2000));
  await killAll(sdkCall, process.env);
};
