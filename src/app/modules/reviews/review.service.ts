import mongoose from "mongoose";
import { AppError } from "../../classes/appError";
import { ProductModel } from "../product/product.model";
import UserModel from "../user/user.model";
import { TReview } from "./review.interface";
import ReviewModel from "./review.model";
import { StoreModel } from "../store/store.model";
import OrderModel from "../order/order.model";

const assertValidProductId = (productId: string) => {
  if (!mongoose.isValidObjectId(productId)) {
    throw new AppError(400, "Invalid product id");
  }
};

const roundRating = (value: number) => Number((value || 0).toFixed(2));

const createReview = async (payload: TReview) => {
  assertValidProductId(String(payload.product));

  const user = await UserModel.findOne({ email: payload.user, is_deleted: false });
  if (!user) throw new AppError(404, "User not found");
  const product = await ProductModel.findOne({ _id: payload.product });
  if (!product) throw new AppError(404, "Product not found");

  // Only customers who actually ordered the product may review it, once.
  const hasOrdered = await OrderModel.exists({
    customer: user._id,
    "items.product": product._id,
    status: { $ne: "canceled" },
    $nor: [{ payment_method: "stripe", payment_status: { $ne: "paid" } }],
  });
  if (!hasOrdered) {
    throw new AppError(403, "You can only review products you have ordered");
  }

  const existing = await ReviewModel.exists({
    user: user._id,
    product: product._id,
  });
  if (existing) {
    throw new AppError(409, "You have already reviewed this product");
  }

  const session = await mongoose.startSession();
  try {
    session.startTransaction();

    const result = await ReviewModel.create(
      [
        {
          user: user._id,
          product: product._id,
          stars: payload.stars,
          text: payload.text,
        },
      ],
      { session },
    );

    // Ratings are true averages over all reviews
    const [productStats] = await ReviewModel.aggregate([
      { $match: { product: product._id } },
      { $group: { _id: null, avg: { $avg: "$stars" } } },
    ]).session(session);
    await ProductModel.updateOne(
      { _id: product._id },
      { $set: { ratings: roundRating(productStats?.avg) } },
      { session },
    );

    const storeProductIds = await ProductModel.find({
      store: product.store,
    }).distinct("_id");
    const [storeStats] = await ReviewModel.aggregate([
      { $match: { product: { $in: storeProductIds } } },
      { $group: { _id: null, avg: { $avg: "$stars" } } },
    ]).session(session);
    await StoreModel.updateOne(
      { _id: product.store },
      { $set: { ratings: roundRating(storeStats?.avg) } },
      { session },
    );

    await session.commitTransaction();
    return result;
  } catch (error: any) {
    await session.abortTransaction();
    throw new AppError(400, error.message || "Error creating review!");
  } finally {
    session.endSession();
  }
};

const getReviewsByProductId = async (productId: string) => {
  assertValidProductId(productId);
  const product = await ProductModel.findOne({ _id: productId });
  if (!product) throw new AppError(404, "Invalid product id");
  // Public endpoint: expose only what a review card needs
  const result = await ReviewModel.find({ product: productId })
    .sort({ createdAt: -1 })
    .populate("user", "name image");
  return result;
};

const getReviewStat = async (productId: string) => {
  assertValidProductId(productId);
  const result = await ReviewModel.aggregate([
    { $match: { product: new mongoose.Types.ObjectId(productId) } },
    {
      $group: {
        _id: null,
        avgRating: { $avg: "$stars" },
        totalRatings: { $sum: "$stars" },
        totalReviews: { $sum: 1 },
        fiveStars: { $sum: { $cond: [{ $eq: ["$stars", 5] }, 1, 0] } },
        fourStars: { $sum: { $cond: [{ $eq: ["$stars", 4] }, 1, 0] } },
        threeStars: { $sum: { $cond: [{ $eq: ["$stars", 3] }, 1, 0] } },
        twoStars: { $sum: { $cond: [{ $eq: ["$stars", 2] }, 1, 0] } },
        oneStars: { $sum: { $cond: [{ $eq: ["$stars", 1] }, 1, 0] } },
      },
    },
  ]);
  return result;
};

export const reviewService = {
  createReview,
  getReviewsByProductId,
  getReviewStat,
};
