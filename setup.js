// Creates the one login, or replaces it. Replacing it signs out every device.
// With --if-missing it does nothing when a login already exists.
import { createInterface } from 'node:readline';
import { openStore, readConfig, setOwner } from './store.js';

const db = openStore(readConfig().dataDir);
if (process.argv.includes('--if-missing') && db.prepare('SELECT 1 FROM owner').get()) process.exit();

const rl = createInterface({ input: process.stdin, output: process.stdout });
const lines = rl[Symbol.asyncIterator]();
const ask = async (question) => {
  rl.setPrompt(question);
  rl.prompt();
  const { value, done } = await lines.next();
  if (done) throw new Error('\nNothing saved.');
  return value.trim();
};
try {
  setOwner(db, await ask('Username: '), await ask('PIN (6 to 12 digits, shown as you type): '));
  console.log('Login saved. Any device that was signed in has been signed out.');
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rl.close();
}
