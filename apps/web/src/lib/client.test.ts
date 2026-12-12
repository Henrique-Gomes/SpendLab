import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, postJson } from "./client";

/**
 * The generic client the fixed-form editor, the optimizer accept, and the
 * activation control use.
 *
 * These cases stub `fetch` and assert what those controls rely on: the request is
 * a same-origin `POST` through the `/api/*` proxy path with a JSON body, and a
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

describe("postJson", () => {
  it("POSTs the same-origin path with a JSON body and returns the payload", async () => {
    const fetchMock = mockFetch({
      ok: true,
      status: 201,
      body: {
        version: {
          id: "pv_new",
          version: 2,
          name: "Tighter cap",
          description: "Lowered the per-transaction cap.",
        },
      },
    });

    const body = await postJson<{ version: { name: string } }>(
      "/api/policies/pol_corp_spend/versions",
      { config: {}, name: "Tighter cap", description: "Lowered the per-transaction cap." },
    );

    expect(body.version.name).toBe("Tighter cap");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/policies/pol_corp_spend/versions");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(init.body).toBe(
      JSON.stringify({
        config: {},
        name: "Tighter cap",
        description: "Lowered the per-transaction cap.",
      }),
    );
  });

  it("throws an ApiError carrying the service envelope for a rejected version", async () => {
    mockFetch({
      ok: false,
      status: 400,
      body: {
        error: {
          code: "INVALID_PAYLOAD",
          message: "Request validation failed",
          details: [
            { path: ["name"], message: "Version name must be 1–80 characters after trimming" },
          ],
        },
      },
    });

    await expect(
      postJson("/api/policies/pol_corp_spend/versions", { config: {}, name: "" }),
    ).rejects.toMatchObject({
      name: "ApiError",
      status: 400,
      code: "INVALID_PAYLOAD",
      message: "Request validation failed",
    });

    const failure = await postJson("/api/policies/pol_corp_spend/versions", {
      config: {},
      name: "",
    }).catch((reason: unknown) => reason);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).details).toEqual([
      { path: ["name"], message: "Version name must be 1–80 characters after trimming" },
    ]);
  });

  it("throws an ApiError with the status when the body is not the envelope", async () => {
    mockFetch({ ok: false, status: 404, body: { unexpected: true } });

    await expect(
      postJson("/api/policies/pol_missing/versions", { config: {}, name: "Draft" }),
    ).rejects.toMatchObject({
      status: 404,
      message: "Request failed with status 404",
    });
  });
});
