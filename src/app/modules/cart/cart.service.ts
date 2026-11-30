import mongoose from "mongoose";
import { AppError } from "../../classes/appError";
import { ProductModel } from "../product/product.model";
import UserModel from "../user/user.model"
import { TCart } from "./cart.interface";
import { CartModel } from "./cart.model";
import { StoreModel } from "../store/store.model";

const getDiscountedPrice = (price: number, discount?: number) => {
  const safeDiscount = Math.min(Math.max(Number(discount) || 0, 0), 100);
  const discountedPrice = price * (1 - safeDiscount / 100);
  return Number(discountedPrice.toFixed(2));
};

const getCurrentUser = async (email: string) => {
  const user = await UserModel.findOne({ email, is_deleted: false });
  if (!user) throw new AppError(404, "Invalid user id");
  return user;
};

// A cart row can only be touched by the customer it belongs to
const getOwnCart = async (cartId: string, email: string) => {
  if (!mongoose.isValidObjectId(cartId)) {
    throw new AppError(400, "Invalid cart id");
  }
  const user = await getCurrentUser(email);
  const cart = await CartModel.findOne({ _id: cartId, user: user._id });
  if (!cart) throw new AppError(404, "Invalid cart id");
  return cart;
};

// Reserves stock for the cart. The stock condition is part of the update, so
// two customers can never both take the last item.
const reserveStock = async (
  productId: any,
  quantity: number,
  session: mongoose.ClientSession,
) => {
  const reserved = await ProductModel.updateOne(
    { _id: productId, is_deleted: false, quantity: { $gte: quantity } },
    { $inc: { quantity: -quantity } },
    { session },
  );
  if (reserved.modifiedCount !== 1) {
    throw new AppError(400, "Product is out of stock");
  }
};

const addToCart = async (payload: TCart, currentUserEmail: string) => {
  const user = await getCurrentUser(currentUserEmail);

  const quantity = Number(payload.quantity);
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new AppError(400, "Quantity must be a whole number of at least 1");
  }
  if (!mongoose.isValidObjectId(String(payload.product))) {
    throw new AppError(400, "Invalid product id");
  }

  const product = await ProductModel.findOne({ _id: payload.product, is_deleted: false });
  if (!product) throw new AppError(404, "Invalid product id");
  const session = await mongoose.startSession();

  try {
    session.startTransaction();
    await reserveStock(product._id, quantity, session);

    const cart = await CartModel.findOne({ user: user._id, product: product._id }).session(session);
    let result;
    if (cart) {
      cart.quantity += quantity;
      cart.subtotal = Number((product.price * cart.quantity).toFixed(2));
      result = await cart.save({ session });
    } else {
      result = await CartModel.create(
        [
          {
            user: user._id,
            product: product._id,
            quantity,
            subtotal: Number((product.price * quantity).toFixed(2)),
          },
        ],
        { session },
      );
    }
    await session.commitTransaction();
    return result;
  } catch (error: any) {
    await session.abortTransaction();
    if (error instanceof AppError) throw error;
    throw new AppError(500, error.message || "Error creating cart!");
  } finally {
    session.endSession();
  }
}

const getCartByUser = async (currentUserEmail: string, query: Record<string, any>) => {
  let userCoords = query?.userCoords;

  const user = await UserModel.findOne({ email: currentUserEmail, is_deleted: false });
  if (!user) throw new AppError(404, "Invalid user id");

  const allCarts = await CartModel.find({ user: user._id })
    .populate({
      path: "product",
      select: "name images price discount store",
      populate: {
        path: "store",
        select: "location",
      },
    });

  // rows whose product or store no longer exists cannot be bought
  const result = allCarts.filter((cart: any) => cart.product?.store?._id);

  const uniqueStoreIds = Array.from(
    new Map(
      result?.map((cart: any) => [
        cart.product.store._id.toString(),
        cart.product.store._id.toString(),
      ])
    ).values()
  );

  if (typeof userCoords === 'string') {
    userCoords = userCoords?.split(',')?.map(item => Number(item));
  }
  // "null", empty or partial coordinates mean "no location yet"
  if (
    !Array.isArray(userCoords) ||
    userCoords.length !== 2 ||
    !userCoords.every((value: any) => Number.isFinite(value))
  ) {
    userCoords = undefined;
  }

  let totalShippingFee = 0;
  const storeShippingFees: Record<string, number> = {}; // Store ID to shipping fee map

  if (userCoords !== undefined && userCoords?.length === 2) {
    try {
      const storeDistances = await StoreModel.aggregate([
        {
          $geoNear: {
            near: {
              type: "Point",
              coordinates: userCoords
            },
            distanceField: "distance",
            spherical: true,
            key: "location"
          }
        },
        {
          $match: { _id: { $in: uniqueStoreIds.map(id => new mongoose.Types.ObjectId(id)) } }
        },
        {
          $project: {
            _id: 1,
            distance: 1
          }
        }
      ]);

      // Map store distances to shipping fees
      storeDistances.forEach(store => {
        storeShippingFees[store._id.toString()] = Number((store.distance / 1609.34 * 2).toFixed(2));
      });

      // Calculate total shipping fee
      totalShippingFee = Number(
        Object.values(storeShippingFees).reduce((acc, fee) => acc + fee, 0).toFixed(2),
      );
    } catch (error: any) {
      throw new AppError(500, error.message || "Error retrieving cart!");
    }
  }

  // Assign shipping fee to each cart item
  const cartWithShippingFee = result?.map((cart: any) => {
    const storeId = cart.product.store._id.toString();
    const cartObject = cart.toObject();
    const discountedPrice = getDiscountedPrice(
      cartObject.product.price,
      cartObject.product.discount,
    );

    return {
      ...cartObject,
      product: {
        ...cartObject.product,
        price: discountedPrice,
      },
      subtotal: Number((discountedPrice * cartObject.quantity).toFixed(2)),
      shippingFee: storeShippingFees[storeId] || 0
    };
  });

  return { result: cartWithShippingFee, totalShippingFee };
};

const increaseQuantity = async (cartId: string, currentUserEmail: string) => {
  const cart = await getOwnCart(cartId, currentUserEmail);
  const product = await ProductModel.findOne({ _id: cart.product, is_deleted: false });
  if (!product) throw new AppError(404, "Invalid product id");
  const session = await mongoose.startSession();

  try {
    session.startTransaction();
    await reserveStock(product._id, 1, session);
    cart.quantity += 1;
    cart.subtotal = Number((product.price * cart.quantity).toFixed(2));
    const result = await cart.save({ session });
    await session.commitTransaction();
    return result;
  } catch (error: any) {
    await session.abortTransaction();
    if (error instanceof AppError) throw error;
    throw new AppError(500, error.message || "Error updating cart!");
  } finally {
    session.endSession();
  }
}

const decreaseQuantity = async (cartId: string, currentUserEmail: string) => {
  const cart = await getOwnCart(cartId, currentUserEmail);
  const product = await ProductModel.findById(cart.product);
  const session = await mongoose.startSession();

  try {
    session.startTransaction();
    let result;
    if (cart.quantity <= 1) {
      result = await cart.deleteOne({ session });
    } else {
      cart.quantity -= 1;
      cart.subtotal = Number(((product?.price || 0) * cart.quantity).toFixed(2));
      result = await cart.save({ session });
    }
    await ProductModel.updateOne({ _id: cart.product }, { $inc: { quantity: 1 } }, { session });
    await session.commitTransaction();
    return result;
  } catch (error: any) {
    await session.abortTransaction();
    if (error instanceof AppError) throw error;
    throw new AppError(500, error.message || "Error updating cart!");
  } finally {
    session.endSession();
  }
}

const deleteCart = async (cartId: string, currentUserEmail: string) => {
  const cart = await getOwnCart(cartId, currentUserEmail);
  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    await cart.deleteOne({ session });
    // give the reserved stock back
    await ProductModel.updateOne({ _id: cart.product }, { $inc: { quantity: cart.quantity } }, { session });
    await session.commitTransaction();
  } catch (error: any) {
    await session.abortTransaction();
    if (error instanceof AppError) throw error;
    throw new AppError(500, error.message || "Error deleting cart!");
  } finally {
    session.endSession();
  }
}

export const cartService = {
  addToCart,
  getCartByUser,
  increaseQuantity,
  decreaseQuantity,
  deleteCart
}
