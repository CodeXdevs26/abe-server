import { Request, Response } from "express";
import handleAsyncRequest from "../../utils/handleAsyncRequest";
import { successResponse } from "../../utils/successResponse";
import subscriptionServices from "./subscription.service";

const createCheckoutSession = handleAsyncRequest(async (req: any, res) => {
  const result = await subscriptionServices.createCheckoutSession(
    req.user.email,
    req.user.role,
  );

  successResponse(res, {
    message: "Subscription session created successfully!",
    data: result,
    status: 201,
  });
});

const getMySubscription = handleAsyncRequest(async (req: any, res) => {
  const result = await subscriptionServices.getRoleSubscriptionSummary(
    req.user.email,
    req.user.role,
  );

  successResponse(res, {
    message: "Subscription retrieved successfully!",
    data: result,
  });
});

// Mounted outside the router (raw body), so errors are handled here: an
// unsigned or badly signed request gets a 400 instead of an unhandled rejection.
const handleWebhook = async (req: Request, res: Response) => {
  try {
    const result = await subscriptionServices.handleWebhook(
      req.body as Buffer,
      req.headers["stripe-signature"],
    );

    res.status(200).json(result);
  } catch (error: any) {
    const isSignatureError =
      error?.type === "StripeSignatureVerificationError" ||
      (error?.statusCode >= 400 && error?.statusCode < 500);
    if (!isSignatureError) console.error("Stripe webhook failed:", error);
    res.status(isSignatureError ? 400 : 500).json({
      success: false,
      message: isSignatureError
        ? error?.message || "Invalid webhook signature"
        : "Webhook handling failed",
    });
  }
};

const handleSubscriptionSuccess = handleAsyncRequest(async (req: any, res) => {
  const query = req.query;
  const result = await subscriptionServices.handleSubscriptionSuccess(query);
  successResponse(res, {
    message: "Subscription status retrieved!",
    data: result,
  });
});

const subscriptionController = {
  createCheckoutSession,
  getMySubscription,
  handleWebhook,
  handleSubscriptionSuccess,
};

export default subscriptionController;
