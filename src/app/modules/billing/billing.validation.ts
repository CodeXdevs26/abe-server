import { z } from "zod";

const optionalText = z.string().trim().nullish();

const billingValidationSchema = z.object({
  name: z.string().trim().min(1, "Name is required"),
  company_name: optionalText,
  street_address: optionalText,
  country: optionalText,
  state: optionalText,
  city: optionalText,
  zip_code: optionalText,
  house_no: optionalText,
  email: z.string().trim().email("Invalid email").or(z.literal("")).nullish(),
  phone: optionalText,
});

export type TBillingInput = z.infer<typeof billingValidationSchema>;

export default billingValidationSchema;
