import { describe, expect, it } from "vitest";

import { enqueuePermission, removePermission } from "@/lib/permissionQueue";
import type { PermissionRequest } from "@/lib/opencode";

function request(requestId: string, runId = 1): PermissionRequest {
  return {
    run_id: runId,
    request_id: requestId,
    action: "shell",
    resources: ["ls"],
    message: null,
    target: "ls",
  };
}

describe("permissionQueue", () => {
  it("appends requests in order and ignores duplicate request ids", () => {
    const first = enqueuePermission([], request("per_1"));
    const second = enqueuePermission(first, request("per_2"));
    const duplicate = enqueuePermission(second, request("per_1"));

    expect(second.map((item) => item.request_id)).toEqual(["per_1", "per_2"]);
    expect(duplicate).toBe(second);
  });

  it("removes the matching request and keeps the rest in order", () => {
    const queue = [request("per_1"), request("per_2"), request("per_3")];

    expect(
      removePermission(queue, "per_2").map((item) => item.request_id),
    ).toEqual(["per_1", "per_3"]);
    expect(
      removePermission(queue, "per_1").map((item) => item.request_id),
    ).toEqual(["per_2", "per_3"]);
    expect(removePermission(queue, "per_missing")).toBe(queue);
  });
});
