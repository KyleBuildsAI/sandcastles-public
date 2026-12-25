/**
 * validateBody — Express middleware that validates req.body against a zod
 * schema from src/contracts/. On success the PARSED value (with defaults
 * applied and unknown keys stripped) replaces req.body, so handlers can trust
 * the shape without hand-rolled `typeof` checks. On failure: 400 with a
 * per-field error summary.
 *
 * This is the contracts-package pattern: schema is defined once in
 * src/contracts, the API enforces it here, the dashboard imports the inferred
 * types (type-only) from the same file. One definition, no drift.
 */
import type { NextFunction, Request, Response } from "express";
import type { ZodType } from "zod";

export function validateBody<T>(schema: ZodType<T>) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = schema.safeParse(req.body ?? {});
    if (!result.success) {
      const details = result.error.issues
        .slice(0, 5)
        .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
        .join("; ");
      res.status(400).json({ error: `Invalid request: ${details}` });
      return;
    }
    req.body = result.data;
    next();
  };
}
