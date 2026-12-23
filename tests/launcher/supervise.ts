import { supervise } from '../../launcher/supervisor';

const [home, bin, webDirectory, port, mode = 'open', shutdownMs = '30000'] = process.argv.slice(2);
supervise(
  {
    home,
    bin,
    webDirectory,
    webPort: Number(port),
    owner: 'local',
    mode: mode === 'create' ? 'create' : 'open',
    web: process.argv[8] === 'start' ? 'start' : 'dev',
    shutdownMs: Number(shutdownMs),
    appEnv: { NODE_ENV: 'development', ...JSON.parse(process.env.TEST_APP_ENV ?? '{}') },
  },
  (info) => process.send?.(info),
).then(
  () => {
    if (process.connected) process.disconnect();
  },
  (error) => {
    console.error(error.message);
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  },
);
