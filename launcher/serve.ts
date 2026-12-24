// The CLI keeps ownership of stdout and of its existing external Runtime path.
import { launchLocal } from './local';

async function main() {
  if (!process.connected) throw new Error('Start this command through openmaic serve.');
  const handled = await launchLocal('serve', process.argv.slice(2), (result) =>
    process.send?.(result),
  );
  if (!handled && process.connected) process.send?.({ fallback: true });
}
main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    if (process.connected) process.disconnect();
  });
