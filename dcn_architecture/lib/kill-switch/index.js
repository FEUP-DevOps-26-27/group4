// Kill switch: shuts down everything that costs money or could run up a bill.
// Triggered through the kill topic by the cost budgets (scripts/budgets.sh), the usage alarms and the website
// watcher (lib/budget-stack.ts). Each step is independent: one failing does not stop the others.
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
    // A disabled distribution serves nothing and costs nothing; it keeps its address and settings.
    ['disable the website', async () => {
      if (!env.WEBSITE_COMMENT) return 'no website configured';
      const site = await findWebsite(call, env.WEBSITE_COMMENT);
      if (!site) return 'not deployed';
      const { DistributionConfig, ETag } = await call('cloudfront', 'GetDistributionConfig', { Id: site.Id });
      if (!DistributionConfig.Enabled) return 'already disabled';
      await call('cloudfront', 'UpdateDistribution', {
        Id: site.Id, IfMatch: ETag, DistributionConfig: { ...DistributionConfig, Enabled: false },
      });
      return 'disabling';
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

/** The website's CloudFront distribution, found by its comment (the website stack is deployed separately). */
async function findWebsite(call, comment) {
  let Marker;
  do {
    const { DistributionList: list = {} } = await call('cloudfront', 'ListDistributions', Marker ? { Marker } : {});
    const site = (list.Items || []).find((d) => d.Comment === comment);
    if (site) return site;
    Marker = list.IsTruncated ? list.NextMarker : undefined;
  } while (Marker);
  return undefined;
}

/**
 * Website watcher, run every 5 minutes. CloudFront's metrics exist only in us-east-1, where the organization
 * allows no alarms or SNS topics, so this reads them from here and fires the kill switch through the kill topic
 * when a 5-minute period goes over a limit.
 */
async function watchWebsite(call, env, now = new Date(), log = console.log) {
  if (!env.WEBSITE_COMMENT) return 'no website configured';
  const site = await findWebsite(call, env.WEBSITE_COMMENT);
  if (!site || !site.Enabled) return 'website not deployed or disabled';
  const metric = (id, MetricName) => ({
    Id: id,
    MetricStat: {
      Metric: { Namespace: 'AWS/CloudFront', MetricName, Dimensions: [
        { Name: 'DistributionId', Value: site.Id }, { Name: 'Region', Value: 'Global' }] },
      Period: 300, Stat: 'Sum',
    },
  });
  const { MetricDataResults = [] } = await call('cloudwatch', 'GetMetricData', {
    StartTime: new Date(now.getTime() - 20 * 60 * 1000), EndTime: now, // metrics arrive a few minutes late
    MetricDataQueries: [metric('bytes', 'BytesDownloaded'), metric('requests', 'Requests')],
  }, 'us-east-1');
  const peak = (id) => Math.max(0, ...(MetricDataResults.find((r) => r.Id === id)?.Values || []));
  const bytes = peak('bytes'), requests = peak('requests');
  const maxBytes = Number(env.WEBSITE_MAX_BYTES), maxRequests = Number(env.WEBSITE_MAX_REQUESTS);
  log(`website ${site.Id}: peak 5 minutes ${bytes} bytes (limit ${maxBytes}), ${requests} requests (limit ${maxRequests})`);
  if (bytes <= maxBytes && requests <= maxRequests) return 'ok';
  await call('sns', 'Publish', {
    TopicArn: env.KILL_TOPIC_ARN,
    Subject: 'Kill switch: website traffic over its limit',
    Message: `CloudFront ${site.Id} served ${bytes} bytes and ${requests} requests in 5 minutes `
      + `(limits ${maxBytes} bytes, ${maxRequests} requests). The kill switch is shutting everything down.`,
  });
  return 'fired the kill switch';
}

const clients = {};
async function sdkCall(service, command, input, region) {
  const mod = require(`@aws-sdk/client-${service}`); // included in the Lambda Node.js runtime
  // Each package exports one client class (its name is not always predictable: client-mq exports MqClient).
  const [, Client] = Object.entries(mod).find(([name]) => name.endsWith('Client') && name !== '__Client');
  const Command = mod[`${command}Command`];
  if (!Command) throw new Error(`@aws-sdk/client-${service} has no ${command}Command`);
  const key = `${service}@${region || ''}`;
  clients[key] ??= new Client(region ? { region } : {});
  return clients[key].send(new Command(input));
}

exports.killAll = killAll;
exports.watchWebsite = watchWebsite;
exports.sdkCall = sdkCall;
exports.handler = async (event) => {
  console.log('kill switch triggered', JSON.stringify(event).slice(0, 2000));
  await killAll(sdkCall, process.env);
};
exports.watchHandler = async () => {
  console.log(`website watcher: ${await watchWebsite(sdkCall, process.env)}`);
};
