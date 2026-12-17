import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "./client";

function stubFetch() {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    new Response(JSON.stringify({ data: null }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("localStorage", {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  });
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("request 方法推断", () => {
  it("原始字节请求体按 POST 发送", async () => {
    const fetchMock = stubFetch();
    await request("/api/uploads/x/chunks?chunk_index=0", {
      raw: new Blob(["chunk"]),
      contentType: "application/octet-stream",
    });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
  });

  it("JSON 请求体按 POST 发送", async () => {
    const fetchMock = stubFetch();
    await request("/api/jobs", { json: { farm_id: "F1" } });
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
  });

  it("无请求体时按 GET 发送", async () => {
    const fetchMock = stubFetch();
    await request("/api/devices");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "GET" });
  });
});
