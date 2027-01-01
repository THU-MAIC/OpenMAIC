/**
 * The `profile` resource: how a learner introduces themselves to the teachers
 * and agents of their courses. One per owner. An owner that several people
 * share (`shared`) has none: each client keeps its own person's.
 */
import { Type, type Static } from 'typebox';

/** The same limits as `learnerProfile` of a generation. */
const Nickname = Type.String({ maxLength: 2000 });
const Bio = Type.String({ maxLength: 2000 });
const Avatar = Type.String({
  maxLength: 200_000,
  description:
    'The path of a picture the web app ships, or a small picture as a data URL. Empty: none chosen.',
});

export const Profile = Type.Object({
  seq: Type.Integer({
    minimum: 0,
    description: '0: the owner has not saved a profile yet.',
  }),
  nickname: Nickname,
  avatar: Avatar,
  bio: Bio,
});
export type Profile = Static<typeof Profile>;

export const UpdateProfileBody = Type.Object(
  {
    expectedSeq: Type.Integer({
      minimum: 0,
      description: 'The `seq` of the profile that was changed.',
    }),
    nickname: Type.Optional(Nickname),
    avatar: Type.Optional(Avatar),
    bio: Type.Optional(Bio),
  },
  { additionalProperties: false, description: 'What is left out stays as it is.' },
);
export type UpdateProfileBody = Static<typeof UpdateProfileBody>;
