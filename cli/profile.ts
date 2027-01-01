/** The commands on the learner's profile. */
import type { Profile } from '../runtime/contract/generated/sdk';

import { send, usage, type Command, type Values } from './command';
import type { RuntimeConnection } from './connection';
import { EXIT } from './errors';
import { plain } from './output';

const readProfile = (connection: RuntimeConnection): Promise<Profile> =>
  connection.request((client, options) => client.getProfile({}, options));

/** The avatar is a path or a whole picture: only whether there is one is for people. */
const profileText = ({ nickname, bio, avatar }: Profile) =>
  [
    `Nickname: ${nickname ? plain(nickname) : '-'}`,
    `Bio:      ${bio ? plain(bio) : '-'}`,
    `Avatar:   ${avatar ? 'chosen in the web app' : '-'}`,
  ].join('\n');

function changeOf({ nickname, bio }: Values): { nickname?: string; bio?: string } {
  const change = {
    ...(typeof nickname === 'string' ? { nickname: nickname.trim() } : {}),
    ...(typeof bio === 'string' ? { bio } : {}),
  };
  if (!Object.keys(change).length) {
    throw usage('Say what to change: --nickname <name>, --bio <text> or both');
  }
  return change;
}

export const PROFILE_COMMANDS: Record<string, Command> = {
  'profile show': {
    resource: 'profile',
    async run({ connection, out }) {
      const profile = await readProfile(connection);
      out.result(profile, profileText(profile));
      return EXIT.ok;
    },
  },

  'profile set': {
    resource: 'profile',
    options: { nickname: { type: 'string' }, bio: { type: 'string' } },
    async run({ connection, out }, _, values) {
      const change = changeOf(values);
      const { seq } = await readProfile(connection);
      const body = { expectedSeq: seq, ...change };
      const receipt = await send(connection, { body }, (client, command, options) =>
        client.updateProfile(command, options),
      );
      out.result(receipt, 'Saved the profile');
      return EXIT.ok;
    },
  },
};
