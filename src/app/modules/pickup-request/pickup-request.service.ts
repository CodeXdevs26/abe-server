import Stripe from "stripe";
import { AppError } from "../../classes/appError";
import config from "../../config";
import OrderModel from "../order/order.model";
import RiderModel from "../rider/rider.model";
import { buildDeliveryLocation } from "../../utils/buildDeliveryLocation";
import { TPickupRequest } from "./pickup-request.interface";
import PickupRequestModel from "./pickup-request.model";
import { StoreModel } from "../store/store.model";
import settlementServices from "../settlement/settlement.service";
import { TFile } from "../../interface/file.interface";
import { uploadToS3 } from "../../utils/awss3";
import VendorModel from "../vendor/vendor.model";
import { chatServices } from "../chat/chat.service";
import UserModel from "../user/user.model";

const stripe = new Stripe(config.stripe_secret_key as string, {
  apiVersion: "2025-01-27.acacia",
});

const MAX_DISTANCE_KM = 10;
const PICKUP_REQUEST_STATUSES = [
  "requesting",
  "ongoing",
  "delivered",
  "canceled",
] as const;

const getSyncedOrderStatus = (status: string) => {
  if (status === "ongoing" || status === "delivered" || status === "canceled") {
    return status;
  }

  if (status === "requesting") {
    return "received";
  }

  return null;
};

// Delivery requests are opened by the server as soon as an order is placed.
// This endpoint stays for clients that still call it: it returns the existing
// request, or opens one for the caller's own placed delivery order.
const createPickupRequest = async (
  payload: TPickupRequest,
  currentUserEmail: string,
) => {
  const customer = await UserModel.findOne({
    email: currentUserEmail,
    is_deleted: false,
  }).select("_id");
  if (!customer) throw new AppError(404, "No current user found!");

  const order = await OrderModel.findOne({
    _id: payload.order,
    customer: customer._id,
  })
    .populate(
      "shipping_address",
      "country state city zip_code street_address house_no address location_coordinates",
    )
    .populate(
      "billing_address",
      "country state city zip_code street_address house_no address",
    );
  if (!order) throw new AppError(404, "Invalid order id!");

  // Only delivery orders need pickup requests
  if (order.fulfillment_type !== "delivery") {
    throw new AppError(400, "Pickup requests are only for delivery orders");
  }

  const existingRequest = await PickupRequestModel.findOne({
    order: order._id,
  });
  if (existingRequest) return existingRequest;

  // A card order must be paid before a rider is sent for it
  if (order.payment_method === "stripe" && order.payment_status !== "paid") {
    throw new AppError(400, "The order has not been paid yet");
  }

  if (order.status !== "received")
    throw new AppError(400, `The order is already ${order.status}`);
  if (!order.shipping_address)
    throw new AppError(400, "Shipping address is required for delivery orders");

  const shippingAddr: any =
    order.shipping_address || order.billing_address || {};
  const delivery_location = buildDeliveryLocation(shippingAddr);
  if (!delivery_location) {
    throw new AppError(400, "A valid shipping address is required");
  }
  const delivery_coordinates =
    typeof shippingAddr?.location_coordinates?.latitude === "number" &&
    typeof shippingAddr?.location_coordinates?.longitude === "number"
      ? {
          latitude: shippingAddr.location_coordinates.latitude,
          longitude: shippingAddr.location_coordinates.longitude,
        }
      : null;
  if (!delivery_coordinates) {
    throw new AppError(
      400,
      "Shipping address coordinates are required for delivery orders",
    );
  }

  const result = await PickupRequestModel.create({
    order: order._id,
    status: "requesting",
    rejections: [],
    delivery_location,
    delivery_coordinates,
  });
  await OrderModel.updateOne(
    { _id: order._id },
    { pickupRequest: result._id },
  );
  return result;
};

const PICKUP_REQUEST_POPULATE = {
  path: "order",
  model: "Order",
  populate: [
    { path: "store", model: "Store", select: "name location" },
    { path: "customer", model: "User", select: "name image" },
    { path: "shipping_address", model: "Shipping" },
    { path: "billing_address", model: "Billing" },
    { path: "items.product", model: "Product", select: "name images" },
  ],
};

/**
 * What a rider can see:
 *  - "requesting": open requests (near the given coordinates, when sent)
 *    that this rider has not declined
 *  - "ongoing" / "delivered": only this rider's own deliveries
 *  - "canceled": this rider's canceled deliveries and requests they declined
 */
const getAllPickupRequests = async (
  currentUserEmail: string,
  query: Record<string, any>,
) => {
  const rider = await RiderModel.findOne({
    email: currentUserEmail,
    is_deleted: false,
    is_blocked: false,
  });
  if (!rider) throw new AppError(404, "Rider account not found");

  const lng = Number.parseFloat(query.lng);
  const lat = Number.parseFloat(query.lat);
  const hasCoordinates = Number.isFinite(lng) && Number.isFinite(lat);

  const statusQuery = Array.isArray(query.status)
    ? query.status
    : typeof query.status === "string"
      ? query.status.split(",")
      : [];

  let statuses = statusQuery
    .map((status: any) => String(status).trim())
    .filter((status: any): status is (typeof PICKUP_REQUEST_STATUSES)[number] =>
      PICKUP_REQUEST_STATUSES.includes(
        status as (typeof PICKUP_REQUEST_STATUSES)[number],
      ),
    );
  if (statuses.length === 0) statuses = [...PICKUP_REQUEST_STATUSES];

  const conditions: Record<string, any>[] = [];

  if (statuses.includes("requesting")) {
    const openRequests: Record<string, any> = {
      status: "requesting",
      rejections: { $nin: [rider._id] },
    };

    if (hasCoordinates) {
      const nearbyStores = await StoreModel.find({
        location: {
          $near: {
            $geometry: { type: "Point" as const, coordinates: [lng, lat] },
            $maxDistance: MAX_DISTANCE_KM * 1000,
          },
        },
      }).select("_id");
      const nearbyOrderIds = await OrderModel.find({
        store: { $in: nearbyStores.map((store: any) => store._id) },
        fulfillment_type: "delivery",
        status: "received",
      }).distinct("_id");
      openRequests.order = { $in: nearbyOrderIds };
    }

    conditions.push(openRequests);
  }

  const ownStatuses = statuses.filter(
    (status: string) => status === "ongoing" || status === "delivered",
  );
  if (ownStatuses.length > 0) {
    conditions.push({ status: { $in: ownStatuses }, rider: rider._id });
  }

  if (statuses.includes("canceled")) {
    conditions.push({ status: "canceled", rider: rider._id });
    conditions.push({ status: "requesting", rejections: rider._id });
  }

  const filter = { $or: conditions };
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const limit = Math.min(
    100,
    Math.max(1, Math.floor(Number(query.limit)) || 10),
  );

  const [pickupRequests, total] = await Promise.all([
    PickupRequestModel.find(filter)
      .populate(PICKUP_REQUEST_POPULATE)
      .select(
        "order delivery_location delivery_coordinates delivery_proof_image status rejections rider",
      )
      .sort({ _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    PickupRequestModel.countDocuments(filter),
  ]);

  const data = pickupRequests
    .filter((pr: any) => pr.order)
    .map((pr: any) => {
      const isCancelled =
        pr.rejections?.some((id: any) => id.equals(rider._id)) || false;

      return {
        ...pr.toObject(),
        status: isCancelled ? "canceled" : pr.status,
        isCancelled,
      };
    });

  return {
    data,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
};

const getSinglePickupRequest = async (id: string, currentUserEmail?: string) => {
  let riderId: string | null = null;

  if (currentUserEmail) {
    const rider = await RiderModel.findOne({
      email: currentUserEmail,
      is_deleted: false,
      is_blocked: false,
    }).select("_id");

    riderId = rider?._id?.toString() || null;
  }

  const result = await PickupRequestModel.findOne({ _id: id })
    .populate({
      path: "order",
      model: "Order",
      populate: [
        {
          path: "store",
          model: "Store",
          select: "name location",
        },
        {
          path: "customer",
          model: "User",
          select: "name image contact",
        },
        {
          path: "shipping_address",
          model: "Shipping",
        },
        {
          path: "billing_address",
          model: "Billing",
        },
        {
          path: "items.product",
          model: "Product",
          select: "name images",
        },
      ],
    })
    .select(
      "order delivery_location delivery_coordinates delivery_proof_image status rejections rider",
    )
    .lean();

  if (!result) throw new AppError(404, "Pickup request not found!");
  const assignedRider = (result as any).rider?.toString() || null;
  if (
    (result as any).status !== "requesting" &&
    (!riderId || assignedRider !== riderId)
  ) {
    throw new AppError(404, "Pickup request not found!");
  }

  const isCancelled =
    riderId
      ? (result as any)?.rejections?.some((rejectionId: any) =>
          rejectionId.equals(riderId),
        ) || false
      : false;

  const order = (result as any)?.order;
  const storeCoordinates = order?.store?.location?.coordinates;
  return {
    ...result,
    status: isCancelled ? "canceled" : (result as any)?.status,
    isCancelled,
    store_coordinates:
      Array.isArray(storeCoordinates) && storeCoordinates.length >= 2
        ? {
            latitude: storeCoordinates[1],
            longitude: storeCoordinates[0],
          }
        : null,
  };
};

const rejectRequest = async (id: string, currentUserEmail: string) => {
  const rider = await RiderModel.findOne({
    email: currentUserEmail,
    is_deleted: false,
    is_blocked: false,
  });
  if (!rider) throw new AppError(404, "Rider account not found");

  const pickupRequest = await PickupRequestModel.findOne({
    _id: id,
    status: "requesting",
    rejections: { $nin: [rider._id] },
  });
  if (!pickupRequest) throw new AppError(404, "Pickup request not found!");

  const result = await PickupRequestModel.findByIdAndUpdate(
    pickupRequest._id,
    { $push: { rejections: rider._id } },
    { new: true },
  );
  return result;
};

const acceptRequest = async (id: string, currentUserEmail: string) => {
  const rider = await RiderModel.findOne({
    email: currentUserEmail,
    is_deleted: false,
    is_blocked: false,
  });
  if (!rider) throw new AppError(404, "Rider account not found");

  // Claim in one step: when two riders accept at once only one succeeds
  const pickupRequest = await PickupRequestModel.findOneAndUpdate(
    {
      _id: id,
      status: "requesting",
      rejections: { $nin: [rider._id] },
    },
    { status: "ongoing", rider: rider._id },
    { new: true },
  );
  if (!pickupRequest) {
    throw new AppError(409, "This request is no longer available");
  }
  const result = pickupRequest;

  await OrderModel.findByIdAndUpdate(pickupRequest.order, {
    status: "ongoing",
  });

  const order = await OrderModel.findById(pickupRequest.order).select("store");
  const vendor = order
    ? await VendorModel.findOne({
        store: order.store,
        is_deleted: false,
        is_blocked: false,
      }).select("email")
    : null;

  if (!vendor) {
    throw new AppError(404, "Vendor account not found for this pickup request");
  }

  const conversation =
    await chatServices.createOrReuseConversationBetweenAccounts(
      { email: rider.email, role: "rider" },
      { email: vendor.email, role: "vendor" },
    );

  return {
    ...(result as any)?.toObject?.(),
    conversation_id: conversation?._id || null,
  };
};

const updateRequestStatus = async (
  id: string,
  currentUserEmail: string,
  status: string,
  deliveryProofImage?: TFile,
) => {
  if (!["ongoing", "delivered", "canceled"].includes(status)) {
    throw new AppError(400, "Valid pickup request status is required");
  }

  const rider = await RiderModel.findOne({
    email: currentUserEmail,
    is_deleted: false,
    is_blocked: false,
  });
  if (!rider) throw new AppError(404, "Rider account not found");

  // Only the rider who accepted the delivery can move it forward
  const pickupRequest = await PickupRequestModel.findOne({
    _id: id,
    rider: rider._id,
  });
  if (!pickupRequest) throw new AppError(404, "Pickup request not found!");

  if (pickupRequest.status === status) return pickupRequest;
  if (pickupRequest.status !== "ongoing") {
    throw new AppError(
      400,
      `This delivery is already ${pickupRequest.status}`,
    );
  }

  const updatePayload: Record<string, any> = { status };

  if (deliveryProofImage) {
    updatePayload.delivery_proof_image = await uploadToS3(deliveryProofImage);
  }

  // conditional update so a delivery is completed (and paid out) only once
  const result = await PickupRequestModel.findOneAndUpdate(
    { _id: id, rider: rider._id, status: "ongoing" },
    updatePayload,
    { new: true },
  );
  if (!result) {
    throw new AppError(409, "This delivery was already updated");
  }

  const syncedOrderStatus = getSyncedOrderStatus(status);
  if (syncedOrderStatus) {
    await OrderModel.findByIdAndUpdate(pickupRequest.order, {
      status: syncedOrderStatus,
    });
  }

  let riderTransferId: string | null = null;
  if (status === "delivered") {
    const settlement =
      await settlementServices.transferRiderSettlementByOrder(
        pickupRequest.order,
        rider._id,
        stripe,
      );

    riderTransferId = (settlement as any)?.rider_stripe_transfer_id || null;
  }

  if (riderTransferId) {
    return {
      ...(result as any)?.toObject?.(),
      riderTransferId,
    };
  }

  return result;
};

export const pickupRequestService = {
  createPickupRequest,
  getAllPickupRequests,
  getSinglePickupRequest,
  rejectRequest,
  acceptRequest,
  updateRequestStatus,
};
