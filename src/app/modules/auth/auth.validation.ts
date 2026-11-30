import { z } from 'zod';

export const loginUserValidationSchema = z.object({
  email: z
    .string()
    .email("Invalid email address")
    .trim()
    .toLowerCase()
    .nonempty("Email is required"),
  password: z
    .string()
    .nonempty("Password is required")
});

export const emailValidationSchema = z.object({
  email: z
    .string()
    .email("Invalid email address")
    .trim()
    .toLowerCase()
    .nonempty("Email is required"),
});

export const verifyOtpSchema = z.object({
  email: z
    .string()
    .email("Invalid email address")
    .trim()
    .toLowerCase()
    .nonempty("Email is required"),
  otp: z.string().nonempty("OTP is required"),
  verify_account: z.boolean().optional(),
});

export const resetForgottenPasswordSchema = z.object({
  email: z
    .string()
    .email("Invalid email address")
    .trim()
    .toLowerCase()
    .nonempty("Email is required"),
  password: z
    .string()
    .min(7, "Password must be at least 7 characters long"),
});

export const createNewPasswordValidationSchema = z.object({
  // kept for older clients; the account is taken from the access token
  email: z.string().optional(),
  oldPassword: z.string().nonempty("Old Password is required"),
  newPassword: z
    .string()
    .min(7, "Password must be at least 7 characters long"),
});
export const approvalStatusValidationSchema = z.object({
  status: z.enum(["approved", "rejected"]),
});
