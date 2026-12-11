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
