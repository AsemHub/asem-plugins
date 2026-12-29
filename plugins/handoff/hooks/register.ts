// Offers the contract to other mods as `$.handoff` (see CONTRACT.md). It only
// passes calls on to handoff.sh, so the rules exist once. Loading notes is not
// done here: on company logins a user's mod hook on classic.SessionStart is
// skipped by default, while the command hook in hooks.json runs.
import type { EngineInterface, Register } from 'claude-code';
import type { Handoff } from '../types/index';

export const register: Register = (on) => {
  // The hook and the skill get CLAUDE_PROJECT_DIR, the folder the session started
  // in. $.session.root() moves when Claude enters a worktree, so it is not that.
  let startedIn: string | undefined;
  on('session.start', ($, e, next) => {
    startedIn ??= e.cwd;
    return next(e);
  });

  on('engine.create', async ($, e, next) => {
    const beneath: Omit<EngineInterface, 'handoff'> = await next(e);

    const project = async () => startedIn ?? (await beneath.session.root());
    const script = async (args: string[], stdin = ''): Promise<string> => {
      const argv = ['sh', `${beneath.plugin.root}/scripts/handoff.sh`, ...args];
      const { exitCode, stdout, stderr } = await beneath.process.run(argv, { stdin, timeoutMs: 8000 });
      if (exitCode !== 0) throw new Error(stderr.trim() || `handoff.sh ended with ${exitCode}`);
      return stdout;
    };

    const handoff: Handoff = {
      info: async () => {
        const text = await script(['info', await project()]);
        const split = text.indexOf('template:\n');
        const pairs = text
          .slice(0, split)
          .split('\n')
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const);
        const value = (key: string) => pairs.find(([name]) => name === key)?.[1] ?? '';
        return {
          contract: Number(value('contract')),
          command: value('command'),
          maxBytes: Number(value('max_bytes')),
          loadedText: value('loaded_text'),
          folders: pairs.filter(([name]) => name === 'folder').map(([, path]) => path),
          template: text.slice(split + 'template:\n'.length),
        };
      },
      save: async ({ body, slug = '' }) => {
        const path = await script(['save', '--auto', await project(), slug], body);
        return { path: path.trim() };
      },
    };

    return { ...beneath, handoff };
  });
};
