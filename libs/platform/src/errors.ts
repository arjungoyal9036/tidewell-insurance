export type ErrorCode =
  | "VALIDATION_FAILED"
  | "UNAUTHENTICATED"
  | "ACCOUNT_INACTIVE"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INVALID_STATE"
  | "INVALID_TRANSITION"
  | "QUOTE_EXPIRED"
  | "INVOICE_NOT_OPEN"
  | "IDEMPOTENCY_KEY_REUSED"
  | "IDEMPOTENCY_KEY_REQUIRED"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "RATE_LIMITED"
  | "DOCUMENT_STORE_UNAVAILABLE"
  | "DOCUMENT_INTEGRITY_FAILED"
  | "INTERNAL";

const TITLES: Record<ErrorCode, string> = {
  VALIDATION_FAILED: "Validation failed",
  UNAUTHENTICATED: "Authentication required",
  ACCOUNT_INACTIVE: "Account is not active",
  FORBIDDEN: "Forbidden",
  NOT_FOUND: "Resource not found",
  CONFLICT: "Conflict",
  INVALID_STATE: "Invalid state",
  INVALID_TRANSITION: "Invalid state transition",
  QUOTE_EXPIRED: "Quote expired",
  INVOICE_NOT_OPEN: "Invoice is not open",
  IDEMPOTENCY_KEY_REUSED: "Idempotency key reused with a different request",
  IDEMPOTENCY_KEY_REQUIRED: "Idempotency-Key header is required",
  PAYLOAD_TOO_LARGE: "Payload too large",
  UNSUPPORTED_MEDIA_TYPE: "Unsupported media type",
  RATE_LIMITED: "Too many requests",
  DOCUMENT_STORE_UNAVAILABLE: "Document storage is unavailable",
  DOCUMENT_INTEGRITY_FAILED: "Document failed its integrity check",
  INTERNAL: "Internal server error",
};

export interface FieldError {
  path: string;
  message: string;
}

export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly errors: FieldError[] | undefined;

  constructor(status: number, code: ErrorCode, detail?: string, errors?: FieldError[]) {
    super(detail ?? TITLES[code]);
    this.status = status;
    this.code = code;
    this.errors = errors;
  }
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  code: ErrorCode;
  detail: string;
  correlationId: string;
  errors?: FieldError[];
}

export function toProblem(err: AppError, correlationId: string): Problem {
  const problem: Problem = {
    type: `https://errors.insurance.local/${err.code}`,
    title: TITLES[err.code],
    status: err.status,
    code: err.code,
    detail: err.message,
    correlationId,
  };
  if (err.errors?.length) problem.errors = err.errors;
  return problem;
}

export const badRequest = (detail: string, errors?: FieldError[]) =>
  new AppError(400, "VALIDATION_FAILED", detail, errors);
export const unprocessable = (detail: string, errors?: FieldError[]) =>
  new AppError(422, "VALIDATION_FAILED", detail, errors);
export const unauthenticated = (detail = "Authentication required") => new AppError(401, "UNAUTHENTICATED", detail);
export const accountInactive = () => new AppError(401, "ACCOUNT_INACTIVE", "Account is suspended or deactivated");
export const forbidden = (detail = "You are not allowed to perform this operation") =>
  new AppError(403, "FORBIDDEN", detail);
export const notFound = (resource = "Resource") => new AppError(404, "NOT_FOUND", `${resource} not found`);
export const conflict = (detail: string) => new AppError(409, "CONFLICT", detail);
export const invalidState = (detail: string) => new AppError(409, "INVALID_STATE", detail);
export const invalidTransition = (entity: string, from: string, to: string) =>
  new AppError(409, "INVALID_TRANSITION", `${entity} cannot move from '${from}' to '${to}'`);
