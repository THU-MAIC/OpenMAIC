/**
 * Plans an owner connects by signing in to an account, and what can be bought
 * for them. What a plan is and where it signs in is its own module's matter:
 * here a plan is an id.
 */
import { Type, type Static } from 'typebox';

export const PlanId = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$' });
export const PlanSignInId = Type.String({ minLength: 1, maxLength: 256 });
export const PlanOrderId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,128}$' });

export const PlanConnection = Type.Object({
  available: Type.Boolean({ description: 'Whether this owner can connect the plan here.' }),
  reason: Type.Optional(Type.String({ description: 'Why it is not available.' })),
  state: Type.Union([
    Type.Literal('disconnected'),
    Type.Literal('connected'),
    Type.Literal('sharing-disabled'),
    Type.Literal('reauth-required'),
  ]),
  email: Type.Optional(Type.String()),
  noticeAcknowledged: Type.Boolean(),
  canForgetRegistration: Type.Optional(Type.Literal(true)),
});
export type PlanConnection = Static<typeof PlanConnection>;

export const PlanModels = Type.Object({
  models: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      contextWindow: Type.Optional(Type.Number()),
      vision: Type.Optional(Type.Boolean()),
      thinking: Type.Optional(
        Type.Unknown({ description: 'Which thinking controls the model has.' }),
      ),
    }),
  ),
});
export type PlanModels = Static<typeof PlanModels>;

export const PlanModelsQuery = Type.Object({
  refresh: Type.Optional(Type.Boolean({ description: 'true: ask the plan again.' })),
});

export const StartPlanSignInBody = Type.Object(
  {
    origin: Type.Optional(
      Type.String({
        maxLength: 2048,
        description:
          'The origin of the page that asks. It decides whether the browser can come back to it.',
      }),
    ),
    locale: Type.Optional(
      Type.String({ maxLength: 35, description: 'The language of the page shown at the end.' }),
    ),
    slots: Type.Optional(
      Type.Union([Type.Literal('keep'), Type.Literal('overwrite')], {
        description: 'Whether the plan takes over slots that have an assignment already.',
      }),
    ),
  },
  { additionalProperties: false },
);
export type StartPlanSignInBody = Static<typeof StartPlanSignInBody>;

export const PlanSignIn = Type.Object({
  attemptId: PlanSignInId,
  url: Type.String({ description: 'The page to open.' }),
  expiresAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  flow: Type.Union([Type.Literal('browser'), Type.Literal('paste'), Type.Literal('code')], {
    description:
      '`browser`: the browser comes back by itself. `paste`: the user copies the address it ends at into complete-sign-in. `code`: the user enters `userCode` on the page.',
  }),
  userCode: Type.Optional(Type.String()),
  interval: Type.Optional(
    Type.Number({ description: 'Seconds between two checks of a `code` sign-in.' }),
  ),
});
export type PlanSignIn = Static<typeof PlanSignIn>;

export const PlanSignInOutcome = Type.Object({
  outcome: Type.Union([
    Type.Literal('pending'),
    Type.Literal('connected'),
    Type.Literal('sharing-disabled'),
    Type.Literal('cancelled'),
    Type.Literal('denied'),
    Type.Literal('expired'),
    Type.Literal('account-mismatch'),
    Type.Literal('invalid-callback'),
    Type.Literal('failed'),
  ]),
});
export type PlanSignInOutcome = Static<typeof PlanSignInOutcome>;

export const CompletePlanSignInBody = Type.Object(
  {
    address: Type.String({
      minLength: 1,
      maxLength: 8192,
      writeOnly: true,
      description: 'The whole address the browser ended at, with its query.',
    }),
    attemptId: Type.Optional(PlanSignInId),
  },
  { additionalProperties: false },
);
export type CompletePlanSignInBody = Static<typeof CompletePlanSignInBody>;

export const CompletedPlanSignIn = Type.Object({
  outcome: PlanSignInOutcome.properties.outcome,
  locale: Type.Optional(Type.String({ description: 'As the sign-in was started with.' })),
  returnTo: Type.Optional(
    Type.String({ description: 'The origin of the page the sign-in was started from.' }),
  ),
});
export type CompletedPlanSignIn = Static<typeof CompletedPlanSignIn>;

export const PlanDisconnected = Type.Object({
  revoked: Type.Boolean({
    description: 'False: the plan did not confirm that it revoked the connection.',
  }),
});
export type PlanDisconnected = Static<typeof PlanDisconnected>;

const Product = Type.Union([Type.Literal('subscription'), Type.Literal('credits')]);
const PaymentMethod = Type.Union([Type.Literal('wechat'), Type.Literal('alipay')]);

export const PlanOrder = Type.Object({
  id: PlanOrderId,
  product: Product,
  offerId: Type.String(),
  method: PaymentMethod,
  amount: Type.Number({ description: 'In fen (1/100 CNY).' }),
  state: Type.Union(
    [
      Type.Literal('pending'),
      Type.Literal('paid'),
      Type.Literal('credited'),
      Type.Literal('closed'),
    ],
    {
      description:
        '`paid`: the money arrived and what was bought is about to. `closed`: it can no longer be paid.',
    },
  ),
  paymentUrl: Type.Optional(
    Type.String({ description: 'While pending: what the payment code encodes.' }),
  ),
});
export type PlanOrder = Static<typeof PlanOrder>;

export const PlanShop = Type.Object({
  offers: Type.Array(
    Type.Object({
      product: Product,
      id: Type.String(),
      credits: Type.Number(),
      price: Type.Number({ description: 'In fen (1/100 CNY).' }),
      laterPrice: Type.Optional(
        Type.Number({ description: '`price` is for the first month; the later ones cost this.' }),
      ),
    }),
  ),
  methods: Type.Array(PaymentMethod),
  agreements: Type.Array(
    Type.Object({
      type: Type.String(),
      version: Type.String(),
      title: Type.String(),
      url: Type.String(),
    }),
  ),
  orders: Type.Array(PlanOrder, { description: 'The ones not finished yet.' }),
});
export type PlanShop = Static<typeof PlanShop>;

export const OrderFromPlanBody = Type.Object(
  {
    product: Product,
    offerId: Type.String({ minLength: 1 }),
    method: PaymentMethod,
    agreements: Type.Array(Type.Object({ type: Type.String(), version: Type.String() }), {
      description: 'The agreements the user accepted, in the version the shop answered.',
    }),
  },
  { additionalProperties: false },
);
export type OrderFromPlanBody = Static<typeof OrderFromPlanBody>;
