import { describe, expect, it, vi } from 'vitest';

import { setColorOverride } from '../../render/colors.js';
import { COMMAND_NAMES, COMMANDS } from '../index.js';
import { runModels } from '../models.js';

describe('runModels', () => {
  it('renders every built-in profile and its resolved prompt preset as a table', async () => {
    setColorOverride(false);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const code = await runModels([]);

    expect(code).toBe(0);
    const text = output.mock.calls.map((call) => String(call[0])).join('');
    expect(text).toContain('models: 2 profiles');
    expect(text).toContain('profile id');
    expect(text).toContain('claude-code/sonnet-4.6');
    expect(text).toContain('claude-sonnet-4-6');
    expect(text).toContain('beaver-claude');
    expect(text).toContain('codex/default');
    expect(text).toContain('beaver-codex');
    expect(text).toContain('global+provider');
    output.mockRestore();
  });

  it('emits stable machine-readable JSON', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    const code = await runModels(['--json']);

    expect(code).toBe(0);
    const rows = JSON.parse(String(output.mock.calls[0]![0])) as Array<{
      id: string;
      provider: string;
      model: string;
      family: string;
      default: boolean;
      providerDefault: boolean;
      promptPreset: string | null;
    }>;
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.provider === 'claude-code')).toEqual({
      id: 'claude-code/sonnet-4.6',
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      family: 'claude',
      default: true,
      providerDefault: true,
      promptPreset: 'beaver-claude',
    });
    expect(rows.find((row) => row.provider === 'codex')).toMatchObject({
      family: 'codex',
      default: false,
      providerDefault: true,
      promptPreset: 'beaver-codex',
    });
    output.mockRestore();
  });

  it('is registered in the CLI command index', () => {
    expect(COMMANDS['models']).toBe(runModels);
    expect(COMMAND_NAMES).toContain('models');
  });
});
