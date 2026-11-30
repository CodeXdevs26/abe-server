import mongoose from "mongoose";
import { AppError } from "../../classes/appError";
import UserModel from "../user/user.model";
import OrderModel from "./order.model";
import QueryBuilder from "../../classes/queryBuilder";
import VendorModel from "../vendor/vendor.model";
import RiderModel from "../rider/rider.model";
import PickupRequestModel from "../pickup-request/pickup-request.model";
import { chatServices } from "../chat/chat.service";
import {
  createOrdersFromCheckout,
  finalizePlacedOrders,
  priceCheckout,
  TCheckoutPayload,
} from "./order.checkout";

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

// Cash order: placed immediately and paid on delivery / at the counter.
const createOrder = async (email: string, payload: TCheckoutPayload) => {
  const user = await UserModel.findOne({ email, is_deleted: false });
  if (!user) throw new AppError(404, "No current user found!");

  // Prices, stores, delivery fee and discounts all come from the database
  const pricing = await priceCheckout(user, payload);

  const session = await mongoose.startSession();
  let orders: any[] = [];

  try {
    session.startTransaction();

    orders = await createOrdersFromCheckout(user, payload, pricing, {
      session,
      payment_method: "cash",
      payment_status: "unpaid",
    });
    await finalizePlacedOrders(user, orders, session);

    await session.commitTransaction();
  } catch (error: any) {
    await session.abortTransaction();
    if (error instanceof AppError) throw error;
    throw new AppError(500, error.message || "Something went wrong");
  } finally {
    session.endSession();
  }

  await createCustomerVendorChatsForStores(
    email,
    orders.map((order) => order.store),
  );

  return {
    orderIds: orders.map((order) => order._id.toString()),
    orders: orders.map((order) => ({
      _id: order._id,
      order_id: order.order_id,
      store: order.store,
      subtotal: order.subtotal,
      shipping_fee: order.shipping_fee,
      total: order.total,
    })),
  };
};


// Card checkouts that were never paid are not real orders yet
const PLACED_ORDER_FILTER = {
  $nor: [{ payment_method: "stripe", payment_status: { $ne: "paid" } }],
};

const ORDER_PRODUCT_FIELDS = "name images price discount";

const getUsersOrders = async (
  currentUserEmail: string,
  query: Record<string, any>,
) => {
  const user = await UserModel.findOne({
    email: currentUserEmail,
    is_deleted: false,
  });
  if (!user) throw new AppError(404, "No current user found!");

  const findQuery = new QueryBuilder(
    OrderModel.find({ customer: user._id, ...PLACED_ORDER_FILTER }).populate(
      "items.product",
      ORDER_PRODUCT_FIELDS,
    ),
    query,
  )
    .search(["order_id"])
    .filter()
    .sort()
    .paginate()
    .selectFields();

  const meta = await findQuery.countTotal();
  const result = await findQuery.queryModel;
  return { data: result, meta };
};

const getVendorsOrders = async (
  currentUserEmail: string,
  query: Record<string, any>,
) => {
  const vendor = await VendorModel.findOne({
    email: currentUserEmail,
    is_deleted: false,
    is_blocked: false,
  });
  if (!vendor) throw new AppError(404, "No current vendor found!");

  const findQuery = new QueryBuilder(
    OrderModel.find({ store: vendor.store, ...PLACED_ORDER_FILTER })
      .populate("customer", "name email")
      .populate("pickupRequest", "status")
      .populate("items.product", ORDER_PRODUCT_FIELDS),
    query,
  )
    .search(["order_id"])
    .filter()
    .sort()
    .paginate()
    .selectFields();

  const meta = await findQuery.countTotal();
  const result = await findQuery.queryModel;
  return { data: result, meta };
};

const getSingleOrder = async (
  orderId: string,
  requester: { email: string; role: string },
) => {
  if (!mongoose.isValidObjectId(orderId)) {
    throw new AppError(400, "Invalid order id!");
  }

  const order = await OrderModel.findById(orderId)
    .select(
      "customer store order_id createdAt subtotal shipping_fee total status payment_status payment_method items shipping_address billing_address fulfillment_type voucher applied_discount_percentage",
    )
    .populate("shipping_address")
    .populate("billing_address")
    .populate("items.product")
    .populate({
      path: "voucher",
      model: "Voucher",
    });

  if (!order) throw new AppError(404, "Order not found!");

  const pickupRequest = await PickupRequestModel.findOne({ order: orderId })
    .select("delivery_proof_image rider status")
    .lean();

  // Only the customer, the store's vendor, a rider involved in the delivery
  // or an admin may see an order (it contains addresses and contact details).
  let allowed = requester.role === "admin";
  if (requester.role === "user") {
    const user = await UserModel.findOne({
      email: requester.email,
      is_deleted: false,
    }).select("_id");
    allowed = !!user && order.customer.toString() === user._id.toString();
  } else if (requester.role === "vendor") {
    const vendor = await VendorModel.findOne({
      email: requester.email,
      is_deleted: false,
    }).select("store");
    allowed =
      !!vendor?.store && order.store.toString() === vendor.store.toString();
  } else if (requester.role === "rider") {
    const rider = await RiderModel.findOne({
      email: requester.email,
      is_deleted: false,
    }).select("_id");
    allowed =
      !!rider &&
      !!pickupRequest &&
      (pickupRequest.status === "requesting" ||
        pickupRequest.rider?.toString() === rider._id.toString());
  }
  if (!allowed) throw new AppError(404, "Order not found!");

  return {
    ...order.toObject(),
    delivery_proof_image: pickupRequest?.delivery_proof_image || null,
  };
};

const updateOrderStatus = async (
  orderId: string,
  status: "processing" | "ongoing" | "delivered" | "canceled",
  payment_status: "paid" | "unpaid",
) => {
  if (!mongoose.isValidObjectId(orderId)) {
    throw new AppError(400, "Invalid order id!");
  }
  const allowedStatuses = ["received", "processing", "ongoing", "delivered", "canceled"];
  if (status && !allowedStatuses.includes(status)) {
    throw new AppError(400, "Invalid order status");
  }
  if (payment_status && !["paid", "unpaid"].includes(payment_status)) {
    throw new AppError(400, "Invalid payment status");
  }

  const order = await OrderModel.findById(orderId);
  if (!order) throw new AppError(404, "Invalid order id!");

  const wasUnpaid = order.payment_status !== "paid";

  order.status = status || order.status;
  order.payment_status = payment_status || order.payment_status;
  await order.save();

  if (wasUnpaid && order.payment_status === "paid") {
    const user = await UserModel.findById(order.customer);
    if (user) {
      const pointsEarned = Math.floor(order.total);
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
        await user.save();
      }
    }
  }

  return order;
};

export const orderService = {
  createOrder,
  getUsersOrders,
  getVendorsOrders,
  getSingleOrder,
  updateOrderStatus,
};
