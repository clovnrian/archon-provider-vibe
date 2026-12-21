import { serveProvider } from '@archon/provider-contract/plugin';
import { descriptor } from './provider';
import { SUPERVISOR_MODE, SupervisedVibeProvider, superviseVibe } from './supervisor';
import { GROUP_MODE, holdVibeGroup } from './vibe-cli';

const [mode, executable, ...args] = process.argv.slice(2);
if (mode === GROUP_MODE && executable !== undefined) {
  holdVibeGroup(executable, args);
} else if (mode === SUPERVISOR_MODE) {
  await superviseVibe();
} else {
  // Closing input lets the protocol server abort and drain live turns on shutdown.
  const stop = () => { process.stdin.destroy(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  try {
    await serveProvider({ descriptor, create: () => new SupervisedVibeProvider() });
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  }
}
