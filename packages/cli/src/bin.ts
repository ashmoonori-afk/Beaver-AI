#!/usr/bin/env node

import { pathToFileURL } from 'node:url';

import {
  COMPATIBILITY_ALIASES,
  INTERNAL_COMMANDS,
  PUBLIC_COMMAND_NAMES,
  PUBLIC_COMMANDS,
} from './commands/index.js';
import { setColorOverride } from './render/colors.js';

export interface CliIo {
  readonly stdout: Pick<NodeJS.WriteStream, 'write'>;
  readonly stderr: Pick<NodeJS.WriteStream, 'write'>;
}

const DEFAULT_IO: CliIo = Object.freeze({ stdout: process.stdout, stderr: process.stderr });

export function formatUsage(): string {
  return `usage: beaver <${PUBLIC_COMMAND_NAMES.join(' | ')}> [options]\n`;
}

export function printUsage(stream: Pick<NodeJS.WriteStream, 'write'>): void {
  stream.write(formatUsage());
}

export async function main(argv: string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const rest: string[] = [];
  for (const argument of argv) {
    if (argument === '--no-color') {
      setColorOverride(false);
      continue;
    }
    rest.push(argument);
  }

  const subcommand = rest[0];
  if (!subcommand || subcommand === '--help' || subcommand === '-h') {
    printUsage(io.stdout);
    return 0;
  }

  const publicHandler = PUBLIC_COMMANDS[subcommand as keyof typeof PUBLIC_COMMANDS];
  if (publicHandler) return publicHandler(rest.slice(1));

  const internalHandler = INTERNAL_COMMANDS[subcommand as keyof typeof INTERNAL_COMMANDS];
  if (internalHandler) return internalHandler(rest.slice(1));

  const alias = COMPATIBILITY_ALIASES[subcommand as keyof typeof COMPATIBILITY_ALIASES];
  if (alias) {
    io.stderr.write(
      `beaver: '${subcommand}' is deprecated; use '${alias.replacement}' (removed in ${alias.removeIn})\n`,
    );
    return alias.handler(rest.slice(1));
  }

  io.stderr.write(`beaver: unknown subcommand '${subcommand}'\n`);
  printUsage(io.stderr);
  return 2;
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && import.meta.url === pathToFileURL(entry).href;
}

if (isDirectEntry()) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      process.stderr.write(`beaver: fatal: ${(error as Error).message}\n`);
      process.exit(1);
    });
}
