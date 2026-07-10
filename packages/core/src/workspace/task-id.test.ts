import { describe, expect, it } from 'vitest';

import { taskLedgerId } from './task-id.js';

describe('taskLedgerId', () => {
  it('namespaces equal plan task ids by run', () => {
    expect(taskLedgerId('r-one', 'coder')).toBe('r-one:coder');
    expect(taskLedgerId('r-one', 'coder')).not.toBe(taskLedgerId('r-two', 'coder'));
  });
});
