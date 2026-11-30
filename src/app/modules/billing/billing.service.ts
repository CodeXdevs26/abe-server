import { AppError } from "../../classes/appError";
import UserModel from "../user/user.model";
import { BillingModel } from "./billing.model";
import { TBillingInput } from "./billing.validation";

const getMyBillingAddress = async (currentUserEmail: string) => {
  const user = await UserModel.findOne({ email: currentUserEmail });
  if (!user) throw new AppError(404, "User not found");
  const billingAddress = await BillingModel.findOne({ user: user._id });
  return billingAddress;
};

// Creates the address on first save, updates it afterwards
const updateMyBillingAddress = async (
  currentUserEmail: string,
  payload: TBillingInput,
) => {
  const user = await UserModel.findOne({ email: currentUserEmail });
  if (!user) throw new AppError(404, "User not found");
  const result = await BillingModel.findOneAndUpdate(
    { user: user._id },
    { $set: { ...payload, user: user._id } },
    { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true },
  );
  return result;
};

export const billingServices = { getMyBillingAddress, updateMyBillingAddress };
