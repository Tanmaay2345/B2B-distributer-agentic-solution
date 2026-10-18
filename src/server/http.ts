import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { ServiceError, type ServiceErrorCode } from "./service";

const STATUS: Record<ServiceErrorCode, number> = {
  NOT_FOUND: 404,
  EMPTY_FILE: 400,
  UNSUPPORTED_TYPE: 415,
  FILE_TOO_LARGE: 413,
  DUPLICATE_DOCUMENT: 409,
  CONFLICT: 409,
  INVALID_EDIT: 400,
  INVALID_STATE: 409,
  STALE_REVISION: 409,
  BLOCKING_ISSUES: 422,
  ALREADY_POPULATED: 409,
};

/** Maps domain/service errors to JSON responses; unexpected errors become a generic 500. */
export async function handle(fn: () => Promise<unknown>): Promise<NextResponse> {
  try {
    return NextResponse.json(await fn());
  } catch (error) {
    if (error instanceof ServiceError) {
      return NextResponse.json({ error: { code: error.code, message: error.message, ...error.details } }, { status: STATUS[error.code] });
    }
    if (error instanceof ZodError) {
      return NextResponse.json({ error: { code: "BAD_REQUEST", message: "Invalid request." } }, { status: 400 });
    }
    console.error(error);
    return NextResponse.json({ error: { code: "INTERNAL", message: "Something went wrong. Please retry." } }, { status: 500 });
  }
}
