import type { PermissionRequest } from "@/lib/opencode";

/** Append a permission request unless the same request id is already queued. */
export function enqueuePermission(
  queue: PermissionRequest[],
  request: PermissionRequest,
): PermissionRequest[] {
  if (queue.some((item) => item.request_id === request.request_id)) {
    return queue;
  }
  return [...queue, request];
}

/** Remove the queued permission request with the given id. */
export function removePermission(
  queue: PermissionRequest[],
  requestId: string,
): PermissionRequest[] {
  const index = queue.findIndex((item) => item.request_id === requestId);
  if (index < 0) {
    return queue;
  }
  return [...queue.slice(0, index), ...queue.slice(index + 1)];
}
