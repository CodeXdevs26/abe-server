import { Router } from "express";
import authVerify from "../../middlewares/authVerify";
import { billingController } from "./billing.controller";
import validate from "../../middlewares/validate";
import billingValidationSchema from "./billing.validation";

const billingRouters = Router();

billingRouters.get("/", authVerify(["user"]), billingController.getMyBillingAddress);
billingRouters.put(
  "/",
  authVerify(["user"]),
  // formData mode: the parsed (whitelisted) body replaces req.body
  validate(billingValidationSchema, { formData: true }),
  billingController.updateMyBillingAddress,
);

export default billingRouters;