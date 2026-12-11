// Tests the kill switch logic (lib/kill-switch/index.js) with a fake AWS: nothing real is called.
const { killAll } = require('../lib/kill-switch/index.js');

const ENV = { FN: 'users-fn', API_ID: 'api123', DB_ID: 'users-db', BROKER_NAME: 'dcn-g4-rabbitmq-2' };
const awsError = (name: string) => Object.assign(new Error(name), { name });

/** A fake `call(service, command, input)` that records calls; `answers` can override any command. */
function fakeAws(answers: Record<string, (input: any) => any> = {}) {
  const calls: Array<[string, string, any]> = [];
  const call = async (service: string, command: string, input: any) => {
    calls.push([service, command, input]);
    const key = `${service}.${command}`;
    if (answers[key]) return answers[key](input);
    if (key === 'mq.ListBrokers') return { BrokerSummaries: [{ BrokerName: 'dcn-g4-rabbitmq-2', BrokerId: 'b-1', BrokerState: 'RUNNING' }] };
    return {};
  };
  return { call, calls, made: () => calls.map(([s, c]) => `${s}.${c}`) };
}
const quiet = () => {};

test('shuts everything down: deletes the broker, blocks the API and the Lambda, stops the database', async () => {
  const aws = fakeAws();
  await killAll(aws.call, ENV, quiet);
  expect(aws.made()).toEqual([
    'mq.ListBrokers', 'mq.DeleteBroker', 'apigatewayv2.UpdateStage', 'lambda.PutFunctionConcurrency', 'rds.StopDBInstance',
  ]);
  const input = (cmd: string) => aws.calls.find(([, c]) => c === cmd)![2];
  expect(input('DeleteBroker')).toEqual({ BrokerId: 'b-1' });
  expect(input('UpdateStage')).toMatchObject({ ApiId: 'api123', StageName: '$default', DefaultRouteSettings: { ThrottlingRateLimit: 0, ThrottlingBurstLimit: 0 } });
  expect(input('PutFunctionConcurrency')).toEqual({ FunctionName: 'users-fn', ReservedConcurrentExecutions: 0 });
  expect(input('StopDBInstance')).toEqual({ DBInstanceIdentifier: 'users-db' });
});

test('only deletes the broker with our name', async () => {
  const aws = fakeAws({ 'mq.ListBrokers': () => ({ BrokerSummaries: [{ BrokerName: 'someone-else', BrokerId: 'b-9', BrokerState: 'RUNNING' }] }) });
  await killAll(aws.call, ENV, quiet);
  expect(aws.made()).not.toContain('mq.DeleteBroker');
});

test('safe to run again: a broker already being deleted and a stopped database are not errors', async () => {
  const aws = fakeAws({
    'mq.ListBrokers': () => ({ BrokerSummaries: [{ BrokerName: 'dcn-g4-rabbitmq-2', BrokerId: 'b-1', BrokerState: 'DELETION_IN_PROGRESS' }] }),
    'rds.StopDBInstance': () => { throw awsError('InvalidDBInstanceStateFault'); },
  });
  await expect(killAll(aws.call, ENV, quiet)).resolves.toBeUndefined();
  expect(aws.made()).not.toContain('mq.DeleteBroker');
});

test('with the broker disabled it skips the broker and still does the rest', async () => {
  const aws = fakeAws();
  await killAll(aws.call, { ...ENV, BROKER_NAME: '' }, quiet);
  expect(aws.made()).toEqual(['apigatewayv2.UpdateStage', 'lambda.PutFunctionConcurrency', 'rds.StopDBInstance']);
});

test('one failing step does not stop the others, and the run fails so Lambda retries it', async () => {
  const aws = fakeAws({ 'mq.DeleteBroker': () => { throw awsError('AccessDeniedException'); } });
  const log: string[] = [];
  await expect(killAll(aws.call, ENV, (l: string) => log.push(l))).rejects.toThrow('failed to delete the broker');
  expect(aws.made()).toEqual(expect.arrayContaining(['apigatewayv2.UpdateStage', 'lambda.PutFunctionConcurrency', 'rds.StopDBInstance']));
  expect(log.join('\n')).toMatch(/delete the broker: FAILED AccessDeniedException/);
});

// ---- Website (CloudFront) ----
const { watchWebsite } = require('../lib/kill-switch/index.js');
const SITE = { Id: 'E123', Comment: 'DCN G4 frontend', Enabled: true };
const siteAnswers = (site: any = SITE) => ({
  'cloudfront.ListDistributions': () => ({ DistributionList: { Items: [{ Id: 'EOTHER', Comment: 'someone else', Enabled: true }, site] } }),
  'cloudfront.GetDistributionConfig': () => ({ ETag: 'etag-1', DistributionConfig: { Comment: site.Comment, Enabled: site.Enabled, Origins: { Quantity: 1 } } }),
});

test('disables our website and keeps the rest of its settings', async () => {
  const aws = fakeAws(siteAnswers());
  await killAll(aws.call, { ...ENV, WEBSITE_COMMENT: 'DCN G4 frontend' }, quiet);
  const update = aws.calls.find(([, c]) => c === 'UpdateDistribution')![2];
  expect(update).toEqual({ Id: 'E123', IfMatch: 'etag-1', DistributionConfig: { Comment: 'DCN G4 frontend', Enabled: false, Origins: { Quantity: 1 } } });
});

test('an already disabled website is left alone', async () => {
  const aws = fakeAws(siteAnswers({ ...SITE, Enabled: false }));
  await killAll(aws.call, { ...ENV, WEBSITE_COMMENT: 'DCN G4 frontend' }, quiet);
  expect(aws.made()).not.toContain('cloudfront.UpdateDistribution');
});

const WATCH_ENV = { WEBSITE_COMMENT: 'DCN G4 frontend', WEBSITE_MAX_BYTES: '1000', WEBSITE_MAX_REQUESTS: '50', KILL_TOPIC_ARN: 'arn:topic' };
const traffic = (bytes: number[], requests: number[]) => ({
  ...siteAnswers(),
  'cloudwatch.GetMetricData': () => ({ MetricDataResults: [{ Id: 'bytes', Values: bytes }, { Id: 'requests', Values: requests }] }),
});

test('watcher: normal website traffic does nothing', async () => {
  const aws = fakeAws(traffic([10, 900], [3, 40]));
  await expect(watchWebsite(aws.call, WATCH_ENV, new Date(), quiet)).resolves.toBe('ok');
  expect(aws.made()).not.toContain('sns.Publish');
});

test('watcher: reads the metrics from us-east-1 for our distribution', async () => {
  const aws = fakeAws(traffic([], []));
  const calls: any[] = [];
  await watchWebsite(async (s: string, c: string, input: any, region?: string) => { calls.push([c, region, input]); return aws.call(s, c, input); }, WATCH_ENV, new Date(), quiet);
  const [, region, input] = calls.find(([c]) => c === 'GetMetricData');
  expect(region).toBe('us-east-1');
  expect(input.MetricDataQueries[0].MetricStat.Metric.Dimensions).toEqual([{ Name: 'DistributionId', Value: 'E123' }, { Name: 'Region', Value: 'Global' }]);
});

test.each([
  ['data', [1001], [1]],
  ['requests', [1], [51]],
])('watcher: one 5-minute period over the %s limit fires the kill switch', async (_what, bytes, requests) => {
  const aws = fakeAws(traffic(bytes as number[], requests as number[]));
  await expect(watchWebsite(aws.call, WATCH_ENV, new Date(), quiet)).resolves.toBe('fired the kill switch');
  expect(aws.calls.find(([, c]) => c === 'Publish')![2]).toMatchObject({ TopicArn: 'arn:topic' });
});

test('watcher: skips a disabled or missing website', async () => {
  const disabled = fakeAws(siteAnswers({ ...SITE, Enabled: false }));
  await watchWebsite(disabled.call, WATCH_ENV, new Date(), quiet);
  const missing = fakeAws({ 'cloudfront.ListDistributions': () => ({ DistributionList: { Items: [] } }) });
  await watchWebsite(missing.call, WATCH_ENV, new Date(), quiet);
  expect([...disabled.made(), ...missing.made()]).toEqual(['cloudfront.ListDistributions', 'cloudfront.ListDistributions']);
});
