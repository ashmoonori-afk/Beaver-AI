import { createLedgerToolGuardObserver } from '../internal/ledger-tool-guard-observer.js';
import {
  createNativeToolGuardHost,
  runToolGuard,
  type ToolGuardHost,
  type ToolGuardObserver,
} from '../internal/tool-guard.js';

export interface InternalHookDependencies {
  readonly observer?: ToolGuardObserver;
  readonly host?: ToolGuardHost;
}

export async function runInternalHook(
  argv: string[],
  dependencies: InternalHookDependencies = {},
): Promise<number> {
  const hookName = argv[0];
  const host = dependencies.host ?? createNativeToolGuardHost();
  if (hookName !== 'tool-guard') {
    host.writeError('beaver: unknown internal hook\n');
    return 2;
  }
  return runToolGuard(argv.slice(1), {
    observer: dependencies.observer ?? createLedgerToolGuardObserver(),
    host,
  });
}
