import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, patchJson } from "./client";

/**
 * The generic client the inline controls use (`edit-policy-name` added
 * `patchJson` for the rename control).
 *
 * These cases stub `fetch` and assert what the control relies on: the request is
 * a same-origin `PATCH` through the `/api/*` proxy path with a JSON body, and a
 * rejection surfaces the service's stable envelope as an `ApiError` the control
 * can render.
 */
function mockFetch(response: { ok: boolean; status: number; body: unknown }) {
  const fetchMock = vi.fn(async () => ({
    ok: response.ok,
    status: response.status,
    json: async () => response.body,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("patchJson", () => {
  it("PATCHes the same-origin path with a JSON body and returns the payload", async () => {
    const fetchMock = mockFetch({
      ok: true,
      status: 200,
      body: { policy: { id: "pol_corp_spend", name: "Corporate spend policy 2026" } },
    });

    const body = await patchJson<{ policy: { name: string } }>("/api/policies/pol_corp_spend", {
      name: "Corporate spend policy 2026",
    });

    expect(body.policy.name).toBe("Corporate spend policy 2026");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/policies/pol_corp_spend");
    expect(init.method).toBe("PATCH");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(init.body).toBe(JSON.stringify({ name: "Corporate spend policy 2026" }));
  });

  it("throws an ApiError carrying the service envelope for a rejected rename", async () => {
    mockFetch({
      ok: false,
      status: 400,
      body: {
        error: {
          code: "INVALID_PAYLOAD",
          message: "Request validation failed",
          details: [{ path: ["name"], message: "Policy name must be 1–80 characters after trimming" }],
        },
      },
    });

    await expect(patchJson("/api/policies/pol_corp_spend", { name: " " })).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      code: "INVALID_PAYLOAD",
      message: "Request validation failed",
    });

    const failure = await patchJson("/api/policies/pol_corp_spend", { name: " " }).catch(
      (reason: unknown) => reason,
    );
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).details).toEqual([
      { path: ["name"], message: "Policy name must be 1–80 characters after trimming" },
    ]);
  });

  it("throws an ApiError with the status when the body is not the envelope", async () => {
    mockFetch({ ok: false, status: 404, body: { unexpected: true } });

    await expect(patchJson("/api/policies/pol_missing", { name: "Name" })).rejects.toMatchObject({
      status: 404,
      message: "Request failed with status 404",
    });
  });
});
