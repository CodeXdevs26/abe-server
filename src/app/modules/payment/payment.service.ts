import crypto from "crypto";
import Stripe from "stripe";
import config from "../../config";
import UserModel from "../user/user.model";
import mongoose from "mongoose";
import { AppError } from "../../classes/appError";
import OrderModel from "../order/order.model";
import {
  createOrdersFromCheckout,
  finalizePlacedOrders,
  priceCheckout,
  TCheckoutPayload,
  TPricedCheckout,
} from "../order/order.checkout";
import { generateTransactionId } from "../../utils/transactionIdGenerator";
import { PaymentModel } from "./payment.model";
import VendorModel from "../vendor/vendor.model";
import settlementServices from "../settlement/settlement.service";
import RiderModel from "../rider/rider.model";
import { chatServices } from "../chat/chat.service";

// Initialize the Stripe client
const stripe = new Stripe(config.stripe_secret_key as string, {
  apiVersion: "2025-01-27.acacia",
});

const getPaymentIntentChargeId = async (
  paymentIntent: string | Stripe.PaymentIntent | null,
) => {
  if (!paymentIntent) return null;

  const paymentIntentId =
    typeof paymentIntent === "string" ? paymentIntent : paymentIntent.id;
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
  const latestCharge = intent.latest_charge;

  if (!latestCharge) return null;
  return typeof latestCharge === "string" ? latestCharge : latestCharge.id;
};

const syncConnectedAccountStatus = async (account: Stripe.Account) => {
  const update = {
    stripe_connect_onboarding_completed: !!account.details_submitted,
    stripe_connect_charges_enabled: !!account.charges_enabled,
    stripe_connect_payouts_enabled: !!account.payouts_enabled,
  };
  const role = account.metadata?.role;
  const ownerId = account.metadata?.owner_id;

  if (role === "vendor" && ownerId) {
    await VendorModel.findByIdAndUpdate(ownerId, {
      ...update,
      stripe_connect_account_id: account.id,
    });
    return;
  }

  if (role === "rider" && ownerId) {
    await RiderModel.findByIdAndUpdate(ownerId, {
      ...update,
      stripe_connect_account_id: account.id,
    });
    return;
  }

  await VendorModel.findOneAndUpdate(
    { stripe_connect_account_id: account.id },
    update,
  );
  await RiderModel.findOneAndUpdate(
    { stripe_connect_account_id: account.id },
    update,
  );
};

const buildCheckoutIdempotencyKey = (
  email: string,
  payload: TCheckoutPayload & { isWeb?: boolean },
  pricing: TPricedCheckout,
) => {
  const bucket = Math.floor(Date.now() / 10000);
  const normalizedPayload = {
    fulfillment_type: pricing.fulfillment_type,
    pointsToRedeem: payload.pointsToRedeem || 0,
    billing_address: payload.billing_address || null,
    shipping_address: payload.shipping_address || null,
    isWeb: !!payload.isWeb,
    orders: pricing.storeOrders.map((order) => ({
      store: order.store.toString(),
      total: order.total,
      items: order.items
        .map((item) => `${item.product}:${item.quantity}:${item.amountCents}`)
        .sort(),
    })),
  };

  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ email, bucket, normalizedPayload }))
    .digest("hex");
};

const createCustomerVendorChatsForStores = async (
  customerEmail: string,
  storeIds: any[],
) => {
  try {
    const uniqueStoreIds = [
      ...new Set(storeIds.map((storeId) => storeId.toString())),
    ];
    if (!uniqueStoreIds.length) return;

    const vendors = await VendorModel.find({
      store: { $in: uniqueStoreIds },
      is_deleted: false,
      is_blocked: false,
    }).select("email");

    await Promise.allSettled(
      vendors.map((vendor) =>
        chatServices.createOrReuseConversationBetweenAccounts(
          { email: customerEmail, role: "user" },
          { email: vendor.email, role: "vendor" },
        ),
      ),
    );
  } catch {
    return;
  }
};

const createPaymentSession = async (
  { isWeb, ...payload }: TCheckoutPayload & { isWeb?: boolean },
  email: string,
) => {
  const user = await UserModel.findOne({ email, is_deleted: false });
  if (!user) throw new AppError(404, "No current user found!");

  // Prices, stores, delivery fee and discounts all come from the database
  const pricing = await priceCheckout(user, payload);

  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] =
    pricing.storeOrders.flatMap((order) =>
      order.items.map((item) => ({
        price_data: {
          currency: "usd",
          product_data: { name: item.name },
          unit_amount: item.amountCents,
        },
        quantity: item.quantity,
      })),
    );

  if (pricing.totalShippingFee > 0) {
    lineItems.push({
      price_data: {
        currency: "usd",
        product_data: { name: "Shipping Fee" },
        unit_amount: Math.round(pricing.totalShippingFee * 100),
      },
      quantity: 1,
    });
  }

  let paymentSession: Stripe.Checkout.Session;
  try {
    paymentSession = await stripe.checkout.sessions.create(
      {
        payment_method_types: ["card"],
        mode: "payment",
        line_items: lineItems,
        customer_email: email,
        success_url: `${config.payment_success_url}?session_id={CHECKOUT_SESSION_ID}&isWeb=${!!isWeb}`,
        cancel_url: config.payment_cancel_url,
      },
      {
        idempotencyKey: buildCheckoutIdempotencyKey(
          email,
          { ...payload, isWeb },
          pricing,
        ),
      },
    );
  } catch (error: any) {
    if (error?.type === "StripeInvalidRequestError") {
      throw new AppError(400, error.message || "Payment could not be started");
    }
    throw error;
  }

  if (!paymentSession?.url || !paymentSession?.id) {
    throw new AppError(500, "Error creating payment session");
  }

  const findExistingOrderIds = async () =>
    (
      await OrderModel.find({
        stripe_checkout_session_id: paymentSession.id,
      }).select("_id")
    ).map((order) => order._id.toString());

  // The same checkout submitted twice returns the same Stripe session
  const existingOrderIds = await findExistingOrderIds();
  if (existingOrderIds.length) {
    return { url: paymentSession.url, orderIds: existingOrderIds };
  }

  const session = await mongoose.startSession();
  let orderIds: string[] = [];

  try {
    session.startTransaction();

    // Orders stay "pending" until Stripe confirms the payment. The cart and
    // reward points are only touched then (see handlePaymentSuccess).
    const orders = await createOrdersFromCheckout(user, payload, pricing, {
      session,
      payment_method: "stripe",
      payment_status: "pending",
      stripe_checkout_session_id: paymentSession.id,
    });
    orderIds = orders.map((order) => order._id.toString());

    await session.commitTransaction();
  } catch (error: any) {
    await session.abortTransaction();

    if (error?.code === 11000) {
      const ids = await findExistingOrderIds();
      if (ids.length) return { url: paymentSession.url, orderIds: ids };
    }

    if (error instanceof AppError) throw error;
    throw new AppError(500, error.message || "Something went wrong");
  } finally {
    session.endSession();
  }

  return { url: paymentSession.url, orderIds };
};

const handlePaymentSuccess = async (query: Record<string, any>) => {
  const session_id = query?.session_id;
  if (!session_id || typeof session_id !== "string") {
    throw new AppError(400, "session_id is required");
  }

  let paymentSession: Stripe.Checkout.Session;
  try {
    paymentSession = await stripe.checkout.sessions.retrieve(session_id);
  } catch {
    throw new AppError(404, "Payment session not found");
  }

  let orderIds: string[] = [];
  let settlementIds: string[] = [];
  let vendorTransferIds: string[] = [];
  let customerVendorChatStoreIds: any[] = [];
  let customerEmail: string | null = null;

  if (paymentSession.payment_status === "paid") {
    const session = await mongoose.startSession();
    try {
      // withTransaction retries when the Stripe webhook and the customer's
      // redirect process the same session at the same moment
      await session.withTransaction(async () => {
        const orders = await OrderModel.find({
          stripe_checkout_session_id: session_id,
        }).session(session);

        orderIds = orders.map((order) => order._id.toString());
        customerVendorChatStoreIds = orders.map((order) => order.store);
        if (!orders.length) return;

        const user = await UserModel.findOne({
          _id: orders[0].customer,
          is_deleted: false,
        }).session(session);
        customerEmail = user?.email || null;

        const unpaidOrders = orders.filter(
          (order) => order.payment_status !== "paid",
        );

        if (unpaidOrders.length > 0) {
          const commonPaymentInfo = {
            user: user?._id,
            payment_date: new Date(),
            payment_status: paymentSession.payment_status,
            currency: paymentSession.currency,
          };

          const storeTotals = new Map<string, number>();
          for (const order of unpaidOrders) {
            const storeId = order.store.toString();
            storeTotals.set(
              storeId,
              (storeTotals.get(storeId) || 0) + order.total,
            );
          }

          for (const [store, amount] of storeTotals.entries()) {
            await PaymentModel.create(
              [
                {
                  transaction_id: generateTransactionId(),
                  store,
                  amount,
                  ...commonPaymentInfo,
                },
              ],
              { session },
            );
          }

          await OrderModel.updateMany(
            { _id: { $in: unpaidOrders.map((order) => order._id) } },
            { payment_status: "paid", status: "received" },
            { session },
          );
          unpaidOrders.forEach((order) => {
            order.payment_status = "paid";
          });

          await finalizePlacedOrders(user, unpaidOrders, session);

          if (user) {
            const pointsEarned = Math.floor(
              (paymentSession.amount_total || 0) / 100,
            );
            if (pointsEarned > 0) {
              const expiresAt = new Date();
              expiresAt.setDate(expiresAt.getDate() + 30);
              user.rewardPoints = user.rewardPoints || [];
              user.rewardPoints.push({
                points: pointsEarned,
                remainingPoints: pointsEarned,
                earnedAt: new Date(),
                expiresAt,
              });
              await user.save({ session });
            }
          }
        }

        const settlements =
          await settlementServices.createSettlementsForOrders(orders as any, {
            session,
            currency: paymentSession.currency || "usd",
          });
        settlementIds = settlements.map((settlement: any) =>
          settlement._id.toString(),
        );
      });
    } catch (error: any) {
      if (error instanceof AppError) throw error;
      throw new AppError(500, error.message || "Error creating payment");
    } finally {
      session.endSession();
    }

    if (settlementIds.length > 0) {
      const sourceTransaction = await getPaymentIntentChargeId(
        paymentSession.payment_intent,
      );
      const vendorTransfers =
        await settlementServices.transferVendorSettlements(
          settlementIds,
          stripe,
          { sourceTransaction },
        );

      vendorTransferIds = vendorTransfers
        .map((settlement: any) => settlement?.vendor_stripe_transfer_id)
        .filter(Boolean);
    }

    if (customerEmail && customerVendorChatStoreIds.length > 0) {
      await createCustomerVendorChatsForStores(
        customerEmail,
        customerVendorChatStoreIds,
      );
    }
  }

  // This endpoint is public (redirect target), so only non-sensitive
  // session fields are returned.
  return {
    paid: paymentSession.payment_status === "paid",
    paymentSession: {
      id: paymentSession.id,
      payment_status: paymentSession.payment_status,
      amount_total: paymentSession.amount_total,
      currency: paymentSession.currency,
    },
    orderIds,
    settlementIds,
    vendorTransferIds,
  };
};

// A checkout that was never paid: cancel its pending orders so they do not
// linger. Nothing was reserved or charged for them.
const handleCheckoutExpired = async (sessionId: string) => {
  await OrderModel.updateMany(
    { stripe_checkout_session_id: sessionId, payment_status: "pending" },
    { status: "canceled", payment_status: "unpaid" },
  );
};


const handleWebhook = async (body: Buffer, signature?: string | string[]) => {
  let event: Stripe.Event;

  // Security: always verify the Stripe signature. Never trust unsigned payloads.
  if (!config.stripe_webhook_secret || !signature) {
    throw new AppError(
      400,
      "Stripe webhook rejected: missing STRIPE_WEBHOOK_SECRET or stripe-signature header",
    );
  }
  event = stripe.webhooks.constructEvent(
    body,
    Array.isArray(signature) ? signature[0] : signature,
    config.stripe_webhook_secret,
  );

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.mode === "payment" && session.payment_status === "paid") {
        await handlePaymentSuccess({ session_id: session.id });
      }
      break;
    }

    case "checkout.session.expired": {
      const session = event.data.object as Stripe.Checkout.Session;
      await handleCheckoutExpired(session.id);
      break;
    }

    case "account.updated": {
      const account = event.data.object as Stripe.Account;
      await syncConnectedAccountStatus(account);
      break;
    }

    case "transfer.created":
    case "transfer.updated":
    case "transfer.reversed": {
      const transfer = event.data.object as Stripe.Transfer;
      await settlementServices.syncStripeTransferEvent(transfer);
      break;
    }

    default:
      break;
  }

  return { received: true };
};

const paymentServices = {
  createPaymentSession,
  handlePaymentSuccess,
  handleWebhook,
};

const getEarningStats = async (query: Record<string, any> = {}) => {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const totalEarningResult = await PaymentModel.aggregate([
    { $match: { payment_status: "paid" } },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);

  const todayEarningResult = await PaymentModel.aggregate([
    {
      $match: {
        payment_status: "paid",
        createdAt: { $gte: today },
      },
    },
    { $group: { _id: null, total: { $sum: "$amount" } } },
  ]);

  const totalEarning = totalEarningResult[0]?.total || 0;
  const todayEarning = todayEarningResult[0]?.total || 0;

  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(query.limit)) || 10));
  const skip = (page - 1) * limit;

  const totalPayments = await PaymentModel.countDocuments({
    payment_status: "paid",
  });

  const paymentsWithStore = await PaymentModel.find({ payment_status: "paid" })
    .populate("user", "name email")
    .populate({
      path: "store",
      select: "name",
    })
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit)
    .lean();

  const storeIds = paymentsWithStore
    .map((p: any) => p.store?._id)
    .filter(Boolean);

  const vendors = await VendorModel.find({ store: { $in: storeIds } })
    .select("email store")
    .lean();

  const vendorMap = new Map();
  vendors.forEach((v: any) => vendorMap.set(v.store.toString(), v));

  const tableData = paymentsWithStore.map((payment: any) => {
    const vendor = payment.store?._id
      ? vendorMap.get(payment.store._id.toString())
      : null;
    return {
      _id: payment._id,
      transaction_id: payment.transaction_id,
      payerName: payment.user?.name || "",
      payerEmail: payment.user?.email || "",
      amount: payment.amount,
      date: payment.createdAt,
      vendorEmail: vendor?.email || null,
      vendorName: payment.store?.name || null,
    };
  });

  return {
    totalEarning,
    todayEarning,
    tableData,
    meta: {
      total: totalPayments,
      page,
      limit,
      totalPages: Math.ceil(totalPayments / limit),
    },
  };
};

export { getEarningStats };
export default paymentServices;
