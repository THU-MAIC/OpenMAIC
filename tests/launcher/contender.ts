import { openInstance } from '../../launcher/postgres/instance';

// Hold the winner until the parent has collected all five responses.
async function contend() {
  const [home, bin] = process.argv.slice(2);
  const server = await openInstance({ home, bin, owner: 'test' });
  process.on('disconnect', () => void server.stop());
  process.send!('opened');
}

contend().catch((error) => {
  process.send!(error.message);
  process.disconnect();
});
