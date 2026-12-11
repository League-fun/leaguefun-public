import { ApiError, type ApiResult } from "./client.ts";

/**
 * The one bridge from the never-throwing API client to TanStack Query's
 * throw-on-error contract, and the only place an `ApiError` is built from a
 * response. A second copy of this boundary is how a status code starts meaning
 * one thing on reads and another on writes.
 */
export async function unwrap<T>(result: Promise<ApiResult<T>>): Promise<T> {
  const value = await result;
  if (!value.ok) throw new ApiError(value.error, value.status, value.code);
  return value.data;
}
