import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { BridgeSessionProvider } from "../viewmodels/BridgeSessionContext.tsx";
import { PeopleView } from "./PeopleView.tsx";

describe("PeopleView role-to-nickname inline editing and dirty-field partial PATCH", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  test("sends only modified fields via PATCH /api/people/:id and never leaks display_name in external preview", async () => {
    const patchCalls: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: { registered: false },
        });
      }
      if (url.endsWith("/api/people") && (!init?.method || init.method === "GET")) {
        return Response.json({
          people: [
            {
              id: 1,
              roleHint: "孩子",
              displayName: null,
              externalAlias: null,
              effectiveDisplayLabel: "孩子",
              effectiveExternalLabel: "孩子",
              relationship: "child",
              photoCount: 12,
              source: "role_placeholder",
              createdAt: 1735340000,
              coverPhoto: null,
              samplePhotos: [],
            },
          ],
        });
      }
      if (url.endsWith("/api/people/1") && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body ?? "{}"));
        patchCalls.push({ url, body });
        return Response.json({
          person: {
            id: 1,
            roleHint: "孩子",
            displayName: "小团子",
            externalAlias: null,
            effectiveDisplayLabel: "小团子",
            effectiveExternalLabel: "孩子",
            relationship: "child",
            photoCount: 12,
            source: "role_placeholder",
            createdAt: 1735340000,
          },
          ftsIndexed: 12,
          ftsRemaining: 0,
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByText, getByText, getByLabelText } = render(
      <BridgeSessionProvider>
        <MemoryRouter>
          <PeopleView />
        </MemoryRouter>
      </BridgeSessionProvider>,
    );

    await findByText("编辑昵称");
    fireEvent.click(getByText("编辑昵称"));

    const displayInput = getByLabelText("展示昵称") as HTMLInputElement;
    fireEvent.change(displayInput, { target: { value: "小团子" } });

    // Live preview must show displayName in album preview and roleHint ("孩子") in external preview
    const albumPreview = getByText("相册：");
    const apiPreview = getByText("API：");
    expect(albumPreview.textContent).toContain("小团子");
    expect(apiPreview.textContent).toContain("孩子");
    expect(apiPreview.textContent).not.toContain("小团子");

    fireEvent.click(getByText("保存"));

    await waitFor(() => {
      expect(patchCalls.length).toBe(1);
    });
    // Only the modified field (`display_name`) is sent in the PATCH body!
    expect(patchCalls[0]?.body).toEqual({
      display_name: "小团子",
    });
    await findByText("小团子");
    await findByText("对外别名：孩子");
  });
});
