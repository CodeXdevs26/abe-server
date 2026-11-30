import mongoose, { ClientSession, Types } from "mongoose";
import { AppError } from "../../classes/appError";
import { buildDeliveryLocation } from "../../utils/buildDeliveryLocation";
import { generateOrderId } from "../../utils/orderIdGenerator";
import { BillingModel } from "../billing/billing.model";
import { CartModel } from "../cart/cart.model";
import firstResponderDiscountServices from "../first-responder-discount/first-responder-discount.service";
import PickupRequestModel from "../pickup-request/pickup-request.model";
import { ProductModel } from "../product/product.model";
import { ShippingModel } from "../shipping/shipping.model";
import { StoreModel } from "../store/store.model";
import voucherServices from "../voucher/voucher.service";
import OrderModel from "./order.model";

/**
 * Shared checkout logic for card (Stripe) and cash orders.
 *
 * Everything that involves money is derived on the server from the database:
 * product price and discount, the store an item belongs to, the delivery fee
 * and the customer's discount. Amounts sent by the client are ignored.
 */

const METERS_PER_MILE = 1609.34;
const SHIPPING_FEE_PER_MILE = 2;

const REWARD_TIERS = [
  { points: 2000, percentage: 0.2 },
  { points: 1000, percentage: 0.1 },
  { points: 500, percentage: 0.05 },
  { points: 100, percentage: 0.01 },
];

const ADDRESS_FIELDS = [
  "name",
  "email",
  "phone",
  "company_name",
  "street_address",
  "country",
  "state",
  "city",
  "zip_code",
  "house_no",
] as const;

type TFulfillmentType = "delivery" | "pickup" | "dine_in";

export type TCheckoutPayload = {
  items: { product: string; quantity: number }[];
  shipping_address?: Record<string, any>;
  billing_address?: Record<string, any>;
  fulfillment_type?: TFulfillmentType;
  payment_method?: string;
  pointsToRedeem?: number;
};

export type TPricedItem = {
  product: Types.ObjectId;
  name: string;
  quantity: number;
  discount: number;
  /** Unit price actually charged, after product and customer discounts */
  amount: number;
  amountCents: number;
};

export type TPricedStoreOrder = {
  store: Types.ObjectId;
  items: TPricedItem[];
  subtotal: number;
  shipping_fee: number;
  total: number;
};

export type TPricedCheckout = {
  fulfillment_type: TFulfillmentType;
  isDelivery: boolean;
  storeOrders: TPricedStoreOrder[];
  totalShippingFee: number;
  firstResponderDiscountPercentage: number;
  rewardPointsDiscountPercentage: number;
  appliedDiscountPercentage: number;
  /** Points to take from the customer once the order is confirmed */
  pointsToDeduct: number;
};

const toCents = (value: number) => Math.round(value * 100);
const fromCents = (value: number) => Number((value / 100).toFixed(2));

const pickAddressFields = (source: Record<string, any> = {}) => {
  const picked: Record<string, any> = {};
  for (const field of ADDRESS_FIELDS) {
    if (source[field] !== undefined) picked[field] = source[field];
  }
  // older clients send `house`
  if (picked.house_no === undefined && source.house !== undefined) {
    picked.house_no = source.house;
  }
  return picked;
};

const getValidRewardPoints = (user: any) => {
  const now = new Date();
  return (user.rewardPoints || []).filter(
    (entry: any) => entry.expiresAt > now && entry.remainingPoints > 0,
  );
};

/** Takes `points` from the customer's balance, oldest expiry first. */
export const deductRewardPoints = (user: any, points: number) => {
  let remaining = points;
  const validPoints = getValidRewardPoints(user).sort(
    (a: any, b: any) =>
      new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime(),
  );
  for (const entry of validPoints) {
    if (remaining <= 0) break;
    const used = Math.min(entry.remainingPoints, remaining);
    entry.remainingPoints -= used;
    remaining -= used;
  }
};

const getStoreShippingFees = async (
  storeIds: Types.ObjectId[],
  coordinates: { latitude: number; longitude: number },
) => {
  const distances = await StoreModel.aggregate([
    {
      $geoNear: {
        near: {
          type: "Point",
          coordinates: [coordinates.longitude, coordinates.latitude],
        },
        distanceField: "distance",
        spherical: true,
        key: "location",
        query: { _id: { $in: storeIds } },
      },
    },
    { $project: { _id: 1, distance: 1 } },
  ]);

  const fees = new Map<string, number>();
  distances.forEach((store: any) => {
    fees.set(
      store._id.toString(),
      toCents((store.distance / METERS_PER_MILE) * SHIPPING_FEE_PER_MILE),
    );
  });
  return fees;
};

export const priceCheckout = async (
  user: any,
  payload: TCheckoutPayload,
): Promise<TPricedCheckout> => {
  const fulfillment_type: TFulfillmentType =
    payload.fulfillment_type || "delivery";
  const isDelivery = fulfillment_type === "delivery";
  const shippingAddress = payload.shipping_address;

  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    throw new AppError(400, "At least one item is required");
  }

  if (isDelivery) {
    if (!shippingAddress || !buildDeliveryLocation(shippingAddress)) {
      throw new AppError(
        400,
        "Shipping address is required for delivery orders",
      );
    }
    if (
      typeof shippingAddress.location_coordinates?.latitude !== "number" ||
      typeof shippingAddress.location_coordinates?.longitude !== "number"
    ) {
      throw new AppError(
        400,
        "Shipping address coordinates are required for delivery orders",
      );
    }
  }

  // Merge duplicate lines and validate ids / quantities
  const quantities = new Map<string, number>();
  for (const item of payload.items) {
    const productId = String(item.product);
    const quantity = Number(item.quantity);
    if (!mongoose.isValidObjectId(productId)) {
      throw new AppError(400, "Invalid product id");
    }
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new AppError(400, "Quantity must be a whole number of at least 1");
    }
    quantities.set(productId, (quantities.get(productId) || 0) + quantity);
  }

  const products = await ProductModel.find({
    _id: { $in: [...quantities.keys()] },
    is_deleted: false,
  }).select("name price discount store quantity");

  if (products.length !== quantities.size) {
    throw new AppError(404, "One or more products are no longer available");
  }

  const carts = await CartModel.find({
    user: user._id,
    product: { $in: products.map((product) => product._id) },
  }).select("product quantity");
  const reserved = new Map(
    carts.map((cart: any) => [cart.product.toString(), cart.quantity]),
  );
  for (const product of products) {
    const id = product._id.toString();
    const shortfall = quantities.get(id)! - (reserved.get(id) || 0);
    if (shortfall > product.quantity) {
      throw new AppError(400, `${product.name} is out of stock`);
    }
  }

  const storeIds = [
    ...new Map(
      products.map((product) => [
        product.store.toString(),
        new Types.ObjectId(product.store.toString()),
      ]),
    ).values(),
  ];

  const activeStores = await StoreModel.countDocuments({
    _id: { $in: storeIds },
    is_deleted: false,
    is_blocked: false,
  });
  if (activeStores !== storeIds.length) {
    throw new AppError(400, "One or more stores are currently unavailable");
  }

  // Customer discount: the better of first-responder and reward-points tier
  const firstResponderDiscountPercentage =
    await firstResponderDiscountServices.getFirstResponderDiscountPercentage(
      user,
    );

  let rewardPointsDiscountPercentage = 0;
  let rewardPointsNeeded = 0;
  const requestedPoints = Number(payload.pointsToRedeem) || 0;
  const tier = REWARD_TIERS.find((entry) => requestedPoints >= entry.points);
  if (tier) {
    const available = getValidRewardPoints(user).reduce(
      (sum: number, entry: any) => sum + entry.remainingPoints,
      0,
    );
    if (available < tier.points) {
      throw new AppError(
        400,
        "Not enough valid reward points to redeem this tier.",
      );
    }
    rewardPointsDiscountPercentage = tier.percentage;
    rewardPointsNeeded = tier.points;
  }

  const appliedDiscountPercentage = Math.max(
    firstResponderDiscountPercentage,
    rewardPointsDiscountPercentage,
  );
  // Points are only spent when they are the discount that was actually applied
  const pointsToDeduct =
    rewardPointsDiscountPercentage > firstResponderDiscountPercentage
      ? rewardPointsNeeded
      : 0;

  const shippingFees = isDelivery
    ? await getStoreShippingFees(
        storeIds,
        shippingAddress!.location_coordinates,
      )
    : new Map<string, number>();

  const storeOrders: TPricedStoreOrder[] = storeIds.map((storeId) => {
    const items: TPricedItem[] = products
      .filter((product) => product.store.toString() === storeId.toString())
      .map((product) => {
        const discount = Math.min(
          Math.max(Number(product.discount) || 0, 0),
          100,
        );
        const listCents = toCents(product.price * (1 - discount / 100));
        const amountCents = Math.round(
          listCents * (1 - appliedDiscountPercentage),
        );
        return {
          product: product._id as Types.ObjectId,
          name: product.name,
          quantity: quantities.get(product._id.toString())!,
          discount,
          amount: fromCents(amountCents),
          amountCents,
        };
      });

    const subtotalCents = items.reduce(
      (sum, item) => sum + item.amountCents * item.quantity,
      0,
    );
    const shippingCents = shippingFees.get(storeId.toString()) || 0;

    return {
      store: storeId,
      items,
      subtotal: fromCents(subtotalCents),
      shipping_fee: fromCents(shippingCents),
      total: fromCents(subtotalCents + shippingCents),
    };
  });

  return {
    fulfillment_type,
    isDelivery,
    storeOrders,
    totalShippingFee: fromCents(
      storeOrders.reduce((sum, order) => sum + toCents(order.shipping_fee), 0),
    ),
    firstResponderDiscountPercentage,
    rewardPointsDiscountPercentage,
    appliedDiscountPercentage,
    pointsToDeduct,
  };
};

const upsertAddress = async (
  Model: any,
  userId: Types.ObjectId,
  data: Record<string, any>,
  session: ClientSession,
) => {
  const address = await Model.findOneAndUpdate(
    { user: userId },
    { $set: { ...data, user: userId } },
    { session, new: true, upsert: true, setDefaultsOnInsert: true },
  );
  return address._id as Types.ObjectId;
};

/**
 * Creates one order per store from a priced checkout. Only whitelisted,
 * server-computed values are stored.
 */
export const createOrdersFromCheckout = async (
  user: any,
  payload: TCheckoutPayload,
  pricing: TPricedCheckout,
  options: {
    session: ClientSession;
    payment_method: "stripe" | "cash";
    payment_status: "pending" | "unpaid";
    stripe_checkout_session_id?: string;
  },
) => {
  const { session } = options;

  let billing_address: Types.ObjectId | undefined;
  if (payload.billing_address) {
    billing_address = await upsertAddress(
      BillingModel,
      user._id,
      pickAddressFields(payload.billing_address),
      session,
    );
  }

  let shipping_address: Types.ObjectId | undefined;
  if (pricing.isDelivery) {
    const source = payload.shipping_address || payload.billing_address || {};
    shipping_address = await upsertAddress(
      ShippingModel,
      user._id,
      {
        ...pickAddressFields(source),
        address: source.address ?? null,
        location_coordinates: {
          latitude: source.location_coordinates?.latitude ?? null,
          longitude: source.location_coordinates?.longitude ?? null,
        },
      },
      session,
    );
  }

  const orders = [];
  for (const [index, storeOrder] of pricing.storeOrders.entries()) {
    const [order] = await OrderModel.create(
      [
        {
          customer: user._id,
          store: storeOrder.store,
          order_id: generateOrderId(),
          payment_method: options.payment_method,
          payment_status: options.payment_status,
          status: "received",
          subtotal: storeOrder.subtotal,
          shipping_fee: storeOrder.shipping_fee,
          total: storeOrder.total,
          items: storeOrder.items.map((item) => ({
            product: item.product,
            quantity: item.quantity,
            discount: item.discount,
            amount: item.amount,
          })),
          billing_address,
          shipping_address,
          fulfillment_type: pricing.fulfillment_type,
          first_responder_type: user.first_responder_type || null,
          first_responder_discount_percentage:
            pricing.firstResponderDiscountPercentage,
          reward_points_discount_percentage:
            pricing.rewardPointsDiscountPercentage,
          applied_discount_percentage: pricing.appliedDiscountPercentage,
          // recorded once per checkout so the points are taken exactly once
          reward_points_redeemed: index === 0 ? pricing.pointsToDeduct : 0,
          stripe_checkout_session_id:
            options.stripe_checkout_session_id || null,
        },
      ],
      { session },
    );
    orders.push(order);
  }

  return orders;
};

/**
 * Runs once an order is definitely placed (cash order created, or card
 * payment confirmed): settles stock against the cart, spends reward points,
 * issues dine-in vouchers and opens delivery requests for riders.
 */
export const finalizePlacedOrders = async (
  user: any,
  orders: any[],
  session: ClientSession,
) => {
  let pointsToDeduct = 0;

  for (const order of orders) {
    pointsToDeduct += order.reward_points_redeemed || 0;

    for (const item of order.items) {
      // Adding to the cart already reserved stock. Release or take the
      // difference between what was reserved and what was ordered.
      const cart = await CartModel.findOneAndDelete(
        { user: order.customer, product: item.product },
        { session },
      );
      const stockDelta = (cart?.quantity || 0) - item.quantity;
      if (stockDelta !== 0) {
        await ProductModel.updateOne(
          { _id: item.product },
          { $inc: { quantity: stockDelta } },
          { session },
        );
      }
    }

    if (order.fulfillment_type === "dine_in" && !order.voucher) {
      const voucher = await voucherServices.createVoucherForOrder(order);
      await OrderModel.updateOne(
        { _id: order._id },
        { voucher: voucher._id },
        { session },
      );
    }

    if (order.fulfillment_type === "delivery" && !order.pickupRequest) {
      const shippingAddress: any = await ShippingModel.findById(
        order.shipping_address,
      )
        .session(session)
        .lean();
      const delivery_location = buildDeliveryLocation(shippingAddress);
      const latitude = shippingAddress?.location_coordinates?.latitude;
      const longitude = shippingAddress?.location_coordinates?.longitude;

      if (
        delivery_location &&
        typeof latitude === "number" &&
        typeof longitude === "number"
      ) {
        const existing = await PickupRequestModel.findOne({
          order: order._id,
        }).session(session);
        const pickupRequest =
          existing ||
          (
            await PickupRequestModel.create(
              [
                {
                  order: order._id,
                  status: "requesting",
                  rejections: [],
                  delivery_location,
                  delivery_coordinates: { latitude, longitude },
                },
              ],
              { session },
            )
          )[0];
        await OrderModel.updateOne(
          { _id: order._id },
          { pickupRequest: pickupRequest._id },
          { session },
        );
      }
    }
  }

  if (user && pointsToDeduct > 0) {
    deductRewardPoints(user, pointsToDeduct);
    await user.save({ session });
  }
};
