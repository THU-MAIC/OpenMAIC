/**
 * Buying from a plan's account in the settings page: what the browser and the
 * server exchange. Everything sold, its price and its terms come from the
 * plan's provider, which also takes the payment. Nothing about an order is
 * stored here.
 */

/** Where the user scans the payment code. */
export type PaymentMethod = 'wechat' | 'alipay';

/** A subscription to the plan, or extra credits on top of one. */
export type PlanProduct = 'subscription' | 'credits';

export interface PlanOffer {
  product: PlanProduct;
  /** `month` or `year` for a subscription, else the provider's id of the pack. */
  id: string;
  /** Every week for a subscription, once for a pack. */
  credits: number;
  /** In fen (1/100 CNY), as every amount here. */
  price: number;
  /** `price` is for the first month only; the later ones cost this. */
  laterPrice?: number;
}

export interface PlanAgreement {
  type: string;
  version: string;
  title: string;
  url: string;
}

export interface PlanOrder {
  id: string;
  product: PlanProduct;
  offerId: string;
  method: PaymentMethod;
  amount: number;
  /** `paid`: the money arrived and what was bought is about to. `closed`: it can no longer be paid. */
  state: 'pending' | 'paid' | 'credited' | 'closed';
  /** While pending: what WeChat's code encodes, or Alipay's payment page. */
  paymentUrl?: string;
}

export interface PlanShop {
  /** What is on sale now. */
  offers: PlanOffer[];
  methods: PaymentMethod[];
  agreements: PlanAgreement[];
  /** The orders the account has yet to finish, at most one per product. */
  orders: PlanOrder[];
}

/** Why the provider would not sell. */
export type PurchaseRefusal =
  /** The credential was given before the plan could be bought from here, or no longer works. */
  | 'RECONNECT'
  | 'PHONE_REQUIRED'
  | 'AGREEMENTS_CHANGED'
  /** What was asked for is not on sale (any more). */
  | 'NOT_ON_SALE'
  | 'UNAVAILABLE';
