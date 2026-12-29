// Run: claude plugin test . (no login needed)
import type { Register } from 'claude-code';
import { expect, test } from 'claude-code/testing';

// Another mod, the way a companion plugin would use the noun.
const consumer: { name: string; register: Register } = {
  name: 'consumer',
  register: (on) => {
    on('command.run', { command: 'probe' }, async ($, e) => {
      try {
        const answer = e.args === 'info' ? await $.handoff.info() : await $.handoff.save({ body: 'text', slug: 'topic' });
        return { text: JSON.stringify(answer) };
      } catch (error) {
        return { text: `rejected: ${String(error)}` };
      }
    });
  },
};
const FROM_PROMPT = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as const;
const INFO =
  'contract=1\ncommand=/handoff:handoff\nmax_bytes=8000\nloaded_text=Handoff note: \n' +
  'folder=/work/a=b/.handoffs\nfolder=/config/handoffs/work/a=b\ntemplate:\n# <title>\n\n## Goal\n';

test('info gives another mod the contract', { plugins: [consumer] }, async ($, on) => {
  on('session.start', ($, e) => ({ cwd: e.cwd }));
  on('session.root', () => ({ value: '/work/a=b/a-worktree-entered-later' }));
  on('process.run', ($, e) => {
    expect(e.argv.slice(2)).toEqual(['info', '/work/a=b']);
    return { value: { exitCode: 0, stdout: INFO, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } };
  });
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work/a=b' });
  const answer = await $.command.run({ command: 'probe', args: 'info', ...FROM_PROMPT });
  expect(JSON.parse(answer.text ?? '')).toEqual({
    contract: 1,
    command: '/handoff:handoff',
    maxBytes: 8000,
    loadedText: 'Handoff note: ',
    folders: ['/work/a=b/.handoffs', '/config/handoffs/work/a=b'],
    template: '# <title>\n\n## Goal\n',
  });
});

test('save hands the note to the script as an automatic one', { plugins: [consumer] }, async ($, on) => {
  on('session.root', () => ({ value: '/work' }));
  on('process.run', ($, e) => {
    expect(e.argv.slice(2)).toEqual(['save', '--auto', '/work', 'topic']);
    expect(e.init?.stdin).toBe('text');
    return { value: { exitCode: 0, stdout: '/n/1.md\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } };
  });
  const answer = await $.command.run({ command: 'probe', args: 'save', ...FROM_PROMPT });
  expect(JSON.parse(answer.text ?? '')).toEqual({ path: '/n/1.md' });
});

test('save rejects with the reason when nothing was saved', { plugins: [consumer] }, async ($, on) => {
  on('session.root', () => ({ value: '/work' }));
  on('process.run', () => ({
    value: { exitCode: 1, stdout: '', stderr: 'handoff: cannot write\n', isStdoutTruncated: false, isStderrTruncated: false },
  }));
  const answer = await $.command.run({ command: 'probe', args: 'save', ...FROM_PROMPT });
  expect(answer.text).toContain('handoff: cannot write');
});
