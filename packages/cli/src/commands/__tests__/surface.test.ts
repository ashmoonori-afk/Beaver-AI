import { describe, expect, it, vi } from 'vitest';

import { formatUsage, main } from '../../bin.js';
import {
  COMPATIBILITY_ALIASES,
  INTERNAL_COMMANDS,
  PUBLIC_COMMAND_NAMES,
  PUBLIC_COMMANDS,
} from '../index.js';

describe('minimal CLI surface', () => {
  it('publishes exactly six commands and keeps hooks and aliases out of help', async () => {
    expect(Object.keys(PUBLIC_COMMANDS)).toEqual([
      'init',
      'run',
      'inspect',
      'answer',
      'abort',
      'eval',
    ]);
    expect(PUBLIC_COMMAND_NAMES).toHaveLength(6);
    expect(Object.keys(INTERNAL_COMMANDS)).toEqual(['__hook']);
    expect(Object.keys(COMPATIBILITY_ALIASES)).toEqual(
      expect.arrayContaining([
        'status',
        'logs',
        'checkpoints',
        'costs',
        'models',
        'refine',
        'resume',
      ]),
    );

    const usage = formatUsage();
    expect(usage).toBe('usage: beaver <init | run | inspect | answer | abort | eval> [options]\n');
    expect(usage).not.toContain('__hook');
    for (const alias of Object.keys(COMPATIBILITY_ALIASES)) expect(usage).not.toContain(alias);

    let stdout = '';
    let stderr = '';
    const code = await main(['--help'], {
      stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
      stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
    });
    expect(code).toBe(0);
    expect(stdout).toBe(usage);
    expect(stderr).toBe('');
  });

  it('warns for compatibility aliases without counting them as public commands', async () => {
    let stderr = '';
    const processError = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const code = await main(['resume', 'run-1'], {
      stdout: { write: () => true },
      stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
    });
    expect(code).toBe(2);
    expect(stderr).toContain("'resume' is deprecated");
    expect(stderr).toContain('run --resume <run-id>');
    processError.mockRestore();
  });
});
