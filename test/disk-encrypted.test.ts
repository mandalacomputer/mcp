import { describe, expect, it } from 'vitest';
import { describe as describeComputer } from '../src/format.js';

// The summary line says a computer's disk is encrypted at rest only when the
// platform says it is.
describe('disk_encrypted in the summary line', () => {
  const box = (extra: Record<string, unknown>) => ({
    id: 'vm-1',
    name: 'demo',
    status: 'running',
    ...extra,
  });

  it('is said when true', () => {
    expect(describeComputer(box({ disk_encrypted: true }))).toContain('disk encrypted at rest');
  });

  it('says nothing when false or absent', () => {
    expect(describeComputer(box({ disk_encrypted: false }))).not.toContain('encrypted');
    expect(describeComputer(box({}))).not.toContain('encrypted');
  });
});
