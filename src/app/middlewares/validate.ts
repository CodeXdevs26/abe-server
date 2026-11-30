import { NextFunction, Request, Response } from "express";
import { ZodTypeAny } from "zod";
import { AppError } from "../classes/appError";

const validate =
  (schema: ZodTypeAny, { formData = false }: { formData?: boolean } = {}) =>
  async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!formData) {
        await schema.parseAsync(req.body);
      } else {
        // Multipart requests normally carry the JSON in a `data` field. When it
        // is missing, validate the plain fields instead of skipping validation,
        // so unknown keys never reach the services.
        let payload: unknown = req.body ?? {};
        if (typeof req.body?.data === "string") {
          try {
            payload = JSON.parse(req.body.data || "{}");
          } catch {
            throw new AppError(400, "Invalid JSON in the data field");
          }
        }
        req.body = await schema.parseAsync(payload);
      }
      next();
    } catch (error) {
      next(error);
    }
  };

export default validate;
