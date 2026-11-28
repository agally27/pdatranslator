// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Regression test: Supabase emits auth events (SIGNED_IN when the tab regains
 * focus, TOKEN_REFRESHED, INITIAL_SESSION) for the SAME user. These must not
 * reload the app's data, because that unmounts the page and loses unsaved
 * on-screen state such as a translation result that just arrived.
 */
type AuthCallback = (event: string, session: { user: { id: string; email: string } } | null) => void;
let authCallback: AuthCallback | null = null;
const constructed = vi.fn();

vi.mock("@/lib/supabase/browser", () => ({
  getBrowserSupabase: () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: "user-1", email: "a@example.test" } } }),
      onAuthStateChange: (cb: AuthCallback) => {
        authCallback = cb;
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
      signOut: async () => ({}),
    },
  }),
}));

vi.mock("@/lib/data/supabase", async () => {
  const { LocalDataClient, MemoryStorage } = await import("@/lib/data/local");
  return {
    SupabaseDataClient: class extends LocalDataClient {
      constructor(_db: unknown, userId: string) {
        super(userId, new MemoryStorage());
        constructed(userId);
      }
    },
  };
});

function Counter() {
  // Local state standing in for the translator's on-screen result.
  const [count, setCount] = React.useState(0);
  return (
    <button type="button" onClick={() => setCount((c) => c + 1)}>
      clicked {count}
    </button>
  );
}

async function renderApp() {
  const { AuthProvider } = await import("@/lib/auth/auth-context");
  const { AppDataProvider } = await import("@/lib/data/app-data");
  render(
    <AuthProvider>
      <AppDataProvider fallback={<p>loading</p>} errorFallback={(m) => <p>{m}</p>}>
        <Counter />
      </AppDataProvider>
    </AuthProvider>,
  );
  await screen.findByRole("button");
}

const session = (id = "user-1") => ({ user: { id, email: `${id}@example.test` } });

beforeEach(() => {
  vi.resetModules();
  constructed.mockReset();
  authCallback = null;
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "sb_publishable_test");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("null", { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Supabase auth events for the same user", () => {
  it("do not reload data or reset what is on screen", async () => {
    await renderApp();
    act(() => screen.getByRole("button").click());
    expect(screen.getByRole("button").textContent).toBe("clicked 1");
    const loadsBefore = constructed.mock.calls.length;

    for (const event of ["INITIAL_SESSION", "SIGNED_IN", "TOKEN_REFRESHED", "SIGNED_IN"]) {
      act(() => authCallback!(event, { user: { id: "user-1", email: "a@example.test" } }));
    }

    expect(screen.queryByText("loading")).toBeNull();
    expect(screen.getByRole("button").textContent).toBe("clicked 1");
    expect(constructed.mock.calls.length).toBe(loadsBefore);
  });

  it("still reload when a different user signs in", async () => {
    await renderApp();
    const loadsBefore = constructed.mock.calls.length;
    act(() => authCallback!("SIGNED_IN", session("user-2")));
    await waitFor(() => expect(constructed).toHaveBeenLastCalledWith("user-2"));
    expect(constructed.mock.calls.length).toBe(loadsBefore + 1);
  });
});
