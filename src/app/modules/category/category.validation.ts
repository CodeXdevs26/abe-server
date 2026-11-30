import { z } from "zod";

export const categoryCreateValidationSchema = z.object({
  name: z.string().trim().min(1, "Category name is required"),
});

export const updateCategoryValidationSchema = z.object({
  name: z.string().trim().min(1, "Category name is required").optional(),
});
