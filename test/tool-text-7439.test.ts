import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { connect, installFakePlatform } from './harness.js';

// Tool descriptions and server instructions are what the model reads. These pin
// the platform-specific limits they now state.

let platform: ReturnType<typeof installFakePlatform>;
beforeEach(() => {
  platform = installFakePlatform();
});
afterEach(() => platform.restore());

type Props = Record<string, { description?: string }>;

async function surface() {
  const { client, close } = await connect();
  const list = (await client.listTools()).tools;
  const instructions = client.getInstructions() ?? '';
  await close();
  const byName = new Map(list.map((t) => [t.name, t]));
  const prop = (tool: string, name: string) =>
    ((byName.get(tool)?.inputSchema.properties ?? {}) as Props)[name]?.description ?? '';
  const desc = (tool: string) => byName.get(tool)?.description ?? '';
  return { desc, prop, instructions };
}

describe('background exec is Linux only', () => {
  it('says so in exec, its fields and the server instructions', async () => {
    const { desc, prop, instructions } = await surface();
    expect(desc('exec')).toContain(
      'Windows and macOS computers refuse background commands: run the work in the foreground',
    );
    expect(prop('exec', 'background')).toMatch(/^Linux only\./);
    expect(prop('exec', 'background')).toContain('409 (reason unsupported_on_macos)');
    expect(prop('exec', 'background')).toContain('400 (reason unsupported)');
    expect(prop('exec', 'timeout_s')).toContain(
      'Windows and macOS have no background commands, so there set timeout_s as high',
    );
    expect(prop('exec', 'cwd')).toContain('exit_code is 127 on Linux and Windows, and 1 on macOS');
    expect(prop('exec', 'cwd')).not.toContain('relative path is also accepted');
    expect(instructions).toContain(
      'On a Linux computer, anything slower than a few seconds wants exec with background: true',
    );
  });
});

describe('open_url is Linux only', () => {
  it('says so, with the Mac alternative', async () => {
    const { desc, instructions } = await surface();
    expect(desc('open_url')).toContain(
      'Linux only: a Windows computer refuses the desktop session',
    );
    expect(desc('open_url')).toContain("run `open '<url>'` with a plain exec");
    expect(instructions).toContain(
      'open_url is the reliable way to put a web page on the screen of a Linux computer',
    );
  });
});

describe('typing on macOS', () => {
  it('type_text says macOS is ASCII only and paste_text is unavailable there', async () => {
    const { desc } = await surface();
    expect(desc('type_text')).toContain('On a macOS computer typing is ASCII only');
    expect(desc('type_text')).toContain('paste_text is not available there');
    expect(desc('type_text')).toContain('pastes it in one step (not on macOS)');
    expect(desc('paste_text')).toContain('Not available on a macOS computer');
  });
});

describe('clone_snapshot of a macOS snapshot', () => {
  it('says memory: true is refused and the clone ends stopped', async () => {
    const { desc, prop } = await surface();
    expect(desc('clone_snapshot')).toContain(
      'A snapshot of a macOS computer is always a disk snapshot, and its clone ends its build stopped',
    );
    expect(desc('clone_snapshot')).toContain('template_unavailable');
    expect(prop('clone_snapshot', 'memory')).toContain(
      'true is refused with 422 (code not_supported_on_macos)',
    );
    expect(prop('clone_snapshot', 'memory')).toContain('Ignored for a Linux disk snapshot');
  });
});
