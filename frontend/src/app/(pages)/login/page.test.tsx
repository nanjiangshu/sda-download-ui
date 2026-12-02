import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({
  usePathname: () => "/login",
}));

vi.mock("next-auth/react", () => ({
  signIn: vi.fn(),
}));

import LoginPage from "./page";
import { ACR_NOT_ACCEPTED_ERROR } from "@/app/lib/constants";

async function render(params: { error?: string; callbackUrl?: string }) {
  return renderToStaticMarkup(
    await LoginPage({ searchParams: Promise.resolve(params) }),
  );
}

describe("/login", () => {
  it("renders no alert without an error", async () => {
    const html = await render({});
    expect(html).not.toContain('role="alert"');
  });

  it("explains that MFA is required when the acr was not accepted", async () => {
    const html = await render({ error: ACR_NOT_ACCEPTED_ERROR });
    expect(html).toContain('role="alert"');
    expect(html).toContain("multi-factor authentication (MFA)");
  });

  it("shows the generic message for a NextAuth callback error", async () => {
    const html = await render({ error: "OAuthCallback" });
    expect(html).toContain("Unable to complete the sign-in process");
  });

  it("ignores unknown error values", async () => {
    const html = await render({ error: "lsaai-oidc" });
    expect(html).not.toContain('role="alert"');
  });
});
