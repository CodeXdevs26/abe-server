import { Router } from "express";
import authVerify from "../../middlewares/authVerify";
import { reviewController } from "./review.controller";
import validate from "../../middlewares/validate";
import createReviewValidationSchema from "./review.validation";

const reviewRouters = Router();

reviewRouters.post(
  '/',
  authVerify(["user"]),
  validate(createReviewValidationSchema),
  reviewController.createReview,
);
reviewRouters.get('/:productId', reviewController.getReviewsByProductId);
reviewRouters.get('/stats/:productId', reviewController.getReviewStat);
export default reviewRouters;